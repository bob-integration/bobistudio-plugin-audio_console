# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Internal events of the console, published on `GET /events?since=<ms>` for the orchestrator's operations journal.

Contract: docs/reference/PLUGIN_JOURNAL.md § 6 (orchestrator repository). What the orchestrator cannot see going
through its proxy: start, real-time scheduling refused, late audio blocks, input flows lost / restored, clips.

    GET /events?since=<ms>  ->  {"boot", "rev", "now", "keep_s", "events": [{"seq", "ts", "end"?, "code", "level",
                                 "subject"?, "label"?, "params"?, "n"?}]}
    /state                  ->  {..., "event_rev": rev}

Rules (all tested in tests/verif_console_events.py):
- (boot, seq) is the key: `seq` strictly increases inside a `boot`. ★ `boot` names the SEQUENCE, not the process:
  drawn when the sequence is born (start without a state volume, or first start with one) and kept WITH it on the
  volume. Events reloaded after a restart are served again under the key they were first published with, so the
  orchestrator never counts them twice; a restart is visible as the `started` event. Every add is written to disk
  BEFORE it becomes visible (same lock), and a reload jumps `seq` by SEQ_RELOAD_GAP: an event served but lost by a
  failed write can never have its key reused by a different one.
- `input_late` (2026-10-28) replaces `input_lost` when the cause is measured: the source delivers after the read point
  of its calage group (flow `arrival.state` "late", runtime.arrival_verdict). Same episode, closed by input_restored.
- An event never changes once published. An episode is published when it CLOSES (ts, end, n) — late blocks, clips —
  or as two events (input_lost, then input_restored).
- `since` filters on `end` for an episode, on `ts` otherwise (same as /clips).
- 24 h kept, EVENT_MAX at most. On the state volume when it exists (written as tmp + os.replace, like clips.json);
  without it: memory only — the directory is NEVER created here.

