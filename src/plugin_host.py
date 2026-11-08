# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Engine side of a third-party plugin insert: the sealed shared segment, the sandboxed co-process
(`bobi_plugin_host run`), and the block exchange (tools/plugin_shm.h is the contract; offsets below are
compared to it and to the host binary by tests/verif_console_plugins_tiers.py).

TRUST RULE (plugin_shm.h): everything in the segment may have been written by third-party code. Nothing read
from it decides a size, a pointer, a pid or a counter here: sequence numbers, generation, pid and counters
live in this object; `done` / `out_seq` are compared for EQUALITY with our own sequence number; the output is
COPIED, then checked for finiteness on the copy; parameter descriptions and error text are sanitised.

The block exchange itself exists ONCE, in C: `dsp_plugin_run` (tools/audio_plan.c), called by both executors of
the plan and by `process` here. This module owns the life cycle: segment, private state `pst`, spawn, description,
values, state, supervision (restart after a crash or a watchdog kill, with back-off; a definitive error — plugin
absent, feature missing, sandbox incomplete — is not retried).
"""
import ctypes
import json
import math
import mmap
import os
import re
import struct
import subprocess
import threading
import time

import numpy as np

# --- mirror of tools/plugin_shm.h -------------------------------------------------------------------
PLUG_MAGIC = 0x31485042
PLUG_PROTO = 3
PLUG_MAXB = 1024
PLUG_MAXCH = 2
PLUG_MAXP = 4096
PLUG_SYM = 48
PLUG_STATE_MAX = 1 << 20
PLUG_ERR = 256
PO_MAGIC, PO_PROTO, PO_SIZE, PO_BLOCK, PO_NCH, PO_RATE, PO_GEN = 0, 4, 8, 12, 16, 20, 24
PO_REQ, PO_DONE, PO_OUT_SEQ, PO_HOST_READY, PO_LATENCY, PO_STATUS, PO_NPARAMS = 64, 128, 132, 136, 140, 144, 148
PO_PROC_LAST, PO_PROC_MAX, PO_QUAL_P999, PO_QUAL_MAX = 152, 160, 168, 176
PO_CMD_SEQ, PO_CMD, PO_CMD_ACK, PO_CMD_RC = 184, 188, 192, 196
PO_PARAMS_GEN, PO_PARAMS_ACK, PO_STATE_LEN, PO_SANDBOX, PO_BLOCKS = 200, 204, 208, 212, 216
PO_LAT_MEAS, PO_PLUG_AIN, PO_PLUG_AOUT, PO_PLUG_BLOCK, PO_REBLOCK_LAT, PO_ERRMSG = 224, 228, 232, 236, 240, 256
PO_HOST_WORK = 248     # u64 host: ns of its OWN per-block work (values applied + published), summed
PO_IN = 512
PO_OUT = PO_IN + PLUG_MAXCH * PLUG_MAXB * 4
PO_VALUES = PO_OUT + PLUG_MAXCH * PLUG_MAXB * 4
PO_INFO = PO_VALUES + PLUG_MAXP * 4
PLUG_INFO_SIZE = 128
PO_PARAM_OUT = PO_INFO + PLUG_MAXP * PLUG_INFO_SIZE
PO_VALUES_SET = PO_PARAM_OUT + PLUG_MAXP * 4   # u8[MAXP]: set to 1 AFTER values[k] (the host applies flagged ports only)
PO_STATE = PO_VALUES_SET + PLUG_MAXP
# atom transport (protocol 2): plugin <-> native interface messages (plugin_shm.h, src/atom_wire.py)
PO_ATOM = PO_STATE + PLUG_STATE_MAX
PO_A_SUB_UNTIL, PO_A_OUT_W, PO_A_OUT_DROP, PO_A_OUT_R = PO_ATOM, PO_ATOM + 8, PO_ATOM + 12, PO_ATOM + 16
PO_A_IN_W, PO_A_IN_R, PO_A_IN_BAD, PO_A_URID_N = PO_ATOM + 20, PO_ATOM + 24, PO_ATOM + 28, PO_ATOM + 32
PO_A_URID_USED, PO_A_NPORTS, PO_A_OUT_COPIED, PO_A_PORTS = PO_ATOM + 36, PO_ATOM + 40, PO_ATOM + 44, PO_ATOM + 64
PLUG_ATOM_PORT_SIZE, PLUG_MAX_ATOM_PORTS = 64, 8
PO_ATOM_OUT = PO_ATOM + 1024
PLUG_ATOM_OUT_RING = 512 * 1024
PO_ATOM_IN = PO_ATOM_OUT + PLUG_ATOM_OUT_RING
PLUG_ATOM_IN_RING = 64 * 1024
PO_URIDS = PO_ATOM_IN + PLUG_ATOM_IN_RING
PLUG_URIDS_SIZE = 64 * 1024
PLUG_ATOM_REC_MAX_OUT, PLUG_ATOM_REC_MAX_IN, PLUG_ATOM_OUT_BLOCK_MAX = 128 * 1024, 16 * 1024, 64 * 1024
PLUG_URI_MAX = 1024
REC_WRAP = 0xFFFFFFFF
PLUG_SHM_SIZE = ((PO_URIDS + PLUG_URIDS_SIZE) + 4095) & ~4095

PLUG_PF_OUTPUT, PLUG_PF_TOGGLED, PLUG_PF_INTEGER, PLUG_PF_ENUM, PLUG_PF_LOG = 1, 2, 4, 8, 16
PLUG_PF_MASK = 31
PLUG_ST_READY = 1
PLUG_ST_DESCRIBED = 2           # ports described, the host waits for the engine's values
PLUG_ST_ERRORS = {100: "sandbox", 101: "lilv", 102: "not_found", 103: "feature", 104: "instantiate",
                  105: "ports", 106: "state", 107: "shm"}
DEFINITIVE = {"sandbox", "lilv", "not_found", "feature", "ports", "state", "shm"}   # never retried
RESTART_BACKOFF_S = (1, 2, 5, 10, 30)
PLUG_CMD_SAVE_STATE = 1
PLUG_OK, PLUG_DRY_LATE, PLUG_DRY_BUSY, PLUG_DRY_NOHOST, PLUG_DRY_NAN = 0, 1, 2, 3, 4
PLUG_WD_BLOCKS = 10
(PST_SEQ, PST_PENDING, PST_BUSY_RUN, PST_PID, PST_GEN, PST_SEEN_GEN, PST_BUDGET_NS, PST_OK, PST_DRY_LATE,
 PST_DRY_BUSY, PST_DRY_NOHOST, PST_DRY_NAN, PST_KILLS, PST_RT_LAST, PST_RT_MAX, PST_LAST, PST_WD_BLOCKS,
 PST_SUBMITTED) = range(18)
PST_N = 24
PLUG_SB_MANDATORY = 1 | 2 | 4 | 8 | 16 | 32 | 128      # env, fds, rlimit, uid, nnp, landlock fs, seccomp
# -----------------------------------------------------------------------------------------------------

_libc = ctypes.CDLL(None, use_errno=True)
_libc.syscall.restype = ctypes.c_long
SYS_FUTEX = 202
FUTEX_WAKE = 1
FUTEX_WAIT_BITSET = 9                 # absolute deadline, CLOCK_MONOTONIC
F_ADD_SEALS = 1033
F_SEAL_SEAL, F_SEAL_SHRINK, F_SEAL_GROW = 1, 2, 4

# Real time (2026-10-18). The console's audio thread runs SCHED_FIFO at rt_priority; every host serves at the priority
# just below (floor 1) and its plugin may create real-time threads up to it, never above the audio thread (the host
# sets RLIMIT_RTPRIO = ceiling before dropping its privileges, and RLIMIT_RTTIME as the guard: a plugin thread that
# runs 200 ms of real-time CPU without blocking gets SIGXCPU, 300 ms SIGKILL — host/src/sandbox.rs). Console not
# real time: ceiling 0, no plugin thread may be either. Read at EACH spawn: a restart takes the current value.
RT_CEILING = 0
SCHED_POLICIES = {0: "other", 1: "fifo", 2: "rr", 3: "batch", 5: "idle", 6: "deadline"}


def rt_ceiling_for(console_prio):
    """Host priority for a console audio thread at `console_prio` (0 = not real time)."""
    p = int(console_prio or 0)
    return max(1, p - 1) if p > 0 else 0


def set_console_rt_priority(console_prio):
    global RT_CEILING
    RT_CEILING = rt_ceiling_for(console_prio)
    return RT_CEILING


# Dedicated plugin cores (2026-10-18, setting « plugin_cores »). The orchestrator reserves 1 + n cores for the
# container (app/core_pool.py, exclusive); the console keeps the FIRST for itself (every console thread pinned there)
# and the hosts are pinned to the others. The audio thread still waits for every plugin block synchronously inside
# its 5 ms: no latency is added, the plugins of one block still run one after the other. What a dedicated core
# changes is the BUDGET: the audio thread sleeps while it waits, so the time a plugin takes no longer eats into the
# console core's share for its normal threads; the common deadline goes from 2 ms (40 % of a 5 ms block, the plugin
# and the console share one core) to DEDICATED_BUDGET_FRACTION of the block — what is left covers the console's own
# block work (compute_ms, measured 0.3 to 0.6 ms) and the output margin.
# On the console core the budget is a SHARE of the block too (2026-11-07): it was a fixed 2 ms — 40 % of the 5 ms
# block it was chosen for, but TWICE a 1 ms block (low-latency preset): a slow plugin made the block late instead of
# passing it dry. SHARED_BUDGET_NS stays the value at the default block (240 / 48 kHz).
SHARED_BUDGET_FRACTION = 0.4
SHARED_BUDGET_NS = 2_000_000
DEDICATED_BUDGET_FRACTION = 0.7
# Audio thread ALONE on its CPU (2026-11-08, 0.4.173). Measured on dell-1, the same 34-strip console at 48 / 72, its
# core reserved and checked thread by thread: every thread on one CPU = 13 late blocks / 10 min; the audio thread alone
# on that CPU and the 10 Python threads on its HT sibling = 1. Being SCHED_FIFO is not enough: a Python thread on the
# same CPU still delays its wakeup (syscalls, locks it waits for). So when the cpuset holds ONE CPU MORE than 1 + n
# (the orchestrator adds the sibling of a whole physical core), the first is the audio thread's alone, the second
# takes every other console thread, the rest go to the plugin hosts as before.
CORES = {"requested": 0, "console_cpu": None, "plugin_cpus": [], "audio_cpu": None, "audio_tid": None,
         "error": None}
_LIVE = []                              # hosts alive in this process (for the core choice)


def setup_plugin_cores(n, affinity=None, pin=True):
    """Splits the container's cores. cpuset of EXACTLY 1 + n cores (what the orchestrator reserved): the first for the
    console, the next `n` for the plugin hosts. 2 + n cores: the first for the audio thread ALONE (`audio_cpu`, see
    pin_audio_thread), then the console, then the hosts. Anything else (shared pool fallback, allocation refused, old
    container) keeps everything on the console's cores and SAYS why (CORES["error"]) when hosts were asked. `pin`:
    pins every thread of this process to the console core (call it before the console starts its threads: later ones
    inherit)."""
    n = max(0, int(n or 0))
    cpus = sorted(affinity if affinity is not None else os.sched_getaffinity(0))
    CORES.update(requested=n, console_cpu=None, plugin_cpus=[], audio_cpu=None, audio_tid=None, error=None,
                 cpuset=cpus)
    if len(cpus) == n + 2:
        audio, cpus = cpus[0], cpus[1:]
    elif len(cpus) == n + 1 and n:
        audio = None
    else:
        if n:
            CORES["error"] = "cpuset_mismatch"        # cpus counted, not the n + 1 asked: nothing is split
        return CORES
    CORES.update(console_cpu=cpus[0], plugin_cpus=cpus[1:], audio_cpu=audio)
    if pin:
        try:
            for tid in os.listdir("/proc/self/task"):
                os.sched_setaffinity(int(tid), {cpus[0]})
        except OSError as e:
            CORES.update(console_cpu=None, plugin_cpus=[], audio_cpu=None, error="pin_failed: %s" % e.strerror)
    return CORES


def task_ids():
    """Thread ids of this process (to find the audio thread a start just created)."""
    try:
        return {int(t) for t in os.listdir("/proc/self/task")}
    except OSError:
        return set()


def pin_audio_thread(before=None, timeout_s=1.0, _tasks=task_ids, _set=os.sched_setaffinity, _sleep=None):
    """Moves the audio thread ALONE onto `audio_cpu` (no-op without one). `before` = task_ids() taken just before
    the C thread was started: the thread created since is the audio thread. `before=None`: the CALLING thread is the
    audio thread (Python loop). Not found within `timeout_s`, or refused: said in CORES["error"], the thread stays on
    the console CPU (the old layout, never worse)."""
    cpu = CORES.get("audio_cpu")
    if cpu is None:
        return None
    try:
        if before is None:
            _set(0, {cpu})
            CORES["audio_tid"] = threading.get_native_id()
            return CORES["audio_tid"]
        import time as _t
        sleep = _sleep or _t.sleep
        end = _t.monotonic() + timeout_s
        while True:
            new = sorted(_tasks() - set(before))
            if len(new) == 1:
                _set(new[0], {cpu})
                CORES["audio_tid"] = new[0]
                return new[0]
            if len(new) > 1:
                CORES["error"] = "audio_pin_ambiguous"           # several threads born: none is guessed
                return None
            if _t.monotonic() >= end:
                CORES["error"] = "audio_pin_not_found"
                return None
            sleep(0.005)
    except OSError as e:
        CORES["error"] = "audio_pin_failed: %s" % e.strerror
        return None


def block_budget_ns(block, rate):
    """Common deadline of a block's plugin inserts (and an insert's own budget), from the block start."""
    if CORES["plugin_cpus"]:
        return int(block * 1e9 / rate * DEDICATED_BUDGET_FRACTION)
    return int(round(block * 1e9 / rate * SHARED_BUDGET_FRACTION))


def pick_cpu(me=None):
    """Core for a host about to start: the dedicated core whose hosts cost the least (sum of their qualified p999,
    a host not yet qualified counting as half the budget), fewest hosts on a tie. -1 = no dedicated core.
    Why cost and not strip: the plugins of a block run one after the other (the audio thread waits for each), so two
    hosts on one core never compete for their blocks; what does compete is the plugins' OWN threads (convolution,
    background work), which follow their cost — the costliest are spread first."""
    cpus = CORES["plugin_cpus"]
    if not cpus:
        return -1
    load = {c: [0.0, 0] for c in cpus}
    for h in list(_LIVE):
        if h is me or h.cpu not in load or h.proc is None:
            continue
        q = h._u64(PO_QUAL_P999) if h.ready() else 0
        load[h.cpu][0] += q if q else h.budget_ns / 2
        load[h.cpu][1] += 1
    return min(cpus, key=lambda c: (load[c][0], load[c][1], c))


def _force_pow2(uri):
    try:
        try:
            from . import plugin_catalog
        except ImportError:
            import plugin_catalog
        return plugin_catalog.force_pow2(uri)
    except Exception:
        return False


def proc_cpus(pid):
    """Cpus_allowed_list of a process (its main thread), as read in /proc; None when unreadable."""
    try:
        with open("/proc/%d/status" % pid) as f:
            for line in f:
                if line.startswith("Cpus_allowed_list:"):
                    return line.split(":", 1)[1].strip()
    except OSError:
        return None
    return None


def proc_sched(pid):
    """REAL scheduling of a host, read in /proc (never from the segment: the plugin writes there). Main thread
    policy / priority, and over all its threads: count, real-time ones, highest real-time priority. None when the
    process is gone."""
    try:
        tids = os.listdir("/proc/%d/task" % pid)
    except OSError:
        return None
    main, n, rt, top = None, 0, 0, 0
    for tid in tids:
        try:
            with open("/proc/%d/task/%s/stat" % (pid, tid), "rb") as f:
                raw = f.read()
            f_ = raw[raw.rindex(b")") + 2:].split()
            prio, pol = int(f_[37]), int(f_[38])          # fields 40 (rt_priority) and 41 (policy) of stat
        except (OSError, ValueError, IndexError):
            continue
        n += 1
        if pol in (1, 2):
            rt += 1
            top = max(top, prio)
        if tid == str(pid):
            main = (pol, prio)
    if main is None:
        return None
    return {"policy": SCHED_POLICIES.get(main[0], str(main[0])), "priority": main[1], "threads": n,
            "rt_threads": rt, "rt_max": top}


HOST_BIN = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "build", "bobi_plugin_host")
_SYM_RE = re.compile(r"[^A-Za-z0-9_]")
# CLAP and VST3 (2026-10-18): where the host looks for them, Linux conventions (/usr/lib/<format>) plus the folder the
# orchestrator mounts read-only from its library (/usr/local/lib/<format>, app/lv2_plugins.py). Read-only for the
# sandbox like LV2_PATH. A plugin's URI names its file relative to one of these (clap:<file>#<id>, vst3:<bundle>#<cid>).
CLAP_PATH = os.environ.get("BOBI_CLAP_PATH", "/usr/lib/clap:/usr/local/lib/clap")
VST3_PATH = os.environ.get("BOBI_VST3_PATH", "/usr/lib/vst3:/usr/local/lib/vst3")
# The host sets HOME to this itself (some plugins abort without HOME); giving it already saves a re-exec.
HOST_HOME = "/nonexistent"


def host_env(lv2_path="", clap_path=None, vst3_path=None):
    """Environment of a host process: the plugin folders of the three formats, nothing else (the host empties its
    environment anyway, see main.rs ENV_KEEP)."""
    env = {"HOME": HOST_HOME}
    if lv2_path:
        env["LV2_PATH"] = lv2_path
    for k, v, d in (("CLAP_PATH", clap_path, CLAP_PATH), ("VST3_PATH", vst3_path, VST3_PATH)):
        v = d if v is None else v
        if v:
            env[k] = v
    return env


def plugin_format(uri):
    """'clap', 'vst3' or 'lv2' (built-in test plugins count as lv2: same catalogue rules)."""
    u = str(uri or "")
    return "clap" if u.startswith("clap:") else "vst3" if u.startswith("vst3:") else "lv2"


class _Timespec(ctypes.Structure):
    _fields_ = [("tv_sec", ctypes.c_long), ("tv_nsec", ctypes.c_long)]


def _cstr(raw, maxlen=PLUG_SYM - 1):
    """Untrusted NUL-terminated field -> printable text (control characters dropped)."""
    s = raw.split(b"\0", 1)[0].decode("utf-8", "replace")
    return "".join(ch for ch in s if ch.isprintable())[:maxlen]


_CODE_RE = re.compile(r"^@([a-z_]{1,40})((?: [a-z_]{1,16}=[A-Za-z0-9_.-]{1,24}){0,8})$")


def coded_error(raw):
    """The host's OWN refusals come coded, `@code k=v ...` (plugin_shm.h, PO_ERRMSG): (code, {k: v}) for the interface to
    translate — never a sentence. None for anything else (a plugin's own words, shown as they are)."""
    m = _CODE_RE.match(raw or "")
    if not m:
        return None
    return m.group(1), dict(kv.split("=", 1) for kv in m.group(2).split())


def _finite(v, default=0.0):
    return v if math.isfinite(v) and abs(v) < 1e30 else default


# ---------------------------------------------------------------- port metadata (`bobi_plugin_host describe`)
# What a plugin declares about its control ports beyond the segment (scale points, unit, group, designation,
# notOnGUI…): read by the host INSIDE its sandbox (third-party Turtle), sanitised here, cached per URI. Display
# only — bounds and values remain those of the segment, checked by the engine and the host.
META_PROPS = frozenset(("lv2:toggled", "lv2:integer", "lv2:enumeration", "lv2:connectionOptional", "lv2:reportsLatency",
                        "pprops:logarithmic", "pprops:notOnGUI", "pprops:expensive", "pprops:trigger",
                        "pprops:hasStrictBounds", "pprops:causesArtifacts", "pprops:notAutomatic"))
_META = {}
META_TTL_S = 600


def _txt(v, n):
    return "".join(ch for ch in str(v or "") if ch.isprintable())[:n]


def sanitize_meta(o):
    """Raw `describe` JSON -> {"ports": {symbol: meta}, "groups": {uri: {label, symbol, side_chain_of}}, "main_input": [...]}.
    Everything bounded and printable; unknown properties dropped; scale points sorted by value."""
    ports, groups = {}, {}
    for p in (o.get("ports") or [])[:PLUG_MAXP * 2]:
        if not isinstance(p, dict):
            continue
        sym = _SYM_RE.sub("_", _txt(p.get("symbol"), PLUG_SYM - 1))[:PLUG_SYM - 1]
        if not sym or sym in ports:
            continue
        scale = []
        for sp in (p.get("scale") or [])[:128]:
            try:
                v = float(sp[0])
            except (TypeError, ValueError, IndexError):
                continue
            if math.isfinite(v):
                scale.append([v, _txt(sp[1] if len(sp) > 1 else "", 60) or ("%g" % v)])
        scale.sort(key=lambda x: x[0])
        ports[sym] = {"props": sorted(set(_txt(x, 40) for x in (p.get("props") or [])[:32]) & META_PROPS),
                      "designation": _txt(p.get("designation"), 80), "group": _txt(p.get("group"), 300),
                      "unit": _txt(p.get("unit"), 40), "unit_symbol": _txt(p.get("unit_symbol"), 12),
                      "unit_label": _txt(p.get("unit_label"), 40), "scale": scale}
    for k, g in list((o.get("groups") or {}).items())[:64]:
        if isinstance(g, dict):
            groups[_txt(k, 300)] = {"label": _txt(g.get("label"), 80), "symbol": _txt(g.get("symbol"), 48),
                                    "side_chain_of": _txt(g.get("side_chain_of"), 300)}
    return {"ports": ports, "groups": groups, "main_input": [_txt(x, 300) for x in (o.get("main_input") or [])[:8]]}


def describe(uri, lv2_path="", host_bin=None, refresh=False):
    """Port metadata of an installed plugin (sanitised, cached META_TTL_S). {} when unavailable — the interface
    then falls back on the segment's flags, never on a guess presented as a declaration."""
    now = time.monotonic()
    c = _META.get(uri)
    if c and not refresh and now - c[0] < META_TTL_S:
        return c[1]
    out = {}
    try:
        r = subprocess.run([host_bin or HOST_BIN, "describe", str(uri)], env=host_env(lv2_path),
                           capture_output=True, timeout=20, stdin=subprocess.DEVNULL)
        o = json.loads(r.stdout.decode("utf-8", "replace").strip().splitlines()[-1] or "{}")
        if isinstance(o, dict) and "ports" in o:
            out = sanitize_meta(o)
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError):
        out = {}
    _META[uri] = (now, out)
    return out


