"""Exécution de la console audio : boucle par blocs, reconfiguration à chaud, état publié.

    rt = Console(io, dsp, lib, doc, hostname)
    rt.run_forever() / rt.run_pacer()      # deux threads du script
    rt.step()                              # un bloc (pilotable pas à pas dans les tests)

Temps (docs/chantiers/CONSOLE_AUDIO.md § 6). B = bloc, M = marge de lecture. Le bloc d'entrée
[r0, r0+B) est lu quand l'horloge TAI atteint r0+B+M, au MÊME index r0 pour tous les flux
(`read_from(r0, B)`), jamais « le dernier bloc ». Le plan rend des blocs dont le contenu a déjà
subi les retards d'alignement : la sortie est donc estampillée r0+B+M pour TOUTES les sorties, et
l'écart entre l'estampille d'un échantillon et celle de sa source vaut B+M+L (L = chemin du plan :
D pour une sortie alignée, son propre chemin pour une « minimale »). Le retard n'est PAS ajouté une
seconde fois à l'index d'écriture.

Mode tranche : SANS OBJET (il concerne la vidéo ; l'audio est déjà traité et publié par blocs, et
chaque sortie est libérée par tranches de 1 ms à l'instant de sa fin — cf. mxl_io.Pacer). Exception
écrite ici comme l'exige CLAUDE.md.

Reconfiguration : `apply` compile le nouveau plan À CÔTÉ (hors de la boucle, `previous=` reprend
l'état des éléments dont l'id existe) puis le dépose ; `step` le met en service au début du bloc
suivant. Un réglage (`set`) vise toujours le plan le plus récent.
"""
import copy
import json
import threading
import time
import traceback

try:
    from . import console_model as cm
    from . import engine
    from . import mxl_io
except ImportError:                                  # modules de tête (tests)
    import console_model as cm
    import engine
    import mxl_io

FS = mxl_io.FS
REANCHOR_S = 0.5                # retard au-delà duquel on saute au présent plutôt que rattraper
METERS_EVERY_S = 0.1
HISTORY = 16


def out_flow_name(hostname, oid):
    """Nom de flux d'une sortie : `{hostname}_{id}` (l'UUID du flux en est dérivé : un id stable
    donne un flux stable). Ids composés (« s_x/direct_out ») : `/` devient `_`."""
    return "%s_%s" % (hostname, oid.replace("/", "_"))


def _shallow(item):
    """Un élément sans ses enfants à id (remplacés par la liste de leurs ids)."""
    out = {}
    for k, v in item.items():
        kids = [x["id"] for x in (v if isinstance(v, list) else [v])
                if isinstance(x, dict) and isinstance(x.get("id"), str)]
        out[k] = ("ids", kids) if kids and (isinstance(v, list) or isinstance(v, dict)) else v
    return json.dumps(out, sort_keys=True, default=str)


def _index(doc):
    idx = {}

    def walk(o):
        if isinstance(o, dict):
            if isinstance(o.get("id"), str):
                idx[o["id"]] = o
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)
    walk(doc)
    return idx


def diff_docs(old, new):
    """Ce qui diffère entre deux documents, par id : [{id, label, change}] (added|removed|modified).
    Un élément n'est « modifié » que par ses propres champs, pas parce qu'un enfant l'est."""
    a, b = _index(old), _index(new)
    out = []
    for i, it in b.items():
        if i not in a:
            out.append({"id": i, "label": it.get("label") or it.get("kind") or "", "change": "added"})
        elif _shallow(a[i]) != _shallow(it):
            out.append({"id": i, "label": it.get("label") or it.get("kind") or "", "change": "modified"})
    for i, it in a.items():
        if i not in b:
            out.append({"id": i, "label": it.get("label") or it.get("kind") or "", "change": "removed"})
    return out


