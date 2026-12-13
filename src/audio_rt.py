# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Fil audio en C (tools/audio_rt.c) : la partie CONTRÔLE, en Python (étape 5 de docs/chantiers/CONSOLE_FIL_AUDIO_C.md).

Le fil POSIX du noyau fait tout le travail par bloc (échéance TAI, lecture MXL, ordre web, clips, dsp_plan_run, écoute,
vu-mètres, libération des sorties à leur heure) et ne touche AUCUN objet Python. Ce module :
  - vérifie que le noyau et le binding MXL conviennent, sinon lève `Refused(code)` — le runtime repasse alors en boucle
    Python en le DISANT (journal + /state), jamais en silence ;
  - prépare chaque plan pour le C (`ar_plan_t` : pointeurs vers les tableaux numpy du plan, gardés vivants ici) et le
    publie ; suit l'ACCUSÉ (un plan remplacé n'est démonté qu'après l'accusé du suivant ET quand le pacer n'en retient
    plus aucun bloc) ;
  - ouvre, enregistre, rouvre les flux MXL (même politique que mxl_io.Io : paliers, garde de génération, recréation
    après un long silence) : le C ne fait que lire / écrire les handles enregistrés et marquer un flux « en faute » ;
  - expose l'ordre web, l'écoute et les clips vocaux sous la MÊME interface que les objets Python (TalkJitter,
    ListenHub, voices) : control.py ne voit pas la différence ;
  - lit l'état publié par le C (compteurs, anneaux d'ordonnancement, vu-mètres) sans verrou.