class PluginHost:
    def __init__(self, uri, nch=2, block=240, rate=48000, host_bin=None, lv2_path="", budget_ns=2_000_000,
                 wd_blocks=PLUG_WD_BLOCKS, rt_prio=None, force_pow2=None):
        if nch not in (1, 2) or not 0 < block <= PLUG_MAXB:
            raise ValueError("plugin insert: 1 or 2 channels, block <= %d" % PLUG_MAXB)
        self.uri, self.nch, self.B, self.rate = str(uri), nch, block, rate
        self.host_bin = host_bin or HOST_BIN
        self.lv2_path = lv2_path
        self.budget_ns = int(budget_ns)
        self.wd_blocks = int(wd_blocks)
        # private state (never read back from the segment): int64[PST_N], shared with dsp_plugin_run
        self.pst = np.zeros(PST_N, np.int64)
        self.pst[PST_BUDGET_NS] = self.budget_ns
        self.pst[PST_WD_BLOCKS] = self.wd_blocks
        self.gen = 0
        self.proc = None
        self.error = None
        self.restarts = 0
        self.rt_prio = rt_prio             # None = the module's RT_CEILING, read at each spawn
        self.rt_asked = 0                  # ceiling passed to the running host
        self.cpu = -1                      # dedicated core of the running host (-1 = the console's cores)
        # block adapter forced by the exception list (lv2_categories.json « block_pow2 »); the host detects the others
        self.force_pow2 = _force_pow2(self.uri) if force_pow2 is None else bool(force_pow2)
        self.exits = {}                    # {"SIGXCPU": n, "SIGKILL": n, "code 1": n…} how hosts ended
        self.rt_kills = 0                  # ended by the real-time guard (SIGXCPU, or a SIGKILL nobody here sent)
        self.last_exit = None
        self._kill_sent = False
        self._closed = False
        self._sup = None
        self._lib = None
        self._x = np.zeros((PLUG_MAXCH, block), np.float32)
        self._last_values = {}
        self._stderr = []
        fd = os.memfd_create("bobi-plugin", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
        os.ftruncate(fd, PLUG_SHM_SIZE)
        import fcntl
        fcntl.fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL)
        self.fd = fd
        self.mm = mmap.mmap(fd, PLUG_SHM_SIZE, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
        self.base = ctypes.addressof(ctypes.c_char.from_buffer(self.mm))
        self._in = np.frombuffer(self.mm, np.float32, PLUG_MAXCH * PLUG_MAXB, PO_IN).reshape(PLUG_MAXCH, PLUG_MAXB)
        self._out = np.frombuffer(self.mm, np.float32, PLUG_MAXCH * PLUG_MAXB, PO_OUT).reshape(PLUG_MAXCH, PLUG_MAXB)
        self._values = np.frombuffer(self.mm, np.float32, PLUG_MAXP, PO_VALUES)
        self._pout = np.frombuffer(self.mm, np.float32, PLUG_MAXP, PO_PARAM_OUT)
        self._vset = np.frombuffer(self.mm, np.uint8, PLUG_MAXP, PO_VALUES_SET)
        self.params = []           # sanitised descriptions, filled by start()
        self._by_sym = {}          # symbol -> description, built with them (up to PLUG_MAXP: never rebuilt per gesture)
        self.save_error = ""       # why the last save_state() returned None
        self.state_in = b""
        self.atom_session = None   # src/atom_wire.py: the native interface's session on this insert
        self._urid_cache = None    # (gen, entries parsed, bytes parsed, [uri|None], {uri: id})
        self.atom_in_full = 0

    # ------------------------------------------------------------------ atom transport (plugin_shm.h, atom_wire.py)
    def atom_ports(self):
        """[{slot, index, output, size, symbol}] of the running host — sanitised (the host writes them)."""
        if not self.ready():
            return []
        out, seen = [], set()
        for k in range(min(self._u32(PO_A_NPORTS), PLUG_MAX_ATOM_PORTS)):
            raw = bytes(self.mm[PO_A_PORTS + k * PLUG_ATOM_PORT_SIZE:PO_A_PORTS + (k + 1) * PLUG_ATOM_PORT_SIZE])
            index, output, size = struct.unpack_from("<III", raw, 0)
            sym = _SYM_RE.sub("_", _cstr(raw[16:16 + PLUG_SYM]))[:PLUG_SYM - 1]
            if not sym or sym in seen or sym[0].isdigit():
                continue
            seen.add(sym)
            out.append({"slot": k, "index": index, "output": bool(output & 1), "size": min(size, 1 << 20),
                        "symbol": sym})
        return out

    def _urids(self):
        """The host's URID table, parsed incrementally (append-only within one generation). Every entry checked:
        a length out of bounds stops the parse, a URI that is not printable without space is unknown (None)."""
        c = self._urid_cache
        if c is None or c[0] != self.gen:
            c = self._urid_cache = [self.gen, 0, 0, [], {}]
        n = min(self._u32(PO_A_URID_N), PLUG_URIDS_SIZE // 2)
        used = min(self._u32(PO_A_URID_USED), PLUG_URIDS_SIZE)
        while c[1] < n and c[2] + 2 <= used:
            ln = struct.unpack_from("<H", self.mm, PO_URIDS + c[2])[0]
            if ln > PLUG_URI_MAX or c[2] + 2 + ln > used:
                break
            raw = bytes(self.mm[PO_URIDS + c[2] + 2:PO_URIDS + c[2] + 2 + ln])
            try:
                u = raw.decode("ascii")
            except UnicodeDecodeError:
                u = None
            if u is not None and not (u and all(33 <= ord(ch) <= 126 for ch in u)):
                u = None
            c[3].append(u)
            if u is not None and u not in c[4]:
                c[4][u] = c[1] + 1
            c[1] += 1
            c[2] += 2 + ln
        return c

    def urid_uri(self, u):
        t = self._urids()[3]
        return t[u - 1] if 1 <= u <= len(t) else None

    def urid_id(self, uri):
        return self._urids()[4].get(uri, 0)

    def atoms_subscribe(self, now, hold_s):
        """The host copies its output atoms until now + hold_s (CLOCK_MONOTONIC, as time.monotonic)."""
        struct.pack_into("<Q", self.mm, PO_A_SUB_UNTIL, int((now + hold_s) * 1e9))

    def atoms_unsubscribe(self):
        struct.pack_into("<Q", self.mm, PO_A_SUB_UNTIL, 0)

    def atoms_read(self, max_records=4096):
        """Drains the output ring: [(slot, atom bytes)]. Counters checked: a record that does not fit the ring or its
        bound, or a producer counter out of reach, discards everything pending (counted in out_bad by the caller as
        nothing comes out). The atoms are COPIES; their content is walked by atom_wire.remap."""
        cap = PLUG_ATOM_OUT_RING
        w, r = self._u32(PO_A_OUT_W), self._u32(PO_A_OUT_R)
        out = []
        while r != w and len(out) < max_records:
            avail, pos = (w - r) & 0xFFFFFFFF, r % cap
            if avail > cap or avail < 8:
                r = w
                break
            ln, slot = struct.unpack_from("<IH", self.mm, PO_ATOM_OUT + pos)
            if ln == REC_WRAP:
                r = (r + cap - pos) & 0xFFFFFFFF
                continue
            need = 8 + ((ln + 7) & ~7)
            if ln < 8 or ln > PLUG_ATOM_REC_MAX_OUT or need > avail or pos + need > cap:
                r = w
                break
            out.append((slot, bytes(self.mm[PO_ATOM_OUT + pos + 8:PO_ATOM_OUT + pos + 8 + ln])))
            r = (r + need) & 0xFFFFFFFF
        self._put32(PO_A_OUT_R, r)
        return out

    def atoms_write(self, slot, atom):
        """One atom (HOST URIDs) for the input port of `slot`. False = dropped (input ring full or atom too big):
        never waits — the reader is the host, between two blocks."""
        ln = len(atom)
        if ln < 8 or ln > PLUG_ATOM_REC_MAX_IN:
            return False
        cap = PLUG_ATOM_IN_RING
        need = 8 + ((ln + 7) & ~7)
        w, r = self._u32(PO_A_IN_W), self._u32(PO_A_IN_R)
        used = (w - r) & 0xFFFFFFFF
        if used > cap:                               # the host's counter is not credible: drop
            self.atom_in_full += 1
            return False
        pos = w % cap
        if need > cap - pos:
            if used + (cap - pos) + need > cap:
                self.atom_in_full += 1
                return False
            struct.pack_into("<I", self.mm, PO_ATOM_IN + pos, REC_WRAP)
            w = (w + cap - pos) & 0xFFFFFFFF
            self._put32(PO_A_IN_W, w)
            pos = 0
        elif used + need > cap:
            self.atom_in_full += 1
            return False
        struct.pack_into("<IHH", self.mm, PO_ATOM_IN + pos, ln, slot, 0)
        self.mm[PO_ATOM_IN + pos + 8:PO_ATOM_IN + pos + 8 + ln] = atom
        pad = need - 8 - ln
        if pad:
            self.mm[PO_ATOM_IN + pos + 8 + ln:PO_ATOM_IN + pos + need] = bytes(pad)
        self._put32(PO_A_IN_W, w + need)             # the record is complete before the counter moves
        return True

    def atom_counters(self):
        """Host counters (informative: the host writes them) + ours."""
        return {"out_copied": self._u32(PO_A_OUT_COPIED), "out_dropped": self._u32(PO_A_OUT_DROP),
                "in_refused": self._u32(PO_A_IN_BAD), "in_full": self.atom_in_full,
                "subscribed": self._u64(PO_A_SUB_UNTIL) > time.monotonic_ns(),
                "urids": min(self._u32(PO_A_URID_N), PLUG_URIDS_SIZE // 2)}

    # ------------------------------------------------------------------ segment access
    def _u32(self, off):
        return struct.unpack_from("<I", self.mm, off)[0]

    def _put32(self, off, v):
        struct.pack_into("<I", self.mm, off, v & 0xFFFFFFFF)

    def _u64(self, off):
        return struct.unpack_from("<Q", self.mm, off)[0]

    def _i32(self, off):
        return struct.unpack_from("<i", self.mm, off)[0]

    def _wake(self, off):
        _libc.syscall(SYS_FUTEX, ctypes.c_void_p(self.base + off), FUTEX_WAKE, 1, None, None, 0)

    def _wait_until(self, off, val, deadline_ns):
        """Waits while *(off) == val, until the absolute CLOCK_MONOTONIC deadline."""
        ts = _Timespec(deadline_ns // 1_000_000_000, deadline_ns % 1_000_000_000)
        _libc.syscall(SYS_FUTEX, ctypes.c_void_p(self.base + off), FUTEX_WAIT_BITSET, ctypes.c_uint(val),
                      ctypes.byref(ts), None, ctypes.c_uint(0xFFFFFFFF))

    # ------------------------------------------------------------------ life cycle
    def start(self, values=None, state=b"", timeout=10.0):
        """Spawns a NEW host instance (new generation) and waits until it is qualified. Returns True when ready;
        on failure `self.error` holds a code (PLUG_ST_ERRORS value or 'timeout' / 'exited')."""
        self.kill()                                   # pst[PID] = 0 first: the audio side stops submitting
        self.gen = (self.gen + 1) & 0xFFFFFFFF or 1
        self.error = None
        seq = int(self.pst[PST_SEQ]) & 0xFFFFFFFF
        self.mm[0:PO_IN] = bytes(PO_IN)
        self.mm[PO_ATOM:PO_ATOM_OUT] = bytes(PO_ATOM_OUT - PO_ATOM)   # atom rings and table start empty
        self._urid_cache = None
        self.atom_in_full = 0
        for off, v in ((PO_MAGIC, PLUG_MAGIC), (PO_PROTO, PLUG_PROTO), (PO_SIZE, PLUG_SHM_SIZE), (PO_BLOCK, self.B),
                       (PO_NCH, self.nch), (PO_RATE, self.rate), (PO_GEN, self.gen), (PO_REQ, seq),
                       (PO_DONE, seq), (PO_OUT_SEQ, seq)):
            self._put32(off, v)
        self.pst[PST_PENDING] = 0
        self.pst[PST_BUSY_RUN] = 0
        self.pst[PST_GEN] = self.gen
        state = bytes(state or b"")[:PLUG_STATE_MAX]
        self.mm[PO_STATE:PO_STATE + len(state)] = state
        self._put32(PO_STATE_LEN, len(state))
        self._last_values.update(values or {})       # the description phase reads the LATEST values
        env = host_env(self.lv2_path)
        self.rt_asked = int(RT_CEILING if self.rt_prio is None else self.rt_prio)
        self.cpu = pick_cpu(self)
        self._kill_sent = False
        if self not in _LIVE:
            _LIVE.append(self)
        self.proc = subprocess.Popen([self.host_bin, "run", str(self.fd), self.uri, str(self.rt_asked), str(self.cpu),
                                      "pow2" if self.force_pow2 else "-"],
                                     pass_fds=(self.fd,), env=env,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                     close_fds=True)
        threading.Thread(target=self._drain, args=(self.proc,), daemon=True).start()
        self.pst[PST_PID] = self.proc.pid             # last: from here on the audio side may submit
        t_end = time.monotonic() + timeout
        described = False
        while time.monotonic() < t_end:
            st = self._u32(PO_STATUS)
            if st in PLUG_ST_ERRORS:
                self.error = PLUG_ST_ERRORS[st]
                proc = self.proc
                if proc is not None:
                    proc.wait(2)
                return False
            if st == PLUG_ST_DESCRIBED and not described:
                self._describe()
                self.set_values(dict(self._last_values))   # always bumps params_gen: the host stops waiting
                described = True
            if self._u32(PO_HOST_READY) == self.gen and st == PLUG_ST_READY:
                if not described:
                    self._describe()
                return True
            proc = self.proc
            if proc is None or self._closed:              # closed meanwhile (close() from another thread)
                self.error = self.error or "closed"
                return False
            if proc.poll() is not None:
                self.error = "exited"
                self._note_exit(proc.returncode, False)
                return False
            time.sleep(0.005)
        self.error = "timeout"
        self.kill()
        return False

    def _drain(self, proc):
        for line in proc.stderr:
            self._stderr = (self._stderr + [line.decode("utf-8", "replace").rstrip()[:200]])[-20:]

    def _describe(self):
        n = min(self._u32(PO_NPARAMS), PLUG_MAXP)
        out, seen = [], set()
        for k in range(n):
            off = PO_INFO + k * PLUG_INFO_SIZE
            raw = bytes(self.mm[off:off + PLUG_INFO_SIZE])
            sym = _SYM_RE.sub("_", _cstr(raw[0:PLUG_SYM]))[:PLUG_SYM - 1] or "p%d" % k
            if sym in seen:
                sym = "%s_%d" % (sym, k)
            seen.add(sym)
            lo, hi, de = struct.unpack_from("<fff", raw, 2 * PLUG_SYM)
            flags = struct.unpack_from("<I", raw, 2 * PLUG_SYM + 12)[0] & PLUG_PF_MASK
            lo, hi = _finite(lo), _finite(hi, 1.0)
            if lo > hi:
                lo, hi = hi, lo
            de = min(max(_finite(de, lo), lo), hi)
            out.append({"k": k, "symbol": sym, "name": _cstr(raw[PLUG_SYM:2 * PLUG_SYM]) or sym,
                        "min": lo, "max": hi, "default": de, "flags": flags,
                        "output": bool(flags & PLUG_PF_OUTPUT)})
        self.params = out
        self._by_sym = {p["symbol"]: p for p in out}
        # Precedence: defaults < restored state < explicit values. The host published its CURRENT values (state
        # included) before asking for ours; they are re-clamped to the sanitised bounds.
        for p in out:
            if not p["output"]:
                v = _finite(float(self._pout[p["k"]]), p["default"])
                self._values[p["k"]] = min(max(v, p["min"]), p["max"])

    def info(self):
        """Informative, sanitised view (latencies, timings, sandbox layers): for display, never for decisions."""
        def lat(v):
            return v if -1 <= v <= 10 * self.rate else -1
        return {"uri": self.uri, "gen": self.gen, "ready": self.ready(), "error": self.error,
                "latency_declared": lat(self._i32(PO_LATENCY)), "latency_measured": lat(self._i32(PO_LAT_MEAS)),
                "qual_p999_us": self._u64(PO_QUAL_P999) / 1000.0, "qual_max_us": self._u64(PO_QUAL_MAX) / 1000.0,
                "proc_max_us": self._u64(PO_PROC_MAX) / 1000.0, "sandbox": self._u32(PO_SANDBOX),
                # the COST verdict of the interface: the block's duration and the plugin's budget inside it
                "block_us": self.B * 1e6 / self.rate, "budget_us": self.budget_ns / 1000.0,
                "audio_io": [min(self._u32(PO_PLUG_AIN), 64), min(self._u32(PO_PLUG_AOUT), 64)],
                # BLOCK ADAPTER: the block length the plugin runs at, and the latency the adapter adds (already counted in
                # latency_declared, so « Compenser » covers it)
                "plugin_block": self._u32(PO_PLUG_BLOCK) if 0 < self._u32(PO_PLUG_BLOCK) <= PLUG_MAXB else self.B,
                "reblock_latency": min(self._u32(PO_REBLOCK_LAT), PLUG_MAXB),
                # the host's own work per block (values applied and published), mean since the load: informative
                "host_work_us": round(self._u64(PO_HOST_WORK) / max(1, self._u64(PO_BLOCKS)) / 1000.0, 3),
                **self._errmsg(),
                "counts": self.counts, "rt_max_us": int(self.pst[PST_RT_MAX]) / 1000.0, "restarts": self.restarts,
                "sched": self.sched(), "rt_kills": self.rt_kills, "last_exit": self.last_exit, "exits": dict(self.exits),
                "log": list(self._stderr[-5:])}

    def _errmsg(self):
        """{errmsg} — or {errcode, errparams} when the host's reason is coded (translated by the interface)."""
        raw = _cstr(bytes(self.mm[PO_ERRMSG:PO_ERRMSG + PLUG_ERR]), PLUG_ERR - 1) if self.error else ""
        c = coded_error(raw)
        return {"errmsg": "", "errcode": c[0], "errparams": c[1]} if c else {"errmsg": raw}

    def sched(self):
        """{ceiling, policy, priority, threads, rt_threads, rt_max} of the running host (policy None: no host)."""
        proc = self.proc
        s = proc_sched(proc.pid) if proc is not None and proc.poll() is None else None
        out = {"ceiling": self.rt_asked, "policy": None, "priority": 0, "threads": 0, "rt_threads": 0, "rt_max": 0,
               "cpu": self.cpu, "cpus_allowed": None}
        if s:
            out.update(s)
            out["cpus_allowed"] = proc_cpus(proc.pid)
        return out

    def ready(self):
        return self.pst[PST_PID] > 0 and self._u32(PO_HOST_READY) == self.gen

    def kill(self):
        self.pst[PST_PID] = 0
        p, self.proc = self.proc, None
        if p is not None:
            if p.poll() is None:
                self._kill_sent = True
                p.kill()                              # SIGKILL: never blocks, the plugin gets no say
            p.wait(5)

    @property
    def counts(self):
        q = self.pst
        return {"ok": int(q[PST_OK]), "dry_late": int(q[PST_DRY_LATE]), "dry_busy": int(q[PST_DRY_BUSY]),
                "dry_nohost": int(q[PST_DRY_NOHOST]), "dry_nan": int(q[PST_DRY_NAN]), "kills": int(q[PST_KILLS])}

    # ------------------------------------------------------------------ supervision (engine use)
    def supervise(self, values=None, state=b""):
        """Starts the host in a background thread and keeps it alive: restart after an exit (crash, watchdog
        kill) with back-off, never after a definitive error. Returns at once; blocks pass dry until ready."""
        self._last_values = dict(values or {})
        self.state_in = bytes(state or b"")
        self._sup = threading.Thread(target=self._supervisor, name="plugin-host", daemon=True)
        self._sup.start()

    def _supervisor(self):
        fails = 0
        while not self._closed:
            ok = self.start(values=self._last_values, state=self.state_in)
            if self._closed:
                break
            if not ok and self.error in DEFINITIVE:
                return                                 # stays dry, error published by info()
            if ok:
                proc = self.proc
                kills0 = int(self.pst[PST_KILLS])
                if proc is not None:
                    proc.wait()
                    # the host is gone: blocks pass dry at once (« no host »), instead of being submitted to a dead
                    # process until the restart — late, then busy, then a watchdog SIGKILL counted for nothing
                    if self.proc is proc:
                        self.pst[PST_PID] = 0
                    self._note_exit(proc.returncode, int(self.pst[PST_KILLS]) != kills0)
                if self._closed:
                    break
                fails = 0 if self._ran_long else fails
            self.restarts += 1
            delay = RESTART_BACKOFF_S[min(fails, len(RESTART_BACKOFF_S) - 1)]
            fails += 1
            t_end = time.monotonic() + delay
            while not self._closed and time.monotonic() < t_end:
                time.sleep(0.05)

    def _note_exit(self, rc, watchdog_killed):
        """How the host ended. SIGXCPU = RLIMIT_RTTIME soft limit (a real-time thread of the plugin never blocked);
        a SIGKILL that neither the engine's watchdog nor kill() sent = its hard limit."""
        if rc is None:
            return
        if rc < 0:
            import signal as _signal
            try:
                name = _signal.Signals(-rc).name
            except ValueError:
                name = "signal %d" % -rc
        else:
            name = "code %d" % rc
        self.last_exit = name
        self.exits[name] = self.exits.get(name, 0) + 1
        guard = rc == -24 or (rc == -9 and not watchdog_killed and not self._kill_sent)
        if guard:
            self.rt_kills += 1
            self._stderr = (self._stderr + ["plugin host killed by the real-time CPU limit (%s): a plugin thread "
                                            "ran without blocking" % name])[-20:]

    @property
    def _ran_long(self):
        return int(self.pst[PST_OK]) > 0

    def close(self):
        self._closed = True
        self.kill()
        if self in _LIVE:
            _LIVE.remove(self)
        if self._sup is not None and self._sup is not threading.current_thread():
            self._sup.join(5)
        for a in ("_in", "_out", "_values", "_pout", "_vset", "_x"):
            setattr(self, a, None)
        try:
            self.mm.close()
        except BufferError:
            pass
        os.close(self.fd)

    # ------------------------------------------------------------------ control
    def set_values(self, values):
        """{symbol: value} -> control inputs (clamped here to the SANITISED bounds), applied before the next block."""
        self._last_values.update(values)
        by_sym = self._by_sym
        for sym, v in values.items():
            p = by_sym.get(sym)
            if p is None or p["output"]:
                continue
            v = min(max(_finite(float(v), p["default"]), p["min"]), p["max"])
            self._values[p["k"]] = v
            self._vset[p["k"]] = 1                  # AFTER the value (x86 keeps stores in order): the host reads it then
        self._put32(PO_PARAMS_GEN, self._u32(PO_PARAMS_GEN) + 1)

    def values(self):
        cur = self._pout[:len(self.params)].tolist()     # k = 0..n-1 (_describe); one copy, not n numpy scalars
        return {p["symbol"]: _finite(cur[p["k"]]) for p in self.params}

    def save_state(self, timeout=2.0):
        """Asks the host for its opaque state. bytes, or None (host absent, refused, too slow)."""
        self.save_error = "not_ready"
        if not self.ready():
            return None
        self.save_error = "timeout"
        seq = (self._u32(PO_CMD_SEQ) + 1) & 0xFFFFFFFF
        self._put32(PO_CMD, PLUG_CMD_SAVE_STATE)
        self._put32(PO_CMD_SEQ, seq)
        t_end = time.monotonic() + timeout
        while time.monotonic() < t_end:
            if self._u32(PO_CMD_ACK) == seq:
                if self._i32(PO_CMD_RC) != 0:            # refused: the host wrote why (a plugin's words: sanitised)
                    self.save_error = _cstr(bytes(self.mm[PO_ERRMSG:PO_ERRMSG + PLUG_ERR]), PLUG_ERR - 1)
                    return None
                self.save_error = ""
                n = min(self._u32(PO_STATE_LEN), PLUG_STATE_MAX)
                return bytes(self.mm[PO_STATE:PO_STATE + n])
            time.sleep(0.002)
        return None

    # ------------------------------------------------------------------ audio
    def bind(self, lib):
        """The DSP kernel (ctypes CDLL of build/audio_dsp.so): `process` calls its dsp_plugin_run."""
        lib.dsp_plugin_run.restype = ctypes.c_int
        lib.dsp_plugin_run.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
                                       ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
        self._lib = lib
        return self

    def process(self, x, plan_deadline=None):
        """x: float32 (nch, B). Returns (y, code): y = processed copy, or None when the block passed dry. Goes
        through dsp_plugin_run (the same C as the audio thread). plan_deadline: int64[1] common deadline or None."""
        n = self.B
        self._x[:self.nch, :n] = x[:self.nch, :n]
        a0 = self._x[0].ctypes.data
        a1 = self._x[1].ctypes.data
        dl = plan_deadline.ctypes.data if plan_deadline is not None else None
        code = self._lib.dsp_plugin_run(self.base, self.pst.ctypes.data, a0, a1, self.nch, n, dl)
        return (self._x[:self.nch].copy() if code == PLUG_OK else None), code