★ NOTHING HERE RUNS IN THE AUDIO PATH. `EventWatch.tick` reads counters the console already publishes (late_blocks,
flow states, real-time state, the clip log) from a low-priority control thread (`Console.run_events`, 1 Hz).
"""
import json
import os
import secrets
import threading
import time

EVENT_KEEP_S = 86400            # 24 h sliding (same as the clip log)
EVENT_MAX = 5000                # memory / disk guard
EVENT_FILE = "/var/lib/bobi/events.json"
SEQ_RELOAD_GAP = 10000          # seq jump at reload (an event served but not written cannot see its key reused)
LEVELS = ("info", "warning", "error")
# Closed vocabulary; each code has `plugin.audio_console.event.<code>` in i18n/{fr,en}.json, fed by `params` + `label`
CODES = ("started", "rt_refused", "late_blocks", "input_lost", "input_late", "input_restored", "clip", "native_set")

LATE_QUIET_MS = 10000           # late-block episode closed after 10 s without a new late block
INPUT_GRACE_MS = 10000          # a flow never read OK this long after being wired: input_lost (state "absent"/"silent")
CLIP_CLOSE_MS = 3000            # a clip is closed when its end is older than this (ClipLog merges within 1 s)
LOST_STATES = ("silent", "absent")   # mxl_io / audio_rt flow states; "late" (< 2 s without data) is not a loss
NATIVE_QUIET_MS = 1500          # a native-interface gesture ends 1.5 s after its last set (a knob held still, released)
NATIVE_MAX_MS = 300000          # … or after 5 min of uninterrupted turning: one line per 5 min, never one per set
NATIVE_OPEN_MAX = 256           # gestures open at once (all sessions); beyond, the oldest is closed now


def _now_ms():
    return int(time.time() * 1000)


class EventLog:
    def __init__(self, path=EVENT_FILE, now_ms=None):
        self.lock = threading.Lock()
        self.path = path
        self.boot, self.seq, self.rev, self.ev, self.clip_mark = None, 0, 0, [], None
        self.save_errors = 0
        now = _now_ms() if now_ms is None else now_ms
        try:
            with open(path) as f:
                raw = json.load(f)
            if isinstance(raw.get("boot"), str) and raw["boot"]:
                cut = now - EVENT_KEEP_S * 1000
                self.ev = [e for e in raw.get("events", []) if isinstance(e, dict) and isinstance(e.get("seq"), int)
                           and (e.get("end") or e.get("ts") or 0) >= cut][-EVENT_MAX:]
                self.boot = raw["boot"]
                last = max([int(raw.get("seq") or 0)] + [e["seq"] for e in self.ev])
                self.seq = last + SEQ_RELOAD_GAP
                self.rev = int(raw.get("rev", 0)) + 1
                cm = raw.get("clip_mark")
                self.clip_mark = int(cm) if isinstance(cm, (int, float)) else None
        except (OSError, ValueError, TypeError, AttributeError):
            pass
        if self.boot is None:
            self.boot = secrets.token_hex(4)

    def persistent(self):
        return os.path.isdir(os.path.dirname(self.path) or ".")

    def add(self, code, level="info", subject=None, label=None, params=None, n=None, ts=None, end=None, now_ms=None):
        return self.add_many([dict(code=code, level=level, subject=subject, label=label, params=params, n=n, ts=ts,
                                   end=end)], now_ms=now_ms)[0]

    def add_many(self, items, now_ms=None):
        """Publishes events (one disk write for the batch). Unknown code / level: ValueError (programming error)."""
        now = _now_ms() if now_ms is None else now_ms
        out = []
        with self.lock:
            for it in items:
                if it.get("code") not in CODES or it.get("level", "info") not in LEVELS:
                    raise ValueError("event: unknown code or level %r / %r" % (it.get("code"), it.get("level")))
                self.seq += 1
                e = {"seq": self.seq, "ts": int(now if it.get("ts") is None else it["ts"]), "code": it["code"],
                     "level": it.get("level") or "info"}
                if it.get("end") is not None:
                    e["end"] = int(it["end"])
                for k in ("subject", "label"):
                    if it.get(k) not in (None, ""):
                        e[k] = str(it[k])
                if it.get("params"):
                    e["params"] = dict(it["params"])
                if it.get("n") is not None:
                    e["n"] = int(it["n"])
                self.ev.append(e)
                out.append(dict(e))
            if out:
                self._prune(now)
                self.rev += 1
                self._save()
        return out

    def set_clip_mark(self, mark):
        with self.lock:
            self.clip_mark = int(mark)

    def _prune(self, now):
        cut = now - EVENT_KEEP_S * 1000
        if self.ev and (self.ev[0].get("end") or self.ev[0]["ts"]) < cut:
            self.ev = [e for e in self.ev if (e.get("end") or e["ts"]) >= cut]
        if len(self.ev) > EVENT_MAX:
            self.ev = self.ev[-EVENT_MAX:]

    def _save(self):
        if not self.persistent():
            return
        tmp = self.path + ".part"
        try:
            with open(tmp, "w") as f:
                json.dump({"boot": self.boot, "seq": self.seq, "rev": self.rev, "clip_mark": self.clip_mark,
                           "events": self.ev}, f)
            os.replace(tmp, self.path)
        except OSError:
            self.save_errors += 1

    def get(self, since_ms=0, now_ms=None):
        now = _now_ms() if now_ms is None else now_ms
        with self.lock:
            self._prune(now)
            ev = [dict(e) for e in self.ev if (e.get("end") or e["ts"]) >= since_ms]
            return {"boot": self.boot, "rev": self.rev, "now": int(now), "keep_s": EVENT_KEEP_S, "events": ev}


class NativeGestures:
    """Sets made in a plugin's NATIVE interface (plugin plugin_gui, 2026-10-18), grouped into ONE event per gesture.

    The interface writes a value at every step of a drag (dozens per second) and a patch:Set at every step of a
    file or mode change: none of them may reach the operations journal one by one (operator's rule: never a
    continuous gesture, one setting = one line). A gesture is (session tag, element, port or property); it closes
    NATIVE_QUIET_MS after its last set, or after NATIVE_MAX_MS of uninterrupted change, and becomes
    {code: native_set, subject: element path, label: port name / property, ts: first set, end: last set,
     params: {gui: tag, port | property, value: the LAST value, steps: number of sets}} — no `n`: the line is ONE
    setting, not a repeated fact.
    The tag is the session's (not secret): the orchestrator, which gave it at /open, names the user — the console
    only carries it. `note` runs in the control threads (one per HTTP request), `flush` in the event thread: locked.
    Pure otherwise: no clock, no I/O."""

    def __init__(self):
        self.lock = threading.Lock()
        self.open = {}                           # (tag, subject, key) -> gesture
        self._pending = []                       # closed early (room), published at the next flush

    def note(self, tag, subject, key, label, value, kind, now_ms):
        out = []
        with self.lock:
            g = self.open.get((tag, subject, key))
            if g is None:
                if len(self.open) >= NATIVE_OPEN_MAX:
                    oldest = min(self.open, key=lambda k: self.open[k]["last"])
                    out.append(self._event(oldest, self.open.pop(oldest)))
                g = self.open[(tag, subject, key)] = {"ts": now_ms, "last": now_ms, "n": 0, "label": label,
                                                      "kind": kind, "value": None}
            g["last"] = now_ms
            g["n"] += 1
            g["value"] = value
            if label:
                g["label"] = label
            self._pending.extend(out)

    def flush(self, now_ms):
        """Events of the gestures that ended (quiet, or too long), plus any closed early for room."""
        with self.lock:
            out, self._pending = self._pending, []
            for k in [k for k, g in self.open.items()
                      if now_ms - g["last"] >= NATIVE_QUIET_MS or g["last"] - g["ts"] >= NATIVE_MAX_MS]:
                out.append(self._event(k, self.open.pop(k)))
        return sorted(out, key=lambda e: (e["ts"], e["end"]))

    @staticmethod
    def _event(k, g):
        tag, subject, key = k
        params = {"gui": tag, g["kind"]: key, "steps": g["n"]}
        if g["value"] is not None:
            params["value"] = g["value"]
        return {"code": "native_set", "level": "info", "subject": subject, "label": g["label"] or key,
                "ts": g["ts"], "end": g["last"], "params": params}


class EventWatch:
    """Turns published counters into events. `tick(snap, now_ms)`, snap = {
        "late_blocks": int, "reanchors": int,
        "inputs": {flow: {"state": "ok"|"late"|"silent"|"absent", ...}},   (mxl_io.FlowIn.info / audio_rt.inputs_info)
        "flows": {flow: (subject, label)},                                  (flows the plan in service reads)
        "rt": {"requested": int, "ok": bool, "error": str|None}}
    Pure: no clock, no thread, no I/O except the EventLog it writes to."""

    def __init__(self, log, clips=None):
        self.log, self.clips = log, clips
        self.late_prev = self.reanchor_prev = None
        self.late_ep = None                      # {"ts", "last", "n", "reanchors"}
        self.flows = {}                          # flow -> {"since", "ok_seen", "lost", "lost_at"}
        self.rt_done = False
        self.native = NativeGestures()           # sets made in the native interfaces (fed by control.py)
        if clips is not None and log.clip_mark is None:
            # first run with this log: clips already in the clip log are history, not news
            _rev, ev = clips.get(0)
            log.set_clip_mark(max([e.get("end", 0) for e in ev] + [0]))

    def started(self, version, audio_thread=None, now_ms=None):
        p = {"version": str(version or "")}
        if audio_thread:
            p["audio_thread"] = str(audio_thread)
        return self.log.add("started", "info", params=p, now_ms=now_ms)

    def tick(self, snap, now_ms):
        out = []
        out += self._late(snap, now_ms)
        out += self._inputs(snap, now_ms)
        out += self._rt(snap)
        out += self._clips(now_ms)
        out += self.native.flush(now_ms)
        return self.log.add_many(out, now_ms=now_ms) if out else []

    # -- late blocks: one event per episode, published when it closes ----------------------------------
    def _late(self, snap, now):
        late, rean = snap.get("late_blocks"), snap.get("reanchors") or 0
        out = []
        if not isinstance(late, int):
            return out
        if self.late_prev is None or late < self.late_prev:     # first look (start transients not counted) / reset
            self.late_prev, self.reanchor_prev = late, rean
            return out
        d, dr = late - self.late_prev, max(0, rean - (self.reanchor_prev or 0))
        self.late_prev, self.reanchor_prev = late, rean
        if d > 0:
            if self.late_ep is None:
                self.late_ep = {"ts": now, "last": now, "n": 0, "reanchors": 0}
            self.late_ep["last"] = now
            self.late_ep["n"] += d
            self.late_ep["reanchors"] += dr
        elif self.late_ep is not None and now - self.late_ep["last"] >= LATE_QUIET_MS:
            ep, self.late_ep = self.late_ep, None
            out.append({"code": "late_blocks", "level": "warning", "ts": ep["ts"], "end": ep["last"], "n": ep["n"],
                        "params": {"blocks": ep["n"], "duration_s": round((ep["last"] - ep["ts"]) / 1000.0, 1),
                                   "reanchors": ep["reanchors"]}})
        return out

    # -- input flows: input_lost / input_restored -------------------------------------------------------
    def _inputs(self, snap, now):
        out = []
        wanted = snap.get("flows") or {}
        states = snap.get("inputs") or {}
        for f in list(self.flows):
            if f not in wanted:                  # unwired / rewired: not a loss
                del self.flows[f]
        for f, (subject, label) in wanted.items():
            t = self.flows.get(f)
            if t is None:
                t = self.flows[f] = {"since": now, "ok_seen": False, "lost": False, "lost_at": None}
            st = (states.get(f) or {}).get("state") or "absent"
            arr = (states.get(f) or {}).get("arrival") or {}
            base = {"subject": subject or f, "label": label or f}
            if arr.get("state") == "late" and not t["lost"]:
                # la CAUSE est connue (2026-10-28) : la source livre après le point de lecture de son groupe de calage.
                # Publié à la place d'input_lost (même épisode, clos par input_restored), avec le réglage qui manque.
                out.append(dict(base, code="input_late", level="warning",
                                params={"flow": f, "lag_ms": arr.get("lag_ms"), "read_point_ms": arr.get("read_point_ms"),
                                        "suggested_ms": arr.get("suggested_delay_ms"),
                                        "beyond_max": bool(arr.get("beyond_max")),
                                        "group": ", ".join(arr.get("group_labels") or arr.get("groups") or [])}))
                t.update(lost=True, lost_at=now)
                continue
            if st == "ok":
                if t["lost"]:
                    out.append(dict(base, code="input_restored", level="info",
                                    params={"flow": f, "lost_s": round((now - t["lost_at"]) / 1000.0, 1)}))
                t.update(ok_seen=True, lost=False, lost_at=None)
            elif st in LOST_STATES and not t["lost"] and (t["ok_seen"] or now - t["since"] >= INPUT_GRACE_MS):
                out.append(dict(base, code="input_lost", level="warning",
                                params={"flow": f, "state": st, "at_start": not t["ok_seen"]}))
                t.update(lost=True, lost_at=now)
        return out

    # -- real-time scheduling refused: once per boot ----------------------------------------------------
    def _rt(self, snap):
        rt = snap.get("rt") or {}
        if self.rt_done or not rt.get("error"):
            return []
        self.rt_done = True
        return [{"code": "rt_refused", "level": "warning",
                 "params": {"error": str(rt["error"]), "priority": int(rt.get("requested") or 0)}}]

    # -- clips: a CLOSED entry of the clip log (runtime.ClipLog) becomes an event ------------------------
    def _clips(self, now):
        if self.clips is None:
            return []
        mark = self.log.clip_mark or 0
        _rev, ev = self.clips.get(mark + 1)
        done = sorted((e for e in ev if e.get("end", 0) > mark and e.get("end", 0) <= now - CLIP_CLOSE_MS),
                      key=lambda e: (e["end"], e.get("start", 0)))
        if not done:
            return []
        self.log.set_clip_mark(done[-1]["end"])
        return [{"code": "clip", "level": "warning", "subject": e.get("id"), "label": e.get("label") or e.get("id"),
                 "ts": e.get("start", e["end"]), "end": e["end"], "n": e.get("n", 1),
                 "params": {"peak_db": e.get("max"),
                            "duration_s": round((e["end"] - e.get("start", e["end"])) / 1000.0, 1)}}
                for e in done]