class Console:
    def __init__(self, io, dsp, lib, doc, hostname, kernel=None, fast=None, log=print, executor="c"):
        self.io, self.dsp, self.lib, self.hostname = io, dsp, lib, hostname
        self.kernel, self.fast, self.log = kernel or {}, fast, log
        self.executor = executor                    # "c" : un appel C par bloc (lève si indisponible)
        self.cl = threading.RLock()                 # dépôt / lecture du plan le plus récent
        self.apply_lock = threading.Lock()          # un apply à la fois
        self._pending = None
        self._swapped = threading.Event()
        self._stop = threading.Event()
        self.running = False
        self.pacer = mxl_io.Pacer(io)
        self.listen_hub = mxl_io.ListenHub()       # /listen.pcm : sortie du bus d'écoute vers le navigateur
        self.talk_jb = mxl_io.TalkJitter()         # /talk.pcm : micro du navigateur (ordre « web »)
        self.margin = lib["console"]["read_margin_samples"]
        self.r0 = None
        self.history = {}
        self.meters = {"strips": {}, "buses": {}, "outputs": {}}
        self._meters_at = 0
        self.blocks = self.late_blocks = self.reanchors = self.errors = 0
        self.last_error = None
        self._err_seen = set()
        self._win = [0.0, 0, 0.0]                   # somme des temps de calcul, blocs, max
        self.cpu = {"load": 0.0, "load_max": 0.0, "compute_ms": 0.0}
        self.plan = engine.compile_plan(doc, lib, dsp, fast=fast, executor=executor)
        self._installed(self.plan)

    # ------------------------------------------------------------------ plan en service
    def _latest(self):
        return self._pending[0] if self._pending else self.plan

    def _installed(self, plan):
        self.history[plan.doc["version"]] = copy.deepcopy(plan.doc)
        for v in sorted(self.history)[:-HISTORY]:
            del self.history[v]
        self.io.sync_outputs({oid: (out_flow_name(self.hostname, oid), b.nch)
                              for oid, b in plan.outputs.items()})
        self.report = cm.latency_report(plan.doc, self.lib, plan.fs, plan.B, self.margin)

    def version(self):
        return self._latest().doc["version"]

    def doc(self, live=False):
        """Document vivant (réglages à chaud compris) SAUF les états MOMENTANÉS (`pfl`, `talk`) : ils ne
        se persistent pas — un ORDRE ouvert ne doit pas revenir tout seul après un redémarrage. Leur
        état vivant est publié dans /state (`listen`, `talkback`) ; `live=True` les inclut."""
        with self.cl:
            d = self._latest().doc
            return copy.deepcopy(d) if live else cm.without_momentary(d)

    # ------------------------------------------------------------------ une itération
    def step(self):
        io = self.io
        io.check_bus_error()
        with self.cl:
            if self._pending:
                self.plan, _ = self._pending
                self._pending = None
                self._installed(self.plan)
                self._swapped.set()
            plan = self.plan
        B, M = plan.B, self.margin
        if self.r0 is None:
            self.r0 = (io.now_index() // B) * B             # grille TAI alignée sur B
        due = io.ns_of_index(self.r0 + B + M)
        lag = io.now_ns() - due
        if lag > REANCHOR_S * 1e9:
            self.reanchors += 1
            self.r0 = (io.now_index() // B) * B
            due = io.ns_of_index(self.r0 + B + M)
            lag = io.now_ns() - due
        if lag > 0:
            if lag > B * 1e9 / FS / 2:
                self.late_blocks += 1
        else:
            io.sleep_until_ns(due)
        t0 = time.perf_counter()
        inputs = {}
        for flow in plan.inputs_needed:
            if flow == engine.WEB_FLOW:             # ordre web : tampon de gigue, pas un flux MXL (silence si inactif)
                inputs[flow] = self.talk_jb.pull(B)[None, :]
                continue
            a = io.read(flow, self.r0, B)
            if a is not None:
                inputs[flow] = a
        if plan.talk_web and engine.WEB_FLOW not in plan.inputs_needed:
            self.talk_jb.pull(B)                    # ordre web non câblé : le tampon est quand même vidé (pas d'overflow)
        outs = plan.process(inputs)
        if self.listen_hub.count():
            blk = plan.listen_block()
            if blk is not None:
                self.listen_hub.push(blk)
        self.pacer.push(self.r0 + B + M, outs, mxl_io.chunk_size(B))
        dt = time.perf_counter() - t0
        self.r0 += B
        self.blocks += 1
        w = self._win
        w[0] += dt
        w[1] += 1
        w[2] = max(w[2], dt)
        if w[1] >= max(1, round(FS / B)):
            dur = B / FS
            self.cpu = {"load": w[0] / (w[1] * dur), "load_max": w[2] / dur,
                        "compute_ms": 1000.0 * w[0] / w[1]}
            self._win = [0.0, 0, 0.0]
        if self.blocks - self._meters_at >= max(1, round(METERS_EVERY_S * FS / B)):
            self._meters_at = self.blocks
            self.meters = plan.meters(reset=True)

    def run_forever(self):
        self.running = True
        while not self._stop.is_set():
            try:
                self.step()
            except Exception as e:
                self.errors += 1
                self.last_error = "%s: %s" % (type(e).__name__, e)
                key = traceback.format_exc().splitlines()[-1]
                if key not in self._err_seen and len(self._err_seen) < 20:
                    self._err_seen.add(key)
                    self.log("audio_console: erreur de boucle\n" + traceback.format_exc())
                self._stop.wait(0.2)
        self.running = False

    def run_pacer(self):
        while not self._stop.is_set():
            try:
                d = self.pacer.next_due_ns()
                if d is None:
                    self._stop.wait(0.001)
                    continue
                self.io.sleep_until_ns(d)
                self.pacer.flush()
            except Exception as e:
                self.errors += 1
                self.last_error = "pacer: %s: %s" % (type(e).__name__, e)
                self._stop.wait(0.05)

    def stop(self):
        self._stop.set()

    # ------------------------------------------------------------------ réglages
    def set(self, path, value):
        """Valeur ACCEPTÉE (bornée/typée par le plan). ValueError ou engine.StructureChange sinon."""
        with self.cl:
            plan = self._latest()
        return plan.set(path, value)

    def mutable(self):
        """{id: {label, kind, path, on}} des tranches et bus qui portent un élément `mute`."""
        out = {}
        with self.cl:
            d = self._latest().doc
        for kind, items in (("strip", d["strips"]), ("bus", d["buses"])):
            for it in items:
                for el in it.get("chain") or []:
                    if el.get("kind") == "mute":
                        out[it["id"]] = {"label": it.get("label") or it["id"], "kind": kind,
                                         "path": "%s.%s.chain.%s.params.on" % (kind + "s", it["id"], el["id"]),
                                         "on": bool(el["params"]["on"])}
                        break
        return out

    def loudness(self, bid, action):
        """Mesure intégrée (cf. Plan.loudness). Les objets R128 sont partagés entre le plan en service et
        un plan en attente (états réutilisés) : commander l'un commande l'autre."""
        with self.cl:
            plan = self._latest()
        return plan.loudness(bid, action)

    def mute(self, ident, on):
        m = self.mutable().get(ident)
        if m is None:
            raise KeyError(ident)
        return self.set(m["path"], bool(on))

    # ------------------------------------------------------------------ structure
    def _jumps(self, new_doc, B):
        old = self.report if not self._pending else cm.latency_report(
            self._pending[0].doc, self.lib, self._pending[0].fs, self._pending[0].B, self.margin)
        new = cm.latency_report(new_doc, self.lib, FS, B, self.margin)
        out = []
        for oid, o in old.items():
            n = new.get(oid)
            if n and n["latency_samples"] != o["latency_samples"]:
                out.append({"output": oid, "before_ms": round(o["latency_ms"], 3),
                            "after_ms": round(n["latency_ms"], 3)})
        return out, new

    def validate(self, doc, base_version=None):
        """Validation à blanc. {ok:true, doc:canonique(version=base+1), latency, latency_jump} ou
        {ok:false, errors:[{code,path,message}]}. Compile pour de bon (sans rien mettre en service)
        afin que le moteur refuse ce que le modèle laisse passer. Version de base périmée :
        refusée ici aussi (`apply` la refuserait) — l'orchestrateur persiste le document validé
        AVANT d'appliquer, il ne doit pas persister un document déjà caduc."""
        cur = self.version()
        if base_version is not None and int(base_version) != cur:
            base = self.history.get(int(base_version))
            return {"ok": False, "error": "stale_version", "applied_version": cur, "base_version": base_version,
                    "changed": diff_docs(base, self.doc()) if base else None,
                    "errors": [{"code": "stale_version", "path": "", "message": "version de base périmée"}]}
        try:
            d = cm.canonicalize(doc, self.lib)
        except (TypeError, AttributeError, KeyError) as e:
            return {"ok": False, "errors": [{"code": "bad_document", "path": "", "message": str(e)}]}
        errs = cm.validate(d, self.lib)
        if errs:
            return {"ok": False, "errors": errs}
        d["version"] = cur + 1
        try:
            plan = engine.compile_plan(d, self.lib, self.dsp, fast=self.fast, executor=self.executor)
        except engine.PlanError as e:
            return {"ok": False, "errors": e.errors}
        jumps, rep = self._jumps(plan.doc, plan.B)
        return {"ok": True, "doc": cm.without_momentary(plan.doc), "latency": rep, "latency_jump": jumps}

    def apply(self, doc, base_version, accept_latency_jump=False, wait_s=0.0):
        """Met `doc` en service au prochain bloc. Refus : version périmée (409, avec ce qui a
        changé entre-temps), document invalide (422), saut de latence non accepté (409)."""
        with self.apply_lock:
            cur = self.version()
            if base_version is None or int(base_version) != cur:
                base = self.history.get(int(base_version)) if base_version is not None else None
                return {"ok": False, "error": "stale_version", "applied_version": cur,
                        "base_version": base_version,
                        "changed": diff_docs(base, self.doc()) if base else None}
            try:
                d = cm.canonicalize(doc, self.lib)
            except (TypeError, AttributeError, KeyError) as e:
                return {"ok": False, "error": "invalid", "errors": [
                    {"code": "bad_document", "path": "", "message": str(e)}]}
            errs = cm.validate(d, self.lib)
            if errs:
                return {"ok": False, "error": "invalid", "errors": errs}
            d["version"] = cur + 1
            with self.cl:
                prev = self._latest()
            d = cm.carry_momentary(d, prev.doc)          # un PFL / ORDRE tenu survit à une édition de structure
            try:
                plan = engine.compile_plan(d, self.lib, self.dsp, previous=prev, fast=self.fast, executor=self.executor)
            except engine.PlanError as e:
                return {"ok": False, "error": "invalid", "errors": e.errors}
            jumps, _ = self._jumps(plan.doc, plan.B)
            if jumps and not accept_latency_jump:
                return {"ok": False, "error": "latency_jump", "latency_jump": jumps,
                        "applied_version": cur}
            self._swapped.clear()
            with self.cl:
                self._pending = (plan, plan.doc)
            applied = True
            if wait_s and self.running:
                applied = self._swapped.wait(wait_s)
            with self.cl:
                self.history[plan.doc["version"]] = copy.deepcopy(plan.doc)
            return {"ok": True, "version": plan.doc["version"], "swapped": applied,
                    "latency_jump": jumps, "reused": sorted(plan.reused)}

    # ------------------------------------------------------------------ état publié
    def _live(self, plan):
        """`plan.live_state()` complété de ce que le moteur ignore : flux d'écoute servis, tampon de gigue web."""
        ls = plan.live_state()
        if ls["listen"] is not None:
            ls["listen"]["stream"] = self.listen_hub.stats()
        if ls["talkback"] is not None and plan.talk_web:
            tj = self.talk_jb.stats()
            ls["talkback"].update({"source_active": tj.pop("active")}, **tj)
        return ls

    def state(self):
        with self.cl:
            plan, pend = self.plan, self._pending
            d = plan.doc
        outs_io = {oid: p.info() for oid, p in self.io.ports.items()}
        latency = {}
        for oid, r in self.report.items():
            latency[oid] = dict(r, flow=out_flow_name(self.hostname, oid))
            latency[oid].update({k: v for k, v in outs_io.get(oid, {}).items()
                                 if k in ("written", "filled", "dropped", "jumps", "errors", "last_error")})
        aligned = [r["latency_ms"] for r in self.report.values() if r["mode"] == "aligned"]
        meters = self.meters
        return {
            "structure": {"applied_version": d["version"],
                          "pending_version": pend[0].doc["version"] if pend else None,
                          "block_samples": plan.B, "sample_rate": plan.fs,
                          "read_margin_samples": self.margin,
                          "strips": len(d["strips"]), "buses": len(d["buses"])},
            "d_ms": max(aligned) if aligned else None,
            "latency": latency,
            "cpu": dict(self.cpu, block_ms=1000.0 * plan.B / FS),
            "blocks": self.blocks, "late_blocks": self.late_blocks, "reanchors": self.reanchors,
            "pacer_pending_samples": self.pacer.pending(), "pacer_chunks": self.pacer.chunks,
            "errors": self.errors, "last_error": self.last_error,
            "meters": meters,
            "missing": {sid: m.get("missing_blocks", 0) for sid, m in meters["strips"].items()},
            "inputs": {f: fi.info() for f, fi in self.io.flows.items()},
            "outputs": outs_io,
            "sigbus": self.io.sigbus,
            "mutes": {k: {"label": v["label"], "kind": v["kind"], "on": v["on"]}
                      for k, v in self.mutable().items()},
            "executor": plan.executor,
            # fonctions vivantes : modules bypassés, départs coupés, écoute (PFL actifs, source), ordre
            # (câblé ?, sorties N-1 qui reçoivent l'ordre) ; None si le document n'en porte pas
            **self._live(plan),
            "kernel": self.kernel,
            "running": self.running,
        }
