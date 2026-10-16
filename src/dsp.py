"""Enveloppe Python du noyau DSP `audio_dsp.c` (console audio) — ctypes + numpy.

`load(chemin_so)` charge le noyau ou LÈVE : il n'y a volontairement aucun repli numpy (une console
qui tourne à une fraction de la cadence sans le dire est pire qu'une console qui refuse de
démarrer). Comment le .so arrive dans le conteneur n'est pas l'affaire de ce module.

Signal : float32 contigu. États et coefficients : float64 contigus, POSSÉDÉS PAR L'APPELANT
(cf. les fonctions `*_state`) — le noyau n'a aucun état statique.
"""
import ctypes
import math
import threading
from collections import deque

import numpy as np

FS = 48000
ABI = 6          # 6 : détecteurs séparés, absmax2, mulg, ms_decode (0.4.42) ; 3 : accumulateurs de bus float64, témoin de dépassement, FTZ/DAZ ; 4 : dsp_xfade (bypass), mesures par canal, PFL, ordre ; 5 : dsp_mono_xfade (moniteur d'écoute)
_VP = ctypes.c_void_p
_I = ctypes.c_int
_F = ctypes.c_float


def _p(a):
    return a.ctypes.data_as(_VP)


def _chk(a, dt, nom="tableau"):
    if not isinstance(a, np.ndarray) or a.dtype != dt or not a.flags["C_CONTIGUOUS"]:
        raise TypeError("%s : ndarray %s contigu requis" % (nom, np.dtype(dt).name))
    return a


def load(so_path):
    """Charge le noyau et vérifie l'ABI. Lève OSError / RuntimeError sinon."""
    lib = ctypes.CDLL(so_path)
    lib.dsp_abi_version.restype = _I
    if lib.dsp_abi_version() != ABI:
        raise RuntimeError("ABI du noyau DSP inattendue : %d (attendu %d)"
                           % (lib.dsp_abi_version(), ABI))
    return Dsp(lib)