"""
import ctypes
import threading
import time

import numpy as np

try:
    from . import engine
    from . import mxl_io
except ImportError:                                  # modules de tête (tests)
    import engine
    import mxl_io

AUDIO_RT_ABI = 4
AR_MAX_LISTEN, AR_MAX_VOICE, AR_MAX_IN, AR_PACER_Q, AR_SCHED_RING = 16, 64, 256, 8, 12000
N_OUT = 256
FLOW_WEB, FLOW_VOICE, FLOW_NONE = -1, -2, -3
IN_ROWS, IN_MAX_N = 64, 4800                         # tampon de lecture d'une entrée : pages touchées à la demande
MXL_ST_ABSENT, MXL_ST_OK, MXL_ST_FAULT = 0, 1, 2
KEEP_IO_EVERY_S = 0.02
MXL_NO_SLACK = 2 ** 63 - 1            # mxl_rt.h : MXL_RT_NO_SLACK

_VP, _I, _I64, _U64, _SZ = ctypes.c_void_p, ctypes.c_int, ctypes.c_int64, ctypes.c_uint64, ctypes.c_size_t
_I32, _U32, _D = ctypes.c_int32, ctypes.c_uint32, ctypes.c_double

# codes de refus STABLES (l'interface les traduit : plugin.audio_console.athread.<code>)
AR_ERR = {-1: "bad_argument", -2: "guard_displaced", -3: "already_running", -4: "thread_failed", -5: "no_plan",
          -6: "out_of_memory"}
MXL_ERR = {-1: "mxl_abi_refused", -2: "mxl_abi_refused", -3: "mxl_abi_refused", -4: "mxl_binding_unsupported",
           -7: "guard_displaced", -14: "out_of_memory"}
MXL_ERR_NAMES = {-1: "abi_tag", -2: "abi_libver", -3: "abi_layout", -4: "arg", -5: "busy", -6: "timeout", -7: "guard",
                 -8: "not_active", -9: "memory_fault", -10: "lib", -11: "layout", -12: "width", -13: "miss", -14: "nomem"}


class Refused(RuntimeError):
    """Le fil C ne peut pas démarrer : `code` stable (traduit par l'interface), message technique en anglais."""

    def __init__(self, code, detail=""):
        super().__init__("%s: %s" % (code, detail) if detail else code)
        self.code = code


# ------------------------------------------------------------------ dispositions (miroir de audio_rt.h / mxl_rt.h)
class PlanDesc(ctypes.Structure):
    _fields_ = [("gen", _U64), ("table", _VP), ("nrows", _I32), ("B", _I32),
                ("pool", _VP), ("pool_n", _I64), ("pool64", _VP), ("pool64_n", _I64),
                ("fp", _VP), ("fr", _VP), ("nflows", _I32), ("margin", _I32), ("fs", _I32), ("talk_drain", _I32),
                ("flow_kind", _VP), ("flow_arg", _VP), ("special", _VP), ("voice_prm", _VP),
                ("nout", _I32), ("out_floats", _I32), ("out_slot", _VP), ("out_ptr", _VP), ("out_nch", _VP),
                ("pacer_store", _VP), ("chunk", _I32), ("meter_every", _I32), ("nlisten", _I32), ("nseg", _I32),
                ("listen_slot", _VP), ("listen_ptr", _VP), ("listen_nch", _VP),
                ("seg_ptr", _VP), ("seg_n", _VP), ("seg_mask", _VP), ("nr128", _I32), ("snap_n", _I32),
                ("r128_mem", _VP), ("snap", _VP), ("meter", _VP), ("flow_delay", _VP), ("follow", _VP)]
FOLLOW_W = 4             # = AR_FOLLOW_W : {délai (-1 = calé), avance mini de la fenêtre, blocs de la fenêtre, sauts}


class Stats(ctypes.Structure):
    _fields_ = [("blocks", _U64), ("late_blocks", _U64), ("reanchors", _U64), ("errors", _U64), ("last_rc", _I64),
                ("pacer_chunks", _U64), ("pacer_pending", _U64), ("pacer_dropped", _U64),
                ("ack_gen", _U64), ("pacer_min_gen", _U64), ("sched_n", _U64), ("meter_pubs", _U64),
                ("r0", _I64), ("due_tai", _I64), ("cpu_load", _D), ("cpu_load_max", _D), ("compute_ms", _D),
                ("running", _U32), ("phase", _U32), ("rt_requested", _I32), ("rt_ok", _I32), ("rt_err", _I32),
                ("pad", _I32), ("steps", _U64), ("swaps", _U64),
                ("late_seq", _U64), ("late_ev", _I64 * (32 * 6))]     # ABI 4: AR_LATE_RING × AR_LATE_W

LATE_RING, LATE_W = 32, 6


def late_events(st, n=LATE_RING):
    """The last `n` logged late blocks of the C thread, oldest first: {tai_ms, lag_us, flush_us, prev_block_us,
    clock_drift_us}. Relaxed read of a ring the audio thread writes: an entry being written may be torn — a
    diagnosis, not an account (late_blocks is the account)."""
    seq = int(st.late_seq)
    out = []
    for s in range(max(0, seq - min(n, LATE_RING)), seq):
        e = st.late_ev[(s % LATE_RING) * LATE_W:(s % LATE_RING) * LATE_W + LATE_W]
        out.append({"tai_ms": round(e[0] / 1e6, 3), "lag_us": round(e[1] / 1e3, 1), "flush_us": round(e[2] / 1e3, 1),
                    "prev_block_us": round(e[3] / 1e3, 1), "clock_drift_us": round(e[4] / 1e3, 1)})
    return out


class _BufSlice(ctypes.Structure):
    _fields_ = [("pointer", _VP), ("size", _SZ)]


class _Wrapped(ctypes.Structure):
    _fields_ = [("fragments", _BufSlice * 2)]


class _Multi(ctypes.Structure):
    _fields_ = [("base", _Wrapped), ("stride", _SZ), ("count", _SZ)]


class _Version(ctypes.Structure):
    _fields_ = [("major", ctypes.c_uint16), ("minor", ctypes.c_uint16), ("bugfix", ctypes.c_uint16),
                ("build", ctypes.c_uint16), ("full", ctypes.c_char_p)]


class MxlAbi(ctypes.Structure):
    _fields_ = [("abi_tag", _U32), ("lib_major", ctypes.c_uint16), ("lib_minor", ctypes.c_uint16),
                ("lib_bugfix", ctypes.c_uint16), ("pad", ctypes.c_uint16),
                ("sizeof_buffer_slice", _U32), ("sizeof_wrapped_multi", _U32), ("sizeof_mutable_multi", _U32),
                ("offset_stride", _U32), ("offset_count", _U32), ("pad2", _U32),
                ("get_samples_nb", _VP), ("open_samples", _VP), ("commit_samples", _VP), ("cancel_samples", _VP),
                ("get_time", _VP), ("get_runtime_info", _VP)]


class InStats(ctypes.Structure):
    _fields_ = [("state", _U32), ("gen", _U32), ("channels", _U32), ("last_err", _I32), ("last_status", _I32),
                ("pad", _U32), ("reads", _U64), ("misses", _U64), ("errors", _U64), ("faults", _U64),
                ("miss_streak", _U64), ("last_ok_ns", _U64), ("slack_last", _I64), ("slack_min", _I64),
                ("slack_n", _U64)]


class OutStats(ctypes.Structure):
    _fields_ = [("state", _U32), ("gen", _U32), ("channels", _U32), ("last_err", _I32), ("last_status", _I32),
                ("has_idx", _U32), ("next_idx", _U64), ("written", _U64), ("filled", _U64), ("dropped", _U64),
                ("jumps", _U64), ("errors", _U64), ("faults", _U64), ("last_write_ns", _U64)]


class TalkStats(ctypes.Structure):
    _fields_ = [("packets", _U64), ("underruns", _U64), ("overflows", _U64), ("lost", _U64), ("late", _U64),
                ("resyncs", _U64), ("rejected", _U64), ("trims", _U64), ("ring_full", _U64), ("last_seq", _I64),
                ("has_last_seq", _I32), ("playing", _I32), ("buffer_samples", _I32), ("active", _I32)]


class ListenStats(ctypes.Structure):
    _fields_ = [("chunks", _U64), ("dropped", _U64), ("clients", _I32), ("max", _I32)]


def _sig(lib, name, res, args):
    f = getattr(lib, name)
    f.restype, f.argtypes = res, args
    return f


def _handle(obj):
    """Handle libmxl d'un lecteur / écrivain du binding (bobimxl : `_h`, c_void_p)."""
    h = getattr(obj, "_h", None)
    h = getattr(h, "value", h)
    if not h:
        raise Refused("mxl_binding_unsupported", "reader/writer without a libmxl handle (_h)")
    return int(h)


def mxl_abi(binding):
    """Ce que le binding a MESURÉ de la libmxl chargée (pointeurs résolus dans la bibliothèque DÉJÀ chargée,
    tailles ctypes, version) : mxl_rt_init refuse tout écart."""
    lib = getattr(binding, "_lib", None)
    if lib is None and callable(getattr(binding, "_load", None)):
        lib = binding._load()
    if lib is None:
        raise Refused("mxl_binding_unsupported", "binding exposes no loaded libmxl (_lib)")
    fn = lambda name: ctypes.cast(getattr(lib, name), _VP).value
    a = MxlAbi()
    try:
        a.get_samples_nb = fn("mxlFlowReaderGetSamplesNonBlocking")
        a.open_samples = fn("mxlFlowWriterOpenSamples")
        a.commit_samples = fn("mxlFlowWriterCommitSamples")
        a.get_time = fn("mxlGetTime")
        ver = lib.mxlGetVersion
    except AttributeError as e:
        raise Refused("mxl_binding_unsupported", str(e))
    try:                                     # avance des sources (2026-10-28) : facultatif, sans elle rien n'est mesuré
        a.get_runtime_info = fn("mxlFlowReaderGetRuntimeInfo")
    except AttributeError:
        a.get_runtime_info = None
    try:
        a.cancel_samples = fn("mxlFlowWriterCancelSamples")
    except AttributeError:
        a.cancel_samples = None
    V = getattr(binding, "mxlVersionType", _Version)
    v = V()
    if ver(ctypes.byref(v)) != 0:
        raise Refused("mxl_abi_refused", "mxlGetVersion failed")
    BS = getattr(binding, "mxlBufferSlice", _BufSlice)
    WM = getattr(binding, "mxlWrappedMultiBufferSlice", _Multi)
    MM = getattr(binding, "mxlMutableWrappedMultiBufferSlice", _Multi)
    a.abi_tag = 2
    a.lib_major, a.lib_minor, a.lib_bugfix = v.major, v.minor, v.bugfix
    a.sizeof_buffer_slice, a.sizeof_wrapped_multi = ctypes.sizeof(BS), ctypes.sizeof(WM)
    a.sizeof_mutable_multi = ctypes.sizeof(MM)
    a.offset_stride, a.offset_count = WM.stride.offset, WM.count.offset
    return a


# ------------------------------------------------------------------ ordre web, écoute (même interface que mxl_io)
class CTalk:
    """Tampon de gigue de l'ordre web en C (talk_jitter) : put() côté HTTP, pull() par le fil audio."""

    def __init__(self, lib, tj, clock_ns=time.monotonic_ns):
        self.lib, self.tj, self.clock_ns = lib, tj, clock_ns
        self.target = int(mxl_io.TALK_TARGET_MS * mxl_io.FS / 1000)
        self.max = int(mxl_io.TALK_MAX_MS * mxl_io.FS / 1000)

    def put(self, seq, samples):
        x = np.ascontiguousarray(samples, np.int16)
        rc = self.lib.talk_jitter_put(self.tj, int(seq), x.ctypes.data, int(x.size), int(self.clock_ns()))
        return rc != 0                   # 0 = taille refusée ; -1 = anneau plein (compté par le C, pas une faute du client)

    def stats(self):
        st = TalkStats()
        self.lib.talk_jitter_stats(self.tj, ctypes.byref(st), int(self.clock_ns()))
        return {"active": bool(st.active), "buffer_ms": round(st.buffer_samples * 1000.0 / mxl_io.FS, 2),
                "playing": bool(st.playing), "packets": st.packets, "underruns": st.underruns,
                "overflows": st.overflows, "trims": st.trims, "lost": st.lost, "late": st.late,
                "resyncs": st.resyncs, "rejected": st.rejected, "last_seq": st.last_seq if st.has_last_seq else None,
                "target_ms": self.target * 1000.0 / mxl_io.FS, "max_ms": self.max * 1000.0 / mxl_io.FS}

    def ring_full(self):
        st = TalkStats()
        self.lib.talk_jitter_stats(self.tj, ctypes.byref(st), int(self.clock_ns()))
        return st.ring_full


class CListenClient:
    def __init__(self, hub, idx, mono):
        self.hub, self.idx, self.mono = hub, idx, mono
        self.closed = False
        self._buf = ctypes.create_string_buffer(2 * 2 * mxl_io.CHUNK_FRAMES)

    def get(self, timeout=1.0):
        """Le plus ancien morceau (int16 LE, 10 ms) ou None après `timeout` : sondage à 2 ms, le fil audio n'attend
        jamais personne."""
        end = time.monotonic() + timeout
        while True:
            n = self.hub.lib.rt_listen_read(self.hub.h, self.idx, self._buf)
            if n:
                return self._buf.raw[:n]
            if self.closed or time.monotonic() >= end:
                return None
            time.sleep(0.002)

    @property
    def dropped(self):
        return self.hub.lib.rt_listen_client_dropped(self.hub.h, self.idx)

    def close(self):
        if not self.closed:
            self.closed = True
            self.hub._close(self)


class CListenHub:
    """Diffuseur d'un bus d'écoute (rt_listen) : un écrivain (le fil audio), au plus 4 lecteurs."""

    def __init__(self, lib, h):
        self.lib, self.h = lib, h
        self.max_clients = mxl_io.MAX_LISTENERS
        self.lock = threading.Lock()                 # ouverture / fermeture entre fils HTTP (jamais pris par le C)

    def open(self, mono=False):
        with self.lock:
            c = self.lib.rt_listen_open(self.h, 1 if mono else 0)
        return None if c < 0 else CListenClient(self, c, mono)

    def _close(self, cl):
        with self.lock:
            self.lib.rt_listen_close(self.h, cl.idx)

    def count(self):
        return self.stats()["clients"]

    def stats(self):
        st = ListenStats()
        self.lib.rt_listen_stats(self.h, ctypes.byref(st))
        return {"clients": st.clients, "max": st.max, "chunks": st.chunks, "dropped": st.dropped}


# ------------------------------------------------------------------ flux MXL (politique de mxl_io.Io)
class _In:
    __slots__ = ("name", "slot", "reader", "buf", "state", "next_try", "attempt", "none_since", "next_poll",
                 "reopens", "recreated", "errors", "last_error", "seen_reads", "seen_errors", "channels", "arrival")

    def __init__(self, name, slot):
        self.name, self.slot = name, slot
        self.reader = None
        self.buf = np.zeros(IN_ROWS * IN_MAX_N, np.float32)
        self.state = "absent"
        self.next_try = 0.0
        self.attempt = 0
        self.none_since = None
        self.next_poll = 0.0
        self.reopens = self.recreated = self.errors = 0
        self.last_error = None
        self.seen_reads = self.seen_errors = 0
        self.channels = None
        self.arrival = mxl_io.Arrival()


class _Out:
    __slots__ = ("key", "slot", "oid", "writer", "grain", "next_try", "attempt", "errors", "last_error", "seen_errors")

    def __init__(self, key, slot, oid):
        self.key, self.slot, self.oid = key, slot, oid
        self.writer = None
        self.grain = None                             # write size the open writer announces
        self.next_try = 0.0
        self.attempt = 0
        self.errors = 0
        self.last_error = None
        self.seen_errors = 0


class Desc:
    """Un plan préparé pour le C : la structure publiée et TOUT ce qu'elle pointe (gardé vivant ici)."""

    def __init__(self, plan, gen):
        self.plan, self.gen = plan, gen
        self.st = PlanDesc()
        self.keep = []
        self.meter = None
        self.layout = None
        self.voice_idx = []
        self.out_keys = []
        self.in_names = []
        self.follow, self.follow_names = None, []
        self.pub_seen = 0
        self.meters_cache = None


class CRuntime:
    """Le fil audio C d'UNE console. `sync=True` : aucun fil POSIX, `step_once(now_ns)` exécute un tour (tests)."""

    def __init__(self, lib, io, hostname, margin, meters_every_s, sync=False, log=print, clock_ns=time.monotonic_ns):
        self.lib, self.io, self.hostname, self.sync, self.log = lib, io, hostname, sync, log
        self.margin, self.meters_every_s = int(margin), float(meters_every_s)
        L = lib
        try:
            _sig(L, "audio_rt_abi_version", _I, [])
            _sig(L, "audio_rt_plan_size", _SZ, [])
            _sig(L, "audio_rt_stats_size", _SZ, [])
            if (L.audio_rt_abi_version() != AUDIO_RT_ABI or L.audio_rt_plan_size() != ctypes.sizeof(PlanDesc)
                    or L.audio_rt_stats_size() != ctypes.sizeof(Stats)):
                raise Refused("kernel_audio_rt_abi", "audio_rt ABI v%d (%d/%d bytes), expected v%d (%d/%d)" % (
                    L.audio_rt_abi_version(), L.audio_rt_plan_size(), L.audio_rt_stats_size(), AUDIO_RT_ABI,
                    ctypes.sizeof(PlanDesc), ctypes.sizeof(Stats)))
            _sig(L, "audio_rt_create", _VP, [_VP, _VP, _VP, _I])
            _sig(L, "audio_rt_destroy", None, [_VP])
            _sig(L, "audio_rt_stats", _VP, [_VP])
            _sig(L, "audio_rt_sched", _VP, [_VP, _I])
            _sig(L, "audio_rt_set_in_buffer", _I, [_VP, _I, _VP, _I, _I])
            _sig(L, "audio_rt_set_listen", None, [_VP, _I, _VP])
            _sig(L, "audio_rt_set_voice", None, [_VP, _I, _VP])
            _sig(L, "audio_rt_publish", _VP, [_VP, _VP])
            _sig(L, "audio_rt_acked", _U64, [_VP])
            _sig(L, "audio_rt_start", _I, [_VP, _I])
            _sig(L, "audio_rt_stop", _I, [_VP])
            _sig(L, "audio_rt_step_once", _I, [_VP, _I64])
            _sig(L, "audio_rt_pacer_flush", _I, [_VP, _I64])
            _sig(L, "mxl_rt_init", _I, [ctypes.POINTER(MxlAbi), _I, _I, ctypes.POINTER(_VP)])
            _sig(L, "mxl_rt_destroy", None, [_VP])
            _sig(L, "mxl_rt_reg_in", _I, [_VP, _I, _VP, _I, _SZ, _VP])
            _sig(L, "mxl_rt_reg_out", _I, [_VP, _I, _VP, _I])
            _sig(L, "mxl_rt_unreg_in", _I, [_VP, _I, _I64])
            _sig(L, "mxl_rt_unreg_out", _I, [_VP, _I, _I64])
            _sig(L, "mxl_rt_in_stats", ctypes.POINTER(InStats), [_VP, _I])
            _sig(L, "mxl_rt_out_stats", ctypes.POINTER(OutStats), [_VP, _I])
            _sig(L, "mxl_rt_in_take_slack", _I64, [_VP, _I])
            _sig(L, "talk_jitter_create", _VP, [_D, _D, _D])
            _sig(L, "talk_jitter_destroy", None, [_VP])
            _sig(L, "talk_jitter_put", _I, [_VP, _I64, _VP, _I, _I64])
            _sig(L, "talk_jitter_stats", None, [_VP, ctypes.POINTER(TalkStats), _I64])
            _sig(L, "rt_listen_create", _VP, [])
            _sig(L, "rt_listen_open", _I, [_VP, _I])
            _sig(L, "rt_listen_close", None, [_VP, _I])
            _sig(L, "rt_listen_read", _I, [_VP, _I, _VP])
            _sig(L, "rt_listen_client_dropped", _U64, [_VP, _I])
            _sig(L, "rt_listen_stats", None, [_VP, ctypes.POINTER(ListenStats)])
            _sig(L, "rt_voice_create", _VP, [])
            _sig(L, "rt_voice_set", _U32, [_VP, _VP, _I32])
            _sig(L, "rt_voice_acked", _U32, [_VP])
            _sig(L, "rt_meter_create", _VP, [_I, _VP])
            _sig(L, "rt_meter_destroy", None, [_VP])
            _sig(L, "rt_meter_read", _U64, [_VP, _VP])
        except AttributeError as e:
            raise Refused("kernel_without_audio_rt", str(e))
        self._abi = mxl_abi(io.mxl)
        mx = _VP()
        rc = L.mxl_rt_init(ctypes.byref(self._abi), AR_MAX_IN, N_OUT, ctypes.byref(mx))
        if rc:
            raise Refused(MXL_ERR.get(rc, "mxl_rt_refused"), "mxl_rt_init -> %s" % MXL_ERR_NAMES.get(rc, rc))
        self.mx = mx.value
        self.tj = L.talk_jitter_create(mxl_io.TALK_TARGET_MS, mxl_io.TALK_MAX_MS, mxl_io.TALK_TIMEOUT_MS)
        self.rt = L.audio_rt_create(self.mx, self.tj, self._abi.get_time, 1 if sync else 0)
        if not self.rt or not self.tj:
            raise Refused("out_of_memory", "audio_rt_create")
        self.stats = Stats.from_address(L.audio_rt_stats(self.rt))
        self.talk = CTalk(L, self.tj, clock_ns)
        self.threaded = False
        self._gen = 0
        self.ins, self.outs = {}, {}                  # nom de flux -> _In ; (nom, largeur) -> _Out
        self._in_free, self._out_free = list(range(AR_MAX_IN)), list(range(N_OUT))
        self.listen_slots, self.listen_hubs = {}, {}  # id du bus d'écoute -> case ; -> CListenHub
        self.voice_slots, self.voice_obj = {}, {}     # id du nœud -> case ; -> rt_voice
        self.voice_want, self.voice_keep, self.voice_meta = {}, {}, {}
        self.descs = {}                               # gen -> Desc (publiés, pas encore démontés)
        self.follow_last = {}                         # flux « au fil de l'eau » -> dernier délai lu : repris au plan suivant
        self._io_at = 0.0
        self.io_lock = threading.Lock()               # enregistrements (fil de contrôle) — jamais pris par le C

    # ------------------------------------------------------------------ cases
    def in_slot(self, name):
        x = self.ins.get(name)
        if x is None:
            if not self._in_free:
                raise RuntimeError("audio_rt: no free input slot")
            x = self.ins[name] = _In(name, self._in_free.pop(0))
        return x

    def out_slot(self, key, oid):
        o = self.outs.get(key)
        if o is None:
            if not self._out_free:
                raise RuntimeError("audio_rt: no free output slot")
            o = self.outs[key] = _Out(key, self._out_free.pop(0), oid)
        o.oid = oid
        return o

    def listen_slot(self, lid):
        s = self.listen_slots.get(lid)
        if s is None:
            if len(self.listen_slots) >= AR_MAX_LISTEN:
                return -1
            s = self.listen_slots[lid] = len(self.listen_slots)
        return s

    def listen_hub(self, lid):
        hub = self.listen_hubs.get(lid)
        if hub is None:
            s = self.listen_slot(lid)
            h = self.lib.rt_listen_create()
            hub = self.listen_hubs[lid] = CListenHub(self.lib, h)
            if s >= 0:
                self.lib.audio_rt_set_listen(self.rt, s, h)
        return hub

    def voice_slot(self, nid):
        s = self.voice_slots.get(nid)
        if s is None:
            if len(self.voice_slots) >= AR_MAX_VOICE:
                return -1
            s = self.voice_slots[nid] = len(self.voice_slots)
            v = self.voice_obj[nid] = self.lib.rt_voice_create()
            self.lib.audio_rt_set_voice(self.rt, s, v)
        return s

    # ------------------------------------------------------------------ clips vocaux
    def set_voice(self, nid, key, clip):
        """clip : float32 (clip + 1 s de silence, comme runtime.set_voice) ou None pour retirer. Déposé au C dès que
        le remplacement précédent est accusé (jamais bloquant : `voice_sync` réessaie)."""
        self.voice_slot(nid)
        self.voice_want[nid] = (key, None if clip is None else np.ascontiguousarray(clip, np.float32))
        if clip is None:
            self.voice_meta.pop(nid, None)
        else:
            self.voice_meta[nid] = {"key": key, "seconds": round(len(clip) / mxl_io.FS, 2)}
        self.voice_sync()

    def voice_sync(self):
        for nid, (key, clip) in list(self.voice_want.items()):
            v = self.voice_obj.get(nid)
            if v is None:
                continue
            seq = self.lib.rt_voice_set(v, clip.ctypes.data if clip is not None else None,
                                        int(clip.size) if clip is not None else 0)
            if not seq:
                continue                              # le remplacement précédent n'est pas encore accusé
            self.voice_keep.setdefault(nid, []).append((seq, clip))
            del self.voice_want[nid]
        for nid, lst in self.voice_keep.items():      # un tampon remplacé n'est libéré qu'après l'accusé du suivant
            acked = self.lib.rt_voice_acked(self.voice_obj[nid])
            inuse = [i for i, (s, _c) in enumerate(lst) if s <= acked]
            if inuse:
                del lst[:inuse[-1]]

    # ------------------------------------------------------------------ plans
    def make_desc(self, plan):
        if plan.executor != "c" or getattr(plan, "_tab_p", None) is None:
            raise Refused("executor_python", "the C audio thread runs C plans only")
        self._gen += 1
        d = Desc(plan, self._gen)
        st, K = d.st, d.keep
        B, names = plan.B, plan._flow_names

        def arr(a, dt):
            a = np.ascontiguousarray(np.asarray(a, dt))
            K.append(a)
            return a
        kinds, args = arr(np.full(max(len(names), 1), FLOW_NONE), np.int32), arr(np.zeros(max(len(names), 1)), np.int32)
        for i, f in enumerate(names):
            if f == engine.WEB_FLOW:
                kinds[i] = FLOW_WEB
            elif f.startswith(engine.VOICE_PREFIX):
                kinds[i], args[i] = FLOW_VOICE, self.voice_slot(f[len(engine.VOICE_PREFIX):])
            else:
                kinds[i] = self.in_slot(f).slot
                d.in_names.append(f)
        delays = arr([int(plan.flow_delay.get(f, 0)) for f in names] or [0], np.int32)
        # « au fil de l'eau » : le délai acquis par le plan en service est REPRIS (un changement de structure ne doit pas
        # renvoyer la source à sec le temps qu'elle se recale) ; le C est seul écrivain ensuite
        self.follow_info()
        follow = np.full((max(len(names), 1), FOLLOW_W), -1, np.int64)
        ff = getattr(plan, "follow_flows", ())
        for i, f in enumerate(names):
            if f in ff:
                follow[i] = (int(self.follow_last.get(f, 0)), np.iinfo(np.int64).max, 0, 0)
        follow = arr(follow, np.int64)
        d.follow, d.follow_names = follow, list(names)
        special = arr(np.zeros(max(len(names), 1) * B), np.float32)
        d.voice_prm = arr(np.zeros(max(len(names), 1) * 2), np.float64)
        self.refresh_voice(d)
        oslot, optr, onch = [], [], []
        for oid, b in plan.flows_out.items():
            o = self.out_slot((out_flow_name(self.hostname, oid), b.nch), oid)
            d.out_keys.append(o.key)
            oslot.append(o.slot)
            optr.append(b.p[0])
            onch.append(b.nch)
            if not (b.arr.flags["C_CONTIGUOUS"] and b.arr.shape == (b.nch, B)):
                raise RuntimeError("audio_rt: published flow %s is not a contiguous (nch, B) block" % oid)
        out_floats = int(sum(onch) * B)
        lslot, lptr, lnch = [], [], []
        for lid, buf in plan.listen_outs.items():
            if buf is None:
                continue
            s = self.listen_slot(lid)
            if s < 0:
                continue
            lslot.append(s)
            lptr.append(buf.p[0])
            lnch.append(buf.nch)
        segs, r128 = d.layout = plan.meter_layout()
        snap_n = sum(a.size for a, _m in segs) + 6 * len(r128)
        d.meter = self.lib.rt_meter_create(max(snap_n, 1), None)
        snap = arr(np.zeros(max(snap_n, 1)), np.float64)
        d.raw = np.zeros(max(snap_n, 1), np.float64)
        st.gen = d.gen
        st.table, st.nrows, st.B = plan._tab_p, plan.nrows, B
        st.pool, st.pool_n = plan._pool_p, plan._pool.mem.size
        st.pool64, st.pool64_n = plan._pool64_p, plan._pool64.mem.size
        st.fp, st.fr, st.nflows = plan._fp_p, plan._fr_p, len(names)
        st.margin, st.fs = int(getattr(plan, "margin", self.margin)), int(plan.fs)   # marge PAR PLAN (doc)
        st.talk_drain = 1 if (plan.talk_web and engine.WEB_FLOW not in plan.inputs_needed) else 0
        st.flow_kind, st.flow_arg = kinds.ctypes.data, args.ctypes.data
        st.special, st.voice_prm = special.ctypes.data, d.voice_prm.ctypes.data
        st.nout, st.out_floats = len(oslot), out_floats
        st.out_slot = arr(oslot or [0], np.int32).ctypes.data
        st.out_ptr = arr(optr or [0], np.uint64).ctypes.data
        st.out_nch = arr(onch or [0], np.int32).ctypes.data
        st.pacer_store = arr(np.zeros(max(AR_PACER_Q * out_floats, 1)), np.float32).ctypes.data
        st.chunk = mxl_io.write_size(self.io, B)
        st.meter_every = max(1, round(self.meters_every_s * plan.fs / B))
        st.nlisten = len(lslot)
        st.listen_slot = arr(lslot or [0], np.int32).ctypes.data
        st.listen_ptr = arr(lptr or [0], np.uint64).ctypes.data
        st.listen_nch = arr(lnch or [0], np.int32).ctypes.data
        st.nseg = len(segs)
        st.seg_ptr = arr([int(a.ctypes.data) for a, _m in segs] or [0], np.uint64).ctypes.data
        st.seg_n = arr([a.size for a, _m in segs] or [0], np.int32).ctypes.data
        st.seg_mask = arr([m for _a, m in segs] or [0], np.uint64).ctypes.data
        st.nr128, st.snap_n = len(r128), snap_n
        st.r128_mem = arr([plan.states["r128:" + e][1][0].addr for e in r128] or [0], np.uint64).ctypes.data
        st.snap, st.meter = snap.ctypes.data, d.meter
        st.flow_delay = delays.ctypes.data
        st.follow = follow.ctypes.data
        self.descs[d.gen] = d
        return d

    def refresh_voice(self, d):
        """{actif, niveau} des clips du plan — lus par le C à chaque bloc ; à rappeler après tout réglage (Plan.set)."""
        plan, prm = d.plan, d.voice_prm
        for i, f in enumerate(plan._flow_names):
            if f.startswith(engine.VOICE_PREFIX):
                g = plan.voice_feeds.get(f)
                prm[2 * i + 1] = float(g.get("level_dbfs", -18.0)) if g is not None else -120.0
                prm[2 * i] = 1.0 if (g is not None and g.get("sig") == "voice") else 0.0

    def publish(self, d):
        """Publie `d` ; rend le Desc précédemment en attente que le C n'a jamais pris (à démonter tout de suite)."""
        with self.io_lock:
            self.keep_io(force=True, wanted=d)
        prev = self.lib.audio_rt_publish(self.rt, ctypes.addressof(d.st))
        if prev:
            for g, x in list(self.descs.items()):
                if ctypes.addressof(x.st) == prev:
                    return x
        return None

    def acked(self):
        return int(self.lib.audio_rt_acked(self.rt))

    def can_free(self, gen):
        """Un plan de génération `gen` n'est plus touché par le C : un plan plus récent est accusé ET le pacer n'en
        retient plus aucun bloc."""
        return int(self.stats.ack_gen) > gen and int(self.stats.pacer_min_gen) > gen

    def free(self, d):
        """Démonte le Desc (le plan lui-même est démonté par l'appelant). Les sorties que plus aucun plan vivant ne
        publie sont retirées (quiescence) et fermées."""
        self.descs.pop(d.gen, None)
        if d.meter:
            self.lib.rt_meter_destroy(d.meter)
            d.meter = None
        live = {k for x in self.descs.values() for k in x.out_keys}
        with self.io_lock:
            for k in d.out_keys:
                if k not in live and k in self.outs:
                    o = self.outs[k]
                    if self.lib.mxl_rt_unreg_out(self.mx, o.slot, 0) == 0:
                        self._close(o.writer)
                        o.writer = None
                        del self.outs[k]
                        self._out_free.append(o.slot)

    # ------------------------------------------------------------------ vu-mètres
    def meters(self, d):
        """Dernier instantané publié par le C pour le plan de `d`, mis en forme (Plan.meters(snap=…)) ; None si rien
        n'est encore publié. Mis en cache par numéro de publication."""
        if d is None or not d.meter:
            return None
        pub = self.lib.rt_meter_read(d.meter, d.raw.ctypes.data)
        if not pub:
            return d.meters_cache
        if pub == d.pub_seen and d.meters_cache is not None:
            return d.meters_cache
        segs, r128 = d.layout
        snap, off = {}, 0
        raw = d.raw.copy()
        for a, _m in segs:
            snap[id(a)] = raw[off:off + a.size].view(a.dtype)
            off += a.size
        for e in r128:
            snap["r128:" + e] = raw[off:off + 6]
            off += 6
        d.meters_cache = d.plan.meters(snap=snap)
        d.pub_seen = pub
        return d.meters_cache

    # ------------------------------------------------------------------ E/S (politique de mxl_io.Io)
    @staticmethod
    def _close(obj):
        if obj is not None:
            try:
                obj.close()
            except Exception:
                pass

    def _err_text(self, st):
        e = MXL_ERR_NAMES.get(st.last_err, st.last_err)
        return "%s (libmxl status %d)" % (e, st.last_status) if st.last_status else str(e)

    def keep_io(self, force=False, wanted=None):
        """Ouvre / rouvre / recrée les flux des plans vivants (`wanted` : un plan sur le point d'être publié). Au plus
        toutes les KEEP_IO_EVERY_S, sauf `force`."""
        now = self.io.clock()
        if not force and now - self._io_at < KEEP_IO_EVERY_S:
            return
        self._io_at = now
        descs = list(self.descs.values()) + ([wanted] if wanted is not None else [])
        need_in = {n for x in descs for n in x.in_names}
        need_out = {k for x in descs for k in x.out_keys}
        L, mx = self.lib, self.mx
        for name in need_in:
            x = self.ins[name]
            st = L.mxl_rt_in_stats(mx, x.slot).contents
            if x.reader is not None:                  # avance de la source : la pire depuis le tour précédent
                v = L.mxl_rt_in_take_slack(mx, x.slot)
                if v != MXL_NO_SLACK:
                    x.arrival.note(v, now)
            if x.reader is None:
                if now < x.next_try:
                    continue
                try:
                    r = self.io.mxl.AudioReader(self.io.instance(), name)
                    h = _handle(r)
                except Exception as e:
                    x.errors += 1
                    x.last_error = "%s: %s" % (type(e).__name__, e)
                    x.state = "absent"
                    x.next_try = now + mxl_io.RETRY_BACKOFF[min(x.attempt, len(mxl_io.RETRY_BACKOFF) - 1)]
                    x.attempt += 1
                    continue
                L.audio_rt_set_in_buffer(self.rt, x.slot, x.buf.ctypes.data, IN_ROWS, IN_MAX_N)
                rc = L.mxl_rt_reg_in(mx, x.slot, h, IN_ROWS, IN_MAX_N, x.buf.ctypes.data)
                if rc:
                    x.errors += 1
                    x.last_error = "register: %s" % MXL_ERR_NAMES.get(rc, rc)
                    self._close(r)
                    continue
                x.reader, x.attempt, x.state, x.none_since = r, 0, "silent", now
                x.seen_reads, x.seen_errors = st.reads, st.errors
                continue
            if st.state == MXL_ST_FAULT:              # erreur ou faute mémoire : lecteur abandonné, rouvert au tour suivant
                if L.mxl_rt_unreg_in(mx, x.slot, 0) == 0:
                    self._close(x.reader)
                    x.reader, x.state, x.none_since = None, "absent", None
                    x.last_error = self._err_text(st)
                continue
            if st.reads != x.seen_reads and st.miss_streak == 0:
                x.seen_reads = st.reads
                x.state, x.none_since, x.channels = "ok", None, int(st.channels)
                continue
            if st.miss_streak == 0 and st.reads == x.seen_reads and x.state == "ok":
                continue
            if x.none_since is None:
                x.none_since = now
            if now >= x.next_poll:                    # garde de génération : anneau mort = tête figée, sans exception
                x.next_poll = now + mxl_io.POLL_STALE_S
                if L.mxl_rt_unreg_in(mx, x.slot, 0) == 0:     # le C ne touche plus le handle pendant poll_stale
                    try:
                        if x.reader.poll_stale():
                            x.reopens += 1
                    except Exception as e:
                        x.last_error = "poll_stale: %s" % e
                    try:
                        L.mxl_rt_reg_in(mx, x.slot, _handle(x.reader), IN_ROWS, IN_MAX_N, x.buf.ctypes.data)
                    except Refused as e:
                        x.last_error = str(e)
            age = now - x.none_since
            x.state = "silent" if age > mxl_io.SILENT_AFTER_S else "late"
            if age > mxl_io.RECREATE_AFTER_S:
                if L.mxl_rt_unreg_in(mx, x.slot, 0) == 0:
                    x.recreated += 1
                    self._close(x.reader)
                    x.reader, x.state, x.none_since = None, "absent", None
                    x.last_error = "silent for %.0f s: reader recreated" % age
        for key in need_out:
            o = self.outs[key]
            st = L.mxl_rt_out_stats(mx, o.slot).contents
            if o.writer is None:
                if now < o.next_try:
                    continue
                try:
                    g = getattr(self.io, "write_grain", None)
                    w = self.io.mxl.AudioWriter(self.io.instance(), key[0], channels=key[1], sample_rate=mxl_io.FS,
                                                index_mode="tai", grain=g)
                    h = _handle(w)
                except Exception as e:
                    o.errors += 1
                    o.last_error = "%s: %s" % (type(e).__name__, e)
                    o.next_try = now + mxl_io.RETRY_BACKOFF[min(o.attempt, len(mxl_io.RETRY_BACKOFF) - 1)]
                    o.attempt += 1
                    continue
                rc = L.mxl_rt_reg_out(mx, o.slot, h, int(key[1]))
                if rc:
                    o.errors += 1
                    o.last_error = "register: %s" % MXL_ERR_NAMES.get(rc, rc)
                    self._close(w)
                    continue
                o.writer, o.attempt, o.grain = w, 0, g
                continue
            if o.grain != getattr(self.io, "write_grain", None):    # block size changed: reopen to announce it
                if L.mxl_rt_unreg_out(mx, o.slot, 0) == 0:
                    self._close(o.writer)
                    o.writer = None
                continue
            if st.state == MXL_ST_FAULT:              # comme OutPort : l'écrivain est fermé, rouvert au tour suivant
                if L.mxl_rt_unreg_out(mx, o.slot, 0) == 0:
                    self._close(o.writer)
                    o.writer = None
                    o.last_error = self._err_text(st)

    # ------------------------------------------------------------------ état publié
    def inputs_info(self):
        out, now = {}, self.io.clock()
        for name, x in self.ins.items():
            st = self.lib.mxl_rt_in_stats(self.mx, x.slot).contents
            out[name] = {"state": x.state, "reads": int(st.reads), "misses": int(st.misses), "reopens": x.reopens,
                         "recreated": x.recreated, "errors": x.errors + int(st.errors),
                         "channels": x.channels if x.channels is not None else (int(st.channels) or None),
                         "last_error": x.last_error, "slack": x.arrival.worst(now), "slack_last": x.arrival.last}
        return out

    def follow_info(self):
        """{flux : {delay, moves}} des flux « au fil de l'eau » du plan EN SERVICE (accusé) — lu sans verrou, le C est
        seul écrivain. Retient le dernier délai de chaque flux pour le plan suivant (make_desc)."""
        cur = self.descs.get(int(self.stats.ack_gen))
        if cur is None or getattr(cur, "follow", None) is None:
            return {}
        out = {}
        for i, f in enumerate(cur.follow_names):
            d = int(cur.follow[i, 0])
            if d >= 0:
                out[f] = {"delay": d, "moves": int(cur.follow[i, 3])}
                self.follow_last[f] = d
        return out

    def outputs_info(self, oids):
        """{oid: même forme que mxl_io.OutPort.info()} pour les sorties du plan en service."""
        out = {}
        for oid, key in oids.items():
            o = self.outs.get(key)
            if o is None:
                continue
            st = self.lib.mxl_rt_out_stats(self.mx, o.slot).contents
            out[oid] = {"flow": key[0], "channels": key[1], "written": int(st.written),
                        "next_index": int(st.next_idx) if st.has_idx and st.state == MXL_ST_OK else None,
                        "filled": int(st.filled), "dropped": int(st.dropped), "jumps": int(st.jumps),
                        "errors": o.errors + int(st.errors), "last_error": o.last_error}
        return out

    def faults(self):
        n = 0
        for x in self.ins.values():
            n += int(self.lib.mxl_rt_in_stats(self.mx, x.slot).contents.faults)
        for o in self.outs.values():
            n += int(self.lib.mxl_rt_out_stats(self.mx, o.slot).contents.faults)
        return n

    def sched_rings(self):
        n = int(self.stats.sched_n)
        m = min(n, AR_SCHED_RING)
        if not m:
            return 0, None, None
        w = np.ctypeslib.as_array((ctypes.c_double * AR_SCHED_RING).from_address(self.lib.audio_rt_sched(self.rt, 0)))
        d = np.ctypeslib.as_array((ctypes.c_double * AR_SCHED_RING).from_address(self.lib.audio_rt_sched(self.rt, 1)))
        return n, w[:m].copy(), d[:m].copy()

    def quiet(self, max_s=0.006):
        """Avant d'écrire des coefficients (Plan.set) : attend, au plus `max_s`, que le fil soit en ATTENTE avec plus
        de 0,5 ms devant lui. Les écritures de mots alignés sont atomiques ; ceci évite qu'un JEU de coefficients
        (biquad : 5 mots) soit lu à moitié par un bloc en cours. Borné : jamais une attente de plus d'un bloc."""
        if not self.threaded:
            return
        end = time.monotonic() + max_s
        while time.monotonic() < end:
            if self.stats.phase == 0 and int(self.stats.due_tai) - self.io.now_ns() > 500000:
                return
            time.sleep(0.0002)

    # ------------------------------------------------------------------ marche
    def start(self, prio=0):
        rc = self.lib.audio_rt_start(self.rt, int(prio))
        if rc:
            raise Refused(AR_ERR.get(rc, "start_failed"), "audio_rt_start -> %d" % rc)
        self.threaded = True

    def stop(self):
        if self.threaded:
            self.lib.audio_rt_stop(self.rt)
            self.threaded = False

    def step_once(self, now_ns):
        return self.lib.audio_rt_step_once(self.rt, int(now_ns))

    def flush(self, now_ns):
        return self.lib.audio_rt_pacer_flush(self.rt, int(now_ns))


out_flow_name = engine.cm.out_flow_name          # une seule définition : console_model
