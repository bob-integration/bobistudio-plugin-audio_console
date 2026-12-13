# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Enveloppe Python du noyau DSP `audio_dsp.c` (console audio) — ctypes + numpy.

`load(chemin_so)` charge le noyau ou LÈVE : il n'y a volontairement aucun repli numpy (une console
qui tourne à une fraction de la cadence sans le dire est pire qu'une console qui refuse de
démarrer). Comment le .so arrive dans le conteneur n'est pas l'affaire de ce module.

Signal : float32 contigu. États et coefficients : float64 contigus, POSSÉDÉS PAR L'APPELANT
(cf. les fonctions `*_state`) — le noyau n'a aucun état statique.
"""
import ctypes
import math

import numpy as np

FS = 48000
ABI = 9          # 9 : dsp_limtp (limiteur true peak, 0.4.103) ; 8 : dsp_duck_det (ducker, 0.4.70) ; 7 : fil audio en C dans le noyau (audio_rt), R128 sans verrou (boîte aux lettres + seqlock, 0.4.55) ; 6 : détecteurs séparés, absmax2, mulg, ms_decode (0.4.42) ; 3 : accumulateurs de bus float64, témoin de dépassement, FTZ/DAZ ; 4 : dsp_xfade (bypass), mesures par canal, PFL, ordre ; 5 : dsp_mono_xfade (moniteur d'écoute)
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
        self.r128_async = False         # vrai dès qu'un fil exécute les blocs (runtime) : commandes R128 par boîte aux lettres
        L = lib
        L.dsp_peak.restype = _F
        L.dsp_sumsq.restype = ctypes.c_double
        L.dsp_kweight_energy.restype = ctypes.c_double
        L.dsp_limiter_state_size.restype = _I
        L.dsp_limiter_latency.restype = _I
        L.dsp_limtp_state_size.restype = _I
        L.dsp_limtp_latency.restype = _I
        L.dsp_limtp_margin_db.restype = ctypes.c_double
        L.dsp_ftz_enter.restype = ctypes.c_uint32
        L.dsp_ftz_leave.argtypes = [ctypes.c_uint32]

    def r128(self, block):
        """Mesure de sonie R128 dont l'état vit dans ce noyau (cf. R128)."""
        return R128(block, self.lib, owner=self)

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

    def duck_det(self, key, p, st, out=None):
        """Ducker : gain linéaire par échantillon (float32) commandé par `key`. p = duck_params(...), st = duck_state().
        Atténuation la plus forte du bloc : -st[3] (dB)."""
        out = self._out(key, out)
        self.lib.dsp_duck_det(_p(key), _p(out), _I(key.size), _p(_chk(p, np.float64, "p")),
                              _p(_chk(st, np.float64, "st")))
        return out

    def limiter(self, x, lookahead, p, st, out=None):
        """Latence = `lookahead` échantillons. p = limiter_params(...), st = limiter_state(L)."""
        out = self._out(x, out)
        self.lib.dsp_limiter(_p(x), _p(out), _I(x.size), _I(lookahead),
                             _p(_chk(p, np.float64, "p")), _p(_chk(st, np.float64, "st")))
        return out

    def limtp(self, x, lookahead, p, st, out=None):
        """Limiteur TRUE PEAK. Latence = `lookahead` + LIMTP_DELAY. p = limiter_params(...), st = limtp_state(L)."""
        out = self._out(x, out)
        self.lib.dsp_limtp(_p(x), _p(out), _I(x.size), _I(lookahead),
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


def duck_params(thr_db, range_db=15.0, attack_ms=10.0, hold_ms=300.0, release_ms=500.0, det_release_ms=20.0):
    """Ducker : seuil du KEY, profondeur (dB, > 0), attaque (descente), maintien, relâche (remontée)."""
    return np.array([thr_db, range_db, attack_ms, hold_ms, release_ms, det_release_ms], np.float64)


def duck_state():
    return np.zeros(4, np.float64)       # gain 0 dB au départ : rien n'est baissé tant que le key n'a pas parlé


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


# Limiteur true peak (dsp_limtp) : miroir de dsp_limtp_init / dsp_limtp_state_size (vérifié par
# tests/verif_console_limtp.py). LIMTP_DELAY = retard du banc polyphase + 1 (latence = L + LIMTP_DELAY).
LIMTP_TAPS, LIMTP_HDR, LIMTP_DELAY, LIMTP_HOLD = 65, 16, 33, 4


def limtp_state(lookahead):
    R = lookahead + 1
    st = np.zeros(LIMTP_HDR + 2 * LIMTP_TAPS + 4 * R, np.float64)
    st[1] = 1.0
    st[2] = R - min(lookahead // 2, LIMTP_HOLD)     # somme glissante : anneau r à 1, longueur L+1 - palier
    st[3] = 1.0
    a = LIMTP_HDR + 2 * LIMTP_TAPS + R
    st[a:a + R] = 1.0                               # anneau r à 1 ; historique, audio et file du minimum vides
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
_I_REL_GATE = -10.0             # LU, gate relatif
_I_STEP = 0.01                  # LU par case de l'histogramme de l'intégré
_LUFS_OFFSET = -0.691           # BS.1770 : LUFS = −0,691 + 10·log10(puissance K-pondérée)
_I_BINS = int(round((10.0 - _I_ABS_GATE) / _I_STEP))   # au-delà de +10 LUFS : dernière case (puissance exacte)
_R128_STATES = ("idle", "running", "stopped")


class R128:
    """Loudness sur les énergies K-pondérées par bloc fournies par le noyau.

    Depuis le plan C n°10 (0.4.53) TOUT le calcul vit dans le noyau (audio_plan.c, dsp_r128_*) : l'état est un
    tableau int64 possédé ici (alloué UNE fois, au constructeur — jamais dans le fil audio) ; le plan C
    l'alimente par OP_R128 à chaque bloc, l'exécuteur Python appelle la même fonction, et cette classe ne fait
    plus que COMMANDER (départ / arrêt / remise à zéro) et LIRE (momentané, court terme, intégré). Depuis la
    0.4.55, AUCUN verrou (dette du plan §6) : une commande est DÉPOSÉE dans une boîte aux lettres que le fil qui
    exécute les blocs applique en tête du bloc suivant (on attend son accusé, borné) — ou appliquée directement
    quand aucun bloc ne tourne (`Dsp.r128_async` faux : tests pas à pas) ; une lecture est un verrou de SÉQUENCE
    (le lecteur recommence si l'écrivain est passé, l'écrivain n'attend jamais). Aucune section
    critique en Python. `add_block` ne reste que pour les tests unitaires du noyau ; `py_blocks` compte ses
    appels (le chemin de production ne doit jamais l'appeler).

    `block` doit diviser 4800 (pas de 100 ms du gating). Momentané = 400 ms, court terme = 3 s,
    intégré = double gating (−70 LUFS absolu, −10 LU relatif).
    L'intégré ne tourne QUE sur demande (début → fin d'un enregistrement, d'une émission) :
    « idle » (rien), « running » (accumule), « stopped » (valeur figée jusqu'au prochain départ).
    Histogramme (et non liste des blocs) : coût constant — la liste grossissait de 10 entrées par seconde et
    fut reparcourue à chaque lecture des vumètres (mesuré 2026-10-14 : après 33 h le moteur ne tenait plus
    que 37 % du temps réel). Erreur ≤ 0,01 LU sur le seuil relatif seulement (somme des puissances exacte).
    """

    CMD_WAIT_S = 0.25           # attente de l'accusé d'une commande déposée (un bloc vaut 5 ms) ; au-delà, elle reste
                                # déposée et sera appliquée au bloc suivant — jamais perdue, jamais appliquée deux fois

    def __init__(self, block=240, lib=None, owner=None):
        self._owner = owner                       # Dsp : `r128_async` dit si un fil exécute les blocs
        self._cmd_lock = __import__("threading").Lock()   # un seul déposant à la fois (jamais pris par le fil audio)
        if lib is None:
            raise ValueError("R128 : le noyau (lib) est requis — Dsp.r128(block)")
        if (FS // 10) % block:
            raise ValueError("block doit diviser 4800 (100 ms)")
        try:
            lib.dsp_r128_words.restype = ctypes.c_int64
            self._init, self._add, self._cmd, self._read = lib.dsp_r128_init, lib.dsp_r128_add, lib.dsp_r128_cmd, lib.dsp_r128_read
            self._post, self._acked = lib.dsp_r128_post, lib.dsp_r128_acked
        except AttributeError:
            raise RuntimeError("noyau sans sonie R128 (dsp_r128_*) : rebuild de tools/build_dsp.sh")
        self._init.argtypes = [_VP, _I, _I, _I, ctypes.c_double, ctypes.c_double, ctypes.c_double, ctypes.c_double]
        self._add.argtypes = [_VP, _VP, _I]
        self._cmd.argtypes = [_VP, _I]
        self._read.argtypes = [_VP, _VP]
        self._read.restype = _I
        self._post.argtypes = [_VP, _I]
        self._post.restype = ctypes.c_int64
        self._acked.argtypes = [_VP]
        self._acked.restype = ctypes.c_int64
        self.block = block
        self.mem = np.zeros(int(lib.dsp_r128_words(block, FS, _I_BINS)), np.int64)
        if self._init(_p(self.mem), block, FS, _I_BINS, _I_ABS_GATE, _I_STEP, _LUFS_OFFSET, _I_REL_GATE):
            raise ValueError("block doit diviser 4800 (100 ms)")
        self.py_blocks = 0

    @property
    def addr(self):
        """Adresse de l'état, pour l'enregistrement OP_R128 du plan."""
        return int(self.mem.ctypes.data)

    def add_block(self, energies):
        """Un bloc depuis Python (tests du noyau seulement) : même fonction C que le plan."""
        e = np.ascontiguousarray(energies, np.float64)
        self.py_blocks += 1
        self._add(_p(self.mem), _p(e), _I(e.size))

    def blocks(self):
        """Blocs comptés par le noyau depuis la création."""
        return int(self._values()[5])

    def _values(self):
        out = np.zeros(6, np.float64)
        self._read(_p(self.mem), _p(out))
        return out

    def momentary(self):
        return float(self._values()[0])

    def short_term(self):
        return float(self._values()[1])

    def integrated(self):
        return float(self._values()[2])

    @property
    def integ_state(self):
        return _R128_STATES[int(self._values()[3])]

    def _command(self, cmd):
        """Commande : directe sans fil de blocs, sinon déposée puis accusée par le fil audio (borné). Rend True si
        elle est appliquée au retour."""
        import time
        with self._cmd_lock:
            if not getattr(self._owner, "r128_async", False):
                self._cmd(_p(self.mem), cmd)
                return True
            end = time.monotonic() + self.CMD_WAIT_S
            seq = self._post(_p(self.mem), cmd)
            while not seq:                                  # la précédente n'est pas encore accusée
                if time.monotonic() > end:
                    return False
                time.sleep(0.0005)
                seq = self._post(_p(self.mem), cmd)
            while self._acked(_p(self.mem)) < seq:
                if time.monotonic() > end:
                    return False
                time.sleep(0.0005)
            return True

    def integ_start(self):
        """Nouvelle mesure : remise à zéro puis accumulation."""
        return self._command(1)

    def integ_stop(self):
        """Fin de mesure : la valeur reste affichée, figée."""
        return self._command(2)

    def integ_reset(self):
        return self._command(3)

    def integ_info(self):
        """{state, lufs_i (None sans mesure ou sous le gate), seconds}."""
        return self.info_of(self._values())

    @staticmethod
    def info_of(v):
        """integ_info depuis les 6 valeurs de dsp_r128_read (aussi : l'instantané publié par le fil audio C)."""
        st = int(v[3])
        lu = -math.inf if st == 0 else float(v[2])
        return {"state": _R128_STATES[st], "lufs_i": None if lu == -math.inf else round(lu, 2),
                "seconds": round(int(v[4]) * 0.1, 1)}