class Dsp:
    """Appels au noyau. `out` omis → nouveau tableau ; `out=in` → en place."""

    def __init__(self, lib):
        self.lib = lib
        L = lib
        L.dsp_peak.restype = _F
        L.dsp_sumsq.restype = ctypes.c_double
        L.dsp_kweight_energy.restype = ctypes.c_double
        L.dsp_limiter_state_size.restype = _I
        L.dsp_limiter_latency.restype = _I
        L.dsp_ftz_enter.restype = ctypes.c_uint32
        L.dsp_ftz_leave.argtypes = [ctypes.c_uint32]

    @staticmethod
    def _out(x, out):
        _chk(x, np.float32, "in")
        if out is None:
            out = np.empty_like(x)
        _chk(out, np.float32, "out")
        return out

    # -- filtres
    def biquad(self, x, coef, z, out=None):
        """coef = (b0,b1,b2,a1,a2) ; z = float64[2] (état, modifié)."""
        out = self._out(x, out)
        c = np.asarray(coef, np.float64)
        self.lib.dsp_biquad(_p(x), _p(out), _I(x.size), _p(c), _p(_chk(z, np.float64, "z")))
        return out

    def biquad_chain(self, x, coefs, z, out=None):
        """coefs = tableau (k,5) float64 ; z = float64[2k]."""
        out = self._out(x, out)
        c = np.ascontiguousarray(coefs, np.float64)
        self.lib.dsp_biquad_chain(_p(x), _p(out), _I(x.size), _p(c),
                                  _p(_chk(z, np.float64, "z")), _I(c.shape[0]))
        return out

    # -- gains / sommes
    def gain_ramp(self, x, g0, g1, out=None):
        out = self._out(x, out)
        self.lib.dsp_gain_ramp(_p(x), _p(out), _I(x.size), _F(g0), _F(g1))
        return out

    def xfade(self, wet, dry, w0, w1):
        """Bypass : wet(float32, en place) <- w·wet + (1-w)·dry, w en rampe w0->w1 (1 = traité).
        w0 == w1 == 0 : copie du sec (sans multiplier le traité)."""
        _chk(wet, np.float32, "wet")
        self.lib.dsp_xfade(_p(wet), _p(_chk(dry, np.float32, "dry")), _I(wet.size), _F(w0), _F(w1))
        return wet

    def mix_add(self, x, acc, g0, g1):
        """acc += g·x (rampe g0→g1). Retourne acc."""
        _chk(acc, np.float32, "acc")
        self.lib.dsp_mix_add(_p(_chk(x, np.float32, "in")), _p(acc), _I(x.size), _F(g0), _F(g1))
        return acc

    def mix_add64(self, x, acc, g0, g1):
        """acc(float64) += g·x : accumulateur de bus en double. Retourne acc."""
        _chk(acc, np.float64, "acc")
        self.lib.dsp_mix_add64(_p(_chk(x, np.float32, "in")), _p(acc), _I(x.size), _F(g0), _F(g1))
        return acc

    def sub_gain64(self, total, contrib, g0, g1, out=None):
        """N-1 depuis des sommes float64 : out(float32) = (float)(total − g·contrib)."""
        _chk(total, np.float64, "total")
        _chk(contrib, np.float64, "contrib")
        if out is None:
            out = np.empty(total.shape, np.float32)
        self.lib.dsp_sub_gain64(_p(total), _p(contrib), _p(_chk(out, np.float32, "out")),
                                _I(total.size), _F(g0), _F(g1))
        return out

    def f64_to_f32(self, x, out=None):
        _chk(x, np.float64, "in")
        if out is None:
            out = np.empty(x.shape, np.float32)
        self.lib.dsp_f64_to_f32(_p(x), _p(_chk(out, np.float32, "out")), _I(x.size))
        return out

    def over(self, x, slot):
        """Témoin de dépassement : slot float64[4] = {compte, verrou, crête lin., max/appel}."""
        self.lib.dsp_over(_p(_chk(x, np.float32)), _I(x.size), _p(_chk(slot, np.float64, "slot")))

    def ftz_enter(self):
        """Pose FTZ|DAZ sur le fil appelant ; rend l'ancien registre pour ftz_leave."""
        return int(self.lib.dsp_ftz_enter())

    def ftz_leave(self, old):
        self.lib.dsp_ftz_leave(old)

    def sub_gain(self, total, contrib, g0, g1, out=None):
        """N-1 : out = total − g·contrib."""
        out = self._out(total, out)
        self.lib.dsp_sub_gain(_p(total), _p(_chk(contrib, np.float32, "contrib")), _p(out),
                              _I(total.size), _F(g0), _F(g1))
        return out

    # -- dynamique
    def comp(self, x, p, st, out=None):
        """p = comp_params(...) ; st = comp_state(). Réduction max du bloc : st[2] (dB)."""
        out = self._out(x, out)
        self.lib.dsp_comp(_p(x), _p(out), _I(x.size), _p(_chk(p, np.float64, "p")),
                          _p(_chk(st, np.float64, "st")))
        return out

    def gate(self, x, p, st, out=None):
        out = self._out(x, out)
        self.lib.dsp_gate(_p(x), _p(out), _I(x.size), _p(_chk(p, np.float64, "p")),
                          _p(_chk(st, np.float64, "st")))
        return out

    def limiter(self, x, lookahead, p, st, out=None):
        """Latence = `lookahead` échantillons. p = limiter_params(...), st = limiter_state(L)."""
        out = self._out(x, out)
        self.lib.dsp_limiter(_p(x), _p(out), _I(x.size), _I(lookahead),
                             _p(_chk(p, np.float64, "p")), _p(_chk(st, np.float64, "st")))
        return out

    def delay(self, x, ring, delay, pos, out=None):
        """ring float32[size] (size > delay), pos int32[1]."""
        out = self._out(x, out)
        _chk(ring, np.float32, "ring")
        _chk(pos, np.int32, "pos")
        if not 0 <= delay < ring.size:
            raise ValueError("delay hors de [0, taille de l'anneau)")
        self.lib.dsp_delay(_p(x), _p(out), _I(x.size), _p(ring), _I(ring.size), _I(delay), _p(pos))
        return out

    # -- pan
    def pan_mono_add(self, x, l, r, pan0, pan1, g0=1.0, g1=1.0):
        self.lib.dsp_pan_mono_add(_p(_chk(x, np.float32)), _p(_chk(l, np.float32)),
                                  _p(_chk(r, np.float32)), _I(x.size),
                                  _F(pan0), _F(pan1), _F(g0), _F(g1))

    def balance_add(self, xl, xr, l, r, bal0, bal1, g0=1.0, g1=1.0):
        self.lib.dsp_balance_add(_p(_chk(xl, np.float32)), _p(_chk(xr, np.float32)),
                                 _p(_chk(l, np.float32)), _p(_chk(r, np.float32)), _I(xl.size),
                                 _F(bal0), _F(bal1), _F(g0), _F(g1))

    # -- mesure
    def peak(self, x):
        return float(self.lib.dsp_peak(_p(_chk(x, np.float32)), _I(x.size)))

    def sumsq(self, x):
        return float(self.lib.dsp_sumsq(_p(_chk(x, np.float32)), _I(x.size)))

    def corr_accum(self, l, r, acc):
        """acc float64[3] += (Σlr, Σll, Σrr)."""
        self.lib.dsp_corr_accum(_p(_chk(l, np.float32)), _p(_chk(r, np.float32)), _I(l.size),
                                _p(_chk(acc, np.float64, "acc")))

    def kweight_energy(self, x, st):
        """Somme des carrés du bloc pondéré K (st = float64[4])."""
        return float(self.lib.dsp_kweight_energy(_p(_chk(x, np.float32)), _I(x.size),
                                                 _p(_chk(st, np.float64, "st"))))

    # -- générateurs
    def sine(self, n, amp, freq, phase, out=None):
        """phase = float64[1] (radians, état)."""
        if out is None:
            out = np.empty(n, np.float32)
        self.lib.dsp_sine(_p(_chk(out, np.float32)), _I(n), _F(amp), _F(freq),
                          _p(_chk(phase, np.float64, "phase")))
        return out

    def pink(self, n, rms, st, out=None):
        """Bruit rose au niveau efficace `rms` (linéaire). st = pink_state(seed)."""
        if out is None:
            out = np.empty(n, np.float32)
        self.lib.dsp_pink(_p(_chk(out, np.float32)), _I(n), _F(rms), _p(_chk(st, np.float64, "st")))
        return out


# ---------------------------------------------------------------- états / paramètres
def biquad_state(k=1):
    return np.zeros(2 * k, np.float64)


def comp_params(thr_db, ratio, knee_db=0.0, attack_ms=10.0, release_ms=100.0, makeup_db=0.0,
                det_release_ms=30.0):
    return np.array([thr_db, ratio, knee_db, attack_ms, release_ms, makeup_db, det_release_ms],
                    np.float64)


def comp_state():
    return np.zeros(4, np.float64)


def gate_params(thr_db, range_db=60.0, attack_ms=1.0, hold_ms=50.0, release_ms=100.0,
                det_release_ms=20.0):
    return np.array([thr_db, range_db, attack_ms, hold_ms, release_ms, det_release_ms], np.float64)


def gate_state(range_db=60.0):
    st = np.zeros(4, np.float64)
    st[1] = -range_db          # porte fermée au départ
    return st


def limiter_params(ceiling_lin=1.0, release_ms=50.0):
    return np.array([ceiling_lin, release_ms], np.float64)


def limiter_state(lookahead):
    st = np.zeros(5 + 3 * (lookahead + 1), np.float64)
    st[1] = 1.0
    st[2] = lookahead + 1
    st[3] = 1.0
    st[5 + (lookahead + 1):] = 1.0       # anneaux g_t et r à 1 ; l'anneau audio reste à 0
    # st[4] = compteur d'écrêtages de sécurité (doit rester 0)
    return st


def delay_state(max_delay):
    return np.zeros(max_delay + 1, np.float32), np.zeros(1, np.int32)


def sine_state(phase=0.0):
    return np.array([phase], np.float64)


def pink_state(seed=1):
    st = np.zeros(8, np.float64)
    st[7] = float(seed & 0xFFFFFFFF) or 1.0
    return st


def kweight_state():
    return np.zeros(4, np.float64)


def corr_state():
    return np.zeros(3, np.float64)


def correlation(acc):
    """Coefficient de corrélation de phase depuis les accumulateurs (0 si silence)."""
    d = math.sqrt(acc[1] * acc[2])
    return float(acc[0] / d) if d > 0 else 0.0


