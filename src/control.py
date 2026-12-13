# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Contrôle HTTP de la console (:8082) et métriques (:8080), sans dépendance à MXL.

`Control.get(path)` / `Control.post(path, body)` renvoient (code, objet JSON) : testables sans
socket. `serve(...)` en fait des serveurs HTTP. Les chemins sont ceux que le manifeste déclare dans
`control.endpoints` (le proxy de l'orchestrateur REFUSE tout autre chemin).

    GET  /state                état complet (structure, vumètres, latences, charge, compteurs)
    GET  /doc                  document vivant (canonique, réglages à chaud compris) SANS les états
                               momentanés pfl / talk ; /doc?live=1 les inclut ; /doc?faders=1 : vue
                               faders seule (niveau, mute, VCA — déclencheurs « fader start »)
    GET  /mutables             liste vivante des tranches/bus coupables (options de macro)
    POST /set                  {path, value} ou {sets:[{path,value}]} -> valeur ACCEPTÉE
    POST /mute                 {id, on}
    GET  /loudness             mesure intégrée par master + options de macro (« * » = tous)
    POST /loudness             {action: start|stop|reset, bus?} — sans bus : tous les masters
    POST /structure/validate   {doc, base_version?, replace_scenes?} -> document canonique ou erreurs
    POST /structure/apply      {doc, base_version, accept_latency_jump?, replace_scenes?}
    GET  /scenes               conduite : {current, current_number, defaults, safe, safe_tools, scenes[{id, number,
                               name, fade_ms, switch_at, scope, values, nodes}], fading, cost, options}
    GET  /events?since=<ms>    événements internes pour le journal d'exploitation de l'orchestrateur (démarrage, temps
                               réel refusé, blocs en retard, flux d'entrée perdu / retrouvé, saturation close) :
                               {boot, rev, now, keep_s, events[{seq, ts, end?, code, level, subject?, label?, params?, n?}]}
                               — src/events.py ; /state porte event_rev
    POST /scenes/store         {number?, name?, fade_ms?, switch_at?, scope?, id?, only?} -> {ok, scene, replaced}
    POST /scenes/recall        {id | number, extra_safe?: {id: [outils] | "all"}, only?} -> rapport (skipped_zone,
                               skipped_safe, missing_sends, missing, missing_count, unchanged, applied)
    POST /scenes/next | /scenes/prev   {extra_safe?, only?} -> rapport du rappel
    POST /scenes/edit          {id, number?, name?, fade_ms?, switch_at?, only?}    POST /scenes/delete {id, only?}
    POST /scenes/defaults      {fade_ms?, switch_at?}
    GET  /templates            modèles de console intégrés (assistant de création) : {models[{id, counts, procs, zones,
                               default}], count_keys, limits, proc_keys, default_model, pending} — src/templates.py
    POST /templates/build      {model, counts?, procs?, names?, wiring?} | {from_doc, settings?, wiring?, zones?, flows?,
                               template?} -> {ok, doc (canonique, validé), summary, sources, outputs} ; RIEN n'est appliqué
    GET  /tools                liste vivante des OUTILS (modules de chaîne, trim) : {options[{value: chemin, label, key}]}
    GET  /tools/capture?path=<chemin d'élément>   {path, key, label, tool} (src/tools.py : forme d'un outil capturé)
    POST /tools/apply          {tool, targets[chemins], dry_run?, only?} -> {ok, dry_run, key, applied, targets[{target,
                               same, family, src, dst, passed, kept, ignored, clamped, latency, state, refused?} |
                               {target, error}], state_targets} — à chaud, un seul passage ; latence jamais changée
    POST /safe                 {id, on, tools?: [outils] | "all"} — protection COMMUNE au rappel
                               (`only` = ids que l'opérateur peut toucher, posé par le filtre de zones de l'orchestrateur)
    GET  /listen.pcm[?ch=1][&bus=<id>]    FLUX : sortie d'un bus d'écoute (le premier par défaut) (après contrôles de moniteur), int16 LE entrelacé
                               stéréo 48 kHz (`?ch=1` : mono), HTTP/1.0 à fermeture délimitée (pas de
                               Content-Length, pas de chunked), un morceau de 480 trames par bloc de 10 ms,
                               depuis le bord vif. 4 écouteurs au plus (503), 404 sans bus d'écoute.
    POST /talk.pcm?seq=<n>&ch=1  micro du navigateur : int16 LE mono 48 kHz, 240..4800 trames
                               (octet-stream). 204 ; 400 (taille/seq/ch) ; 409 (ordre pas de type web) ; 413.
"""
import base64
import json
import os
import re
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

_prio = threading.local()


def lower_priority():
    """Le fil qui sert une requête passe en priorité basse (nice 10), une fois par fil : sur un seul
    cœur, l'ordonnanceur rend alors la main au fil audio dès qu'il se réveille, au lieu de laisser une
    compilation de plan finir sa tranche de temps. Monter le nice ne demande aucun privilège."""
    if getattr(_prio, "done", False):
        return
    _prio.done = True
    try:
        os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
    except (OSError, AttributeError):
        pass

try:
    from . import atom_wire as atw, console_model as cm, engine, plugin_catalog as pcat, plugin_host, scenes as scn, tools as tls
    from . import templates as tpl
except ImportError:
    import atom_wire as atw
    import console_model as cm
    import engine
    import plugin_catalog as pcat
    import plugin_host
    import scenes as scn
    import tools as tls
    import templates as tpl

APPLY_WAIT_S = 2.0
# Sets made in a plugin's NATIVE interface (plugin plugin_gui) carry the session's tag (`gui`, not secret, given by
# the orchestrator): they are grouped into one journal event per gesture (events.NativeGestures, 2026-10-18).
GUI_TAG_RE = re.compile(r"^[0-9a-f]{12}$")
NATIVE_ELEMENT_RE = re.compile(r"^(strips|buses)\.[A-Za-z0-9_-]{1,64}\.chain\.([A-Za-z0-9_-]{1,64})$")
NATIVE_PORT_RE = re.compile(r"^((?:strips|buses)\.[A-Za-z0-9_-]{1,64}\.chain\.([A-Za-z0-9_-]{1,64}))"
                            r"\.params\.values\.([A-Za-z_][A-Za-z0-9_]{0,63})$")


def _now_ms():
    return int(time.time() * 1000)


def _short_uri(u):
    """Last part of a property URI (#fragment or last path segment): the journal's label of a patch:Set."""
    u = str(u or "")
    return (u.rsplit("#", 1)[-1] if "#" in u else u.rstrip("/").rsplit("/", 1)[-1])[:64]


def _journal_value(v):
    if isinstance(v, bool) or v is None or isinstance(v, str):
        return v
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return float("%.6g" % f) if f == f and abs(f) != float("inf") else None
SERVED = ("/state", "/doc", "/mutables", "/solos", "/loudness", "/set", "/mute", "/structure/validate", "/structure/apply", "/plugins/catalog", "/plugins/params", "/plugins/save_state", "/plugins/atoms", "/meters", "/history", "/clips", "/scenes", "/scenes/store", "/scenes/recall", "/scenes/next", "/scenes/prev", "/scenes/edit", "/scenes/delete", "/scenes/defaults", "/safe", "/tools", "/tools/capture", "/tools/apply", "/events", "/latency", "/templates", "/templates/build")
# flux binaires : déclarés dans `control.streams` du manifeste (pas dans `control.endpoints`, qui sont du JSON)
STREAMS = ("/listen.pcm", "/talk.pcm")
LISTEN_CONTENT_TYPE = "audio/L16;rate=48000;channels=2"
TALK_MAX_BYTES = 2 * 4800                                 # 4800 trames int16 ; au-delà : 413
TALK_BODY_LIMIT = 65536                                   # lu au plus (le manifeste borne à max_bytes)
IDENT_BODY_LIMIT = 30 * 48000 * 4                         # identification vocale : 30 s de float32 mono 48 kHz au plus


_CATALOG = {"at": 0.0, "data": None, "sig": None}
_CATALOG_LOCK = threading.Lock()


def plugin_roots():
    """Every plugin folder the host reads: LV2_PATH, CLAP_PATH, VST3_PATH (absolute entries, in that order)."""
    out = []
    for var in (engine.PLUGIN_LV2_PATH, plugin_host.CLAP_PATH, plugin_host.VST3_PATH):
        for d in var.split(":"):
            if d.startswith("/") and d not in out:
                out.append(d)
    return out


def library_signature(roots=None):
    """What changes when a plugin is installed, updated or removed: the bundles / files present under each plugin root
    (LV2, CLAP, VST3) and their modification time (a few dozen stat calls). The catalogue is kept while it does not
    change (2026-10-18 : relire les 250 plugins prenait 3,3 s à chaque ouverture du sélecteur passé 5 minutes)."""
    out = []
    for d in roots if roots is not None else plugin_roots():
        try:
            with os.scandir(d) as it:
                out.append((d, tuple(sorted((e.name, e.stat(follow_symlinks=True).st_mtime_ns) for e in it))))
        except OSError:
            out.append((d, None))
    return tuple(out)


def catalog_entry(o, roots, clean):
    """One line of `bobi_plugin_host list` -> one catalogue entry, with its FAMILY and the library check."""
    e = {"uri": clean(o.get("uri"), 300), "name": clean(o.get("name"), 120),
         "class": clean(o.get("class"), 60), "audio_in": int(o.get("audio_in") or 0),
         "audio_out": int(o.get("audio_out") or 0), "controls": int(o.get("controls") or 0),
         "usable": bool(o.get("usable")), "reason": clean(o.get("reason"), 40),
         "missing": [clean(m, 200) for m in (o.get("missing") or [])[:20]],
         "format": o.get("format") if o.get("format") in ("lv2", "clap", "vst3") else "lv2",
         "vendor": clean(o.get("vendor") or "", 80)}
    # Family: EVERY rdf:type the plugin declares (the host's `class` is plain "Plugin" for all of them: lilv lacks
    # lv2core's class hierarchy) — for CLAP its features (clap:…), for VST3 its sub-categories (vst3:…) — + the one
    # table, lv2_categories.json (src/plugin_catalog.py).
    e["classes"] = [clean(c, 200) for c in pcat.short_classes(o.get("classes"))[:32]]
    e["category"] = pcat.classify(e["name"], e["uri"], o.get("classes"), e["audio_in"])
    # A binary needing a library the image lacks lists fine, then fails at instantiation: not usable.
    lib = pcat.library_path(o.get("library"), roots)
    miss = pcat.missing_libraries(lib) if lib else None
    if miss and e["usable"]:
        e.update(usable=False, reason="missing_library", missing=[clean(m, 200) for m in miss[:20]])
    return e


def plugin_catalog(refresh=False):
    """Plugins LV2 installés, tels que l'hôte les voit DANS son bac à sable (`bobi_plugin_host list`) : la liste
    lit des fichiers Turtle tiers, et le parseur de lilv n'a pas plus que le plugin à toucher au conteneur.
    Tout ce qui revient est assaini (texte imprimable, longueurs bornées). Gardé tant que la bibliothèque ne change
    pas (`library_signature`) ; `refresh` relit quand même (bouton « Rafraîchir » du sélecteur)."""
    with _CATALOG_LOCK:
        return _plugin_catalog(refresh)


def _plugin_catalog(refresh):
    now = time.monotonic()
    sig = library_signature()
    if not refresh and _CATALOG["data"] is not None and _CATALOG["sig"] == sig:
        return _CATALOG["data"]
    clean = lambda v, n=200: "".join(ch for ch in str(v) if ch.isprintable())[:n]
    try:
        r = subprocess.run([plugin_host.HOST_BIN, "list"], env=plugin_host.host_env(engine.PLUGIN_LV2_PATH),
                           capture_output=True, timeout=30, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as e:
        return {"plugins": [], "error": "host_unavailable", "message": clean(e)}
    out, err = [], None
    roots = plugin_roots()
    for line in r.stdout.decode("utf-8", "replace").splitlines()[:5000]:
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if "error" in o:
            err = clean(o["error"], 40)
            continue
        out.append(catalog_entry(o, roots, clean))
    out.extend(format_entries(roots, clean, refresh))
    data = {"plugins": out, "error": err, "lv2_path": engine.PLUGIN_LV2_PATH, "clap_path": plugin_host.CLAP_PATH,
            "vst3_path": plugin_host.VST3_PATH, "categories": list(pcat.table()["order"])}
    _CATALOG.update(at=now, data=data, sig=sig)
    return data


# ------------------------------------------------------------------ CLAP / VST3 (2026-10-18)
# A CLAP file or a VST3 bundle holds compiled code, and the only way to know what it offers is to run it: the host
# lists ONE file per process (`bobi_plugin_host list-file`), inside its sandbox, so that a binary that crashes or
# hangs at load costs its own line of the catalogue and nothing else. Read once per file and kept while the file
# does not change (size and modification times).
FORMAT_LIST_TIMEOUT_S = 60
_FORMAT_FILES = {}                       # path -> (signature, [entries])


def format_files():
    """[(format, path)]: every *.clap under CLAP_PATH and every *.vst3 under VST3_PATH (3 folder levels down, hidden
    entries skipped), in a stable order."""
    out = []
    for fmt, var in (("clap", plugin_host.CLAP_PATH), ("vst3", plugin_host.VST3_PATH)):
        ext = "." + fmt
        for root in [d for d in var.split(":") if d.startswith("/")]:
            stack = [(root, 0)]
            while stack:
                d, depth = stack.pop()
                try:
                    names = sorted(os.listdir(d))
                except OSError:
                    continue
                for n in names:
                    if n.startswith("."):
                        continue
                    path = os.path.join(d, n)
                    if n.endswith(ext) and len(n) > len(ext):
                        out.append((fmt, path))
                    elif depth < 3 and os.path.isdir(path):
                        stack.append((path, depth + 1))
    return out


def _file_signature(path):
    """Size and modification time of a .clap file, or of every file of a .vst3 bundle (2000 at most)."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    if not os.path.isdir(path):
        return (st.st_size, st.st_mtime_ns)
    acc, n = [st.st_mtime_ns], 0
    for dp, dirs, files in os.walk(path):
        dirs.sort()
        for f in sorted(files):
            try:
                x = os.stat(os.path.join(dp, f))
                acc.append((os.path.relpath(os.path.join(dp, f), path), x.st_size, x.st_mtime_ns))
            except OSError:
                pass
            n += 1
        if n > 2000:
            break
    return tuple(acc)


def _rel_to_root(fmt, path):
    var = plugin_host.CLAP_PATH if fmt == "clap" else plugin_host.VST3_PATH
    for r in [d.rstrip("/") for d in var.split(":") if d.startswith("/")]:
        if path.startswith(r + "/"):
            return path[len(r) + 1:]
    return os.path.basename(path)


def format_entries(roots, clean, refresh=False):
    """Catalogue entries of the CLAP files and VST3 bundles installed. A file the host could not list gives ONE
    entry, not usable, reason « list_failed » and the host's message: the operator sees the file and why."""
    out, seen = [], set()
    for fmt, path in format_files():
        seen.add(path)
        sig = _file_signature(path)
        c = _FORMAT_FILES.get(path)
        if c and c[0] == sig and not refresh:
            out.extend(c[1])
            continue
        ents, why = [], ""
        try:
            r = subprocess.run([plugin_host.HOST_BIN, "list-file", path], env=plugin_host.host_env(engine.PLUGIN_LV2_PATH),
                               capture_output=True, timeout=FORMAT_LIST_TIMEOUT_S, stdin=subprocess.DEVNULL)
            for line in r.stdout.decode("utf-8", "replace").splitlines()[:5000]:
                try:
                    o = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(o, dict):
                    continue
                if "error" in o:
                    why = clean(o.get("message") or o.get("error"), 200)
                    continue
                if o.get("format") != fmt:
                    continue                         # a file listed as what it is not: ignored
                ents.append(catalog_entry(o, roots, clean))
            if not ents and not why:
                why = "host exit %s" % r.returncode
        except subprocess.TimeoutExpired:
            why = "timeout"
        except OSError as e:
            why = clean(e, 200)
        if not ents:
            ents = [{"uri": "%s:%s#" % (fmt, _rel_to_root(fmt, path)), "name": clean(os.path.basename(path), 120),
                     "class": "", "classes": [], "category": "utility", "audio_in": 0, "audio_out": 0, "controls": 0,
                     "usable": False, "reason": "list_failed", "missing": [why], "format": fmt, "vendor": ""}]
            print("[catalog] %s not listed: %s" % (path, why), flush=True)
        _FORMAT_FILES[path] = (sig, ents)
        out.extend(ents)
    for p in list(_FORMAT_FILES):
        if p not in seen:
            del _FORMAT_FILES[p]
    return out


def warm_catalog():
    """Read the catalogue once in the background at start-up: the first picker opens on a ready list."""
    def run():
        try:
            plugin_catalog()
        except Exception as e:                       # never fatal: the picker reads it on demand
            print("[catalog] warm-up failed: %s" % e, flush=True)
    threading.Thread(target=run, name="catalog-warm", daemon=True).start()


def parse_query(query):
    """Query string → {key: last value}, DECODED: the workspace sends `ids=a,b` and the browser then the plugin proxy
    turn the comma into `%2C` — split by hand, `ids` never matched and the meters stayed still (2026-10-20)."""
    return {k: v[-1] for k, v in parse_qs(query or "", keep_blank_values=True).items()}


def meters_compact(console, query=""):
    """`GET /meters[?ids=a,b,…][&step=0.5][&x=1]` — vu-mètres compacts pour les SURFACES DE CONTRÔLE (2026-10-17) :
    quelques centaines d'octets pour une page de 8 tranches, là où /state pèse ~15 Ko. Une ligne par tranche (« s »)
    ou bus (« b ») : [id, genre, nb canaux, crête c1…cn, rms c1…cn], en dBFS arrondis au pas `step` (0,5 par
    défaut), plancher -120 (= silence / -∞). `seq` change à chaque relève (10 par seconde, `every_ms`) : un client
    qui interroge plus vite n'envoie à sa surface que les relèves nouvelles. Les crêtes sont celles de la relève
    (remise à zéro à chaque relève) ; la retombée des LED est faite par la surface."""
    q = parse_query(query)
    ids = set(x for x in q.get("ids", "").split(",") if x) or None
    try:
        step = max(0.01, min(10.0, float(q.get("step", "0.5"))))
    except ValueError:
        step = 0.5

    def qz(v):
        if not isinstance(v, (int, float)) or v != v or v < -120:
            return -120
        r = round(v / step) * step
        return int(r) if float(r).is_integer() else round(r, 2)
    m = console.meters_now()
    rows = []
    for kind, key in (("s", "strips"), ("b", "buses")):
        for mid, g in (m.get(key) or {}).items():
            if ids is not None and mid not in ids:
                continue
            pk = g.get("peak_db_ch") or [g.get("peak_db")]
            rm = g.get("rms_db_ch") or [g.get("rms_db")]
            rows.append([mid, kind, len(pk)] + [qz(v) for v in pk] + [qz(v) for v in rm])
    out = {"seq": console.meter_seq(), "every_ms": getattr(console, "meters_every_ms", 100), "m": rows}
    if q.get("x") == "1":
        # `x=1` (2026-10-20, workspace) : atténuations courantes en dB (0 = rien), sans lire /state (~15 Ko) :
        # `am` = automix par tranche membre, `afv` = gain AFV par nœud qui suit la vidéo (tranche, groupe, aux)
        out["am"] = {mid: qz(g["automix_db"]) for mid, g in (m.get("strips") or {}).items()
                     if "automix_db" in g and (ids is None or mid in ids)}
        plan = getattr(console, "plan", None)
        nodes = ((plan.afv_state() if plan is not None and hasattr(plan, "afv_state") else {}) or {}).get("nodes") or {}
        out["afv"] = {nid: qz(n.get("gain_db", 0.0)) for nid, n in nodes.items() if ids is None or nid in ids}
    return out


def history_view(console, query=""):
    """`GET /history[?ids=a,b][&res=100|1000][&span=<s>][&step=0.5]` — historique de niveau gardé PAR LA CONSOLE (il
    survit au rechargement de la page) : `res=100` = une valeur par relève (60 s au plus), `res=1000` = la crête max
    de chaque seconde (10 min au plus). Par id : [crêtes…, ] et [rms…] en dBFS au pas `step`, plancher -120, de la
    plus ancienne à la plus récente ; `t` = instant (ms, horloge murale) de la DERNIÈRE valeur."""
    q = parse_query(query)
    ids = set(x for x in q.get("ids", "").split(",") if x) or None
    coarse = q.get("res") == "1000"
    try:
        step = max(0.01, min(10.0, float(q.get("step", "0.5"))))
        span = max(0.0, float(q.get("span", "0")))
    except ValueError:
        step, span = 0.5, 0.0
    n = int(span * (1 if coarse else 1000.0 / getattr(console, "meters_every_ms", 100))) if span else 0

    def qz(v):
        if not isinstance(v, (int, float)) or v != v or v < -120:
            return -120
        r = round(v / step) * step
        return int(r) if float(r).is_integer() else round(r, 2)
    hist = getattr(console, "level_history", None)
    if hist is None:
        return {"t": 0, "res_ms": 1000 if coarse else 100, "h": {}}
    t, data = hist.get(ids, coarse, n)
    return {"t": t, "res_ms": 1000 if coarse else getattr(console, "meters_every_ms", 100),
            "h": {mid: [[qz(p) for p, _ in vals], [qz(r) for _, r in vals]] for mid, vals in data.items()}}


def fader_view(d):
    """`GET /doc?faders=1` — what the orchestrator's FADER START triggers poll (~10 Hz): per strip/bus
    carrying a `fader` element, its gain (dB, -120 = -inf), its `mute` element, its VCAs and Mute Safe,
    plus the VCA levels/mutes; `options` doubles as the live list for the trigger editor.
    Why not /doc: polling the whole document (≈ 21 KB, deep copy + JSON) at 10 Hz was MEASURED to add
    late audio blocks on the one-core bench (2026-10-16: 4 to 17 late blocks/min vs 0-1 idle); this view
    is ≈ 3 KB and copies nothing. Reads the live plan's document like /solos (no copy)."""
    opts, faders = [], {}
    for kind, items in (("strip", d.get("strips") or []), ("bus", d.get("buses") or [])):
        for it in items:
            if not isinstance(it, dict) or not it.get("id"):
                continue
            gain = mute = None
            for el in it.get("chain") or []:
                k = el.get("kind")
                if k == "fader" and gain is None:
                    gain = float((el.get("params") or {}).get("gain_db", 0.0))
                elif k == "mute" and mute is None:
                    mute = bool((el.get("params") or {}).get("on"))
            if gain is None:
                continue
            opts.append({"value": it["id"], "label": it.get("label") or it["id"], "kind": kind})
            vl = cm.vca_parents(it)
            faders[it["id"]] = {"gain_db": gain, "mute": bool(mute), "vcas": vl, "vca": vl[0] if vl else None,
                                "mute_safe": bool(it.get("mute_safe"))}
    # VCA multiples (18/10) : `vcas` = la liste ; `vca` (le premier) reste pour un orchestrateur d'avant
    vcas = {v["id"]: {"level_db": float(v.get("level_db", 0.0)), "mute": bool(v.get("mute")), "vcas": cm.vca_parents(v),
                      "vca": (cm.vca_parents(v) or [None])[0]}
            for v in d.get("vcas") or [] if isinstance(v, dict) and v.get("id")}
    return {"version": d.get("version"), "options": opts, "faders": faders, "vcas": vcas}


def afv_view(console):
    """`afv` de la vue faders (2026-10-29) : {id: {gain_db, hold}} des nœuds que l'AFV atténue EN CE MOMENT (gain < 0 dB,
    fondu compris) ou qu'une surface tient ouverts. Une surface de contrôle dont le fader motorisé suit l'AFV y lit le
    niveau réel ; absent = AFV ouverte (ou pas d'AFV)."""
    try:
        with console.cl:
            plan = console._latest()
        nodes = plan.afv_state()["nodes"]
        doc = plan.doc
    except Exception:
        return {}
    held = {o["id"] for _, o in cm.afv_nodes(doc) if (o.get("afv") or {}).get("hold")}
    return {k: {"gain_db": round(float(n["gain_db"]), 2), "hold": k in held}
            for k, n in nodes.items() if n.get("gain_db", 0.0) < -0.05 or k in held}


class Control:
    def __init__(self, console, plugin_version="", hostname="", extra_state=None):
        self.c, self.version, self.hostname = console, plugin_version, hostname
        self.extra_state = extra_state or (lambda: {})

    # ------------------------------------------------------------------ lecture
    def state(self):
        s = self.c.state()
        s.update({"type": "audio_console", "plugin_version": self.version, "hostname": self.hostname})
        s.update(self.extra_state())
        s["caps"] = {"plugin_ports": self._plugin_caps()}
        s["meter_seq"] = self.c.meter_seq()           # numéro de relève : l'interface n'ajoute à l'historique que du nouveau
        s["clip_rev"] = self.c.clips.rev              # journal des saturations : l'interface relit /clips quand il change
        s["event_rev"] = self.c.events.rev            # événements internes : l'orchestrateur relit /events quand il change
        return s

    def _plugin_caps(self):
        """Bornes des réglages des inserts plugins (Plan.plugin_caps), avec le NOM du plugin quand le catalogue est
        déjà en cache — jamais de `bobi_plugin_host list` lancé depuis /state."""
        plan = self.c.plan
        caps = plan.plugin_caps() if plan is not None else {}
        cat = _CATALOG["data"] or {}
        names = {x["uri"]: x["name"] for x in cat.get("plugins") or [] if x.get("name")}
        for v in caps.values():
            v["label"] = names.get(v["uri"]) or v["uri"].rstrip("/#").rsplit("/", 1)[-1].rsplit("#", 1)[-1]
        return caps

    def metrics(self):
        s = self.c.state()
        return {"fps": self._bps(s), "blocks_per_s": self._bps(s),
                "cpu_load": round(s["cpu"]["load"], 4), "cpu_load_max": round(s["cpu"]["load_max"], 4),
                "late_blocks": s["late_blocks"], "errors": s["errors"],
                "applied_version": s["structure"]["applied_version"],
                "plugin_version": self.version, "running": s["running"],
                "last_error": s["last_error"], "kernel": s["kernel"].get("ok", False)}

    @staticmethod
    def _bps(s):
        return round(s["structure"]["sample_rate"] / s["structure"]["block_samples"], 1) if s["running"] else 0.0

    def get(self, path):
        path, _, query = path.partition("?")
        if path == "/state":
            return 200, self.state()
        if path == "/doc":
            # sans paramètre : le document à PERSISTER (états momentanés pfl / talk ramenés à faux) ;
            # ?live=1 : l'état vivant complet (PFL et ORDRE tels qu'ils sont à cet instant) ;
            # ?faders=1 : la vue FADERS seule (fader start, cf. fader_view)
            if "faders=1" in query.split("&"):
                with self.c.cl:
                    d = self.c._latest().doc
                v = fader_view(d)
                v["afv"] = afv_view(self.c)
                v["rev"] = getattr(self.c, "rev", 0) + int(d.get("version") or 0) * 1000003   # change à CHAQUE écriture, structure comprise
                return 200, v
            return 200, self.c.doc(live="live=1" in query.split("&"))
        if path == "/templates":                       # built-in console templates (wizard, src/templates.py)
            return 200, dict(tpl.catalogue(), pending=tpl.is_pending(self.c.doc()))
        if path == "/mutables":
            return 200, {"options": [{"value": k, "label": v["label"], "kind": v["kind"]}
                                     for k, v in self.c.mutable().items()]}
        if path == "/solos":                       # actions de macro : PFL de <tranche|bus> dans <monitoring>
            with self.c.cl:
                d = self.c._latest().doc
            nodes = [(x["id"], x.get("label") or x["id"]) for x in d["strips"]] + \
                    [(x["id"], x.get("label") or x["id"]) for x in d["buses"] if x["kind"] in cm.PFL_KINDS]
            return 200, {"options": [{"value": "buses.%s.solo.%s" % (lb["id"], n), "label": "%s · %s" % (lb.get("label") or lb["id"], lab)}
                                     for lb in d["buses"] if lb["kind"] == cm.LISTEN for n, lab in nodes]}
        if path == "/latency":                         # détail des latences (onglet Latences des réglages)
            with self.c.cl:
                plan = self.c._latest()
            # + latence de BASE réglable (2026-10-18) : bloc et marge en service, défauts, préréglages, et la santé
            # depuis le dernier changement de bloc / marge (blocs en retard, blocs secs) pour l'alerte de l'onglet
            return 200, dict(cm.latency_detail(plan.doc, self.c.lib, plan.fs, plan.B, plan.margin),
                             base=cm.base_latency_info(plan.doc, self.c.lib), health=self.c.base_health())
        if path == "/loudness":
            with self.c.cl:
                plan = self.c._latest()
            lm = plan.loudness_meters()
            labels = {b["id"]: b.get("label") or b["id"] for b in plan.doc["buses"]}
            return 200, {"options": [{"value": "*", "label": "Tous les masters", "label_key": "plugin.audio_console.loudness.all"}] +
                                    [{"value": b, "label": labels.get(b, b)} for b in lm],
                         "buses": {b: r.integ_info() for b, r in lm.items()}}
        if path == "/plugins/params":                 # description assainie des réglages d'un insert + valeurs courantes
            eid = parse_query(query).get("id", "")
            with self.c.cl:
                h = self.c._latest().plugin_host(eid)
            if h is None:
                return 404, {"error": "no_plugin_host", "id": eid}
            q = parse_query(query)
            if q.get("outputs") == "1":             # mesures publiées par le plugin (ports de SORTIE) seules : relues
                outs = {p["symbol"] for p in h.params if p["output"]}   # en direct par la fiche ouverte, peu d'octets
                return 200, {"id": eid, "ready": h.ready(), "out": {k: v for k, v in h.values().items() if k in outs}}
            if q.get("values") == "1":              # valeur de TOUS les ports, sans description : l'interface native
                return 200, {"id": eid, "uri": h.uri, "ready": h.ready(), "values": h.values()}   # (plugin_gui) la relit ~25 fois par seconde
            # métadonnées déclarées des ports (unités, valeurs nommées, groupes…), lues par l'hôte DANS son bac à
            # sable, en cache par URI : AFFICHAGE seulement, les bornes restent celles du segment
            meta = plugin_host.describe(h.uri, engine.PLUGIN_LV2_PATH, h.host_bin) if h.params else {}
            mp = meta.get("ports") or {}
            params = [dict(p, meta=mp[p["symbol"]]) if p["symbol"] in mp else p for p in h.params]
            # atom_out : ports de messages vers SA propre interface (x42 EBU R128…) — sans port de sortie de contrôle,
            # la fiche le dit au lieu de paraître morte (2026-10-18)
            return 200, {"id": eid, "uri": h.uri, "ready": h.ready(), "params": params, "values": h.values(),
                         "groups": meta.get("groups") or {}, "main_input": meta.get("main_input") or [],
                         "atom_out": sum(1 for a in h.atom_ports() if a["output"])}
        if path == "/clips":                          # journal des saturations, 24 h (2026-10-17)
            q = parse_query(query)
            try:
                since = float(q.get("since", "0"))
            except ValueError:
                since = 0.0
            rev, ev = self.c.clips.get(since)
            return 200, {"now": int(time.time() * 1000), "rev": rev, "keep_s": 86400, "events": ev}
        if path in ("/tools", "/tools/capture"):      # outils : liste, capture (mémoires, copier, 2026-10-17)
            try:
                if path == "/tools":
                    return 200, self.c.tools_list()
                return 200, self.c.tools_capture(parse_query(query).get("path", ""))
            except tls.ToolError as e:
                return e.status, dict(e.extra, error=e.code)
        if path == "/events":                         # événements internes, 24 h (journal d'exploitation, 2026-10-17)
            q = parse_query(query)
            try:
                since = int(float(q.get("since", "0")))
            except ValueError:
                since = 0
            return 200, self.c.events.get(since)
        if path == "/scenes":                         # conduite des scènes (2026-10-17)
            return 200, self.c.scenes_view()
        if path == "/history":                        # historique de niveau gardé par la console (2026-10-17)
            return 200, history_view(self.c, query)
        if path == "/meters":                         # vu-mètres COMPACTS (surfaces de contrôle, 2026-10-17)
            return 200, meters_compact(self.c, query)
        if path == "/plugins/catalog":                # plugins LV2 installés, listés DANS le bac à sable de l'hôte
            return 200, plugin_catalog(refresh="refresh=1" in query.split("&"))
        return 404, {"error": "inconnu"}

    # ------------------------------------------------------------------ flux audio
    @staticmethod
    def _query(path):
        return parse_query(path.partition("?")[2])

    def open_listen(self, path):
        """Ouvre un écouteur : (200, client) ou (code, erreur JSON). Le serveur écrit les octets de `client.get()`."""
        q = self._query(path)
        if q.get("ch", "2") not in ("1", "2"):
            return 400, {"error": "ch : 1 ou 2"}
        with self.c.cl:
            outs = self.c.plan.listen_outs
            first = self.c.plan._listen["id"] if self.c.plan._listen is not None else None
        lid = q.get("bus") or first
        if lid is None or lid not in outs:
            return 404, {"error": "no_listen_bus", "bus": q.get("bus")}
        hub = self.c.listen_hub(lid)
        cl = hub.open(mono=q.get("ch") == "1")
        if cl is None:
            return 503, {"error": "too_many_listeners", "max": hub.max_clients}
        return 200, cl

    def post_raw(self, path, body):
        """POST /talk.pcm : corps binaire int16 mono. 204 | 400 | 409 | 413.
        POST /ident.pcm?node=<id>&key=<k> : clip d'identification vocale, float32 LE 48 kHz mono (corps vide =
        retirer) — envoyé par l'orchestrateur (service tts), jamais par le navigateur."""
        q = self._query(path)
        if path.split("?", 1)[0] == "/ident.pcm":
            nid = q.get("node", "")
            with self.c.cl:
                d = self.c._latest().doc
            if nid not in {x["id"] for x in d["strips"] + d["buses"] if isinstance(x.get("gen"), dict)}:
                return 404, {"error": "unknown_node", "node": nid}
            if len(body) % 4:
                return 400, {"error": "float32_expected"}
            import numpy as np
            self.c.set_voice(nid, q.get("key", ""), np.frombuffer(body, "<f4") if body else None)
            return 204, None
        if q.get("ch", "1") != "1":
            return 400, {"error": "ch : 1 (mono)"}
        try:
            seq = int(q["seq"])
        except (KeyError, ValueError):
            return 400, {"error": "seq entier requis"}
        with self.c.cl:
            tb = self.c._latest().doc.get("talkback")
        if not (isinstance(tb, dict) and tb["input"].get("kind") == "web"):
            return 409, {"error": "talkback_not_web"}
        if len(body) > TALK_MAX_BYTES:
            return 413, {"error": "too_big", "max_bytes": TALK_MAX_BYTES}
        if len(body) % 2:
            return 400, {"error": "octets pairs attendus (int16)"}
        import numpy as np
        if not self.c.talk_jb.put(seq, np.frombuffer(body, "<i2")):
            return 400, {"error": "240..4800 trames attendues"}
        return 204, None

    # ------------------------------------------------------------------ écriture
    def post(self, path, body):
        path = path.split("?", 1)[0]
        if not isinstance(body, dict):
            return 400, {"error": "corps JSON objet attendu"}
        if path == "/set":
            return self._set(body)
        if path == "/mute":
            if "id" not in body or "on" not in body:
                return 400, {"error": "id et on requis"}
            try:
                v = self.c.mute(str(body["id"]), body["on"])
            except KeyError:
                return 404, {"error": "unknown_mutable", "id": body["id"]}
            return 200, {"ok": True, "id": body["id"], "on": v}
        if path == "/loudness":
            bid = body.get("bus")
            bid = None if bid in (None, "", "*") else str(bid)
            try:
                return 200, {"ok": True, "buses": self.c.loudness(bid, body.get("action"))}
            except ValueError as e:
                return 400, {"error": "bad_action", "message": str(e)}
            except KeyError:
                return 404, {"error": "no_loudness_meter", "bus": bid}
        if path == "/plugins/save_state":             # état opaque d'un insert plugin -> base64 (à mettre dans params.state)
            with self.c.cl:
                h = self.c._latest().plugin_host(str(body.get("id", "")))
            if h is None:
                return 404, {"error": "no_plugin_host", "id": body.get("id")}
            st = h.save_state()
            if st is None:
                return 409, {"error": "state_unavailable", "id": body.get("id"), "message": h.save_error}
            return 200, {"ok": True, "id": body.get("id"), "state": base64.b64encode(st).decode("ascii"),
                         "bytes": len(st)}
        if path == "/plugins/atoms":                  # messages LV2 (atomes) plugin <-> interface native (src/atom_wire.py)
            with self.c.cl:
                h = self.c._latest().plugin_host(str(body.get("id", "")))
            if h is None:
                return 404, {"error": "no_plugin_host", "id": body.get("id")}
            if not h.ready():
                return 409, {"error": "not_ready", "id": body.get("id")}
            return atw.exchange(h, body, on_patch_set=self._native_atom_hook(body))
        if path == "/tools/apply":                    # coller / rappeler une mémoire d'outil (2026-10-17)
            only = body.get("only")
            if only is not None and not (isinstance(only, list) and all(isinstance(i, str) for i in only)):
                return 400, {"error": "bad_scope"}
            try:
                return 200, self.c.tools_apply(body.get("tool"), body.get("targets"), only=only,
                                               dry_run=bool(body.get("dry_run")))
            except tls.ToolError as e:
                return e.status, dict(e.extra, error=e.code)
        if path.startswith("/scenes/") or path == "/safe":
            return self._scenes(path, body)
        if path == "/templates/build":                # a template / a saved console made into a document: NOTHING applied
            try:
                return 200, tpl.handle(body, self.c.lib, self.hostname)
            except tpl.TemplateError as e:
                return 422, e.body()
        if path == "/structure/validate":
            # replace_scenes (SHOWS, 2026-10-17): the incoming document brings its OWN scenes / protections instead of
            # keeping the live ones — a show is the whole console, its cue list included
            r = self.c.validate(body.get("doc"), body.get("base_version"), replace_scenes=body.get("replace_scenes") is True)
            return (200 if r["ok"] else (409 if r.get("error") == "stale_version" else 422)), r
        if path == "/structure/apply":
            r = self.c.apply(body.get("doc"), body.get("base_version"),
                             bool(body.get("accept_latency_jump")), APPLY_WAIT_S,
                             replace_scenes=body.get("replace_scenes") is True)
            if r["ok"]:
                return 200, r
            return (422 if r["error"] == "invalid" else 409), r
        return 404, {"error": "inconnu"}

    @staticmethod
    def _extra_safe(v):
        """{id: [outils] | "all"} -> {id: [outils]} ; ValueError si malformé."""
        if v in (None, {}):
            return None
        if not isinstance(v, dict):
            raise ValueError
        out = {}
        for k, t in v.items():
            t = [cm.SAFE_ALL] if t == cm.SAFE_ALL or t is True else t
            if not isinstance(t, list) or any(x != cm.SAFE_ALL and x not in cm.SAFE_TOOLS for x in t):
                raise ValueError
            out[str(k)] = list(t)
        return out

    def _scenes(self, path, body):
        """Scènes et protections : codes stables + valeurs, jamais une phrase (l'interface traduit)."""
        only = body.get("only")
        try:
            if path in ("/scenes/recall", "/scenes/next", "/scenes/prev"):
                try:
                    extra = self._extra_safe(body.get("extra_safe"))
                except ValueError:
                    return 400, {"error": "bad_tools", "tools": list(cm.SAFE_TOOLS)}
                if only is not None and not (isinstance(only, list) and all(isinstance(i, str) for i in only)):
                    return 400, {"error": "bad_scope"}
                if path == "/scenes/recall":
                    ident = body.get("id") if body.get("id") not in (None, "") else body.get("number")
                    if ident in (None, ""):
                        return 400, {"error": "id_required"}
                    return 200, self.c.scene_recall(ident, extra_safe=extra, only=only)
                return 200, self.c.scene_step(1 if path == "/scenes/next" else -1, extra_safe=extra, only=only)
            if path == "/scenes/store":
                return 200, self.c.scene_store(number=body.get("number"), name=body.get("name"), fade_ms=body.get("fade_ms"),
                                               switch_at=body.get("switch_at"), scope=body.get("scope"), only=only,
                                               sid=body.get("id") or None)
            if path in ("/scenes/edit", "/scenes/delete"):
                if not body.get("id"):
                    return 400, {"error": "id_required"}
                if path == "/scenes/delete":
                    return 200, self.c.scene_delete(str(body["id"]), only=only)
                return 200, self.c.scene_edit(str(body["id"]), only=only, number=body.get("number"), name=body.get("name"),
                                              fade_ms=body.get("fade_ms"), switch_at=body.get("switch_at"))
            if path == "/scenes/defaults":
                return 200, self.c.set_scene_defaults(fade_ms=body.get("fade_ms"), switch_at=body.get("switch_at"))
            if path == "/safe":
                if not body.get("id") or "on" not in body:
                    return 400, {"error": "id_on_required"}
                return 200, self.c.set_safe(str(body["id"]), body.get("tools"), bool(body["on"]))
        except scn.SceneError as e:
            return e.status, dict(e.extra, error=e.code)
        return 404, {"error": "inconnu"}

    def _native_note_sets(self, tag, done):
        return native_note_sets(self.c, tag, done)

    def _native_atom_hook(self, body):
        return native_atom_hook(self.c, body)

    def _set(self, body):
        items = body.get("sets") if isinstance(body.get("sets"), list) else [body]
        done = []
        for it in items:
            if not isinstance(it, dict) or "path" not in it or "value" not in it:
                return 400, {"error": "path et value requis", "done": done}
            try:
                v = self.c.set(str(it["path"]), it["value"])
            except engine.StructureChange as e:
                return 409, {"error": "structure_change", "message": str(e), "path": it["path"],
                             "done": done}
            except ValueError as e:
                return 400, {"error": "invalid", "message": str(e), "errors": getattr(e, "errors", []), "path": it["path"],
                             "done": done}
            done.append({"path": it["path"], "value": v})
        if done and isinstance(body.get("gui"), str) and GUI_TAG_RE.match(body["gui"]):
            self._native_note_sets(body["gui"], done)
        if len(done) == 1 and "sets" not in body:
            return 200, {"ok": True, "path": done[0]["path"], "value": done[0]["value"]}
        return 200, {"ok": True, "done": done}


def _native_gestures(console):
    return getattr(getattr(console, "event_watch", None), "native", None)


def _port_names(console, eid):
    with console.cl:
        h = console._latest().plugin_host(eid)
    return {p["symbol"]: p.get("name") or p["symbol"] for p in (getattr(h, "params", None) or [])}


def native_note_sets(console, tag, done, now_ms=None):
    """/set with a native-interface tag: every accepted port value -> one step of its gesture (the value the console
    KEPT, bounded). Never raises: the set is made, a journal step can be lost."""
    nat = _native_gestures(console)
    if nat is None:
        return 0
    now = _now_ms() if now_ms is None else now_ms
    names, n = {}, 0
    for d in done:
        m = NATIVE_PORT_RE.match(str(d.get("path") or ""))
        if not m:
            continue
        subject, eid, sym = m.group(1), m.group(2), m.group(3)
        try:
            if eid not in names:
                names[eid] = _port_names(console, eid)
            nat.note(tag, subject, sym, names[eid].get(sym) or sym, _journal_value(d.get("value")), "port", now)
            n += 1
        except Exception:                                         # noqa: BLE001
            continue
    return n


def native_atom_hook(console, body):
    """Callback for atom_wire.exchange: a patch:Set the plugin accepted -> one step of its gesture. None when the
    exchange carries no valid native-interface tag and element path (then nothing is journaled)."""
    nat = _native_gestures(console)
    tag, epath, eid = body.get("gui"), body.get("path"), str(body.get("id") or "")
    if nat is None or not (isinstance(tag, str) and GUI_TAG_RE.match(tag)):
        return None
    m = NATIVE_ELEMENT_RE.match(epath) if isinstance(epath, str) else None
    if not m or m.group(2) != eid:
        return None

    def hook(prop, port, value):
        if prop:
            nat.note(tag, epath, prop, _short_uri(prop), _journal_value(value), "property", _now_ms())
        else:
            nat.note(tag, epath, port, port, _journal_value(value), "port", _now_ms())
    return hook


def _handler(get, post, open_stream=None, post_raw=None):
    class H(BaseHTTPRequestHandler):
        def _stream(self):
            """Flux PCM : HTTP/1.0, corps délimité par la fermeture. Un client lent perd de l'audio (file
            bornée côté hub) ; un client mort est détecté à l'écriture (délai de 5 s)."""
            code, cl = open_stream(self.path)
            if code != 200:
                self._send(code, cl)
                return
            try:
                self.connection.settimeout(5.0)
                self.send_response(200)
                self.send_header("Content-Type", LISTEN_CONTENT_TYPE.replace("channels=2", "channels=1") if cl.mono
                                 else LISTEN_CONTENT_TYPE)
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                while True:
                    data = cl.get(1.0)
                    if data is not None:
                        self.wfile.write(data)
            except OSError:
                pass
            finally:
                cl.close()
                self.close_connection = True

        def _send(self, code, obj):
            body = json.dumps(obj, default=str).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            lower_priority()
            try:
                if open_stream and self.path.split("?", 1)[0] == "/listen.pcm":
                    self._stream()
                    return
                self._send(*get(self.path))
            except Exception as e:
                self._send(500, {"error": "%s: %s" % (type(e).__name__, e)})

        def _raw(self):
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = -1
            limit = IDENT_BODY_LIMIT if self.path.split("?", 1)[0] == "/ident.pcm" else TALK_BODY_LIMIT
            if n < 0 or n > limit:
                self.close_connection = True
                self._send(413 if n > 0 else 400, {"error": "too_big" if n > 0 else "bad_length"})
                return
            code, obj = post_raw(self.path, self.rfile.read(n))
            if obj is None:
                self.send_response(code)
                self.send_header("Content-Length", "0")
                self.end_headers()
            else:
                self._send(code, obj)

        def do_POST(self):
            lower_priority()
            if post_raw and self.path.split("?", 1)[0] in ("/talk.pcm", "/ident.pcm"):
                try:
                    self._raw()
                except Exception as e:
                    self._send(500, {"error": "%s: %s" % (type(e).__name__, e)})
                return
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n) or b"{}")
            except Exception:
                self._send(400, {"error": "corps JSON invalide"})
                return
            try:
                self._send(*post(self.path, body))
            except Exception as e:
                self._send(500, {"error": "%s: %s" % (type(e).__name__, e)})

        def log_message(self, *a):
            pass
    return H


def serve(port, get, post, bind="", open_stream=None, post_raw=None):
    """Serveur HTTP THREADÉ (un fil par requête : un flux d'écoute ne bloque jamais le contrôle).
    Thread démon. Retourne le serveur (port 0 = éphémère : `.server_address`)."""
    srv = ThreadingHTTPServer((bind, port), _handler(get, post, open_stream, post_raw))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv
