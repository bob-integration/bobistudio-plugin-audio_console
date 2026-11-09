#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Console audio modulaire — GABARIT MINCE.

Tout le code vit dans les modules poussés à côté de ce script (`files` du manifeste, sous
/opt/script/audio_console/) : console_model, dsp, engine, mxl_io, runtime, control. Ce fichier ne
fait que : décoder le noyau C (base64 -> /tmp, écriture atomique), refuser de démarrer s'il ne se
charge pas, importer les modules et lancer la console.

PAS DE REPLI NUMPY : un noyau absent ou inutilisable ne fait pas tourner la console « en moins
bien », il l'empêche de démarrer — et le DIT, sur :8080 et :8082, au lieu de laisser un conteneur
qui redémarre sans explication (ou pire, une console à une fraction de la cadence).

⚠ Gabarit `str.format` : trois substitutions seulement, toute accolade littérale est DOUBLÉE.
"""
import base64
import hashlib
import json
import os
import signal
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

CONFIG = {config}
HOSTNAME = "{hostname}"
PLUGIN_VERSION = "{plugin_version}"

# Chemins servis sur :8082 — LES MÊMES que control.endpoints du manifeste (src/control.py les
# sert ; la liste est répétée ici pour que le démarrage puisse comparer et le dire).
ENDPOINTS = ("/state", "/doc", "/mutables", "/solos", "/loudness", "/set", "/mute", "/structure/validate", "/structure/apply", "/plugins/catalog", "/plugins/params", "/plugins/save_state", "/plugins/atoms", "/meters", "/history", "/clips", "/scenes", "/scenes/store", "/scenes/recall", "/scenes/next", "/scenes/prev", "/scenes/edit", "/scenes/delete", "/scenes/defaults", "/safe", "/tools", "/tools/capture", "/tools/apply", "/events", "/latency", "/templates", "/templates/build")


def log(msg):
    print("audio_console: %s" % msg, flush=True)


def decode_kernel():
    """Décode audio_dsp.so.b64 en /tmp (fichier temporaire puis os.replace : jamais de .so tronqué
    vu par un autre processus). Retourne (chemin, infos). Lève si le CPU ne convient pas."""
    with open(os.path.join(HERE, "audio_dsp.so.b64"), "r") as f:
        raw = base64.b64decode(f.read())
    try:
        with open(os.path.join(HERE, "kernel.json")) as f:
            meta = json.load(f)
    except Exception:
        meta = {{"arch": "avx2"}}                  # à défaut, l'hypothèse de flotte (cf. build_dsp.sh)
    if meta.get("arch") == "avx2":
        flags = ""
        try:
            with open("/proc/cpuinfo") as f:
                flags = f.read()
        except OSError:
            pass
        if " avx2" not in flags:
            # un .so AVX2 se charge puis meurt en SIGILL au premier appel : refusé AVANT.
            # Remède : DSP_ARCH="" sh tools/make_kernel.sh (noyau scalaire).
            e = RuntimeError("kernel built for AVX2, this CPU has no AVX2")
            e.code = "kernel_needs_avx2"
            raise e
    sha = hashlib.sha256(raw).hexdigest()
    dest = os.path.join(tempfile.gettempdir(), "audio_dsp_%s.so" % sha[:12])
    fd, tmp = tempfile.mkstemp(dir=tempfile.gettempdir(), suffix=".so.part")
    with os.fdopen(fd, "wb") as f:
        f.write(raw)
    os.chmod(tmp, 0o755)
    os.replace(tmp, dest)
    return dest, {{"path": dest, "sha256": sha, "arch": meta.get("arch"), "bytes": len(raw)}}


def decode_plugin_host():
    """Décode bobi_plugin_host.b64 (l'hôte de plugins tiers) en /tmp, exécutable par tous : il se lance sous
    un uid dédié (bac à sable). Absent ou illisible : None — les inserts plugins passent alors sec, avec un
    code d'erreur, et la console tourne."""
    try:
        with open(os.path.join(HERE, "bobi_plugin_host.b64"), "r") as f:
            raw = base64.b64decode(f.read())
    except (OSError, ValueError):
        return None
    sha = hashlib.sha256(raw).hexdigest()
    dest = os.path.join(tempfile.gettempdir(), "bobi_plugin_host_%s" % sha[:12])
    fd, tmp = tempfile.mkstemp(dir=tempfile.gettempdir(), suffix=".part")
    with os.fdopen(fd, "wb") as f:
        f.write(raw)
    os.chmod(tmp, 0o755)
    os.replace(tmp, dest)
    return dest


def _serve(port, get, post):
    class H(BaseHTTPRequestHandler):
        def _send(self, code, obj):
            body = json.dumps(obj, default=str).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self._send(*get(self.path))

        def do_POST(self):
            self._send(*post(self.path))

        def log_message(self, *a):
            pass
    srv = HTTPServer(("", port), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def serve_failure(code, detail, info, block, errors=None):
    """Console impossible à démarrer : l'erreur est publiée, le processus reste vivant. `error_code` est STABLE
    (l'interface le traduit : plugin.audio_console.start.<code>) ; `error` = le détail technique ; `errors` =
    les erreurs de validation du document (codes et valeurs, cf. console_model._err)."""
    log("start refused [%s]: %s" % (code, detail))
    payload = {{"error_code": code, "error": detail, "errors": errors or [], "running": False, "fps": 0,
               "plugin_version": PLUGIN_VERSION, "hostname": HOSTNAME, "kernel": info}}
    get = lambda p: (200, payload)
    post = lambda p: (503, payload)
    s1 = _serve(int(CONFIG.get("metrics_port", 8080)), get, post)
    s2 = _serve(int(CONFIG.get("control_port", 8082)), get, post)
    if not block:
        return {{"failed": detail, "code": code, "servers": (s1, s2)}}
    while True:
        time.sleep(3600)


def main(block=True):
    info = {{"ok": False}}
    try:
        so_path, info = decode_kernel()
        from audio_console import console_model as cm
        from audio_console import dsp, runtime, mxl_io, control
        dsp_obj = dsp.load(so_path)
        from audio_console import plugin_host
        host_bin = decode_plugin_host()
        if host_bin:
            plugin_host.HOST_BIN = host_bin
        info["plugin_host"] = bool(host_bin)
        # AVANT la console : son constructeur lance déjà les hôtes des inserts (priorité juste sous le fil audio ;
        # cœurs dédiés : la console épinglée sur le premier cœur, ses fils à venir en héritent)
        plugin_host.set_console_rt_priority(int(CONFIG.get("rt_priority", 10) or 0))
        pc = plugin_host.setup_plugin_cores(int(CONFIG.get("plugin_cores", 0) or 0))
        if pc.get("error"):
            log("plugin cores: %s (cpuset %s, %d asked) - plugins stay on the console core"
                % (pc["error"], pc.get("cpuset"), pc["requested"]))
        elif pc.get("plugin_cpus"):
            log("plugin cores: console on CPU %s, plugin hosts on %s" % (pc["console_cpu"], pc["plugin_cpus"]))
        if pc.get("audio_cpu") is not None:
            log("audio thread alone on CPU %s, console threads on CPU %s" % (pc["audio_cpu"], pc["console_cpu"]))
        info["ok"] = True
        info["abi"] = dsp.ABI
    except Exception as e:
        return serve_failure(getattr(e, "code", "kernel_unavailable"), "%s: %s" % (type(e).__name__, e), info, block)
    lib = cm.load_library(os.path.join(HERE, "modules.json"))
    doc = CONFIG.get("console")
    try:
        import bobimxl
        grain = bobimxl.audio_grain(CONFIG, 48000) if hasattr(bobimxl, "audio_grain") else 48
        io = mxl_io.Io(bobimxl, os.environ.get("MXL_DOMAIN") or "/dev/shm/mxl", log=log, grain=grain)
        # fil audio : "python" (défaut) ou "c" (tools/audio_rt.c) — réglage caché, refus du C = repli dit
        cons = runtime.Console(io, dsp_obj, lib, doc, HOSTNAME, kernel=info, log=log,
                               audio_thread=str(CONFIG.get("audio_thread") or "c"))
        cons.set_rt_priority(int(CONFIG.get("rt_priority", 10) or 0))     # fil audio temps réel (0 = normal ; 10 par défaut, banc A/B 2026-10-17)
        # Intervalle de bascule du verrou global de Python (5 ms par défaut) : plus court, le fil audio récupère
        # le verrou plus vite quand un fil de requête le tient (mesure 2026-10-17)
        sw_ms = float(CONFIG.get("gil_switch_ms", 5) or 5)
        sys.setswitchinterval(max(0.0005, min(0.005, sw_ms / 1000.0)))
    except Exception as e:
        errs = getattr(e, "errors", None)
        return serve_failure("document_refused" if errs else "start_failed", "%s: %s" % (type(e).__name__, e),
                             info, block, errs)

    def _sigbus(signum, frame):
        io.bus_error.set()                 # les flux sont rouverts au prochain bloc (jamais mourir ici)
    try:
        signal.signal(signal.SIGBUS, _sigbus)
    except ValueError:                     # hors thread principal (tests)
        pass
    # fil audio C : sa garde SIGBUS doit être installée APRÈS signal.signal ci-dessus (sinon « déplacée » : repli dit)
    cons.dsp.r128_async = True
    cons.select_audio_thread()
    ctl = control.Control(cons, PLUGIN_VERSION, HOSTNAME)
    if set(ENDPOINTS) != set(control.SERVED):
        log("WARNING: script and control.py endpoints differ: %s" % sorted(set(ENDPOINTS) ^ set(control.SERVED)))
    threading.Thread(target=cons.run_forever, daemon=True).start()
    threading.Thread(target=cons.run_pacer, daemon=True).start()
    threading.Thread(target=cons.run_janitor, daemon=True).start()   # plans retirés, ramasse-miettes hors du fil audio
    threading.Thread(target=cons.run_history, daemon=True).start()   # historique de niveau (GET /history)
    threading.Thread(target=cons.run_events, args=(PLUGIN_VERSION,), daemon=True).start()   # événements (GET /events)
    control.warm_catalog()                                           # liste des plugins prête avant la 1re ouverture du sélecteur
    ok = lambda p: (200, {{"ok": True, "ignored": True}})
    s1 = control.serve(int(CONFIG.get("metrics_port", 8080)), lambda p: (200, ctl.metrics()),
                       lambda p, b: ok(p))
    s2 = control.serve(int(CONFIG.get("control_port", 8082)), ctl.get, ctl.post,
                       open_stream=ctl.open_listen, post_raw=ctl.post_raw)
    log("%s started: %d strip(s), %d bus(es), block %d, kernel %s"
        % (PLUGIN_VERSION, len(cons.doc()["strips"]), len(cons.doc()["buses"]),
           cons.plan.B, info.get("arch")))
    if not block:
        return {{"console": cons, "control": ctl, "io": io, "servers": (s1, s2)}}
    while True:
        time.sleep(3600)


if __name__ == "__main__":
    main()
