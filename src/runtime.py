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
import gc
import json
import os
import sys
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
# Ordonnancement mesuré (banc du fil audio en C, 2026-10-17) : retard au réveil et fin de bloc, en µs depuis
# l'échéance, gardés sur SCHED_RING blocs (60 s à B = 240) ; résumés en percentiles par le fil de ménage, jamais
# par le fil audio (un tri de 12 000 valeurs y coûterait plus que le bloc).
SCHED_RING = 12000
SCHED_SUMMARY_S = 5.0
HISTORY = 16
RETIRE_AFTER_S = 2.0            # un plan sorti du service est démonté après ce délai (requête en vol)
FULL_GC_EVERY_S = 3600.0        # collecte COMPLÈTE au plus une fois par heure (elle bloque le fil audio)
MID_GC_EVERY_S = 30.0           # génération intermédiaire : jusqu'à 9 ms mesurés, donc rare


def _rss_mb():
    """Mémoire résidente du processus (Mo), lue dans /proc : avec le ramasse-miettes automatique coupé,
    c'est le témoin qu'aucun cycle ne s'accumule. None hors Linux."""
    try:
        with open("/proc/self/statm") as f:
            return round(int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE") / 1048576.0, 1)
    except (OSError, ValueError, IndexError):
        return None


def out_flow_name(hostname, oid):
    """Nom de flux d'une sortie : `{hostname}_{id}` (l'UUID du flux en est dérivé : un id stable
    donne un flux stable). Ids composés (« s_x/d_y ») : `/` devient `_`."""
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
        self.listen_hubs = {}                      # /listen.pcm?bus= : sortie d'un bus d'écoute vers le navigateur
        self.voices = {}                           # id du nœud -> {key, clip, pos} : identification vocale
        self.voice_lock = threading.Lock()
        self.hubs_lock = threading.Lock()
        self.talk_jb = mxl_io.TalkJitter()         # /talk.pcm : micro du navigateur (ordre « web »)
        self.margin = lib["console"]["read_margin_samples"]
        # Le fil audio partage UN cœur et le GIL avec le fil des requêtes : 0,5 ms au lieu de 5 ms pour
        # qu'il reprenne la main vite quand une requête calcule (compilation d'un plan, /doc, /state).
        sys.setswitchinterval(0.0005)
        self.r0 = None
        self.history = {}
        self.meters = {"strips": {}, "buses": {}, "outputs": {}}
        self._meters_at = 0
        self.blocks = self.late_blocks = self.reanchors = self.errors = 0
        self.last_error = None
        self.last_error_code = None              # "loop" | "pacer" | "housekeeping" (traduit par l'interface)
        self._err_seen = set()
        self._retired = []                          # [(instant, plan)] sortis du service, à démonter
        self._gc_full_at = self._gc_mid_at = time.monotonic()
        self.gc_stats = {"auto": True, "young": 0, "full": 0, "last_ms": 0.0, "max_ms": 0.0, "retired": 0, "freezes": 0}
        self._frozen = None                         # plan dont les objets ont été gelés (gc.freeze)
        self._win = [0.0, 0, 0.0]                   # somme des temps de calcul, blocs, max
        import numpy as np
        self._sched_n = 0
        self._sched_wake = np.zeros(SCHED_RING)       # µs entre l'échéance et le début du calcul
        self._sched_done = np.zeros(SCHED_RING)       # µs entre l'échéance et la fin du bloc (sorties en file)
        self._sched_at = 0.0
        self.sched = {}
        self.cpu = {"load": 0.0, "load_max": 0.0, "compute_ms": 0.0}
        self.plan = engine.compile_plan(doc, lib, dsp, fast=fast, executor=executor)
        self._installed(self.plan)

    # ------------------------------------------------------------------ plan en service
    def _latest(self):
        return self._pending[0] if self._pending else self.plan

    def _installed(self, plan, report=None):
        """Met `plan` en service. Appelé DANS LE FIL AUDIO à la bascule : `report` (rapport de latence)
        et la copie d'historique sont préparés AVANT, par `apply`, dans le fil de la requête — mesuré le
        2026-10-14 : copie profonde + rapport = 3,5 ms à 29 tranches, 8 à 9 ms à 89, pour un budget de
        5 ms par bloc ; faits ici, chaque modification de structure coûtait des blocs en retard."""
        if report is None:                                   # démarrage : pas encore de fil audio
            self.history[plan.doc["version"]] = copy.deepcopy(plan.doc)
            self._trim_history()
            report = cm.latency_report(plan.doc, self.lib, plan.fs, plan.B, self.margin)
        self.io.sync_outputs({oid: (out_flow_name(self.hostname, oid), b.nch)
                              for oid, b in plan.flows_out.items()})
        self.report = report

    def _trim_history(self):
        for v in sorted(self.history)[:-HISTORY]:
            del self.history[v]

    def version(self):
        return self._latest().doc["version"]

    def doc(self, live=False):
        """Document vivant (réglages à chaud compris) SAUF les états MOMENTANÉS (`pfl`, `talk`) : ils ne
        se persistent pas — un ORDRE ouvert ne doit pas revenir tout seul après un redémarrage. Leur
        état vivant est publié dans /state (`listen`, `talkback`) ; `live=True` les inclut."""
        with self.cl:
            d = self._latest().doc
            return cm.live_mirror(d) if live else cm.without_momentary(d)

    # ------------------------------------------------------------------ identification vocale
    def set_voice(self, nid, key, pcm):
        """Clip d'identification vocale du nœud `nid` (float32 48 kHz mono, crête 1,0), synthétisé par
        l'orchestrateur (service tts). Une seconde de silence est ajoutée : l'annonce respire en boucle.
        pcm vide = retirer. La lecture reprend au début."""
        import numpy as np
        with self.voice_lock:
            if pcm is None or not len(pcm):
                self.voices.pop(nid, None)
                return
            clip = np.concatenate([np.asarray(pcm, np.float32), np.zeros(FS, np.float32)])
            self.voices[nid] = {"key": key, "clip": clip, "pos": 0}

    def voices_state(self):
        with self.voice_lock:
            return {nid: {"key": v["key"], "seconds": round(len(v["clip"]) / FS, 2)} for nid, v in self.voices.items()}

    def _voice_block(self, flow, plan, B):
        """Bloc suivant du clip, au niveau du générateur ; None (= silence) sans clip ou hors du signal « voix »."""
        nid = flow[len(engine.VOICE_PREFIX):]
        g = plan.voice_feeds.get(flow)
        v = self.voices.get(nid)
        if v is None or g is None or g.get("sig") != "voice":
            return None
        import numpy as np
        clip, p = v["clip"], v["pos"]
        n = len(clip)
        if p + B <= n:
            blk = clip[p:p + B]
        else:
            blk = np.concatenate([clip[p:], clip[:B - (n - p)]])
        v["pos"] = (p + B) % n
        return (blk * engine.db_lin(g.get("level_dbfs", -18.0)))[None, :].astype(np.float32)

    def listen_hub(self, lid):
        """Diffuseur /listen.pcm du bus d'écoute `lid` (créé au premier écouteur)."""
        with self.hubs_lock:
            hub = self.listen_hubs.get(lid)
            if hub is None:
                hub = self.listen_hubs[lid] = mxl_io.ListenHub()
            return hub

    # ------------------------------------------------------------------ une itération
    def step(self):
        io = self.io
        io.check_bus_error()
        with self.cl:
            if self._pending:
                pend = self._pending
                self._retired.append((time.monotonic(), self.plan))   # démonté hors du fil audio
                self.plan = pend[0]
                self._pending = None
                self._installed(self.plan, pend[2] if len(pend) > 2 else None)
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
        wake_ns = io.now_ns() - due
        inputs = {}
        for flow in plan.inputs_needed:
            if flow == engine.WEB_FLOW:             # ordre web : tampon de gigue, pas un flux MXL (silence si inactif)
                inputs[flow] = self.talk_jb.pull(B)[None, :]
                continue
            if flow.startswith(engine.VOICE_PREFIX):  # identification vocale : le clip du nœud, en boucle
                blk = self._voice_block(flow, plan, B)
                if blk is not None:
                    inputs[flow] = blk
                continue
            a = io.read(flow, self.r0, B)
            if a is not None:
                inputs[flow] = a
        if plan.talk_web and engine.WEB_FLOW not in plan.inputs_needed:
            self.talk_jb.pull(B)                    # ordre web non câblé : le tampon est quand même vidé (pas d'overflow)
        outs = plan.process_published(inputs)        # flux PUBLIÉS : sorties de 8 et bus exposés
        for lid, hub in list(self.listen_hubs.items()):
            if hub.count():
                blk = plan.listen_block(lid)
                if blk is not None:
                    hub.push(blk)
        self.pacer.push(self.r0 + B + M, outs, mxl_io.chunk_size(B))
        dt = time.perf_counter() - t0
        k = self._sched_n % SCHED_RING
        self._sched_wake[k] = max(0, wake_ns) / 1000.0
        self._sched_done[k] = wake_ns / 1000.0 + dt * 1e6
        self._sched_n += 1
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

    def set_rt_priority(self, prio):
        """Fil audio en ordonnancement TEMPS RÉEL (SCHED_FIFO, priorité `prio`, 0 = normal) — décidé 2026-10-17, à
        MESURER : exige la capacité SYS_NICE (manifeste : resources.cap_add) ; refus → état publié, jamais d'erreur."""
        self.rt = {"requested": int(prio or 0), "ok": False, "error": None}
        self._rt_prio = int(prio or 0)

    def _apply_rt(self):
        p = getattr(self, "_rt_prio", 0)
        if not p:
            return
        try:
            os.sched_setscheduler(0, os.SCHED_FIFO, os.sched_param(p))     # 0 = le fil appelant (Linux)
            self.rt["ok"] = True
        except OSError as e:
            self.rt["error"] = "rt_not_permitted" if e.errno == 1 else "rt_failed"
            self.log("audio_console: real-time scheduling refused (%s)" % e)

    def run_forever(self):
        self._apply_rt()
        self.running = True
        while not self._stop.is_set():
            try:
                self.step()
            except Exception as e:
                self.errors += 1
                self.last_error, self.last_error_code = "%s: %s" % (type(e).__name__, e), "loop"
                key = traceback.format_exc().splitlines()[-1]
                if key not in self._err_seen and len(self._err_seen) < 20:
                    self._err_seen.add(key)
                    self.log("audio_console: loop error\n" + traceback.format_exc())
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
                self.last_error, self.last_error_code = "%s: %s" % (type(e).__name__, e), "pacer"
                self._stop.wait(0.05)

    def stop(self):
        self._stop.set()

    # ------------------------------------------------------------------ entretien (fil à priorité basse)
    def housekeeping(self, now=None):
        """Une passe d'entretien. ★ Le ramasse-miettes cyclique AUTOMATIQUE est coupé par `run_janitor` :
        il se déclenche dans n'importe quel fil, fil audio compris, et une collecte complète a bloqué
        130 ms (mesuré 2026-10-14, 89 tranches : un plan remplacé laissait 32 000 objets en cycles).
        Ici, hors du fil audio : (1) les plans sortis du service depuis RETIRE_AFTER_S sont démontés
        (`Plan.retire` casse leurs cycles : le comptage de références les libère) ; (2) une collecte des
        génération la plus jeune chaque passe (courte), l'intermédiaire toutes les MID_GC_EVERY_S ; (3) une
        collecte complète au plus toutes les FULL_GC_EVERY_S."""
        now = time.monotonic() if now is None else now
        if now - self._sched_at >= SCHED_SUMMARY_S:
            self._sched_at = now
            self.sched = self.sched_summary()
        with self.cl:
            due = [p for t, p in self._retired if now - t >= RETIRE_AFTER_S]
            self._retired = [(t, p) for t, p in self._retired if now - t < RETIRE_AFTER_S]
        for p in due:
            p.retire()
        self.gc_stats["retired"] += len(due)
        # Un plan NEUF en service : ses ≈ 30 000 objets seraient parcourus à chaque collecte (29,6 ms
        # mesurés pour une génération intermédiaire juste après une modification). On les GÈLE : plus
        # jamais rescannés, et toujours libérés par le comptage de références quand le plan est
        # démonté (`retire` a cassé ses cycles). gc.freeze ne parcourt rien : quasi gratuit.
        # Résidu ACCEPTÉ : ≈ 80 objets en cycles par modification restent gelés (≈ 10 Ko ; 5 Mo pour
        # 500 modifications). Les récupérer demanderait une collecte complète dégelée (≈ 40 ms, des
        # blocs en retard) ; /state.gc.rss_mb permet de le surveiller.
        with self.cl:
            live = self.plan
        if live is not self._frozen:
            gc.freeze()
            self._frozen = live
            self.gc_stats["freezes"] += 1
        full = now - self._gc_full_at >= FULL_GC_EVERY_S
        mid = full or now - self._gc_mid_at >= MID_GC_EVERY_S
        gen = 2 if full else 1 if mid else 0
        t0 = time.perf_counter()
        gc.collect(gen)
        ms = (time.perf_counter() - t0) * 1000.0
        if full:
            self._gc_full_at = now
            self.gc_stats["full"] += 1
        if mid:
            self._gc_mid_at = now
        self.gc_stats["young"] += 1 if not full else 0
        self.gc_stats["last_ms"] = round(ms, 2)
        self.gc_stats["max_ms"] = round(max(self.gc_stats["max_ms"], ms), 2)
        return len(due)

    def sched_summary(self):
        """Percentiles de l'ordonnancement sur les SCHED_RING derniers blocs (µs depuis l'échéance) : `wake` =
        retard au début du calcul, `done` = fin du bloc. Le compteur late_blocks ne voit que les retards au-delà
        d'un demi-bloc ; ceci montre la queue de distribution qui y mène."""
        import numpy as np
        n = min(self._sched_n, SCHED_RING)
        if not n:
            return {}
        out = {"blocks": int(n)}
        for name, arr in (("wake_us", self._sched_wake), ("done_us", self._sched_done)):
            a = np.sort(arr[:n].copy())
            out[name] = {"p50": round(float(a[n // 2]), 1), "p99": round(float(a[min(n - 1, n * 99 // 100)]), 1),
                         "p999": round(float(a[min(n - 1, n * 999 // 1000)]), 1), "max": round(float(a[-1]), 1)}
        return out

    def run_janitor(self, every_s=1.0):
        """Fil d'entretien : priorité basse, ramasse-miettes automatique coupé (objets du démarrage
        gelés : jamais rescannés), puis `housekeeping` chaque seconde."""
        try:
            os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
        except (OSError, AttributeError):
            pass
        gc.collect()
        gc.freeze()
        gc.disable()
        self.gc_stats["auto"] = False
        while not self._stop.wait(every_s):
            try:
                self.housekeeping()
            except Exception as e:
                self.errors += 1
                self.last_error, self.last_error_code = "%s: %s" % (type(e).__name__, e), "housekeeping"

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
        for oid, o in old.items():          # par GROUPE DE CALAGE présent avant et après (cf. latency_plan)
            n = new.get(oid)
            if not n:
                continue
            og, ng = o.get("groups") or {}, n.get("groups") or {}
            common = [G for G in og if G in ng]
            moved = [G for G in common if og[G]["latency_samples"] != ng[G]["latency_samples"]]
            for G in moved:
                out.append({"output": oid, "group": G, "before_ms": round(og[G]["latency_ms"], 3),
                            "after_ms": round(ng[G]["latency_ms"], 3)})
            if not moved and n["latency_samples"] != o["latency_samples"]:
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
            plan = engine.compile_plan(d, self.lib, self.dsp, fast=self.fast, executor=self.executor,
                                       hosts=False)        # validation : aucun hôte de plugin lancé
        except engine.PlanError as e:
            return {"ok": False, "errors": e.errors}
        try:
            jumps, rep = self._jumps(plan.doc, plan.B)
            return {"ok": True, "doc": cm.without_momentary(plan.doc), "latency": rep, "latency_jump": jumps}
        finally:
            # ★ Plan de validation, jamais mis en service : démonté tout de suite. Ramasse-miettes
            # automatique coupé (run_janitor), il serait resté en mémoire avec ses tampons — mesuré le
            # 2026-10-15 : +3 Mo par modification à 89 tranches (l'orchestrateur valide avant chaque apply).
            plan.retire()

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
            jumps, report = self._jumps(plan.doc, plan.B)
            if jumps and not accept_latency_jump:
                plan.retire()                                # refusé : jamais en service (cf. validate)
                return {"ok": False, "error": "latency_jump", "latency_jump": jumps,
                        "applied_version": cur}
            self._swapped.clear()
            snap = copy.deepcopy(plan.doc)                   # hors du fil audio (cf. _installed)
            with self.cl:
                self.history[plan.doc["version"]] = snap
                self._trim_history()
                self._pending = (plan, plan.doc, report)
            applied = True
            if wait_s and self.running:
                applied = self._swapped.wait(wait_s)
            return {"ok": True, "version": plan.doc["version"], "swapped": applied,
                    "latency_jump": jumps, "reused": sorted(plan.reused)}

    # ------------------------------------------------------------------ état publié
    def _live(self, plan):
        """`plan.live_state()` complété de ce que le moteur ignore : flux d'écoute servis, tampon de gigue web."""
        ls = plan.live_state()
        empty = mxl_io.ListenHub().stats()
        for lid, l in (ls.get("listens") or {}).items():
            hub = self.listen_hubs.get(lid)
            l["stream"] = hub.stats() if hub is not None else empty   # même objet que ls["listen"] pour le premier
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
            "sched": self.sched,
            "gc": dict(self.gc_stats, retired_pending=len(self._retired), rss_mb=_rss_mb()),
            "pacer_pending_samples": self.pacer.pending(), "pacer_chunks": self.pacer.chunks,
            "errors": self.errors, "last_error": self.last_error, "last_error_code": self.last_error_code,
            "voices": self.voices_state(),
            "meters": meters,
            "missing": {sid: m.get("missing_blocks", 0) for sid, m in meters["strips"].items()},
            "inputs": {f: fi.info() for f, fi in self.io.flows.items()},
            "outputs": outs_io,
            "sigbus": self.io.sigbus,
            "mutes": {k: {"label": v["label"], "kind": v["kind"], "on": v["on"]}
                      for k, v in self.mutable().items()},
            "executor": plan.executor,
            "plugins": plan.plugins(),                  # inserts plugins tiers (état, latences, blocs secs)
            # fonctions vivantes : modules bypassés, départs coupés, écoute (PFL actifs, source), ordre
            # (câblé ?, sorties N-1 qui reçoivent l'ordre) ; None si le document n'en porte pas
            **self._live(plan),
            "kernel": self.kernel,
            "running": self.running,
            "rt": getattr(self, "rt", {"requested": 0, "ok": False, "error": None}),
        }
