# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Engine side of a third-party plugin insert: the sealed shared segment, the sandboxed co-process
(`bobi_plugin_host run`), and the block exchange (tools/plugin_shm.h is the contract; offsets below are
compared to it and to the host binary by tests/verif_console_plugins_tiers.py).

TRUST RULE (plugin_shm.h): everything in the segment may have been written by third-party code. Nothing read
from it decides a size, a pointer, a pid or a counter here: sequence numbers, generation, pid and counters
live in this object; `done` / `out_seq` are compared for EQUALITY with our own sequence number; the output is
COPIED, then checked for finiteness on the copy; parameter descriptions and error text are sanitised.

This module is the reference implementation of the exchange (Python executor, tests). The audio thread uses
`dsp_plugin_run` (tools/audio_plan.c), which follows the same steps.
"""
import ctypes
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
PLUG_PROTO = 1
PLUG_MAXB = 1024
PLUG_MAXCH = 2
PLUG_MAXP = 256
PLUG_SYM = 48
PLUG_STATE_MAX = 1 << 20
PLUG_ERR = 256
PO_MAGIC, PO_PROTO, PO_SIZE, PO_BLOCK, PO_NCH, PO_RATE, PO_GEN = 0, 4, 8, 12, 16, 20, 24
PO_REQ, PO_DONE, PO_OUT_SEQ, PO_HOST_READY, PO_LATENCY, PO_STATUS, PO_NPARAMS = 64, 128, 132, 136, 140, 144, 148
PO_PROC_LAST, PO_PROC_MAX, PO_QUAL_P999, PO_QUAL_MAX = 152, 160, 168, 176
PO_CMD_SEQ, PO_CMD, PO_CMD_ACK, PO_CMD_RC = 184, 188, 192, 196
PO_PARAMS_GEN, PO_PARAMS_ACK, PO_STATE_LEN, PO_SANDBOX, PO_BLOCKS = 200, 204, 208, 212, 216
PO_LAT_MEAS, PO_PLUG_AIN, PO_PLUG_AOUT, PO_ERRMSG = 224, 228, 232, 256
PO_IN = 512
PO_OUT = PO_IN + PLUG_MAXCH * PLUG_MAXB * 4
PO_VALUES = PO_OUT + PLUG_MAXCH * PLUG_MAXB * 4
PO_INFO = PO_VALUES + PLUG_MAXP * 4
PLUG_INFO_SIZE = 128
PO_PARAM_OUT = PO_INFO + PLUG_MAXP * PLUG_INFO_SIZE
PO_STATE = PO_PARAM_OUT + PLUG_MAXP * 4
PLUG_SHM_SIZE = ((PO_STATE + PLUG_STATE_MAX) + 4095) & ~4095

PLUG_PF_OUTPUT, PLUG_PF_TOGGLED, PLUG_PF_INTEGER, PLUG_PF_ENUM, PLUG_PF_LOG = 1, 2, 4, 8, 16
PLUG_PF_MASK = 31
PLUG_ST_READY = 1
PLUG_ST_DESCRIBED = 2           # ports described, the host waits for the engine's values
PLUG_ST_ERRORS = {100: "sandbox", 101: "lilv", 102: "not_found", 103: "feature", 104: "instantiate",
                  105: "ports", 106: "state", 107: "shm"}
PLUG_CMD_SAVE_STATE = 1
PLUG_OK, PLUG_DRY_LATE, PLUG_DRY_BUSY, PLUG_DRY_NOHOST, PLUG_DRY_NAN = 0, 1, 2, 3, 4
PLUG_WD_BLOCKS = 10
PLUG_SB_MANDATORY = 1 | 2 | 4 | 8 | 16 | 32 | 128      # env, fds, rlimit, uid, nnp, landlock fs, seccomp
# -----------------------------------------------------------------------------------------------------

_libc = ctypes.CDLL(None, use_errno=True)
_libc.syscall.restype = ctypes.c_long
SYS_FUTEX = 202
FUTEX_WAKE = 1
FUTEX_WAIT_BITSET = 9                 # absolute deadline, CLOCK_MONOTONIC
F_ADD_SEALS = 1033
F_SEAL_SEAL, F_SEAL_SHRINK, F_SEAL_GROW = 1, 2, 4

HOST_BIN = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "build", "bobi_plugin_host")
_SYM_RE = re.compile(r"[^A-Za-z0-9_]")


class _Timespec(ctypes.Structure):
    _fields_ = [("tv_sec", ctypes.c_long), ("tv_nsec", ctypes.c_long)]


def _cstr(raw, maxlen=PLUG_SYM - 1):
    """Untrusted NUL-terminated field -> printable text (control characters dropped)."""
    s = raw.split(b"\0", 1)[0].decode("utf-8", "replace")
    return "".join(ch for ch in s if ch.isprintable())[:maxlen]


def _finite(v, default=0.0):
    return v if math.isfinite(v) and abs(v) < 1e30 else default


class PluginHost:
    def __init__(self, uri, nch=2, block=240, rate=48000, host_bin=None, lv2_path="", budget_ns=2_000_000,
                 wd_blocks=PLUG_WD_BLOCKS):
        if nch not in (1, 2) or not 0 < block <= PLUG_MAXB:
            raise ValueError("plugin insert: 1 or 2 channels, block <= %d" % PLUG_MAXB)
        self.uri, self.nch, self.B, self.rate = str(uri), nch, block, rate
        self.host_bin = host_bin or HOST_BIN
        self.lv2_path = lv2_path
        self.budget_ns = int(budget_ns)
        self.wd_blocks = int(wd_blocks)
        # private state (never read back from the segment)
        self.gen = 0
        self.seq = 0
        self.pending = False
        self.busy_run = 0
        self.proc = None
        self.counts = {"ok": 0, "dry_late": 0, "dry_busy": 0, "dry_nohost": 0, "dry_nan": 0, "kills": 0}
        self.rt_max_ns = 0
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
        self.params = []           # sanitised descriptions, filled by start()
        self.state_in = b""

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
        self.kill()
        self.gen = (self.gen + 1) & 0xFFFFFFFF or 1
        self.pending = False
        self.busy_run = 0
        self.error = None
        self.mm[0:PO_IN] = bytes(PO_IN)
        for off, v in ((PO_MAGIC, PLUG_MAGIC), (PO_PROTO, PLUG_PROTO), (PO_SIZE, PLUG_SHM_SIZE), (PO_BLOCK, self.B),
                       (PO_NCH, self.nch), (PO_RATE, self.rate), (PO_GEN, self.gen), (PO_REQ, self.seq),
                       (PO_DONE, self.seq), (PO_OUT_SEQ, self.seq)):
            self._put32(off, v)
        state = bytes(state or b"")[:PLUG_STATE_MAX]
        self.mm[PO_STATE:PO_STATE + len(state)] = state
        self._put32(PO_STATE_LEN, len(state))
        self._pending_values = dict(values or {})
        env = {"LV2_PATH": self.lv2_path} if self.lv2_path else {}
        self.proc = subprocess.Popen([self.host_bin, "run", str(self.fd), self.uri], pass_fds=(self.fd,), env=env,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                     close_fds=True)
        threading.Thread(target=self._drain, args=(self.proc,), daemon=True).start()
        t_end = time.monotonic() + timeout
        described = False
        while time.monotonic() < t_end:
            st = self._u32(PO_STATUS)
            if st in PLUG_ST_ERRORS:
                self.error = PLUG_ST_ERRORS[st]
                self.proc.wait(2)
                return False
            if st == PLUG_ST_DESCRIBED and not described:
                self._describe()
                self.set_values(self._pending_values)      # always bumps params_gen: the host stops waiting
                described = True
            if self._u32(PO_HOST_READY) == self.gen and st == PLUG_ST_READY:
                if not described:
                    self._describe()
                return True
            if self.proc.poll() is not None:
                self.error = "exited"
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
                "audio_io": [min(self._u32(PO_PLUG_AIN), 64), min(self._u32(PO_PLUG_AOUT), 64)],
                "errmsg": _cstr(bytes(self.mm[PO_ERRMSG:PO_ERRMSG + PLUG_ERR]), PLUG_ERR - 1) if self.error else "",
                "counts": dict(self.counts), "rt_max_us": self.rt_max_ns / 1000.0, "log": list(self._stderr[-5:])}

    def ready(self):
        return self.proc is not None and self.proc.poll() is None and self._u32(PO_HOST_READY) == self.gen

    def kill(self):
        p, self.proc = self.proc, None
        if p is not None and p.poll() is None:
            p.kill()                                  # SIGKILL: never blocks, the plugin gets no say
            self.counts["kills"] += 1
            p.wait(5)

    def close(self):
        self.kill()
        for a in ("_in", "_out", "_values", "_pout"):
            setattr(self, a, None)
        try:
            self.mm.close()
        except BufferError:
            pass
        os.close(self.fd)

    # ------------------------------------------------------------------ control
    def set_values(self, values):
        """{symbol: value} -> control inputs (clamped here to the SANITISED bounds), applied before the next block."""
        by_sym = {p["symbol"]: p for p in self.params}
        for sym, v in values.items():
            p = by_sym.get(sym)
            if p is None or p["output"]:
                continue
            v = min(max(_finite(float(v), p["default"]), p["min"]), p["max"])
            self._values[p["k"]] = v
        self._put32(PO_PARAMS_GEN, self._u32(PO_PARAMS_GEN) + 1)

    def values(self):
        return {p["symbol"]: _finite(float(self._pout[p["k"]])) for p in self.params}

    def save_state(self, timeout=2.0):
        """Asks the host for its opaque state. bytes, or None (host absent, refused, too slow)."""
        if not self.ready():
            return None
        seq = (self._u32(PO_CMD_SEQ) + 1) & 0xFFFFFFFF
        self._put32(PO_CMD, PLUG_CMD_SAVE_STATE)
        self._put32(PO_CMD_SEQ, seq)
        t_end = time.monotonic() + timeout
        while time.monotonic() < t_end:
            if self._u32(PO_CMD_ACK) == seq:
                if self._i32(PO_CMD_RC) != 0:
                    return None
                n = min(self._u32(PO_STATE_LEN), PLUG_STATE_MAX)
                return bytes(self.mm[PO_STATE:PO_STATE + n])
            time.sleep(0.002)
        return None

    # ------------------------------------------------------------------ audio
    def process(self, x, deadline_ns=None):
        """x: float32 (nch, B). Returns (y, code): y is a PRIVATE copy, or None when the block passes dry
        (code PLUG_DRY_*). Never more than one block in flight; after `wd_blocks` busy blocks the host is killed."""
        if self.proc is None or self._u32(PO_HOST_READY) != self.gen:
            self.counts["dry_nohost"] += 1
            return None, PLUG_DRY_NOHOST
        if self.pending:
            if self._u32(PO_DONE) != self.seq:
                self.busy_run += 1
                self.counts["dry_busy"] += 1
                if self.busy_run >= self.wd_blocks:
                    self.kill()
                return None, PLUG_DRY_BUSY
            self.pending = False
        self.busy_run = 0
        n = self.B
        self._in[:self.nch, :n] = x[:self.nch, :n]
        self.seq = (self.seq + 1) & 0xFFFFFFFF
        t0 = time.monotonic_ns()
        deadline = deadline_ns if deadline_ns is not None else t0 + self.budget_ns
        self._put32(PO_REQ, self.seq)
        self._wake(PO_REQ)
        while True:
            done = self._u32(PO_DONE)
            if done == self.seq or time.monotonic_ns() >= deadline:
                break
            self._wait_until(PO_DONE, done, deadline)
        rt = time.monotonic_ns() - t0
        self.rt_max_ns = max(self.rt_max_ns, rt)
        if self._u32(PO_DONE) != self.seq or self._u32(PO_OUT_SEQ) != self.seq:
            self.pending = True
            self.counts["dry_late"] += 1
            return None, PLUG_DRY_LATE
        y = np.array(self._out[:self.nch, :n], dtype=np.float32, copy=True)
        if not np.isfinite(y).all():
            self.counts["dry_nan"] += 1
            return None, PLUG_DRY_NAN
        self.counts["ok"] += 1
        return y, PLUG_OK