# ---------------------------------------------------------------- RBJ Audio EQ Cookbook
def _norm(b0, b1, b2, a0, a1, a2):
    return (b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)


def _w0(fc, fs):
    w0 = 2.0 * math.pi * fc / fs
    return math.cos(w0), math.sin(w0)


def lowpass(fc, q=0.7071067811865476, fs=FS):
    c, s = _w0(fc, fs)
    al = s / (2 * q)
    return _norm((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al)


def highpass(fc, q=0.7071067811865476, fs=FS):
    c, s = _w0(fc, fs)
    al = s / (2 * q)
    return _norm((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al)


# Pente du filtre coupe-bas / coupe-haut (dB/octave) → Q des sections d'une cascade de Butterworth
# (None = section du 1er ordre). Pas de Q réglable, à aucune pente (retiré en 0.4.26).
SLOPE_SECTIONS = {"6": (None,), "12": (0.7071067811865476,), "18": (None, 1.0),
                  "24": (0.5411961001461970, 1.3065629648763766)}
SLOPE_MAX_SECTIONS = 4                    # le moteur passe le filtre dans une chaîne de 4 biquads
IDENTITY = (1.0, 0.0, 0.0, 0.0, 0.0)


def _first_order(mode, fc, fs):
    k = math.tan(math.pi * fc / fs)
    if mode == "lpf":
        return _norm(k, k, 0.0, 1 + k, k - 1, 0.0)
    return _norm(1.0, -1.0, 0.0, 1 + k, k - 1, 0.0)


def slope_filter(mode, fc, slope, fs=FS):
    """Coefficients (SLOPE_MAX_SECTIONS, 5) du filtre `mode` ("hpf"|"lpf") à la pente `slope`,
    complétés de sections neutres. Une pente inconnue retombe sur 12 dB/oct."""
    f2 = lowpass if mode == "lpf" else highpass
    out = []
    for sq in SLOPE_SECTIONS.get(str(slope), SLOPE_SECTIONS["12"]):
        out.append(_first_order(mode, fc, fs) if sq is None else f2(fc, sq, fs))
    return out + [IDENTITY] * (SLOPE_MAX_SECTIONS - len(out))


def peaking(fc, gain_db, q=1.0, fs=FS):
    c, s = _w0(fc, fs)
    A = 10 ** (gain_db / 40.0)
    al = s / (2 * q)
    return _norm(1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A)


def lowshelf(fc, gain_db, q=0.7071067811865476, fs=FS):
    c, s = _w0(fc, fs)
    A = 10 ** (gain_db / 40.0)
    t = 2 * math.sqrt(A) * s / (2 * q)
    return _norm(A * ((A + 1) - (A - 1) * c + t), 2 * A * ((A - 1) - (A + 1) * c),
                 A * ((A + 1) - (A - 1) * c - t),
                 (A + 1) + (A - 1) * c + t, -2 * ((A - 1) + (A + 1) * c),
                 (A + 1) + (A - 1) * c - t)


def highshelf(fc, gain_db, q=0.7071067811865476, fs=FS):
    c, s = _w0(fc, fs)
    A = 10 ** (gain_db / 40.0)
    t = 2 * math.sqrt(A) * s / (2 * q)
    return _norm(A * ((A + 1) + (A - 1) * c + t), -2 * A * ((A - 1) + (A + 1) * c),
                 A * ((A + 1) + (A - 1) * c - t),
                 (A + 1) - (A - 1) * c + t, 2 * ((A - 1) - (A + 1) * c),
                 (A + 1) - (A - 1) * c - t)


# ---------------------------------------------------------------- R128 (EBU Tech 3341 / BS.1770-4)
_I_ABS_GATE = -70.0             # LUFS, gate absolu
_I_STEP = 0.01                  # LU par case de l'histogramme de l'intégré
_I_BINS = int(round((10.0 - _I_ABS_GATE) / _I_STEP))   # au-delà de +10 LUFS : dernière case (puissance exacte)


class R128:
    """Loudness sur les énergies K-pondérées par bloc fournies par le noyau.

    `add_block(energies)` : une somme de carrés K-pondérés PAR CANAL (poids 1 : stéréo L,R) pour
    un bloc de `block` échantillons. `block` doit diviser 4800 (pas de 100 ms du gating).
    Momentané = 400 ms, court terme = 3 s, intégré = double gating (−70 LUFS absolu, −10 LU relatif).
    """

    def __init__(self, block=240):
        if 4800 % block:
            raise ValueError("block doit diviser 4800 (100 ms)")
        self.block = block
        self._nb100 = 4800 // block
        self._hist = deque(maxlen=3 * FS // block)   # puissance moyenne (Σ canaux) par bloc
        # Intégré : HISTOGRAMME des blocs de 400 ms passés par le gate absolu (nombre + somme des
        # puissances par case de 0,01 LU), pas la liste des blocs. La liste grossissait de 10 entrées
        # par seconde et integrated() la reparcourait à chaque lecture des vumètres (10/s) : mesuré
        # sur le banc le 2026-10-14, après 33 h (≈ 1,2 M blocs) le moteur prenait 89 % de son cœur et
        # ne tenait plus que 37 % du temps réel — coupures sur toutes les sorties. Coût désormais
        # constant ; erreur ≤ 0,01 LU sur le seuil relatif seulement (somme des puissances exacte).
        # L'intégré ne tourne QUE sur demande (début → fin d'un enregistrement, d'une émission) :
        # « idle » (rien), « running » (accumule), « stopped » (valeur figée jusqu'au prochain départ).
        # Momentané et court terme, eux, tournent toujours.
        self._icount = np.zeros(_I_BINS, np.int64)
        self._ipower = np.zeros(_I_BINS, np.float64)
        self._ilock = threading.Lock()           # commandes (fil HTTP) contre accumulation (moteur)
        self.integ_state = "idle"
        self._isteps = 0                         # pas de 100 ms écoulés en mesure (durée affichée)
        self._count = 0

    @staticmethod
    def _lufs(power):
        return -0.691 + 10 * math.log10(power) if power > 0 else -math.inf

    def add_block(self, energies):
        self._hist.append(float(np.sum(energies)) / self.block)
        self._count += 1
        n400 = 400 * FS // 1000 // self.block
        if self.integ_state == "running" and self._count % self._nb100 == 0 and len(self._hist) >= n400:
            p = self._mean_last(n400)
            lu = self._lufs(p)
            with self._ilock:
                if self.integ_state != "running":
                    return
                self._isteps += 1
                if lu > _I_ABS_GATE:
                    k = min(_I_BINS - 1, int((lu - _I_ABS_GATE) / _I_STEP))
                    self._icount[k] += 1
                    self._ipower[k] += p

    def _mean_last(self, k):
        h = list(self._hist)[-k:]
        return sum(h) / len(h)

    def momentary(self):
        return self._lufs(self._mean_last(min(len(self._hist), 400 * FS // 1000 // self.block))) \
            if self._hist else -math.inf

    def short_term(self):
        return self._lufs(self._mean_last(len(self._hist))) if self._hist else -math.inf

    def integ_start(self):
        """Nouvelle mesure : remise à zéro puis accumulation."""
        with self._ilock:
            self._icount[:] = 0
            self._ipower[:] = 0.0
            self._isteps = 0
            self.integ_state = "running"

    def integ_stop(self):
        """Fin de mesure : la valeur reste affichée, figée."""
        with self._ilock:
            if self.integ_state == "running":
                self.integ_state = "stopped"

    def integ_reset(self):
        with self._ilock:
            self._icount[:] = 0
            self._ipower[:] = 0.0
            self._isteps = 0
            self.integ_state = "idle"

    def integ_info(self):
        """{state, lufs_i (None sans mesure ou sous le gate), seconds}."""
        with self._ilock:
            v = self.integrated() if self.integ_state != "idle" else -math.inf
            return {"state": self.integ_state, "lufs_i": None if v == -math.inf else round(v, 2),
                    "seconds": round(self._isteps * 0.1, 1)}

    def integrated(self):
        n = int(self._icount.sum())
        if not n:
            return -math.inf
        rel = self._lufs(float(self._ipower.sum()) / n) - 10.0
        k = max(0, int(math.floor((rel - _I_ABS_GATE) / _I_STEP + 0.5)))   # 1re case dont le centre passe le gate relatif
        n = int(self._icount[k:].sum())
        return self._lufs(float(self._ipower[k:].sum()) / n) if n else -math.inf
