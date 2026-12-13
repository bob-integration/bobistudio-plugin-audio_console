# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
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

FIL AUDIO (réglage caché `audio_thread`, 0.4.55 ; DÉFAUT "c" depuis — plugin.json) : "python" = la boucle par blocs
ci-dessous (`run_forever` + `run_pacer`) ; "c" = le fil POSIX du noyau (tools/audio_rt.c, contrôle dans audio_rt.py)
fait le bloc ET la libération des sorties sans jamais prendre le GIL, et `run_forever` devient le fil de CONTRÔLE
(accusés de bascule, ouverture des flux, clips). Refus du C (noyau sans audio_rt, ABI de libmxl, garde SIGBUS
déplacée…) : la console repasse en "python" en le DISANT (journal + /state.audio_thread), jamais en silence.
`select_audio_thread(sync=True)` (tests) : aucun fil, `step()` exécute UN tour du fil C (audio_rt_step_once).
"""
import base64
import copy
import gc
import json
import os
import re
import sys
import threading
import time
import traceback

try:
    from . import audio_rt
    from . import console_model as cm
    from . import engine
    from . import events as evm
    from . import mxl_io
    from . import scenes as scn
    from . import tools as tls
except ImportError:                                  # modules de tête (tests)
    import audio_rt
    import console_model as cm
    import engine
    import events as evm
    import mxl_io
    import scenes as scn
    import tools as tls

FS = mxl_io.FS
REANCHOR_S = 0.5                # retard au-delà duquel on saute au présent plutôt que rattraper
METERS_EVERY_S = 0.1
# Ordonnancement mesuré (banc du fil audio en C, 2026-10-17) : retard au réveil et fin de bloc, en µs depuis
# l'échéance, gardés sur SCHED_RING blocs (60 s à B = 240) ; résumés en percentiles par le fil de ménage, jamais
# par le fil audio (un tri de 12 000 valeurs y coûterait plus que le bloc).
SCHED_RING = 12000
# Historique de niveau (2026-10-17) : gardé DANS la console (survit au rechargement de la page) — 60 s en détail (une
# valeur par relève, 10 par seconde) et 10 min résumées (crête max de chaque seconde), par tranche et par bus.
HIST_FINE_N = 600
HIST_COARSE_N = 600


CLIP_KEEP_S = 86400        # journal des saturations : 24 h glissantes (décision de l'exploitant, 2026-10-17)
CLIP_GAP_MS = 1000         # une saturation reprise moins d'une seconde après la précédente = le MÊME événement
CLIP_MAX = 20000           # garde-fou mémoire / disque
VOICE_DIR = "/var/lib/bobi/voices"       # clips d'identification vocale (2026-10-17) : retrouvés au redémarrage
CLIP_FILE = "/var/lib/bobi/clips.json"   # volume d'état du conteneur (manifeste : state_volume) ; absent = mémoire seule



ARRIVAL_GUARD = 96                  # marge ajoutée au délai conseillé : 2 ms au-delà du pire relevé (2026-10-28)
# GROUPES « AU FIL DE L'EAU » (2026-11-07) : mêmes constantes que tools/audio_rt.h AR_FOLLOW_*
FOLLOW_GUARD, FOLLOW_STEP, FOLLOW_WIN_S, FOLLOW_QUIET = 96, 48, 2.0, 1e-3


class Follow:
    """Délai AUTOMATIQUE des flux « au fil de l'eau », boucle Python — la règle de tools/audio_rt.c (follow_before /
    follow_after), à l'identique : avant la lecture, le délai MONTE d'un coup si le bloc n'est pas encore écrit (tête +
    garde) ; une fenêtre de FOLLOW_WIN_S où l'avance reste au-delà de deux gardes le fait REDESCENDRE, sur un bloc
    silencieux seulement. État par flux : [délai, avance mini de la fenêtre, blocs de la fenêtre, sauts]."""
    BIG = 2 ** 62

    def __init__(self):
        self.st = {}

    def before(self, flow, head, r0, B):
        w = self.st.setdefault(flow, [0, self.BIG, 0, 0])
        if head is None:
            return w[0]
        slack = head - (r0 - w[0] + B)
        if slack < 0:
            nd = min(cm.READ_DELAY_MAX, -(-(w[0] - slack + FOLLOW_GUARD) // FOLLOW_STEP) * FOLLOW_STEP)
            if nd != w[0]:
                w[0], w[3] = nd, w[3] + 1
            w[1], w[2] = self.BIG, 0
            return nd
        w[1] = min(w[1], slack)
        w[2] += 1
        return w[0]

    def after(self, flow, a, B, fs):
        w = self.st.get(flow)
        if w is None or w[2] < max(1, int(FOLLOW_WIN_S * fs) // B):
            return
        extra = w[1] - FOLLOW_GUARD
        if w[1] == self.BIG or extra < FOLLOW_GUARD:
            w[1], w[2] = self.BIG, 0
            return
        if a is None or float(abs(a).max()) >= FOLLOW_QUIET:
            return
        nd = max(0, w[0] - extra // FOLLOW_STEP * FOLLOW_STEP)
        if nd != w[0]:
            w[0], w[3] = nd, w[3] + 1
        w[1], w[2] = self.BIG, 0

    def keep(self, flows):
        for f in list(self.st):
            if f not in flows:
                del self.st[f]

    def info(self):
        return {f: {"delay": w[0], "moves": w[3]} for f, w in self.st.items()}


def arrival_verdict(plan, inputs):
    """AVANCE des sources comparée à l'INTENTION (2026-10-28) : chaque flux lu est attendu au point de lecture de son
    groupe de calage (marge M + délai du groupe). Ajoute à inputs[flux] `arrival` = {state, read_point_ms, lag_ms,
    delay_ms, suggested_delay_ms, beyond_max, groups} :
      state « late »    : sur la fenêtre (mxl_io.ARRIVAL_WINDOW_S), la source a livré APRÈS le point de lecture — les
                          lectures tombent à sec ;
            « ok »      : toujours en avance sur le point de lecture ;
            « unknown » : aucune mesure (flux absent, ou libmxl sans GetRuntimeInfo).
    `suggested_delay_ms` = le délai de groupe qui couvre le pire relevé + ARRIVAL_GUARD, en ms entières — plus grand
    que l'actuel pour une source en retard, plus petit quand la source s'est mise à livrer plus tôt (jamais appliqué
    seul : l'opérateur décide, décision du 28/10).
    `lag_ms` = retard de la source sur l'instant qu'elle porte (le pire de la fenêtre). `beyond_max` : il faudrait plus
    que le délai maximal d'un groupe (cm.READ_DELAY_MAX) — dit, jamais plafonné en silence."""
    M, fs = int(plan.margin), int(plan.fs)
    ms = lambda n: round(n * 1000.0 / fs, 1)
    groups = {}
    labels = {g.get("id"): g.get("label") or "" for g in plan.doc.get("align_groups") or [] if isinstance(g, dict)}
    for st in plan.doc.get("strips") or []:
        ins = [st.get("input"), st.get("input_b")]
        for i in ins:
            if isinstance(i, dict) and i.get("kind", "flow") == "flow" and i.get("flow"):
                groups.setdefault(i["flow"], set()).add(cm.align_key(st, plan.doc))
    for f, v in inputs.items():
        fol = v.get("follow")                          # au fil de l'eau : le délai est celui que tient le fil audio
        d = int(fol["delay_samples"]) if fol else int(plan.flow_delay.get(f, 0))
        slack = v.get("slack")
        gids = sorted(groups.get(f, ()))
        a = {"delay_ms": ms(d), "read_point_ms": ms(M + d), "groups": gids,
             "group_labels": [labels.get(g) or g for g in gids]}
        if slack is None:
            a.update(state="unknown", lag_ms=None, suggested_delay_ms=None, beyond_max=False)
        else:
            need = max(0, d - int(slack) + ARRIVAL_GUARD)      # en retard : ce qui manque ; en avance : ce qui suffirait
            need = -(-need // 48) * 48                  # whole millisecond above  # per-ms, not the bus grain
            a.update(state="late" if slack < 0 else "ok", lag_ms=ms(M + d - int(slack)),
                     suggested_delay_ms=ms(min(need, cm.READ_DELAY_MAX)), beyond_max=need > cm.READ_DELAY_MAX)
            if fol:                                    # rattrapée seule : « en retard » seulement au-delà du délai maximal
                a.update(follow=True, suggested_delay_ms=None,
                         state="late" if slack < 0 and d >= cm.READ_DELAY_MAX else "ok")
        v["arrival"] = a
    return inputs

class ClipLog:
    """Journal des saturations (crête ≥ 0 dBFS) par tranche et par bus : début et fin à la milliseconde (horloge
    murale), crête maximale, nombre de relèves. 24 h glissantes, écrit sur le volume d'état s'il existe (survit à un
    redéploiement) — sinon en mémoire seulement."""

    def __init__(self, path=CLIP_FILE):
        self.lock = threading.Lock()
        self.path, self.ev, self.open, self.rev, self._saved_at, self._dirty = path, [], {}, 0, 0.0, False
        try:
            with open(path) as f:
                raw = json.load(f)
            cut = time.time() * 1000.0 - CLIP_KEEP_S * 1000.0
            self.ev = [e for e in raw.get("events", []) if isinstance(e, dict) and e.get("end", 0) >= cut][-CLIP_MAX:]
            self.rev = int(raw.get("rev", 0)) + 1
        except (OSError, ValueError, TypeError):
            pass

    def feed(self, meters, now_ms, labels):
        changed = False
        with self.lock:
            for key in ("strips", "buses"):
                for mid, g in (meters.get(key) or {}).items():
                    vals = [x for x in (g.get("peak_db_ch") or [g.get("peak_db")]) if isinstance(x, (int, float))]
                    pk = max(vals) if vals else -120.0
                    if pk < 0.0:
                        continue
                    e = self.open.get(mid)
                    if e is not None and now_ms - e["end"] <= CLIP_GAP_MS:
                        e["end"], e["max"], e["n"] = int(now_ms), round(max(e["max"], pk), 2), e["n"] + 1
                    else:
                        e = {"id": mid, "label": labels.get(mid, mid), "start": int(now_ms), "end": int(now_ms), "max": round(pk, 2), "n": 1}
                        self.ev.append(e)
                        self.open[mid] = e
                    changed = True
            if changed:
                cut = now_ms - CLIP_KEEP_S * 1000.0
                if self.ev and self.ev[0]["end"] < cut:
                    self.ev = [e for e in self.ev if e["end"] >= cut]
                self.ev = self.ev[-CLIP_MAX:]
                self.rev += 1
                self._dirty = True
            if self._dirty and time.monotonic() - self._saved_at > 2.0:
                self._save()

    def _save(self):
        self._saved_at, self._dirty = time.monotonic(), False
        if not os.path.isdir(os.path.dirname(self.path)):
            return
        try:
            tmp = self.path + ".part"
            with open(tmp, "w") as f:
                json.dump({"rev": self.rev, "events": self.ev}, f)
            os.replace(tmp, self.path)
        except OSError:
            pass

    def get(self, since_ms=0):
        with self.lock:
            return self.rev, [dict(e) for e in self.ev if e["end"] >= since_ms]


class LevelHistory:
    """Crête et RMS (max des canaux, dBFS) par élément. `fine` : une entrée par relève ; `coarse` : une par seconde
    (max de la seconde). Les anneaux sont alignés sur leur FIN (la dernière valeur = l'instant `t_*`)."""

    def __init__(self):
        import collections
        self._dq = collections.deque
        self.lock = threading.Lock()
        self.fine, self.coarse, self.acc = {}, {}, {}
        self.t_fine = self.t_coarse = 0
        self.sec = None

    def add(self, meters, now_ms):
        def mx(v, alt):
            vals = [x for x in (v or [alt]) if isinstance(x, (int, float))]
            return max(vals) if vals else -120.0
        with self.lock:
            for key in ("strips", "buses"):
                for mid, g in (meters.get(key) or {}).items():
                    pk, rm = mx(g.get("peak_db_ch"), g.get("peak_db")), mx(g.get("rms_db_ch"), g.get("rms_db"))
                    f = self.fine.get(mid)
                    if f is None:
                        f = self.fine[mid] = self._dq(maxlen=HIST_FINE_N)
                    f.append((pk, rm))
                    a = self.acc.setdefault(mid, [-120.0, -120.0])
                    a[0], a[1] = max(a[0], pk), max(a[1], rm)
            sec = int(now_ms // 1000)
            if self.sec is None:
                self.sec = sec
            if sec != self.sec:
                for mid, a in self.acc.items():
                    c = self.coarse.get(mid)
                    if c is None:
                        c = self.coarse[mid] = self._dq(maxlen=HIST_COARSE_N)
                    c.append((a[0], a[1]))
                self.acc, self.sec, self.t_coarse = {}, sec, int(now_ms)
            self.t_fine = int(now_ms)

    def get(self, ids, coarse, span_n):
        with self.lock:
            src = self.coarse if coarse else self.fine
            out = {}
            for mid, ring in src.items():
                if ids is not None and mid not in ids:
                    continue
                vals = list(ring)[-span_n:] if span_n else list(ring)
                out[mid] = vals
            return (self.t_coarse if coarse else self.t_fine), out
SCHED_SUMMARY_S = 5.0
HISTORY = 16
RETIRE_AFTER_S = 2.0            # un plan sorti du service est démonté après ce délai (requête en vol)
C_KEEP_EVERY_S = 0.002          # fil de contrôle du fil audio C : accusés de bascule, flux, clips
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


SceneError = scn.SceneError


out_flow_name = cm.out_flow_name          # nom de flux d'une sortie (le modèle en a besoin : boucles externes)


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
    def __init__(self, io, dsp, lib, doc, hostname, kernel=None, fast=None, log=print, executor="c",
                 audio_thread="python", voice_dir=VOICE_DIR, event_file=None):
        self.io, self.dsp, self.lib, self.hostname = io, dsp, lib, hostname
        # fil audio : "python" (boucle ci-dessous) ou "c" (tools/audio_rt.c) ; choisi par select_audio_thread()
        self.athread = {"requested": "c" if audio_thread == "c" else "python", "active": "python",
                        "error_code": None, "error": None, "fallback": False, "plan_gen": None, "swaps": 0,
                        "pacer_dropped": 0}
        self._athread_selected = False
        self._crt = None                            # audio_rt.CRuntime quand le fil C est actif
        self._c_sync = False
        self._c_desc = None                         # Desc du plan EN SERVICE (accusé par le C)
        self._c_wait = None                         # Desc publié, pas encore accusé
        self._c_retired = set()                     # générations déjà rangées dans _retired
        self.retire_hook = None                     # tests : appelé avec le plan juste avant son démontage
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
        self.voice_dir = voice_dir
        self._voices_load()
        self.hubs_lock = threading.Lock()
        self.talk_jb = mxl_io.TalkJitter()         # /talk.pcm : micro du navigateur (ordre « web »)
        self.follow = Follow()                      # délais « au fil de l'eau » de la boucle Python (le fil C a les siens)
        self._follow_plan = None
        self.margin = lib["console"]["read_margin_samples"]
        # Le fil audio partage UN cœur et le GIL avec le fil des requêtes : 0,5 ms au lieu de 5 ms pour
        # qu'il reprenne la main vite quand une requête calcule (compilation d'un plan, /doc, /state).
        sys.setswitchinterval(0.0005)
        self.r0 = None
        self.history = {}
        self.meters = {"strips": {}, "buses": {}, "outputs": {}}
        self._meter_seq = 0                         # numéro de la relève des vu-mètres (boucle Python) — GET /meters
        self.meters_every_ms = int(round(METERS_EVERY_S * 1000))
        self.level_history = LevelHistory()            # (self.history = versions du document : autre chose)
        self.rev = 0                                  # compteur d'écritures (toute écriture acceptée, structure comprise)
        self._afv_hold = {}                           # chemin `….afv.hold` -> échéance du bail (cf. cm.AFV_HOLD_S)
        self.clips = ClipLog()                        # journal des saturations, 24 h
        # internal events for the orchestrator's operations journal (GET /events, 2026-10-17): read by run_events
        self.events = evm.EventLog(event_file or evm.EVENT_FILE)
        self.event_watch = evm.EventWatch(self.events, self.clips)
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
        # SCÈNES (2026-10-17) : fondu en cours (un seul ; un nouveau rappel l'interrompt) et coût mesuré de ses pas
        self._scene_fade = None
        self._fade_token = None
        self.scene_cost = {"fades": 0, "steps": 0, "step_ms_avg": 0.0, "step_ms_max": 0.0, "params_max": 0,
                           "taken_over": 0}
        self.plan = engine.compile_plan(doc, lib, dsp, fast=fast, executor=executor)
        self._installed(self.plan)
        # Document de démarrage (persisté par l'orchestrateur, console éteinte) : une boucle externe n'empêche pas
        # la console de démarrer (tout couper pour un câble serait pire) mais elle est DITE.
        for err in cm.external_loops(self.plan.doc, cm.own_flows(self.plan.doc, hostname)):
            self.log("WARNING external loop at start: %s (%s)" % (" -> ".join(err["cycle"]), err["path"]))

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
            report = cm.latency_report(plan.doc, self.lib, plan.fs, plan.B, plan.margin)
        if self._crt is None:                                # fil C : ses sorties sont tenues par audio_rt.CRuntime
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
            if live:
                # vue de l'INTERFACE (relue toutes les 1,5 s) : sans le contenu des scènes, qui peut peser des
                # centaines de Ko (GET /scenes en donne la liste) ; protections et scène courante restent
                return cm.live_mirror({k: v for k, v in d.items() if k != "scenes"})
            out = cm.without_momentary(d)
            fade = self._scene_fade
        if fade is not None and fade.get("targets"):
            # fondu EN COURS : le document à persister porte les CIBLES (ce vers quoi la console va) — le relevé par
            # lot de l'orchestrateur tombe au milieu d'un fondu long, et rien ne le relirait après
            for path, v in fade["targets"]:
                scn.doc_set(out, path, v)
            for oid, lab in fade.get("labels") or []:
                n = scn.node_index(out)[0].get(oid)
                if n:
                    n[1].update(lab)
        return out

    # ------------------------------------------------------------------ identification vocale
    def set_voice(self, nid, key, pcm):
        """Clip d'identification vocale du nœud `nid` (float32 48 kHz mono, crête 1,0), synthétisé par
        l'orchestrateur (service tts). Une seconde de silence est ajoutée : l'annonce respire en boucle.
        pcm vide = retirer. La lecture reprend au début."""
        import numpy as np
        with self.voice_lock:
            if pcm is None or not len(pcm):
                self.voices.pop(nid, None)
                if self._crt is not None:
                    self._crt.set_voice(nid, key, None)
                self._voice_save(nid, key, None)
                return
            clip = np.concatenate([np.asarray(pcm, np.float32), np.zeros(FS, np.float32)])
            self.voices[nid] = {"key": key, "clip": clip, "pos": 0}
            if self._crt is not None:                        # fil C : le clip est déposé au C (rt_voice, accusé)
                self._crt.set_voice(nid, key, clip)
        self._voice_save(nid, key, pcm)

    # Les clips vivaient en mémoire seulement : une console redémarrée (redéploiement, relance par la surveillance)
    # gardait le signal « voix » mais n'avait plus rien à jouer — la tranche devenait muette tant qu'aucune page ne
    # renvoyait le clip. Ils sont désormais écrits sur le volume d'état (state_volume) et relus au démarrage.
    # Sans volume (dossier non inscriptible) : mémoire seule, comme avant.
    def _voice_paths(self, nid):
        safe = "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in str(nid))
        return os.path.join(self.voice_dir, safe + ".f32"), os.path.join(self.voice_dir, safe + ".json")

    def _voice_save(self, nid, key, pcm):
        # le dossier PARENT est le volume d'état : sans lui (hors conteneur, tests), on ne crée rien
        if not self.voice_dir or not os.path.isdir(os.path.dirname(os.path.abspath(self.voice_dir))):
            return
        fpcm, fmeta = self._voice_paths(nid)
        try:
            if pcm is None or not len(pcm):
                for f in (fpcm, fmeta):
                    if os.path.exists(f):
                        os.remove(f)
                return
            import numpy as np
            os.makedirs(self.voice_dir, exist_ok=True)
            for f, data in ((fpcm, np.asarray(pcm, "<f4").tobytes()),
                            (fmeta, json.dumps({"node": nid, "key": key}).encode())):
                tmp = f + ".part"
                with open(tmp, "wb") as fh:
                    fh.write(data)
                os.replace(tmp, f)
        except OSError as e:
            self.log("audio_console: voice clip for %s not saved (%s)" % (nid, e))

    def _voices_load(self):
        if not self.voice_dir or not os.path.isdir(self.voice_dir):
            return
        import numpy as np
        n = 0
        for name in sorted(os.listdir(self.voice_dir)):
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(self.voice_dir, name)) as fh:
                    meta = json.load(fh)
                with open(os.path.join(self.voice_dir, name[:-5] + ".f32"), "rb") as fh:
                    raw = fh.read()
                if not raw or len(raw) % 4:
                    continue
                pcm = np.frombuffer(raw, "<f4")
                self.voices[str(meta["node"])] = {"key": meta.get("key", ""), "pos": 0,
                                                  "clip": np.concatenate([pcm.astype(np.float32), np.zeros(FS, np.float32)])}
                n += 1
            except (OSError, ValueError, KeyError) as e:
                self.log("audio_console: voice clip %s unreadable (%s)" % (name, e))
        if n:
            self.log("audio_console: %d voice clip(s) restored from %s" % (n, self.voice_dir))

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
                hub = self.listen_hubs[lid] = (self._crt.listen_hub(lid) if self._crt is not None
                                               else mxl_io.ListenHub())
            return hub

    # ------------------------------------------------------------------ fil audio C
    def select_audio_thread(self, sync=False):
        """Met en place le fil audio demandé (une fois). À appeler APRÈS faulthandler / signal.signal(SIGBUS) : la
        garde SIGBUS du fil C doit être installée en dernier (sinon elle est « déplacée » et le C refuse). "c" refusé :
        repli "python" DIT (journal anglais + /state.audio_thread.error_code), jamais en silence. Rend le mode actif."""
        if self._athread_selected:
            return self.athread["active"]
        self._athread_selected = True
        if self.athread["requested"] != "c":
            return "python"
        crt = None
        try:
            crt = audio_rt.CRuntime(self.dsp.lib, self.io, self.hostname, self.margin, METERS_EVERY_S, sync=sync,
                                    log=self.log)
            with self.cl:
                plan, pend = self.plan, self._pending
            d = crt.make_desc(plan)
            crt.publish(d)
            if not sync:
                before = engine.plugin_host.task_ids()
                crt.start(getattr(self, "_rt_prio", 0))
                engine.plugin_host.pin_audio_thread(before)   # alone on its CPU when the cpuset has one for it
        except audio_rt.Refused as e:
            if crt is not None:
                crt.stop()
            self.athread.update(active="python", error_code=e.code, error=str(e), fallback=True)
            self.log("audio_console: C audio thread refused (%s); falling back to the Python audio loop" % e)
            return "python"
        with self.cl:
            self._crt, self._c_sync, self._c_wait = crt, sync, d
            self.talk_jb = crt.talk
        with self.hubs_lock:
            self.listen_hubs = {}
        with self.voice_lock:
            for nid, v in self.voices.items():
                crt.set_voice(nid, v["key"], v["clip"])
        if pend:
            self._c_publish(pend[0])
        self.athread.update(active="c", error_code=None, error=None, fallback=False)
        self.log("audio_console: C audio thread active%s" % (" (synchronous test mode)" if sync else ""))
        return "c"

    def _c_publish(self, plan):
        """Publie `plan` au fil C (appelé par apply, sous apply_lock). Un plan en attente jamais pris est rendu par
        le C : il est démonté comme un plan sorti du service (après l'accusé du suivant)."""
        crt = self._crt
        d = crt.make_desc(plan)
        with self.cl:
            self._c_wait = d
        crt.publish(d)          # un plan en attente jamais pris (rendu ici) part avec les autres à l'accusé suivant

    def _c_keep(self):
        """Contrôle du fil C (fil de contrôle, ou autour de chaque tour en mode synchrone) : flux, clips, et fin de
        bascule — le plan publié n'est « en service » côté Python qu'une fois ACCUSÉ par le C ; l'ancien part alors
        dans `_retired`, démonté plus tard (housekeeping : délai ET can_free)."""
        crt = self._crt
        with crt.io_lock:
            crt.keep_io()
        crt.voice_sync()
        ack = crt.acked()
        with self.cl:
            d = crt.descs.get(ack)
            if d is not None and d is not self._c_desc:
                self._c_desc = d
                # tout plan publié AVANT celui-ci (en service jusque-là, ou jamais pris) sort : démonté plus tard
                for g, x in sorted(crt.descs.items()):
                    if g < ack and g not in self._c_retired:
                        self._c_retired.add(g)
                        self._retired.append((time.monotonic(), x.plan, x))
                if self._c_wait is not None and self._c_wait.gen <= ack:
                    self._c_wait = None
                if self._pending and self._pending[0] is d.plan:
                    pend = self._pending
                    self.plan = d.plan
                    self._pending = None
                    self._installed(self.plan, pend[2] if len(pend) > 2 else None)
                    self._swapped.set()
        st = crt.stats
        self.r0 = int(st.r0) if st.r0 >= 0 else None
        self.blocks, self.late_blocks, self.reanchors = int(st.blocks), int(st.late_blocks), int(st.reanchors)
        self.athread.update(plan_gen=int(st.ack_gen), swaps=int(st.swaps), pacer_dropped=int(st.pacer_dropped))

    def _run_c(self):
        """Fil de CONTRÔLE du fil audio C : il ne calcule rien, il tient les accusés, les flux et les clips."""
        self.running = True
        try:
            while not self._stop.wait(C_KEEP_EVERY_S):
                try:
                    self._c_keep()
                except Exception as e:
                    self.errors += 1
                    self.last_error, self.last_error_code = "%s: %s" % (type(e).__name__, e), "housekeeping"
                    key = traceback.format_exc().splitlines()[-1]
                    if key not in self._err_seen and len(self._err_seen) < 20:
                        self._err_seen.add(key)
                        self.log("audio_console: C audio thread control error\n" + traceback.format_exc())
                    self._stop.wait(0.2)
        finally:
            self._crt.stop()
            self.running = False

    def meter_seq(self):
        """Numéro de la dernière relève publiée : la publication du fil C, ou le compte de la boucle Python."""
        if self._crt is not None and getattr(self, "_c_desc", None) is not None:
            return int(getattr(self._c_desc, "pub_seen", 0) or 0)
        return self._meter_seq

    def meters_now(self):
        """Vu-mètres publiés (dernière relève) : ceux de la boucle Python, ou l'instantané du fil C mis en forme."""
        if self._crt is not None:
            m = self._crt.meters(self._c_desc)
            if m is not None:
                self.meters = m
        return self.meters

    # ------------------------------------------------------------------ une itération
    def step(self):
        if self._crt is not None:                    # fil C, mode SYNCHRONE (tests) : un tour d'audio_rt_step_once
            if not self._c_sync:
                raise RuntimeError("step(): the C audio thread is running (synchronous test mode only)")
            self._c_keep()
            rc = self._crt.step_once(self.io.now_ns())
            self._c_keep()
            if rc:
                raise RuntimeError("audio_rt_step_once -> %d" % rc)
            return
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
        B, M = plan.B, plan.margin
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
            if self._follow_plan is not plan:       # plan neuf : on oublie les flux qui ne sont plus au fil de l'eau
                self._follow_plan = plan
                self.follow.keep(plan.follow_flows)
            if flow in plan.follow_flows:           # au fil de l'eau : derrière SA tête d'écriture, délai automatique
                d = self.follow.before(flow, io.head(flow), self.r0, B)
                a = io.read(flow, self.r0 - d, B)
                self.follow.after(flow, a, B, plan.fs)
            else:
                a = io.read(flow, self.r0 - plan.flow_delay.get(flow, 0), B)    # délai de lecture de son groupe de calage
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
        self.pacer.push(self.r0 + B + M, outs, mxl_io.write_size(self.io, B))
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
            self._meter_seq += 1

    def set_rt_priority(self, prio):
        """Fil audio en ordonnancement TEMPS RÉEL (SCHED_FIFO, priorité `prio`, 0 = normal) — décidé 2026-10-17, à
        MESURER : exige la capacité SYS_NICE (manifeste : resources.cap_add) ; refus → état publié, jamais d'erreur."""
        self.rt = {"requested": int(prio or 0), "ok": False, "error": None}
        self._rt_prio = int(prio or 0)
        # hôtes de plugins tiers : priorité juste en dessous (plancher 1), lue à chaque lancement d'hôte
        engine.plugin_host.set_console_rt_priority(self._rt_prio)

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
        self.dsp.r128_async = True                  # un fil exécute les blocs : commandes R128 par boîte aux lettres
        if self.select_audio_thread() == "c":
            self._run_c()
            return
        self._apply_rt()
        engine.plugin_host.pin_audio_thread()               # this thread IS the audio thread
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
            if self._crt is not None:                # fil C : le pacer est dans le fil audio lui-même
                self._stop.wait(0.05)
                continue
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
        self._afv_hold_expire(now)
        if now - self._sched_at >= SCHED_SUMMARY_S:
            self._sched_at = now
            self.sched = self.sched_summary()
        crt = self._crt
        with self.cl:
            # fil C : un plan n'est démonté qu'après l'accusé d'un plus récent ET quand le pacer n'en retient plus rien
            ripe = lambda e: now - e[0] >= RETIRE_AFTER_S and (len(e) < 3 or crt.can_free(e[2].gen))
            due = [e for e in self._retired if ripe(e)]
            self._retired = [e for e in self._retired if not ripe(e)]
        for e in due:
            if self.retire_hook is not None:
                self.retire_hook(e[1])
            if len(e) > 2:
                crt.free(e[2])
                self._c_retired.discard(e[2].gen)
            e[1].retire()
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
            gc.collect(0)                            # les temporaires de compilation d'abord : ne pas les geler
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
        n, wake, done = min(self._sched_n, SCHED_RING), self._sched_wake, self._sched_done
        if self._crt is not None:                    # fil C : mêmes anneaux, publiés par le C (mêmes définitions)
            n, wake, done = self._crt.sched_rings()
            n = min(n, SCHED_RING)
        if not n:
            return {}
        out = {"blocks": int(n)}
        for name, arr in (("wake_us", wake), ("done_us", done)):
            a = np.sort(arr[:n].copy())
            out[name] = {"p50": round(float(a[n // 2]), 1), "p99": round(float(a[min(n - 1, n * 99 // 100)]), 1),
                         "p999": round(float(a[min(n - 1, n * 999 // 1000)]), 1), "max": round(float(a[-1]), 1)}
        return out

    def run_history(self, poll_s=0.05):
        """Enregistreur de l'historique de niveau : une entrée par relève publiée (fil C ou boucle Python), hors du fil
        audio. Priorité basse, comme le ménage."""
        try:
            os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
        except (OSError, AttributeError):
            pass
        last = None
        while not self._stop.wait(poll_s):
            try:
                if not self.running:
                    continue
                m = self.meters_now()           # en fil C, c'est CETTE lecture qui fait avancer meter_seq (cache sinon)
                seq = self.meter_seq()
                if seq == last:
                    continue
                last = seq
                now = time.time() * 1000.0
                self.level_history.add(m, now)
                with self.cl:
                    d = self._latest().doc
                labels = {x["id"]: x.get("label") or x["id"] for x in (d.get("strips") or []) + (d.get("buses") or [])}
                self.clips.feed(m, now, labels)
            except Exception as e:
                self.errors += 1
                self.last_error, self.last_error_code = "%s: %s" % (type(e).__name__, e), "history"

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
        """Valeur ACCEPTÉE (bornée/typée par le plan). ValueError ou engine.StructureChange sinon. Chaque écriture
        acceptée fait avancer `rev` (publié par /doc?faders=1 : les surfaces de contrôle relisent /doc quand il change)."""
        self._loop_guard(path, value)
        parts = path.split(".")
        if len(parts) == 3 and parts[0] in ("strips", "buses") and parts[2] == "color":
            v = self._set_color(parts[0], parts[1], value)
        else:
            v = self._set(path, value)
        if parts[-2:] == ["afv", "hold"]:            # bail : renouvelé par chaque écriture vraie, échu dans housekeeping
            if v:
                self._afv_hold[path] = time.monotonic() + cm.AFV_HOLD_S
            else:
                self._afv_hold.pop(path, None)
        self.rev += 1
        return v

    def _afv_hold_expire(self, now):
        """Relâche les `afv.hold` dont le bail est échu : une surface débranchée en plein geste ne laisse pas une tranche
        ouverte. Passe par `set`, comme une surface qui relâcherait."""
        for p, until in list(self._afv_hold.items()):
            if now >= until:
                self._afv_hold.pop(p, None)
                try:
                    self.set(p, False)
                except (ValueError, KeyError, engine.StructureChange):
                    pass                              # nœud retiré entre-temps : rien à relâcher

    # Un départ ou une source de matrice RALLUMÉ à chaud ne repasse pas par la validation de structure : rallumer, par
    # macro ou depuis une surface, un départ coupé pouvait fermer une boucle externe que la page Câbles aurait refusée
    # (2026-10-17). Seuls ces deux interrupteurs créent un chemin à chaud ; les éteindre ne peut rien fermer.
    # Même garde pour une boucle INTERNE (tranche de retour qui renverrait vers son bus source, même jour) : UNE
    # recherche, cm.signal_loops, codes internal_loop / external_loop.
    _LOOP_SWITCH = re.compile(r"^(strips)\.([^.]+)\.sends\.([^.]+)\.on$|^(buses)\.([^.]+)\.sources\.([^.]+)\.on$")

    def _loop_guard(self, path, value):
        m = self._LOOP_SWITCH.match(str(path))
        if not m or value is not True and str(value).lower() not in ("1", "true", "on"):
            return
        with self.cl:
            d = copy.deepcopy(self._latest().doc)
        if m.group(1):
            s = next((x for x in d.get("strips", []) if x.get("id") == m.group(2)), None)
            items = [x for x in (s or {}).get("sends", []) if x.get("id") == m.group(3) or x.get("mirror") == m.group(3)]
        else:
            b = next((x for x in d.get("buses", []) if x.get("id") == m.group(5)), None)
            items = [x for x in (b or {}).get("sources", []) if x.get("bus") == m.group(6)]
        if not items or all(x.get("on", True) for x in items):
            return                                   # inconnu (le plan le refusera) ou déjà allumé : rien de neuf
        for x in items:
            x["on"] = True
        loops = cm.signal_loops(d, cm.own_flows(d, self.hostname))
        if loops:
            raise engine.ParamError([dict(e, path=path) for e in loops])

    def _set_color(self, coll, oid, value):
        """Couleur d'une tranche / d'un bus (palette fermée, cm.COLORS) : écrite EN PLACE dans le document du plan,
        comme un libellé rappelé par une scène — jamais une recompilation (2026-10-17)."""
        try:
            c = cm.color_value(value)
        except ValueError:
            e = ValueError("bad_color")
            e.errors = [{"code": "bad_color", "path": "%s.%s.color" % (coll, oid), "message": "bad_color"}]
            raise e
        with self.cl:
            node = next((x for x in self._latest().doc.get(coll) or [] if isinstance(x, dict) and x.get("id") == oid), None)
            if node is None:
                raise ValueError("unknown_path")
            node["color"] = c
        return c

    def _set(self, path, value):
        with self.cl:
            plan = self._latest()
        crt = self._crt
        if crt is None:
            return plan.set(path, value)
        crt.quiet()                                  # fil C : pas pendant un bloc (jeu de coefficients lu entier)
        v = plan.set(path, value)
        for d in list(crt.descs.values()):           # niveau / signal des clips vocaux, lus par le C à chaque bloc
            if d.plan is plan:
                crt.refresh_voice(d)
        return v

    def mutable(self):
        """{id: {label, kind, path, on}} des tranches et bus qui portent un élément `mute`."""
        out = {}
        with self.cl:
            d = self._latest().doc
        for kind, coll in (("strip", "strips"), ("bus", "buses")):   # "buses", not kind + "s" (0.4.180)
            for it in d[coll]:
                for el in it.get("chain") or []:
                    if el.get("kind") == "mute":
                        out[it["id"]] = {"label": it.get("label") or it["id"], "kind": kind,
                                         "path": "%s.%s.chain.%s.params.on" % (coll, it["id"], el["id"]),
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
            self._pending[0].doc, self.lib, self._pending[0].fs, self._pending[0].B, self._pending[0].margin)
        new = cm.latency_report(new_doc, self.lib, FS, B, cm.read_margin(new_doc, self.lib))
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

    def _check(self, d):
        """Validation de structure : règles du modèle, puis boucles EXTERNES (une sortie de cette console qui
        revient sur l'une de ses prises et se retrouve dans son propre flux) — seul le runtime connaît le
        hostname, donc les noms des flux publiés."""
        return cm.validate(d, self.lib) or cm.external_loops(d, cm.own_flows(d, self.hostname))

    def validate(self, doc, base_version=None, replace_scenes=False):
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
            d = cm.canonicalize(self._scenes_source(doc, replace_scenes), self.lib)
        except (TypeError, AttributeError, KeyError) as e:
            return {"ok": False, "errors": [{"code": "bad_document", "path": "", "message": str(e)}]}
        d.pop(cm.SETUP_FIELD, None)                     # a structure validated here is a configured console (wizard)
        errs = self._check(d)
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

    def apply(self, doc, base_version, accept_latency_jump=False, wait_s=0.0, replace_scenes=False):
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
                d = cm.canonicalize(self._scenes_source(doc, replace_scenes), self.lib)
            except (TypeError, AttributeError, KeyError) as e:
                return {"ok": False, "error": "invalid", "errors": [
                    {"code": "bad_document", "path": "", "message": str(e)}]}
            d.pop(cm.SETUP_FIELD, None)                 # setup « pending » ends with the first applied structure
            errs = self._check(d)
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
            if replace_scenes:
                self._fade_cancel()                      # a fade of the OLD cue list must not write into the show
            self._swapped.clear()
            snap = copy.deepcopy(plan.doc)                   # hors du fil audio (cf. _installed)
            with self.cl:
                self.history[plan.doc["version"]] = snap
                self._trim_history()
                self._pending = (plan, plan.doc, report)
            if self._crt is not None:
                self._c_publish(plan)                    # le C le prend au début d'un bloc, puis accuse
            applied = True
            if wait_s and self.running:
                applied = self._swapped.wait(wait_s)
            if applied and self.running:
                try:
                    self.base_health()                   # repère de santé posé dès la bascule si B ou M a changé
                except Exception:
                    pass
            return {"ok": True, "version": plan.doc["version"], "swapped": applied,
                    "latency_jump": jumps, "reused": sorted(plan.reused)}

    # ------------------------------------------------------------------ outils : mémoires, copier / coller (2026-10-17)
    # The libraries and the clipboard live in the ORCHESTRATOR (per operator, across consoles): the console only
    # captures a tool and applies one, hot, in ONE pass (src/tools.py for the « best effort » rule).
    def tools_list(self):
        """GET /tools : every tool of the console (macro options: « rappeler une mémoire d'outil sur… »)."""
        with self.cl:
            d = self._latest().doc
            items = tls.tool_elements(d)
        return {"options": [{"value": p, "label": tls.label_of(o, e), "key": tls.tool_key(
                    {"type": tls.tool_of(e)[0], "uri": tls.tool_of(e)[1]})} for p, o, e in items]}

    def tools_capture(self, path):
        """GET /tools/capture?path=<element> : {path, key, label, tool}. A plugin's values and state are read LIVE from
        its host (state: the document's copy if the host cannot save it)."""
        with self.cl:
            plan = self._latest()
            found = tls.element_at(plan.doc, path)
        if found is None:
            raise tls.ToolError("unknown_target", 404, target=path)
        coll, oid, el = found
        typ, _uri = tls.tool_of(el)
        if typ is None:
            raise tls.ToolError("not_a_tool", 400, target=path)
        vals = st = None
        if typ == "plugin":
            h = plan.plugin_host(el["id"])
            if h is not None:
                try:
                    vals = h.values() if h.ready() else None
                    raw = h.save_state() if h.ready() else None
                    st = base64.b64encode(raw).decode("ascii") if raw else None
                except Exception:
                    vals = st = None

        def read(rel):
            return plan.param_value("%s.params.%s" % (path, rel))
        tool = tls.capture(el, self.lib, read=read, plugin_values=vals, plugin_state=st)
        owner = next((x for x in plan.doc.get(coll) or [] if x.get("id") == oid), {})
        return {"path": path, "key": tls.tool_key(tool), "label": tls.label_of(owner, el), "tool": tool}

    def tools_apply(self, tool, targets, only=None, dry_run=False):
        """POST /tools/apply : paste `tool` onto every target element, values only, hot, in ONE `set_many` pass (one
        quiet of the C audio thread). Per target: the best-effort plan (tls.paste_plan) or an error code; a plugin state
        to apply is listed in `state_targets` (a structure application, done by the orchestrator). `only` = the
        operator's perimeter (zone filter of the proxy): a target outside it is skipped and SIGNALED."""
        tool = tls.check_tool(tool)
        if not isinstance(targets, list) or not targets or len(targets) > 256 or not all(isinstance(t, str) for t in targets):
            raise tls.ToolError("bad_targets", 400)
        keep = None if only is None else set(only)
        with self.cl:
            plan = self._latest()
            doc = plan.doc
        caps = plan.plugin_caps() if hasattr(plan, "plugin_caps") else {}
        out, sets, owners, state_targets = [], [], [], []
        for path in dict.fromkeys(targets):
            found = tls.element_at(doc, path)
            if found is None:
                out.append({"target": path, "error": "unknown_target"})
                continue
            coll, oid, el = found
            if keep is not None and oid not in keep:
                out.append({"target": path, "error": "out_of_zone"})
                continue
            try:
                rep = tls.paste_plan(tool, el, self.lib, caps.get(el["id"]))
            except tls.ToolError as e:
                out.append(dict(e.extra, target=path, error=e.code))
                continue
            for rel, v in rep["sets"]:
                sets.append(("%s.params.%s" % (path, rel), v))
                owners.append(len(out))
            if rep["state"] == "structure":
                state_targets.append(path)
            out.append(dict(tls.public(rep), target=path))
        applied = 0
        if sets and not dry_run:
            for (p, v), i in zip(self._set_many(sets), owners):
                if v is None:
                    out[i].setdefault("refused", []).append(p.rsplit(".params.", 1)[1])
                else:
                    applied += 1
        return {"ok": True, "dry_run": bool(dry_run), "key": tls.tool_key(tool), "applied": applied,
                "targets": out, "state_targets": state_targets}

    # ------------------------------------------------------------------ scènes (2026-10-17)
    # Scenes, protections and defaults live in the DOCUMENT but are not structure: they are written here, in place,
    # under `apply_lock` (an apply carries them from the live document, cf. _with_live_scenes) — never a recompile,
    # never a version bump, so never a latency jump. The cl lock is only taken to swap a field (the Python audio
    # loop takes it every block): capture and recall planning run outside it.
    FADE_STEP_S = 0.02                              # a fade pushes one step every 20 ms (gains ramp inside each block)

    def _scenes_source(self, doc, replace_scenes):
        """SHOWS (2026-10-17): a show brings its own scenes, protections and scene defaults (`replace_scenes`); any
        other structure edit keeps the live ones (carry_scenes)."""
        if replace_scenes and isinstance(doc, dict):
            return dict(doc)
        return self._with_live_scenes(doc)

    def _with_live_scenes(self, doc):
        if not isinstance(doc, dict):
            return doc
        with self.cl:
            return cm.carry_scenes(dict(doc), self._latest().doc)

    def _set_many(self, items):
        """Several hot settings in ONE pass: one `quiet()` of the C audio thread for the lot (a fade step writes tens
        of parameters). [(path, accepted value | None if refused)]."""
        with self.cl:
            plan = self._latest()
        crt = self._crt
        if crt is not None and items:
            crt.quiet()
        done = plan.set_many(items)                  # a refused path (changed under the scene) comes back as None
        if crt is not None and items:
            for d in list(crt.descs.values()):
                if d.plan is plan:
                    crt.refresh_voice(d)
        if items:
            self.rev += 1
        return done

    def _apply_labels(self, labels):
        if not labels:
            return
        with self.cl:
            nodes = scn.node_index(self._latest().doc)[0]
            for oid, lab in labels:
                n = nodes.get(oid)
                if n is not None:
                    n[1].update(lab)
        self.rev += 1

    def _fade_public(self):
        f = self._scene_fade
        if f is None:
            return None
        return {k: f[k] for k in ("id", "number", "duration_ms", "progress", "switch_at")} | {"taken_over": len(f["taken"])}

    def scenes_view(self):
        """GET /scenes : the cue list (without values), current scene, defaults, protections, running fade, and
        `options` (live list for macros)."""
        with self.cl:
            d = self._latest().doc
            lst = [scn.summary(x) for x in scn.sorted_scenes(d)]
            cur = d.get("scene_current")
            safe = copy.deepcopy(d.get("safe") or {})
            df = dict(d.get("scene_defaults") or {})
        cur_n = next((x["number"] for x in lst if x["id"] == cur), None)
        return {"current": cur, "current_number": cur_n, "defaults": df, "safe": safe, "safe_tools": list(cm.SAFE_TOOLS),
                "scenes": lst, "fading": self._fade_public(), "cost": dict(self.scene_cost),
                "options": [{"value": x["id"], "label": ("%s · %s" % (x["number"], x["name"])) if x["name"] else str(x["number"])}
                            for x in lst]}

    @staticmethod
    def _within(sc, only):
        """A restricted operator manages a scene only if it holds nothing outside his perimeter (a whole-console
        scene, scope null, belongs to unrestricted operators)."""
        return only is None or (sc.get("scope") is not None and set(sc["scope"]) <= set(only))

    def scene_store(self, number=None, name=None, fade_ms=None, switch_at=None, scope=None, only=None, sid=None):
        if number is not None and cm.scene_number(number) is None:
            raise SceneError("bad_number", 400)
        if name is not None and (not isinstance(name, str) or len(name) > cm.SCENE_NAME_MAX):
            raise SceneError("bad_name", 400, max=cm.SCENE_NAME_MAX)
        if fade_ms is not None and not cm._is_int_in(fade_ms, 0, cm.SCENE_FADE_MAX_MS):
            raise SceneError("bad_fade", 400, max=cm.SCENE_FADE_MAX_MS)
        if switch_at is not None and switch_at not in cm.SCENE_SWITCH_AT:
            raise SceneError("bad_switch_at", 400)
        for lst in (scope, only):
            if lst is not None and not (isinstance(lst, list) and all(isinstance(i, str) for i in lst)):
                raise SceneError("bad_scope", 400)
        with self.apply_lock:
            with self.cl:
                plan = self._latest()
                d = plan.doc
                scenes = list(d.get("scenes") or [])
            ex = None
            if sid is not None:
                ex = next((x for x in scenes if x.get("id") == sid), None)
                if ex is None:
                    raise SceneError("unknown_scene", 404, id=sid)
            elif number is not None:
                ex = next((x for x in scenes if x.get("number") == cm.scene_number(number)), None)
            if ex is not None and not self._within(ex, only):
                raise SceneError("scene_out_of_scope", 403, id=ex["id"])
            if ex is None and len(scenes) >= cm.SCENE_MAX:
                raise SceneError("too_many_scenes", 409, max=cm.SCENE_MAX)
            if number is None:
                num = ex["number"] if ex is not None else int(max([x.get("number") or 0 for x in scenes] or [0])) + 1
            else:
                num = cm.scene_number(number)
            if any(x is not ex and x.get("number") == num for x in scenes):
                raise SceneError("number_taken", 409, number=num)
            nodes = scn.node_index(d)[0]
            eff = None
            if scope is not None or only is not None:
                eff = set(scope if scope is not None else nodes) & (set(only) if only is not None else set(nodes))
                eff = sorted(i for i in eff if i in nodes)
            values, sends, labels = scn.capture(plan, d, eff)
            df = d.get("scene_defaults") or {}
            new = {"id": ex["id"] if ex is not None else cm.new_id(cm.PREFIX_SCENE, {x.get("id") for x in scenes}),
                   "number": num,
                   "name": name if name is not None else (ex.get("name", "") if ex is not None else ""),
                   "fade_ms": fade_ms if fade_ms is not None else (ex.get("fade_ms", 0) if ex is not None else int(df.get("fade_ms", 0))),
                   "switch_at": switch_at or (ex.get("switch_at", "end") if ex is not None else df.get("switch_at", "end")),
                   "scope": eff, "values": values, "sends": sends, "labels": labels}
            out = sorted([x for x in scenes if x is not ex] + [new], key=lambda x: x.get("number") or 0)
            with self.cl:
                d["scenes"] = out
            self.rev += 1
        return {"ok": True, "scene": scn.summary(new), "replaced": ex is not None}

    def scene_edit(self, sid, only=None, **fields):
        """Renumber / rename / fade / switch_at of a scene (its values are untouched)."""
        with self.apply_lock:
            with self.cl:
                d = self._latest().doc
                scenes = list(d.get("scenes") or [])
            sc = next((x for x in scenes if x.get("id") == sid), None)
            if sc is None:
                raise SceneError("unknown_scene", 404, id=sid)
            if not self._within(sc, only):
                raise SceneError("scene_out_of_scope", 403, id=sid)
            new = dict(sc)
            if fields.get("number") is not None:
                n = cm.scene_number(fields["number"])
                if n is None:
                    raise SceneError("bad_number", 400)
                if any(x is not sc and x.get("number") == n for x in scenes):
                    raise SceneError("number_taken", 409, number=n)
                new["number"] = n
            if fields.get("name") is not None:
                if not isinstance(fields["name"], str) or len(fields["name"]) > cm.SCENE_NAME_MAX:
                    raise SceneError("bad_name", 400, max=cm.SCENE_NAME_MAX)
                new["name"] = fields["name"]
            if fields.get("fade_ms") is not None:
                if not cm._is_int_in(fields["fade_ms"], 0, cm.SCENE_FADE_MAX_MS):
                    raise SceneError("bad_fade", 400, max=cm.SCENE_FADE_MAX_MS)
                new["fade_ms"] = fields["fade_ms"]
            if fields.get("switch_at") is not None:
                if fields["switch_at"] not in cm.SCENE_SWITCH_AT:
                    raise SceneError("bad_switch_at", 400)
                new["switch_at"] = fields["switch_at"]
            out = sorted([new if x is sc else x for x in scenes], key=lambda x: x.get("number") or 0)
            with self.cl:
                d["scenes"] = out
            self.rev += 1
        return {"ok": True, "scene": scn.summary(new)}

    def scene_delete(self, sid, only=None):
        with self.apply_lock:
            with self.cl:
                d = self._latest().doc
                scenes = list(d.get("scenes") or [])
            sc = next((x for x in scenes if x.get("id") == sid), None)
            if sc is None:
                raise SceneError("unknown_scene", 404, id=sid)
            if not self._within(sc, only):
                raise SceneError("scene_out_of_scope", 403, id=sid)
            with self.cl:
                d["scenes"] = [x for x in scenes if x is not sc]
                if d.get("scene_current") == sid:
                    d["scene_current"] = None
            self.rev += 1
        return {"ok": True, "id": sid}

    def scene_recall(self, ident, extra_safe=None, only=None):
        """Recall: applies the scene's values (only what `only` allows, nothing protected — common `safe` plus the
        one-shot `extra_safe` of this recall), fading continuous values over the scene's `fade_ms`; switches (mutes,
        enums, A/B, bypass) and labels at the end or the start (`switch_at`). Report: what was skipped and why."""
        with self.apply_lock:
            self._fade_cancel()
            with self.cl:
                plan = self._latest()
                d = plan.doc
            sc = scn.find(d, ident)
            if sc is None:
                raise SceneError("unknown_scene", 404, id=ident)
            rp = scn.plan_recall(plan, d, sc, d.get("safe") or {}, extra_safe, only)
            dur = int(sc.get("fade_ms") or 0)
            at = sc.get("switch_at", "end")
            if dur <= 0:
                self._set_many([(p, b) for p, _, b, _ in rp["glide"]] + rp["switch"])
                self._apply_labels(rp["labels"])
            else:
                if at == "start":
                    self._set_many(rp["switch"])
                    self._apply_labels(rp["labels"])
                self._fade_start(sc, rp, dur / 1000.0, at)
            with self.cl:
                d2 = self._latest().doc
                d2["scene_current"] = sc["id"]
            self.rev += 1
        return dict(rp["report"], ok=True, id=sc["id"], number=sc.get("number"), fade_ms=dur, switch_at=at,
                    applied=len(rp["glide"]) + len(rp["switch"]) + len(rp["labels"]))

    def scene_step(self, delta, extra_safe=None, only=None):
        """Next (+1) / previous (-1) in number order from the current scene. A restricted operator steps through the
        scenes that touch his perimeter only (the others would apply nothing to him)."""
        with self.cl:
            d = self._latest().doc
            lst = scn.sorted_scenes(d)
            cur = d.get("scene_current")
        if only is not None:
            mine = set(only)
            lst = [x for x in lst if x.get("scope") is None or set(x["scope"]) & mine]
        if not lst:
            raise SceneError("no_scenes", 404)
        ids = [x["id"] for x in lst]
        if cur not in ids:
            num = next((x.get("number") for x in d.get("scenes") or [] if x.get("id") == cur), None)
            if num is None:
                if delta < 0:
                    raise SceneError("no_current", 409)
                i = 0
            else:                                    # current outside my list: the neighbour by number
                after = [k for k, x in enumerate(lst) if x["number"] > num]
                before = [k for k, x in enumerate(lst) if x["number"] < num]
                cand = (after[:1] if delta > 0 else before[-1:])
                if not cand:
                    raise SceneError("end_of_list" if delta > 0 else "start_of_list", 409)
                i = cand[0]
        else:
            i = ids.index(cur) + (1 if delta > 0 else -1)
            if i >= len(ids):
                raise SceneError("end_of_list", 409)
            if i < 0:
                raise SceneError("start_of_list", 409)
        return self.scene_recall(ids[i], extra_safe=extra_safe, only=only)

    def set_safe(self, oid, tools, on):
        """Common recall protection of a strip / bus / VCA: `tools` = "all" or a list of SAFE_TOOLS; on = add, off =
        remove (removing a tool from a whole-element safe keeps the others)."""
        if tools == cm.SAFE_ALL or tools is None or tools == "":
            tools = [cm.SAFE_ALL]
        elif isinstance(tools, str):                 # macros : un outil choisi dans une liste
            tools = [tools]
        if not isinstance(tools, list) or not tools or any(t != cm.SAFE_ALL and t not in cm.SAFE_TOOLS for t in tools):
            raise SceneError("bad_tools", 400, tools=list(cm.SAFE_TOOLS))
        with self.apply_lock:
            with self.cl:
                d = self._latest().doc
            if oid not in scn.node_index(d)[0] or oid.startswith(cm.PREFIX_AUTOMIX):
                raise SceneError("unknown_node", 404, id=oid)
            cur = set((d.get("safe") or {}).get(oid) or [])
            if bool(on):
                cur = {cm.SAFE_ALL} if cm.SAFE_ALL in tools or cm.SAFE_ALL in cur else cur | set(tools)
                if cur >= set(cm.SAFE_TOOLS):
                    cur = {cm.SAFE_ALL}
            elif cm.SAFE_ALL in tools:
                cur = set()
            else:
                cur = (set(cm.SAFE_TOOLS) if cm.SAFE_ALL in cur else cur) - set(tools)
            val = [cm.SAFE_ALL] if cm.SAFE_ALL in cur else [t for t in cm.SAFE_TOOLS if t in cur]
            safe = dict(d.get("safe") or {})
            if val:
                safe[oid] = val
            else:
                safe.pop(oid, None)
            with self.cl:
                d["safe"] = safe
            self.rev += 1
        return {"ok": True, "id": oid, "tools": val}

    def set_scene_defaults(self, fade_ms=None, switch_at=None):
        if fade_ms is not None and not cm._is_int_in(fade_ms, 0, cm.SCENE_FADE_MAX_MS):
            raise SceneError("bad_fade", 400, max=cm.SCENE_FADE_MAX_MS)
        if switch_at is not None and switch_at not in cm.SCENE_SWITCH_AT:
            raise SceneError("bad_switch_at", 400)
        with self.apply_lock:
            with self.cl:
                d = self._latest().doc
                df = dict(d.get("scene_defaults") or {})
                if fade_ms is not None:
                    df["fade_ms"] = fade_ms
                if switch_at is not None:
                    df["switch_at"] = switch_at
                d["scene_defaults"] = df
            self.rev += 1
        return {"ok": True, "defaults": df}

    # --- the fade: a control thread pushes one step every FADE_STEP_S through _set_many (never the audio thread)
    def _fade_cancel(self):
        th = getattr(self, "_fade_thread", None)
        with self.cl:
            self._fade_token = None
            self._scene_fade = None
        if th is not None and th.is_alive() and th is not threading.current_thread():
            th.join(0.2)

    def _fade_start(self, sc, rp, dur_s, at):
        token = object()
        glide = [[p, a, b, spec, True, a] for p, a, b, spec in rp["glide"]]   # path, from, to, spec, alive, last set
        end_sw = rp["switch"] if at == "end" else []
        end_lab = rp["labels"] if at == "end" else []
        fade = {"id": sc["id"], "number": sc.get("number"), "duration_ms": int(dur_s * 1000), "progress": 0.0,
                "switch_at": at, "taken": [], "labels": end_lab,
                "targets": [(p, b) for p, _, b, _ in rp["glide"]] + list(end_sw)}
        with self.cl:
            self._fade_token = token
            self._scene_fade = fade
        self._fade_thread = threading.Thread(target=self._fade_run, args=(token, fade, glide, end_sw, end_lab, dur_s),
                                             daemon=True, name="scene-fade")
        self._fade_thread.start()

    def _fade_run(self, token, fade, glide, end_sw, end_lab, dur_s):
        cost = self.scene_cost
        cost["fades"] += 1
        t0 = time.monotonic()
        try:
            while self._fade_token is token:
                t = min(1.0, (time.monotonic() - t0) / dur_s)
                ts = time.perf_counter()
                with self.cl:
                    plan = self._latest()
                batch = []
                for g in glide:
                    if not g[4]:
                        continue
                    try:
                        cur = plan.param_value(g[0])
                    except ValueError:
                        g[4] = False
                        continue
                    if g[5] is not None and cur != g[5]:
                        # someone moved it during the fade (operator, macro): the hand wins, the fade lets it go
                        g[4] = False
                        fade["taken"].append(g[0])
                        fade["targets"] = [x for x in fade["targets"] if x[0] != g[0]]
                        cost["taken_over"] += 1
                        continue
                    batch.append((g[0], scn.interp(g[3], g[1], g[2], t)))
                for path, v in self._set_many(batch):
                    for g in glide:
                        if g[0] == path:
                            g[5] = v
                ms = (time.perf_counter() - ts) * 1000.0
                cost["steps"] += 1
                cost["step_ms_avg"] = round(cost["step_ms_avg"] + (ms - cost["step_ms_avg"]) / min(cost["steps"], 100), 4)
                cost["step_ms_max"] = round(max(cost["step_ms_max"], ms), 4)
                cost["params_max"] = max(cost["params_max"], len(batch))
                fade["progress"] = round(t, 3)
                if t >= 1.0:
                    break
                time.sleep(self.FADE_STEP_S)
            if self._fade_token is token:
                self._set_many(end_sw)
                self._apply_labels(end_lab)
        except Exception as e:                       # never silent: the error is published like the loop's
            self.errors += 1
            self.last_error, self.last_error_code = "%s: %s" % (type(e).__name__, e), "scene_fade"
        finally:
            with self.cl:
                if self._fade_token is token:
                    self._fade_token = None
                    self._scene_fade = None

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

    def _io_state(self, plan):
        """Ce que /state lisait dans les objets Python de la boucle ; en fil C, la MÊME forme, lue dans la zone publiée
        par le C (aucun verrou) — /state ne devient aveugle sur rien."""
        crt = self._crt
        if crt is None:
            return {"outputs": {oid: p.info() for oid, p in self.io.ports.items()},
                    "inputs": {f: fi.info(getattr(self.io, "clock", time.monotonic)()) for f, fi in self.io.flows.items()},
                    "blocks": self.blocks, "late_blocks": self.late_blocks, "reanchors": self.reanchors,
                    "cpu": self.cpu, "pacer_pending_samples": self.pacer.pending(), "pacer_chunks": self.pacer.chunks,
                    "sigbus": self.io.sigbus, "meters": self.meters, "errors": self.errors,
                    "last_error": self.last_error, "last_error_code": self.last_error_code, "running": self.running,
                    "rt": getattr(self, "rt", {"requested": 0, "ok": False, "error": None})}
        st = crt.stats
        oids = {oid: (out_flow_name(self.hostname, oid), b.nch) for oid, b in plan.flows_out.items()}
        errors, last, code = self.errors, self.last_error, self.last_error_code
        if st.errors:
            errors += int(st.errors)
            last, code = "dsp_plan_run: unknown operation %d" % (-int(st.last_rc) - 1), "loop"
        rt = self.rt_now()
        return {"outputs": crt.outputs_info(oids), "inputs": crt.inputs_info(),
                "blocks": int(st.blocks), "late_blocks": int(st.late_blocks), "reanchors": int(st.reanchors),
                "late_events": audio_rt.late_events(st),
                "cpu": {"load": float(st.cpu_load), "load_max": float(st.cpu_load_max),
                        "compute_ms": float(st.compute_ms)},
                "pacer_pending_samples": int(st.pacer_pending), "pacer_chunks": int(st.pacer_chunks),
                "sigbus": self.io.sigbus + crt.faults(), "meters": self.meters_now(), "errors": errors,
                "last_error": last, "last_error_code": code,
                "running": bool(self.running and (st.running or not crt.threaded)), "rt": rt}

    def _base_counters(self):
        """(blocs, blocs en retard, {flux: (lectures, lectures sèches)}) — compteurs DÉJÀ publiés, rien dans le fil audio."""
        crt = self._crt
        if crt is not None:
            st = crt.stats
            blocks, late, inputs = int(st.blocks), int(st.late_blocks), crt.inputs_info()
        else:
            blocks, late = int(self.blocks), int(self.late_blocks)
            inputs = {f: fi.info() for f, fi in list(self.io.flows.items())}
        return blocks, late, {f: (int(v.get("reads") or 0), int(v.get("misses") or 0)) for f, v in inputs.items()}

    def base_health(self):
        """Santé de la latence de BASE (bloc B + marge M) depuis le dernier changement de B ou de M (2026-10-18) :
        {B, M, since_s, blocks, late, dry, dry_flows}. `late` = blocs calculés en retard (le cœur ne suit pas : bloc
        trop petit), `dry` = lectures sèches des flux VIVANTS (leurs lectures avancent : une source arrêtée n'est pas
        un problème de marge), `dry_flows` = lesquels. Repère pris à la première lecture qui voit le nouveau couple
        (apply le force après la bascule) ; aucun calcul dans le fil audio."""
        with self.cl:
            plan = self.plan
        key, now = (int(plan.B), int(plan.margin)), time.monotonic()
        blocks, late, flows = self._base_counters()
        mark = getattr(self, "_base_mark", None)
        if mark is None or mark[0] != key:
            mark = self._base_mark = (key, now, blocks, late, flows)
        dry, dry_flows = 0, []
        for f, (r, m) in flows.items():
            r0, m0 = mark[4].get(f, (r, m))
            if r > r0 and m > m0:
                dry += m - m0
                dry_flows.append(f)
        return {"B": key[0], "M": key[1], "since_s": round(now - mark[1], 1), "blocks": blocks - mark[2],
                "late": late - mark[3], "dry": dry, "dry_flows": sorted(dry_flows)}

    def rt_now(self):
        """Real-time scheduling of the audio thread: {requested, ok, error} (same in /state and for run_events)."""
        crt = self._crt
        if crt is None:
            return getattr(self, "rt", {"requested": 0, "ok": False, "error": None})
        st = crt.stats
        prio = getattr(self, "_rt_prio", 0)
        rt = {"requested": int(prio), "ok": bool(st.rt_ok), "error": None}
        if prio and crt.threaded and st.running and not st.rt_ok:
            rt["error"] = "rt_not_permitted" if int(st.rt_err) == 1 else "rt_failed"
        return rt

    def _merge_follow(self, plan, inputs):
        """inputs[flux].follow = {delay_samples, delay_ms, moves} pour les flux « au fil de l'eau » du plan : le délai
        automatique EN SERVICE (fil C : lu dans son état, sans verrou ; boucle Python : runtime.Follow)."""
        ff = plan.follow_flows
        if not ff:
            return inputs
        crt = self._crt
        info = crt.follow_info() if crt is not None else self.follow.info()
        fs = int(plan.fs)
        for f in ff:
            w = info.get(f)
            if w is not None and f in inputs:
                inputs[f]["follow"] = {"delay_samples": w["delay"], "delay_ms": round(w["delay"] * 1000.0 / fs, 1),
                                       "moves": w["moves"]}
        return inputs

    def events_snapshot(self):
        """What EventWatch reads, taken from counters ALREADY published (nothing added to the audio path): late
        blocks, states of the flows the plan in service reads (with the console input they come from), real time."""
        with self.cl:
            plan = self.plan
            d = plan.doc
        crt = self._crt
        if crt is not None:
            inputs = crt.inputs_info()
        else:
            inputs = {f: fi.info(getattr(self.io, "clock", time.monotonic)()) for f, fi in list(self.io.flows.items())}
        self._merge_follow(plan, inputs)
        arrival_verdict(plan, inputs)
        by_flow = {}
        for i in d.get("inputs") or []:
            if isinstance(i, dict) and i.get("flow") and i["flow"] not in by_flow:
                by_flow[i["flow"]] = (i.get("id"), i.get("label") or i.get("short") or i["flow"])
        flows = {f: by_flow.get(f, (f, f)) for f in plan.inputs_needed
                 if f != engine.WEB_FLOW and not f.startswith(engine.VOICE_PREFIX)}
        return {"late_blocks": int(self.late_blocks), "reanchors": int(self.reanchors), "inputs": inputs,
                "flows": flows, "rt": self.rt_now()}

    def run_events(self, plugin_version="", every_s=1.0):
        """Event watcher (GET /events): low priority, once a second, never in the audio path. Publishes `started`
        first, then whatever EventWatch.tick finds in the published counters."""
        try:
            os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
        except (OSError, AttributeError):
            pass
        try:
            self.event_watch.started(plugin_version, self.athread.get("active"))
        except Exception as e:
            self.log("audio_console: start event not recorded (%s)" % e)
        while not self._stop.wait(every_s):
            try:
                if self.running:
                    self.event_watch.tick(self.events_snapshot(), int(time.time() * 1000))
            except Exception as e:
                self.errors += 1
                self.last_error, self.last_error_code = "%s: %s" % (type(e).__name__, e), "events"

    def state(self):
        with self.cl:
            plan, pend = self.plan, self._pending
            d = plan.doc
        io_st = self._io_state(plan)
        self._merge_follow(plan, io_st["inputs"])
        arrival_verdict(plan, io_st["inputs"])
        outs_io = io_st["outputs"]
        latency = {}
        for oid, r in self.report.items():
            latency[oid] = dict(r, flow=out_flow_name(self.hostname, oid))
            latency[oid].update({k: v for k, v in outs_io.get(oid, {}).items()
                                 if k in ("written", "filled", "dropped", "jumps", "errors", "last_error")})
        aligned = [r["latency_ms"] for r in self.report.values() if r["mode"] == "aligned"]
        meters = io_st["meters"]
        return {
            "structure": {"applied_version": d["version"],
                          "pending_version": pend[0].doc["version"] if pend else None,
                          "block_samples": plan.B, "sample_rate": plan.fs,
                          "read_margin_samples": plan.margin,
                          "read_margin_default": self.margin,
                          "strips": len(d["strips"]), "buses": len(d["buses"])},
            "d_ms": max(aligned) if aligned else None,
            "latency": latency,
            "cpu": dict(io_st["cpu"], block_ms=1000.0 * plan.B / FS),
            "blocks": io_st["blocks"], "late_blocks": io_st["late_blocks"], "reanchors": io_st["reanchors"],
            "late_events": io_st.get("late_events", []),   # C thread only: what it measured at each late block
            "sched": self.sched,
            "gc": dict(self.gc_stats, retired_pending=len(self._retired), rss_mb=_rss_mb()),
            "pacer_pending_samples": io_st["pacer_pending_samples"], "pacer_chunks": io_st["pacer_chunks"],
            "errors": io_st["errors"], "last_error": io_st["last_error"], "last_error_code": io_st["last_error_code"],
            "voices": self.voices_state(),
            "meters": meters,
            "missing": {sid: m.get("missing_blocks", 0) for sid, m in meters["strips"].items()},
            "inputs": io_st["inputs"],
            "late_inputs": sorted(f for f, v in io_st["inputs"].items() if (v.get("arrival") or {}).get("state") == "late"),
            "outputs": outs_io,
            "sigbus": io_st["sigbus"],
            "mutes": {k: {"label": v["label"], "kind": v["kind"], "on": v["on"]}
                      for k, v in self.mutable().items()},
            "executor": plan.executor,
            "plugins": plan.plugins(),                  # inserts plugins tiers (état, latences, blocs secs)
            # fonctions vivantes : modules bypassés, départs coupés, écoute (PFL actifs, source), ordre
            # (câblé ?, sorties N-1 qui reçoivent l'ordre) ; None si le document n'en porte pas
            **self._live(plan),
            "kernel": self.kernel,
            "running": io_st["running"],
            "rt": io_st["rt"],
            # fil audio demandé / actif, et pourquoi le C a été refusé (code stable : plugin.audio_console.athread.<code>)
            "audio_thread": dict(self.athread),
            # cœurs dédiés aux plugins tiers : demandés, cœur de la console, cœurs des hôtes, refus (plugin_host.CORES)
            "plugin_cores": {k: v for k, v in engine.plugin_host.CORES.items()},
            # scènes : la scène COURANTE (état lisible des macros), le fondu en cours, le nombre de scènes
            "scenes": {"current": d.get("scene_current"),
                       "current_number": next((x.get("number") for x in d.get("scenes") or []
                                               if x.get("id") == d.get("scene_current")), None),
                       "count": len(d.get("scenes") or []), "fading": self._fade_public()},
        }
