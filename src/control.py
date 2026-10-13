"""Contrôle HTTP de la console (:8082) et métriques (:8080), sans dépendance à MXL.

`Control.get(path)` / `Control.post(path, body)` renvoient (code, objet JSON) : testables sans
socket. `serve(...)` en fait des serveurs HTTP. Les chemins sont ceux que le manifeste déclare dans
`control.endpoints` (le proxy de l'orchestrateur REFUSE tout autre chemin).

    GET  /state                état complet (structure, vumètres, latences, charge, compteurs)
    GET  /doc                  document vivant (canonique, réglages à chaud compris) SANS les états
                               momentanés pfl / talk ; /doc?live=1 les inclut
    GET  /mutables             liste vivante des tranches/bus coupables (options de macro)
    POST /set                  {path, value} ou {sets:[{path,value}]} -> valeur ACCEPTÉE
    POST /mute                 {id, on}
    POST /structure/validate   {doc, base_version?} -> document canonique ou erreurs
    POST /structure/apply      {doc, base_version, accept_latency_jump?}
"""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    from . import engine
except ImportError:
    import engine

APPLY_WAIT_S = 2.0
SERVED = ("/state", "/doc", "/mutables", "/set", "/mute", "/structure/validate", "/structure/apply")


class Control:
    def __init__(self, console, plugin_version="", hostname="", extra_state=None):
        self.c, self.version, self.hostname = console, plugin_version, hostname
        self.extra_state = extra_state or (lambda: {})

    # ------------------------------------------------------------------ lecture
    def state(self):
        s = self.c.state()
        s.update({"type": "audio_console", "plugin_version": self.version, "hostname": self.hostname})
        s.update(self.extra_state())
        return s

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
            # ?live=1 : l'état vivant complet (PFL et ORDRE tels qu'ils sont à cet instant)
            return 200, self.c.doc(live="live=1" in query.split("&"))
        if path == "/mutables":
            return 200, {"options": [{"value": k, "label": v["label"], "kind": v["kind"]}
                                     for k, v in self.c.mutable().items()]}
        return 404, {"error": "inconnu"}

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
        if path == "/structure/validate":
            r = self.c.validate(body.get("doc"), body.get("base_version"))
            return (200 if r["ok"] else (409 if r.get("error") == "stale_version" else 422)), r
        if path == "/structure/apply":
            r = self.c.apply(body.get("doc"), body.get("base_version"),
                             bool(body.get("accept_latency_jump")), APPLY_WAIT_S)
            if r["ok"]:
                return 200, r
            return (422 if r["error"] == "invalid" else 409), r
        return 404, {"error": "inconnu"}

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
                return 400, {"error": "invalid", "message": str(e), "path": it["path"], "done": done}
            done.append({"path": it["path"], "value": v})
        if len(done) == 1 and "sets" not in body:
            return 200, {"ok": True, "path": done[0]["path"], "value": done[0]["value"]}
        return 200, {"ok": True, "done": done}


def _handler(get, post):
    class H(BaseHTTPRequestHandler):
        def _send(self, code, obj):
            body = json.dumps(obj, default=str).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            try:
                self._send(*get(self.path))
            except Exception as e:
                self._send(500, {"error": "%s: %s" % (type(e).__name__, e)})

        def do_POST(self):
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


def serve(port, get, post, bind=""):
    """Serveur HTTP (thread démon). Retourne le serveur (port 0 = éphémère : `.server_address`)."""
    srv = ThreadingHTTPServer((bind, port), _handler(get, post))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv
