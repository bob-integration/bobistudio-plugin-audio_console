# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Moteur de la console audio (lot 2.3) : plan compilé + exécution par blocs. PUR (numpy en
entrée, numpy en sortie) : aucune E/S MXL, c'est l'affaire d'un adaptateur ultérieur.

    plan = compile_plan(doc, lib, dsp, previous=ancien_plan)
    sorties = plan.process({"flux": float32 (canaux, bloc)})     # UN index commun à tous les flux
    plan.set("strips.<sid>.chain.<eid>.params.gain_db", -6.0)     # réglage à chaud (rampe)
    plan.meters()

Spécification : docs/chantiers/CONSOLE_AUDIO.md § 3, 5, 6, 7.3.

Conventions
- Une tranche mono reste mono jusqu'au `pan` (mono → stéréo, loi −3 dB ; stéréo : balance). Sans
  pan, un départ mono vers un bus stéréo prend la même loi au centre (−3 dB) ; un départ stéréo
  vers un bus mono fait la moyenne (0,5 par canal).
- Les dynamiques (comp, gate, limiteur) sont par canal, NON liées (le noyau traite un canal).
- Compensation = propriété de la SORTIE, pas du bus : tout ce qui entre dans un bus (départs,
  groupes → master, sources de matrice) est TOUJOURS aligné sur le chemin le plus long de ce bus.
  Une sortie « aligned » reçoit en plus le retard qui la ramène au chemin aligné maximal ; une
  sortie « minimal » ne reçoit rien.
- Bypass d'un module (`params.bypass`, vivant) : le module continue de TRAITER (état chaud, aucun
  transitoire au retour) et sa sortie est mélangée au signal SEC par un fondu enchaîné d'UN bloc
  (`dsp_xfade`) ; bypass établi = copie du sec. Le sec traverse la MÊME latence que le module (limiteur :
  une ligne à retard de L échantillons alimentée en continu ; retard : bypass sans effet, il EST une
  latence) : compensation et alignement N-1 ne bougent jamais. Réduction de gain lue = 0 tant que bypassé.
  Coût : un bypass n'économise PAS de CPU (état chaud) ; hors transition, deux tests de drapeau par module.
- Départ `on=false` : le gain de départ monte/descend en rampe vers 0 (niveau conservé), N-1 compris.
- Écoute (bus `listen`, au plus un) : chaque tranche et chaque bus (group/master/aux/matrix) a un départ
  PFL permanent, pris AVANT le premier mute/fader (`console_model.pfl_tap`), gain 0/1 en rampe selon son
  `pfl` ; tant qu'AUCUN n'est actif le bus porte le `fallback` (gain en rampe inverse). Étage final.
  AFL (`listen_mode` = "afl") : même départ permanent, mais pris en FIN de chaîne (après fader et pan =
  ce qui part vers le mix ; le mute est donc entendu). Les deux prises existent toujours (alignées
  statiquement) : seul leur gain 0/1 en rampe suit le mode, rien d'autre ne bouge. Prises confondues
  (aucun mute/fader avant la fin de chaîne) : un seul départ.
  Contrôles de moniteur (bus d'écoute, EN SORTIE de sa chaîne) : mono (fondu enchaîné vers (L+R)·2^-1/2),
  puis un gain unique en rampe = cut ? 0 : level × (dim ? dim_db : 1).
- Ordre (`talkback`) : source = flux MXL, lue comme une entrée de tranche. Par sortie N-1 : programme
  × gain d'atténuation (dim_db si `talk`) + ordre × level_db, APRÈS la soustraction, la chaîne de sortie
  et le retard d'alignement (l'ordre n'est jamais retardé ni traité), juste avant le témoin « over ».
  Mono → stéréo : loi centrale −3 dB comme partout. Pas de source câblée : aucune opération (silence).
- Audio suit la vidéo (`afv`, tranches / groupes / aux) : une position t ∈ [0, 1] par nœud, avancée d'un pas par
  bloc en tête du plan (OP_AFV_STEP : attente puis pas, propres au sens — transition réglable, 2026-10-18), facteur
  console_model.afv_gain (niveau fermé + loi de courbe) multiplié dans la cible du FADER — comme un VCA, `gain_db`
  du fader n'est jamais écrit (cf. _afv_*).
- Mesures par canal : slot de 16 doubles, cf. SLOT_N.
- Verrou : `process` et `set` se sérialisent (le C relâche le GIL ; un coefficient modifié en
  cours d'appel serait lu déchiré).

Deux exécuteurs (paramètre `executor` de compile_plan) :
- "python" (défaut, RÉFÉRENCE) : liste d'Op.run, un appel ctypes par primitive ;
- "c" : la même structure en une table plate d'enregistrements (`plan.table`, dtype OP_DTYPE) que
  `dsp_plan_run` (tools/audio_plan.c) parcourt en UN appel par bloc. Aucun repli silencieux : si
  la table ne peut pas être construite ou si le .so n'a pas le bon ABI, compile_plan LÈVE.
  La table est immuable ; `set` écrit dans les tableaux qu'elle pointe (coefficients, cibles de
  gain, drapeaux), sous le verrou. Les deux exécuteurs partagent états, gains et compteurs : même
  entrée => même sortie AU BIT (mêmes noyaux, mêmes conversions double -> float).

Forme du plan (pour l'exécuteur C en UN appel, § 5) : `plan.ops` est la liste ORDONNÉE
d'enregistrements Op(kind, ncalls, ...) ; chaque tampon est un bloc (canaux, B) float32 d'un
pool unique remis à zéro d'un coup, chaque état est un tableau float64/float32 possédé par le
plan et adressé par id (`plan.states`). Convertir `ops` en table de structs C ne demande aucune
information qui ne soit déjà ici ; le coût mesuré de l'exécuteur Python est dans
tools/bench_engine.py.
"""
import base64
import ctypes
import math
import os
import threading
import time
import zlib

import numpy as np

try:
    from . import console_model as cm
    from . import plugin_host
except ImportError:                                  # utilisé comme module de tête (tests)
    import console_model as cm
    import plugin_host

_VP, _I, _F, _D = ctypes.c_void_p, ctypes.c_int, ctypes.c_float, ctypes.c_double
GEN_TONE_HZ = 1000.0
WEB_FLOW = "@web_talkback"                      # flux d'entrée fictif de l'ordre « web » (fourni par le runtime, jamais lu sur MXL)
VOICE_PREFIX = "@voice:"                        # flux fictif de l'identification vocale d'un nœud (runtime : clip en boucle)
GEN_SEL = {"tone": 0.0, "pink": 1.0, "voice": 2.0}
MONO_K = float(np.float32(2.0 ** -0.5))         # moniteur MONO : (L+R)·k, loi −3 dB du moteur
PLAN_ABI = 15                                   # doit égaler dsp_plan_abi_version() du .so
SLOT_N = 16        # slot de mesure : 0 crête, 1 Σ², 2 n, 3 GR comp, 4 gate, 5-6 crête/canal, 7-8 Σ²/canal, 9-10 GR comp/canal,
                   # 11-12 gate/canal, 13 GR limiteur, 14-15 GR limiteur/canal (séparé du compresseur depuis l'ABI 6)
# Réduction de gain : chaque module de dynamique écrit dans SON slot (mêmes indices) ; meters() les replie
# dans celui de la tranche ou du bus (champs historiques = max) et les publie aussi un par un (0.4.28).
GR_IDX = {"comp": (3, 9), "gate": (4, 11), "limiter": (13, 14),   # type -> (total, 1er canal)
          "limiter_tp": (13, 14),  # limiteur true peak : mêmes cases que le limiteur (lim_db = le plus fort des deux)
          "duck": (4, 11)}         # ducker : cases du gate de SON slot ; replié à part (duck_db), jamais dans gate_db
DYN_KIND = {"comp": 0, "gate": 1, "duck": 2}     # OP_DYN_DET i1 (PLAN_ABI 12 pour le ducker)
OP_DTYPE = np.dtype([("i", np.int32, 8), ("d", np.float64, 2), ("p", np.uint64, 6)])   # 96 octets
(OP_INPUT, OP_GEN_TONE, OP_GEN_PINK, OP_GAIN, OP_PAN, OP_BIQUAD, OP_EQ4, OP_COMP, OP_GATE,
 OP_LIMITER, OP_DELAY, OP_COPY, OP_MIX, OP_NMINUS, OP_METER, OP_CONV, OP_OVER,
 OP_BP_SAVE, OP_BP_MIX, OP_MIXF, OP_MONO,
 OP_ABSMAX2, OP_DYN_DET, OP_MULG, OP_MS, OP_R128,
 OP_FADE, OP_AFV_STEP, OP_AFV_APPLY, OP_INS_GATE, OP_DEADLINE) = range(1, 32)
OP_LIMTP = 32                                   # limiteur true peak (PLAN_ABI 13), cf. Plan._module
OP_AM_DETECT, OP_AUTOMIX = 40, 41               # mixage automatique de micros (ABI 8), cf. Plan._automix_ops
# Mixage automatique, loi « partage pur » (0.4.141, ABI 15) : réglages du noyau (enum AM_* de tools/audio_plan.c :
# 12 entrées + 3 sorties) et constantes FIXES de la loi — choisies au banc tools/automix_bench.py (hors ligne, à la main) :
#  · attaque 3 ms : sous la durée d'un bloc (5 ms), le niveau d'un micro qui se met à parler est pris en compte dès le
#    bloc suivant (coefficient 0,81) — c'est la mesure qui limite, pas le lissage ; plus lent, l'attaque de la
#    première syllabe reste au plancher ;
#  · relâche 100 ms : de l'ordre d'une syllabe ; plus courte, le partage suit chaque creux de la parole et la repisse
#    des micros voisins « respire » ; plus longue, la relève entre deux orateurs traîne ;
#  · plancher de bruit adaptatif : descend en 50 ms (il trouve le fond dans le premier creux), remonte de 3 dB/s
#    (un fond qui s'installe — musique, climatisation — est appris en quelques secondes ; une phrase de parole ne
#    suffit pas à le soulever) ; marge d'activité 10 dB au-dessus (le maintien seulement : aucune porte).
AM_PRM = 15
AM_SHARE_ATTACK_MS, AM_SHARE_RELEASE_MS = 3.0, 100.0
AM_NF_DOWN_MS, AM_NF_RISE_DB_S, AM_MARGIN_DB = 50.0, 3.0, 10.0
AM_ROLE = {"auto": 0.0, "override": 1.0, "mute": 2.0}   # rôle d'un membre (weight[n + i] du noyau)
OP_PLUGIN = 60                                  # plugin tiers en co-processus (ABI 9), cf. Plan._plugin_ops
# Échéance COMMUNE des inserts plugins d'un bloc (début du bloc + ce budget) : deux plugins ne cumulent pas leurs
# budgets — au-delà, le bloc passe sec (tools/plugin_shm.h). Budget d'un insert seul : le même. Sur le cœur de la
# console : 2 ms ; avec des cœurs dédiés aux plugins, une part du bloc (plugin_host.block_budget_ns).
PLUGIN_BLOCK_BUDGET_NS = plugin_host.SHARED_BUDGET_NS
PLUGIN_LV2_PATH = os.environ.get("BOBI_LV2_PATH", "/usr/lib/lv2:/usr/local/lib/lv2:/usr/lib/x86_64-linux-gnu/lv2")
_SIGS = {
    "gain_ramp": (None, [_VP, _VP, _I, _F, _F]),
    "xfade": (None, [_VP, _VP, _I, _F, _F]),
    "mono_xfade": (None, [_VP, _VP, _I, _F, _F, _F]),
    "mix_add": (None, [_VP, _VP, _I, _F, _F]),
    "mix_add64": (None, [_VP, _VP, _I, _F, _F]),            # accumulateur de bus float64
    "acc_add": (None, [_VP, _VP, _I]),
    "sub_gain": (None, [_VP, _VP, _VP, _I, _F, _F]),
    "sub_gain64": (None, [_VP, _VP, _VP, _I, _F, _F]),
    "f64_to_f32": (None, [_VP, _VP, _I]),
    "over": (None, [_VP, _I, _VP]),
    "pan_mono_add64": (None, [_VP, _VP, _VP, _I, _F, _F, _F, _F]),
    "biquad": (None, [_VP, _VP, _I, _VP, _VP]),
    "biquad_chain": (None, [_VP, _VP, _I, _VP, _VP, _I]),
    "comp": (None, [_VP, _VP, _I, _VP, _VP]),
    "comp_det": (None, [_VP, _VP, _I, _VP, _VP]),
    "gate_det": (None, [_VP, _VP, _I, _VP, _VP]),
    "duck_det": (None, [_VP, _VP, _I, _VP, _VP]),
    "absmax2": (None, [_VP, _VP, _VP, _I]),
    "mulg": (None, [_VP, _VP, _I]),
    "ms_decode": (None, [_VP, _VP, _I, _F]),
    "gate": (None, [_VP, _VP, _I, _VP, _VP]),
    "limiter": (None, [_VP, _VP, _I, _I, _VP, _VP]),
    "limtp": (None, [_VP, _VP, _I, _I, _VP, _VP]),
    "delay": (None, [_VP, _VP, _I, _VP, _I, _I, _VP]),
    "pan_mono_add": (None, [_VP, _VP, _VP, _I, _F, _F, _F, _F]),
    "balance_add": (None, [_VP, _VP, _VP, _VP, _I, _F, _F, _F, _F]),
    "peak": (_F, [_VP, _I]),
    "sumsq": (_D, [_VP, _I]),
    "corr_accum": (None, [_VP, _VP, _I, _VP]),
    "kweight_energy": (_D, [_VP, _I, _VP]),
    "sine": (None, [_VP, _I, _F, _F, _VP]),
    "pink": (None, [_VP, _I, _F, _VP]),
    "automix": (None, [_I, _VP, _VP, _VP, _VP, _VP, _VP]),   # tools/audio_plan.c (partagé par les deux exécuteurs)
    "plugin_run": (_I, [_VP, _VP, _VP, _VP, _I, _I, _VP]),     # idem : l'échange avec l'hôte de plugins
}


class PlanError(ValueError):
    """Document refusé : `errors` = liste {code, path, message} de console_model.validate."""

    def __init__(self, errors):
        self.errors = errors
        super().__init__("; ".join("%s %s" % (e["code"], e["path"]) for e in errors[:5]))


class ParamError(ValueError):
    """Réglage à chaud refusé : `errors` = [{code, path, message, params}] (comme la validation), pour que
    l'interface compose le message dans la langue du lecteur. str() = forme canonique française."""

    def __init__(self, errors):
        ValueError.__init__(self, "; ".join("%s %s" % (e["code"], e["message"]) for e in errors))
        self.errors = errors


def _unknown_path(path):
    return ParamError([{"code": "unknown_path", "path": path, "message": "chemin inconnu : %s" % path, "params": [path]}])


class StructureChange(ValueError):
    """Le réglage change une latence : c'est une reconfiguration de structure (§ 7), pas un réglage."""


class Fast:
    """Fonctions du noyau avec argtypes (pointeurs en int) : évite la vérification de chaque appel."""

    def __init__(self, dsp):
        for name, (res, args) in _SIGS.items():
            f = dsp.lib["dsp_" + name]            # objet neuf, n'altère pas le Dsp partagé
            f.argtypes, f.restype = args, res
            setattr(self, name, f)


def shared_fast(dsp):
    """UN `Fast` par noyau, partagé par tous les plans : sans état, et chaque `Fast` neuf laissait
    des cycles d'objets ctypes (≈ 250 par plan) que seul le ramasse-miettes complet récupère."""
    f = getattr(dsp, "_shared_fast", None)
    if f is None:
        f = dsp._shared_fast = Fast(dsp)
    return f


class CountingFast(Fast):
    """Mêmes fonctions, avec comptage (et enregistrement optionnel) des appels — diagnostic."""

    def __init__(self, dsp, record=False):
        super().__init__(dsp)
        self.n = 0
        self.calls = [] if record else None
        for name in _SIGS:
            setattr(self, name, self._wrap(getattr(self, name)))

    def _wrap(self, f):
        def g(*a):
            self.n += 1
            if self.calls is not None:
                self.calls.append((f, a))
            return f(*a)
        return g


class Buf:
    """Bloc (canaux, B) float32. `zero` : appartient au pool remis à zéro à chaque bloc."""
    __slots__ = ("nch", "B", "arr", "p", "rows", "off")

    def __init__(self, nch, B, zero=False, pool=None):
        self.nch, self.B, self.off = nch, B, None
        if zero:
            self.off = pool.reserve(nch * B)
            self.arr = self.rows = self.p = None
        else:
            self.bind(np.zeros((nch, B), np.float32))

    def bind(self, arr):
        self.arr = arr
        self.rows = [arr[c] for c in range(self.nch)]
        self.p = [int(r.ctypes.data) for r in self.rows]


class _Pool:
    def __init__(self, dtype=np.float32):
        self.bufs, self.size, self.dtype = [], 0, dtype

    def reserve(self, n):
        o = self.size
        self.size += n
        return o

    def finish(self):
        self.mem = np.zeros(max(self.size, 1), self.dtype)


class Gain:
    """{courant, cible} dans un float64[2] : lisible par le noyau C (adresse dans la table)."""
    __slots__ = ("a",)

    def __init__(self, v):
        self.a = np.array([v, v], np.float64)

    cur = property(lambda self: float(self.a[0]), lambda self, v: self.a.__setitem__(0, v))
    target = property(lambda self: float(self.a[1]), lambda self, v: self.a.__setitem__(1, v))


class Op:
    """`emit()` (appelé après la pose des tampons) renvoie les enregistrements C de l'opération."""
    __slots__ = ("kind", "run", "ncalls", "path", "emit")

    def __init__(self, kind, run, ncalls, path="", emit=None):
        self.kind, self.run, self.ncalls, self.path, self.emit = kind, run, ncalls, path, emit


def _row(code, i=(), d=(), p=()):
    return (code, tuple(i), tuple(d), tuple(p))


def _addr(a):
    return int(a.ctypes.data)


class _Redirect:
    """Paramètres d'un _Ctl dont certaines clés vivent AILLEURS : routes {clé: (mapping, clé cible)}. Sert aux
    alias des monitorings (2026-10-15) : `strips.<sid>.pfl` écrit dans le `solo` du PREMIER bus d'écoute,
    `listen_mode` dans son `mode` — les chemins d'avant restent pilotables, le document n'a qu'une forme."""

    def __init__(self, base, routes):
        self.base, self.routes = base, routes

    def __getitem__(self, k):
        if k in self.routes:
            m, k2 = self.routes[k]
            return m.get(k2, False)
        return self.base[k]

    def __setitem__(self, k, v):
        if k in self.routes:
            m, k2 = self.routes[k]
            m[k2] = v
        else:
            self.base[k] = v

    def get(self, k, default=None):
        try:
            return self[k]
        except KeyError:
            return default


class _Ctl:
    """Point d'entrée d'un réglage : params (dict du document), specs, rafraîchissement."""

    def __init__(self, params, specs, refresh, strip_params=True, latency_param=None, ref=None):
        self.params, self.specs, self.refresh = params, specs, refresh
        self.strip_params, self.latency_param = strip_params, latency_param


def db_lin(db):
    return 0.0 if db <= -120.0 else 10.0 ** (db / 20.0)


def _dbfs(x):
    return 20.0 * math.log10(x) if x > 1e-6 else -120.0


def compile_plan(doc, lib, dsp, sample_rate=48000, block_samples=None, previous=None,
                 meters=True, fast=None, tolerate=(), executor="python", hosts=True):
    """Valide + canonicalise `doc` puis compile. `tolerate` : codes de validation acceptés
    (réservé aux règles de modèle que le moteur dépasse déjà, ex. compensation_not_allowed).
    `executor` : "python" (référence) ou "c" (un appel par bloc, lève si indisponible).
    `hosts` : False pour un plan de VALIDATION — aucun hôte de plugin lancé (les inserts plugins passent sec)."""
    try:
        d = cm.canonicalize(doc, lib)
    except (TypeError, AttributeError, KeyError) as e:
        raise PlanError([{"code": "bad_document", "path": "", "message": str(e)}])
    errs = [e for e in cm.validate(d, lib) if e["code"] not in tolerate]
    if errs:
        raise PlanError(errs)
    return Plan(d, lib, dsp, sample_rate, block_samples, previous, meters, fast, executor, hosts)


class Plan:
    def __init__(self, doc, lib, dsp, sample_rate, block_samples, previous, meters, fast,
                 executor="python", hosts=True):
        if executor not in ("python", "c"):
            raise ValueError("executor : 'python' ou 'c'")
        if executor == "c" and fast is not None:
            raise ValueError("fast= (instrumentation ctypes) n'a pas de sens avec l'exécuteur C")
        self.executor = executor
        self.dsp = dsp
        self._check_c_abi()                      # le préambule du bloc (ABI 11) est du C pour les DEUX exécuteurs
        self.doc, self.lib, self.dsp, self.fs = doc, lib, dsp, sample_rate
        self.B = int(block_samples or doc["block_samples"])
        self.F = fast or shared_fast(dsp)
        self.metering = meters
        self.lock = threading.RLock()
        self.states = {}
        self.reused = set()
        self._prev = {}
        if previous is not None and previous.fs == sample_rate:
            self._prev = previous.states
        self._pool = _Pool()
        self._pool64 = _Pool(np.float64)         # accumulateurs de bus : somme en double, UN arrondi vers float32
        self.over = {}                           # oid -> slot float64[4] du témoin de dépassement
        self.ops, self.ctl, self.slots = [], {}, {}
        self._mod_slots = {}
        self._slot_nch = {}                      # (kind, id) -> canaux du point de mesure
        self._meter_pre = set()                  # tranches qui suivent `strip_meter` ET ont un point « pre » distinct
        self._tb_refresh = []                    # rafraîchissements des gains d'ordre (niveau/atténuation vivants)
        self._listens = []                       # bus d'écoute (monitorings), ordre du document
        self._listen_refresh = {}                # id du bus d'écoute -> rafraîchit ses gains PFL/AFL + son repli
        self._solo_gains = {}                    # id du bus d'écoute -> [(nœud, prise, prises confondues, Gain)]
        self._strip_ids = {s_["id"] for s_ in (doc.get("strips") or [])}      # mode d'écoute « auto » : tranche = PFL
        self.listen_outs = {}                    # id du bus d'écoute -> tampon de sortie (après contrôles de moniteur)
        self.listen_out = None                   # tampon de sortie du bus d'écoute (après contrôles de moniteur)
        self.talk_web = False                    # l'ordre vient du navigateur (flux fictif WEB_FLOW)
        self.outputs = {}                        # oid -> (Buf)
        self.latency = {}                        # oid -> latence de traitement (échantillons)
        self.inputs_needed = set()
        self.flow_delay = {}                     # flux -> délai de lecture (échantillons) : celui du groupe de calage de
        self.flow_delay_conflicts = {}           # ses tranches (2026-10-28) ; flux -> {délais} si des groupes divergent
        self._flow_follow = {}                   # flux -> lu SEULEMENT par des groupes « au fil de l'eau » (2026-11-07)
        self._strips_by_id = {s_["id"]: s_ for s_ in (doc.get("strips") or []) if isinstance(s_, dict) and "id" in s_}
        self._insert_sends = []                                  # inserts (cf. _insert_ops)
        self._pre = {"fade": [], "afv": [], "gate": []}         # préambule du bloc : générateurs d'enregistrements C (cf. _build_pre)
        self._spawn_hosts = hosts
        self._hosts = {}                                          # eid -> PluginHost (cf. _plugin_host)
        self._plugin_meta = {}                                    # eid -> {path, uri, latency_doc}
        self._plug_deadline = np.zeros(1, np.int64)               # échéance commune du bloc (ns monotones)
        self._insert_miss, self._insert_wet = {}, {}
        self._inputs = {}
        self._keep = []                          # tableaux auxiliaires pointés par la table
        self._ab_tokens = {}                     # fondu A/B en cours, par poids (une bascule interrompt la précédente)
        self._fade_slots = {}                    # id(poids) -> commande double[5] du fondu (cf. _block_fade, OP_FADE)
        self.voice_feeds = {}                    # flux fictif VOICE_PREFIX + id -> réglages `gen` du nœud (runtime)
        self._afv = {}                           # id du nœud -> {o, coll, t: float64[1], refresh: [...]} (AFV)
        self._build()
        self._build_pre()
        if executor == "c":
            self._build_table()

    # ------------------------------------------------------------------ états réutilisables
    def _st(self, key, sig, make):
        prev = self._prev.get(key)
        if prev is not None and prev[0] == sig:
            obj = prev[1]
            self.reused.add(key)
        else:
            obj = make()
        self.states[key] = (sig, obj)
        return obj

    def _buf(self, nch, zero=False):
        b = Buf(nch, self.B, zero, self._pool)
        if zero:
            self._pool.bufs.append(b)
        return b

    def _buf64(self, nch):
        """Accumulateur float64 (nch, B), remis à zéro à chaque bloc."""
        b = Buf(nch, self.B, True, self._pool64)
        self._pool64.bufs.append(b)
        return b

    # ------------------------------------------------------------------ latences
    def _latency_tables(self):
        """Plan de latence PAR GROUPE DE CALAGE : console_model.latency_plan (source unique, partagée avec
        latency_report). Une tranche s'aligne dans un bus sur la latence de SON groupe ; un bus source
        (route, PFL de bus, repli) sur celle d'un de ses groupes — les écarts entre ses groupes sont les
        mêmes à l'arrivée (cf. latency_plan), un seul retard suffit."""
        lib = self.lib
        lp = cm.latency_plan(self.doc, lib, self.fs, self.B, cm.read_margin(self.doc, lib))
        self._lp = lp
        self._direct = set(lp.get("direct") or ())    # bus « direct » : aucun retard d'alignement à leur entrée
        self.margin = lp["M"]
        self._out_path = {oid: (o["mode"], o["pad"]) for oid, o in lp["outputs"].items()}
        for oid, o in lp["outputs"].items():          # latence de traitement (sans B + M), pire groupe
            self.latency[oid] = max(v - lp["B"] - lp["M"] for v in o["latency"].values())

    def _grp(self, bid):
        """Groupe de référence d'un bus (le premier des groupes qu'il porte)."""
        return min(self._lp["bus_in"][bid])

    def _in_lat(self, bid, G):
        return self._lp["bus_in"][bid][G]

    def _bus_route_dl(self, dst, src):
        """Retard de la route bus `src` → bus `dst` (même valeur pour tous les groupes de `src`). Bus direct : 0."""
        if dst in self._direct:
            return 0
        G = self._grp(src)
        return self._lp["bus_in"][dst][G] - self._lp["bus_out"][src][G]

    # ------------------------------------------------------------------ fabrication des opérations
    def _mixer(self, ws, wb):
        """f(src, dst, g0, g1) : dst(float64) += g·src(float32) avec conversion de largeur."""
        mix, pan, B = self.F.mix_add64, self.F.pan_mono_add64, self.B
        if ws == wb:
            def f(s, dd, g0, g1):
                for c in range(ws):
                    mix(s.p[c], dd.p[c], B, g0, g1)
        elif ws == 1:
            def f(s, dd, g0, g1):
                pan(s.p[0], dd.p[0], dd.p[1], B, 0.0, 0.0, g0, g1)       # centre : −3 dB
        else:
            def f(s, dd, g0, g1):
                mix(s.p[0], dd.p[0], B, 0.5 * g0, 0.5 * g1)
                mix(s.p[1], dd.p[0], B, 0.5 * g0, 0.5 * g1)
        return f

    def _mixer32(self, ws, wb):
        """f(src, dst, g0, g1) : dst(float32) += g·src(float32) avec conversion de largeur (miroir de _mixer)."""
        mix, pan, B = self.F.mix_add, self.F.pan_mono_add, self.B
        if ws == wb:
            def f(s, dd, g0, g1):
                for c in range(ws):
                    mix(s.p[c], dd.p[c], B, g0, g1)
        elif ws == 1:
            def f(s, dd, g0, g1):
                pan(s.p[0], dd.p[0], dd.p[1], B, 0.0, 0.0, g0, g1)       # centre : −3 dB
        else:
            def f(s, dd, g0, g1):
                mix(s.p[0], dd.p[0], B, 0.5 * g0, 0.5 * g1)
                mix(s.p[1], dd.p[0], B, 0.5 * g0, 0.5 * g1)
        return f

    def _delay_run(self, key, src, dst, d):
        """Ligne à retard par canal src → dst (d > 0). Retourne run()."""
        nch, B = src.nch, self.B
        rings = self._st(key, ("delay", nch, d), lambda: [self.dsp_delay_state(d) for _ in range(nch)])
        dl = self.F.delay
        rp = [(int(r.ctypes.data), int(p.ctypes.data)) for r, p in rings]
        size = d + 1

        def run():
            for c in range(nch):
                dl(src.p[c], dst.p[c], B, rp[c][0], size, d, rp[c][1])
        run.emit = lambda: [_row(OP_DELAY, (size, d), (), (src.p[c], dst.p[c], rp[c][0], rp[c][1]))
                            for c in range(nch)]
        return run

    def dsp_delay_state(self, d):
        return self.dsp_mod.delay_state(d)

    @property
    def dsp_mod(self):
        import sys
        return sys.modules[type(self.dsp).__module__]

    def _gain_op(self, gain, buf, path):
        ramp, B = self.F.gain_ramp, self.B

        def run():
            g0, g1 = gain.cur, gain.target
            if g0 != 1.0 or g1 != 1.0:
                for p in buf.p:
                    ramp(p, p, B, g0, g1)
            gain.cur = g1
        return Op("gain", run, buf.nch, path,
                  lambda: [_row(OP_GAIN, (buf.nch,), (), (buf.p[0], _addr(gain.a)))])

    def _vca_owner(self, path):
        """La tranche / le bus dont `path` est la chaîne PROPRE, s'il est membre d'au moins un VCA ; sinon None."""
        parts = path.split(".")
        if len(parts) != 2 or parts[0] not in ("strips", "buses"):
            return None                          # chaîne d'une sortie directe / d'un N-1 : pas de VCA
        o = next((x for x in self.doc.get(parts[0], []) if x.get("id") == parts[1]), None)
        return o if o is not None and cm.vca_parents(o) else None

    # VCA multiples (18/10) : TOUS les VCA du membre et leurs ancêtres, chacun une fois (cm.vca_effect) — somme en dB,
    # coupé si l'un l'est, −∞ absorbant. Le C ne voit que le gain plié (base du fader) : rien à changer dans le plan.
    def _vca_muted(self, o):
        return (not o.get("mute_safe")) and cm.vca_effect(self.doc, cm.vca_parents(o))[1]

    def _vca_fader(self, p, o, fold_mute):
        tot, _ = cm.vca_effect(self.doc, cm.vca_parents(o))
        if tot is None or p["gain_db"] <= -120.0 or (fold_mute and self._vca_muted(o)):
            return 0.0
        return db_lin(min(12.0, p["gain_db"] + tot))

    # ------------------------------------------------------------------ mixage automatique de micros
    # Algorithme (le nôtre, sur des principes généraux publiés) — calcul : dsp_automix dans tools/audio_plan.c.
    #  · MESURE : carré moyen de chaque membre sur le bloc, AVANT son fader (point du PFL : après ses traitements,
    #    avant le premier mute / fader) — le fader garde son rôle d'équilibre, il ne change pas qui « parle ».
    #  · OUVERT / FERMÉ : un membre dont le bloc est NUL au point du mixage (après son fader, et son mute s'il le
    #    suit) est fermé (coupé, fader à −∞, VCA) : il sort du partage, son niveau est oublié.
    #  · RÔLE d'un membre (`automix_mode`, à chaud) : auto (dans le partage), override (plein gain, hors partage),
    #    mute (coupé par l'automix, hors partage) — les trois positions d'un automixer de plateau.
    #  · NIVEAU ESTIMÉ : lissage exponentiel à deux constantes (attaque quand le signal monte, relâche quand il
    #    descend), au rythme des blocs ; coefficients 1 − exp(−B / (fs·τ)).
    #  · DEUX LOIS (`mode` du groupe) :
    #    - « gate » (loi d'origine, gardée AU BIT pour les groupes d'avant 0.4.141) : si AUCUN membre ne dépasse le
    #      SEUIL absolu, les niveaux sont gelés ; part relevée au plancher puis normalisée.
    #    - « share » (partage pur, défaut d'un groupe neuf) : AUCUN seuil — g_i² = T·w_i·L_i / Σ w·L en continu,
    #      Σ g² = T exactement ; un micro sous le plancher (−range) y est tenu, le reste se répartit entre les autres.
    #      Constantes FIXES (pas de réglage : un partage de gain bien fait n'en demande pas) — cf. AM_SHARE_*.
    #  · MAINTIEN DU DERNIER MICRO (`hold`) : quand personne ne parle, le dernier partage tient. En « share »,
    #    « personne ne parle » = aucun membre à plus de AM_MARGIN_DB au-dessus de SON plancher de bruit adaptatif.
    #  · PROTECTION D'AMBIANCE (`ambient`, « share ») : une référence R = 10^(ambient_db/10) · Σ w·N (N : plancher
    #    de bruit adaptatif de chaque micro) entre au dénominateur comme un micro de plus : T = Σ w·L / (Σ w·L + R).
    #    Un fond stable (bruit de salle, musique) baisse tous les micros ensemble au lieu d'en ouvrir un.
    #  · POIDS : w_i = 10^(poids/10), en puissance (priorité d'un micro, ex. l'animateur).
    #  · Le calcul d'un bloc utilise les mesures du bloc PRÉCÉDENT (5 ms à 240 éch.) : l'ordre des tranches
    #    n'importe pas, et la rampe d'un bloc de l'OP_GAIN du membre lisse chaque pas.
    def _automix_setup(self, d):
        """Groupes et membres du mixage automatique ; états repris par id (cf. _st)."""
        self._am_groups, self._am_member, self._am_strip = {}, {}, {}
        lib = getattr(self.dsp, "lib", None)
        if lib is not None and hasattr(lib, "dsp_automix_prm_size"):
            lib.dsp_automix_prm_size.restype = _I
            if lib.dsp_automix_prm_size() != AM_PRM:
                raise RuntimeError("noyau : dsp_automix attend %d réglages (moteur : %d), noyau à reconstruire"
                                   % (lib.dsp_automix_prm_size(), AM_PRM))
        groups = {g["id"]: g for g in d.get("automix_groups", [])}
        members = {}
        for s in d["strips"]:
            if s.get("automix") in groups:
                members.setdefault(s["automix"], []).append(s)
        for gid, mem in members.items():
            n = len(mem)
            # état : énergies AVANT le fader (n) puis AU POINT du mixage (n), contiguës ; niveaux estimés (n) puis
            # planchers de bruit adaptatifs (n) puis parts tenues (n) — signature « automix3 » (0.4.141 : 3 états de plus)
            st = self._st("automix:" + gid, ("automix3", tuple(s["id"] for s in mem)), lambda n=n: np.zeros(5 * n))
            gains = [self._st("automix_gain:" + s["id"], ("gain",), lambda: Gain(1.0)) for s in mem]
            grp = {"energy": st[:2 * n], "lev": st[2 * n:], "count": np.ones(n), "weight": np.zeros(2 * n),
                   "prm": np.zeros(AM_PRM), "gains": gains, "gp": np.array([_addr(g.a) for g in gains], np.uint64),
                   "members": mem}
            grp["weight"][:n] = 1.0
            self._am_groups[gid] = grp
            for i, s in enumerate(mem):
                self._am_member["strips.%s" % s["id"]] = (grp, i, gains[i], cm.automix_tap(s["chain"]), cm.pfl_tap(s["chain"]))
                self._am_strip[s["id"]] = (gid, gains[i])

    def _automix_detect(self, am, cur, path, post):
        """Énergie du bloc (Σx², tous canaux) → état du groupe : avant le fader (niveau) ou au point du mixage
        (`post` : ouvert / fermé)."""
        grp, i = am[0], am[1]
        en, B, sumsq = grp["energy"], self.B, self.F.sumsq
        k = i + len(grp["members"]) if post else i
        if not post:
            grp["count"][i] = float(cur.nch * B)
        ep = _addr(en) + en.itemsize * k

        def detect():
            e = 0.0
            for p in cur.p:
                e += sumsq(p, B)
            en[k] = e
        return Op("am_detect", detect, cur.nch, path, lambda: [_row(OP_AM_DETECT, (cur.nch,), (), (cur.p[0], ep))])

    def _automix_member_ops(self, am, cur, path):
        """Au point du mixage : mesure « ouvert / fermé » puis gain automatique du membre (rampe d'un bloc)."""
        return [self._automix_detect(am, cur, path, True), self._gain_op(am[2], cur, path + ".automix")]

    def _automix_ops(self):
        """Une opération par groupe (en tête de bloc) + réglages à chaud du groupe, des poids et des rôles."""
        ops, lib, F = [], self.lib, self.F
        specs = {f: lib["fields"]["automix_group." + f] for f in cm.AUTOMIX_FIELDS}
        for g in self.doc.get("automix_groups", []):
            grp = self._am_groups.get(g["id"])

            def refresh(g=g, grp=grp):
                if grp is None:
                    return
                k = self.B / self.fs * 1000.0                    # durée d'un bloc (ms)
                share = g["mode"] == "share"
                att, rel = (AM_SHARE_ATTACK_MS, AM_SHARE_RELEASE_MS) if share else (g["attack_ms"], g["release_ms"])
                grp["prm"][:AM_PRM - 3] = (
                    1.0 if g["on"] else 0.0, 1.0 - math.exp(-k / att), 1.0 - math.exp(-k / rel),
                    10.0 ** (g["threshold_dbfs"] / 10.0), 10.0 ** (-g["range_db"] / 10.0),
                    1.0 if share else 0.0, 1.0 if g["hold"] else 0.0, 1.0 if g["ambient"] else 0.0,
                    10.0 ** (g["ambient_db"] / 10.0), 1.0 - math.exp(-k / AM_NF_DOWN_MS),
                    10.0 ** (AM_NF_RISE_DB_S * k / 1000.0 / 10.0), 10.0 ** (AM_MARGIN_DB / 10.0))
            refresh()
            self.ctl["automix_groups.%s" % g["id"]] = _Ctl(g, specs, refresh, strip_params=False)
            if grp is None:
                continue
            n = len(grp["members"])
            for i, s in enumerate(grp["members"]):
                def wref(s=s, w=grp["weight"], i=i, n=n):
                    w[i] = 10.0 ** (s.get("automix_weight", 0.0) / 10.0)
                    w[n + i] = AM_ROLE[s.get("automix_mode", "auto")]
                wref()
                self._ctl_add("strips.%s" % s["id"], s, {"automix_weight": lib["fields"]["automix_weight"],
                                                         "automix_mode": lib["fields"]["automix_mode"]}, wref)
            ptrs = tuple(_addr(grp[k]) for k in ("energy", "count", "weight", "prm", "lev", "gp"))
            ops.append(Op("automix", lambda n=n, ptrs=ptrs: F.automix(n, *ptrs), 1, "automix_groups." + g["id"],
                          lambda n=n, ptrs=ptrs: [_row(OP_AUTOMIX, (n,), (), ptrs)]))
        return ops

    def automix_status(self):
        """{id de groupe: {holding, total_db, ref_dbfs}} — sorties du noyau au dernier bloc (/state, peu coûteux)."""
        out = {}
        for gid, grp in self._am_groups.items():
            p = grp["prm"]
            ref = float(p[AM_PRM - 1])
            out[gid] = {"holding": bool(p[AM_PRM - 3]), "total_db": round(10.0 * math.log10(max(float(p[AM_PRM - 2]), 1e-12)), 2),
                        "ref_dbfs": round(10.0 * math.log10(ref), 1) if ref > 1e-12 else None}
        return out

    def automix_gains(self):
        """{id de tranche: gain automatique courant (linéaire)} — membres seulement."""
        return {sid: g.cur for sid, (_, g) in self._am_strip.items()}
    # ------------------------------------------------------------------ audio suit la vidéo (AFV)
    # Une POSITION t ∈ [0, 1] par nœud (0 fermé, 1 ouvert), état réutilisé d'un plan à l'autre (une édition de
    # structure ne coupe pas un fondu). Le facteur cm.afv_gain(nœud, t) multiplie la cible du FADER (comme le
    # VCA : `gain_db` du fader jamais écrit). t avance d'un pas PAR BLOC, AVANT les tranches : le noyau fait la
    # rampe intra-bloc cur → cible. Compté en blocs, pas en temps : Python et C, ou deux exécutions, entendent
    # le même fondu au même bloc.
    # Depuis l'ABI 11 (0.4.54) ce pas est une opération du plan (OP_AFV_STEP puis OP_AFV_APPLY), plus du Python :
    #   - commande par nœud `st["cmd"]` double[9] {séquence, cible, pas d'ouverture, niveau fermé linéaire, loi,
    #     bougé, pas de fermeture, attente d'ouverture, attente de fermeture} (TRANSITION RÉGLABLE, PLAN_ABI 14,
    #     2026-10-18 ; attentes en BLOCS) ; Python écrit tout sauf `bougé` (verrou de séquence : cf. audio_plan.c,
    #     cmd_read), le C avance `t` tant que t ≠ cible et pose `bougé` ;
    #   - état par nœud `st["t"]` double[3] {position, cible armée, blocs d'attente restants} : écrit par le C
    #     SEUL (après l'initialisation). Une cible qui change arme l'attente de SON sens (ouverture / fermeture) :
    #     la position ne bouge pas avant qu'elle soit écoulée ;
    #   - par fader `fb` double[3] {base, génération, appliquée} : Python écrit la base (fader × VCA, sans AFV)
    #     et incrémente la génération ; le C pose cible = base × cm.afv_gain(t) quand le nœud a bougé OU qu'une
    #     génération n'est pas encore appliquée (« appliquée » n'est écrite que par le C).
    def _afv_owner(self, path):
        """La tranche / le groupe / l'aux dont `path` est la chaîne PROPRE, s'il porte un objet `afv`."""
        parts = path.split(".")
        if len(parts) != 2 or parts[0] not in ("strips", "buses"):
            return None
        o = next((x for x in self.doc.get(parts[0], []) if x.get("id") == parts[1]), None)
        if o is None or not isinstance(o.get("afv"), dict):
            return None
        return o if parts[0] == "strips" or o.get("kind") in cm.AFV_KINDS else None

    def _afv_entry(self, o, coll):
        st = self._afv.get(o["id"])
        if st is None:
            t = self._st("afv2:" + o["id"], ("afv",),
                         lambda: np.array([cm.afv_target(self.doc, o)] * 2 + [0.0], np.float64))
            st = self._afv[o["id"]] = {"o": o, "coll": coll, "t": t, "refresh": [], "cmd": np.zeros(9, np.float64),
                                       "faders": []}
            st["mine"] = {k: o["afv"].get(k) for k in cm.AFV_TRANSITION}
            self._afv_sync(st)
            self._pre["afv"].append(lambda st=st: [_row(OP_AFV_STEP, (), (), (_addr(st["t"]), _addr(st["cmd"])))]
                                    + [_row(OP_AFV_APPLY, (), (), (_addr(st["cmd"]), _addr(st["t"]), _addr(g.a), _addr(fb)))
                                       for g, fb in st["faders"]])
        return st

    def _afv_sync(self, st):
        """Écrit la commande du nœud (cible, transition effective) selon le document ; verrou de séquence."""
        c, o = st["cmd"], st["o"]
        tr = cm.afv_transition(self.doc, o)
        si, so, wi, wo = self._afv_timing(tr)
        c[0] += 1.0
        c[1], c[2], c[3], c[4] = cm.afv_target(self.doc, o), si, cm.afv_closed_lin(tr["closed_db"]), \
            float(cm.AFV_SHAPES.index(tr["shape"]))
        c[6], c[7], c[8] = so, wi, wo
        c[0] += 1.0

    def _afv_blocks(self, ms):
        return int(round(max(0.0, float(ms)) * self.fs / 1000.0 / self.B))

    def _afv_step(self, ms):
        """Pas de position par bloc pour une durée (ms) : t parcourt [0, 1] en round(ms·fs/1000/B) blocs, au moins un."""
        return 1.0 / max(1, self._afv_blocks(ms))

    def _afv_timing(self, tr):
        """(pas d'ouverture, pas de fermeture, attente d'ouverture, attente de fermeture) — attentes en BLOCS, une
        attente négative (avant la coupe : mode « pgm_pvw » seulement, la source s'ouvre en préparation) comptée 0.
        `ramp_ms` (ancien contrat) n'entre plus en compte : la transition est toujours celle qui est réglée."""
        return (self._afv_step(tr["in_ms"]), self._afv_step(tr["out_ms"]),
                float(self._afv_blocks(tr["in_delay_ms"])), float(self._afv_blocks(tr["out_delay_ms"])))

    def _afv_kick(self, oid):
        """Après un réglage (`open`, `on`, niveau fermé, interrupteur général) : republie la commande du nœud (le
        C le met en mouvement s'il n'est pas à sa position visée) et applique tout de suite un niveau fermé changé
        (rampe d'un bloc)."""
        st = self._afv[oid]
        a = st["o"]["afv"]
        if "fade_ms" in a:                             # ANCIEN chemin `afv.fade_ms` (macros d'avant) : alias des deux durées
            f = float(a.pop("fade_ms"))
            a.update(in_ms=f, out_ms=f)
        mine = {k: a.get(k) for k in cm.AFV_TRANSITION}
        last = st.get("mine")
        if not a.get("own") and last is not None and mine != last:
            # ★ un champ de transition du NŒUD réglé à chaud (macro, ancien chemin `closed_db` / `fade_ms`) alors qu'il
            # suit la console : il prend SA transition — celle de la console, plus ce champ. Jamais un réglage sans effet.
            dtr = cm.afv_transition(self.doc, {})
            for k in cm.AFV_TRANSITION:
                if mine[k] == last[k]:
                    a[k] = dtr[k]
            a["own"] = True
            mine = {k: a.get(k) for k in cm.AFV_TRANSITION}
        st["mine"] = mine
        self._afv_sync(st)
        for r in st["refresh"]:
            r()

    def _afv_controls(self, d):
        """Chemins à chaud : `<coll>.<id>.afv.<champ>` (nœuds à fader) et `afv.<champ>` (document)."""
        lib = self.lib
        specs = {k: lib["fields"]["afv." + k] for k in cm.AFV_LIVE + cm.AFV_LEGACY_NODE}
        for oid, st in self._afv.items():
            self.ctl["%s.%s.afv" % (st["coll"], oid)] = _Ctl(st["o"]["afv"], specs,
                                                             lambda oid=oid: self._afv_kick(oid), strip_params=False)
            # état repris en plein fondu (t ≠ cible) : le C continue de lui-même, rien à armer
        if isinstance(d.get("afv"), dict):
            self.ctl["afv"] = _Ctl(d["afv"], {k: lib["fields"]["afv." + k] for k in cm.AFV_DOC_FIELDS},
                                   lambda: [self._afv_kick(oid) for oid in self._afv], strip_params=False)

    def afv_state(self):
        """{enabled, mode, nodes: {id: {on, open, t, gain_db, moving, waiting, sources}}} — nœuds qui suivent la
        vidéo ou ont des sources ; lu par l'orchestrateur et les conditions de macro."""
        d = self.doc
        a = d.get("afv") or {}
        nodes = {}
        for oid, st in self._afv.items():
            o = st["o"]
            n = o["afv"]
            if not (n.get("on") or n.get("sources") or n.get("follow")):
                continue
            g = cm.afv_gain(o, float(st["t"][0]), d)
            nodes[oid] = {"kind": st["coll"][:-1], "on": bool(n.get("on")), "open": bool(n.get("open")),
                          "t": round(float(st["t"][0]), 4), "gain_db": _dbfs(g) if g < 1.0 else 0.0,
                          "moving": float(st["t"][0]) != float(st["cmd"][1]), "waiting": float(st["t"][2]) > 0.0,
                          "sources": len(n.get("sources") or []) + len(n.get("follow") or [])}
        return {"enabled": bool(a.get("enabled", True)), "mode": a.get("mode", "pgm"), "nodes": nodes}

    def _chain(self, chain, cur, path, slot, tap_cb=None, lat=0):
        """Opérations d'une chaîne ; retourne (ops, tampon courant, latence cumulée).
        `tap_cb(eid, cur, lat, ops)` est appelé avant le 1er élément (eid = « input ») et après chaque."""
        # ★ CÈDE LA MAIN au fil audio à chaque chaîne. Compiler un plan, c'est 50 à 120 ms de Python
        # (89 tranches) dans le fil de la requête ; sur UN cœur (cpuset = 1), le fil audio attendait le
        # GIL par tranches de plusieurs ms et accumulait du retard (mesuré 2026-10-14 : jusqu'à 150 ms,
        # blocs en retard à chaque modification de structure). sleep(0) rend le GIL ET le processeur.
        time.sleep(0)
        ops = []
        F, B, fs = self.F, self.B, self.fs
        if tap_cb:
            tap_cb(cm.INPUT, cur, lat, ops)
        am = self._am_member.get(path)
        if am is not None and am[4] == cm.INPUT:         # mixage automatique : mesure avant le fader, en tête
            ops.append(self._automix_detect(am, cur, path, False))
        for el in chain:
            eid, kind, p = el["id"], el["kind"], el["params"]
            key = "%s.chain.%s" % (path, eid)
            nch = cur.nch
            if kind in ("trim", "mute", "fader") or (kind == "module" and el["type"] == "gain"):
                owner = self._vca_owner(path) if kind in ("mute", "fader") else None
                if kind == "mute":
                    if owner is not None:                # VCA : son mute se plie ICI, `on` du membre jamais écrit
                        tgt = lambda p=p, o=owner: 0.0 if p["on"] or self._vca_muted(o) else 1.0
                    else:
                        tgt = lambda p=p: 0.0 if p["on"] else 1.0
                elif kind == "module":
                    tgt = lambda p=p: db_lin(p["gain_db"]) * (-1.0 if p["invert"] else 1.0)
                elif kind == "trim":                     # polarity folded into the coefficient, as the gain module
                    tgt = lambda p=p: db_lin(p["gain_db"]) * (-1.0 if p.get("invert") else 1.0)
                elif owner is not None:                  # VCA : somme en dB fader + ancêtres, plafond +12, −∞ absorbant
                    nomute = not any(e.get("kind") == "mute" for e in chain)
                    tgt = lambda p=p, o=owner, nm=nomute: self._vca_fader(p, o, nm)
                else:
                    tgt = lambda p=p: db_lin(p["gain_db"])
                afv = self._afv_owner(path) if kind == "fader" else None
                base = tgt
                if afv is not None:                      # AFV : couche de gain pliée ICI, fader du nœud jamais écrit
                    st = self._afv_entry(afv, path.split(".", 1)[0])
                    tgt = lambda base=tgt, o=afv, st=st: base() * cm.afv_gain(o, st["t"][0], self.doc)
                g = self._st(eid, ("gain",), lambda tgt=tgt: Gain(tgt()))
                if afv is not None:
                    fb = np.zeros(3, np.float64)         # {base, génération, appliquée} : cf. OP_AFV_APPLY
                    st["faders"].append((g, fb))
                    self._keep.append(fb)

                    def refresh(g=g, tgt=tgt, base=base, fb=fb):
                        fb[0] = base()
                        fb[1] += 1.0                     # le C réapplique base × couche AFV(t) au bloc suivant
                        g.target = tgt()
                else:
                    refresh = lambda g=g, tgt=tgt: setattr(g, "target", tgt())
                refresh()
                if owner is not None:
                    self._vca_refresh.append(refresh)
                if afv is not None:
                    st["refresh"].append(refresh)
                spec = (self.lib["modules"]["gain"] if kind == "module" else self.lib["elements"][kind])
                if kind == "module":                # module « gain » : bypassable comme les autres (sec = entrée)
                    wet = self._st(eid + "/bp", ("gain",), lambda: Gain(0.0 if p.get("bypass") else 1.0))
                    bp_refresh = lambda wet=wet, p=p: setattr(wet, "target", 0.0 if p.get("bypass") else 1.0)
                    bp_refresh()
                    self.ctl[key] = _Ctl(p, spec["params"], lambda r=refresh, b=bp_refresh: (r(), b()))
                    ops += self._bypass_ops([self._gain_op(g, cur, key)], key, eid, cur, wet, 0)
                else:
                    self.ctl[key] = _Ctl(p, spec["params"], refresh)
                    ops.append(self._gain_op(g, cur, key))
            elif kind == "pan":
                pos = self._st(eid, ("gain",), lambda: Gain(p["pos"]))
                refresh = lambda pos=pos, p=p: setattr(pos, "target", float(p["pos"]))
                refresh()
                self.ctl[key] = _Ctl(p, self.lib["elements"]["pan"]["params"], refresh)
                dst = self._buf(2, zero=True)
                src, mono = cur, nch == 1
                pm, ba = F.pan_mono_add, F.balance_add

                def run(pos=pos, src=src, dst=dst, mono=mono):
                    if mono:
                        pm(src.p[0], dst.p[0], dst.p[1], B, pos.cur, pos.target, 1.0, 1.0)
                    else:
                        ba(src.p[0], src.p[1], dst.p[0], dst.p[1], B, pos.cur, pos.target, 1.0, 1.0)
                    pos.cur = pos.target
                emit = lambda src=src, dst=dst, mono=mono, pos=pos: [
                    _row(OP_PAN, (int(mono),), (), (src.p[0], dst.p[0], _addr(pos.a)))]
                ops.append(Op("pan", run, 1, key, emit))
                cur = dst
            elif kind == cm.INSERT:
                ops += self._insert_ops(el, key, cur, path, lat)
            else:
                ops += self._module(el, key, cur, slot)
            if am is not None and eid == am[4]:          # mixage automatique : mesure avant le fader (point du PFL)
                ops.append(self._automix_detect(am, cur, path, False))
            if am is not None and eid == am[3]:          # puis gain juste après le fader / mute du membre
                ops += self._automix_member_ops(am, cur, path)
            lat += cm.module_latency_samples(el, self.lib, fs, B, cm.read_margin(self.doc, self.lib))
            if tap_cb:
                tap_cb(eid, cur, lat, ops)
        return ops, cur, lat

    def _module(self, el, key, cur, slot):
        t, p, eid = el["type"], el["params"], el["id"]
        spec = self.lib["modules"][t]
        dm, F, B, fs, nch = self.dsp_mod, self.F, self.B, self.fs, cur.nch
        ops = []
        if t in GR_IDX and slot is not None:      # un slot PAR module : deux compresseurs ne se confondent plus
            parent, slot = slot, np.zeros(SLOT_N)
            self._mod_slots.setdefault(id(parent), []).append((eid, t, slot))
        lat_param = spec["latency"].get("param") if spec["latency"]["kind"] == "param_ms" else None
        # bypass : poids du TRAITÉ {cur, cible} (1 = actif, 0 = bypassé). Un retard COMPENSÉ n'en a pas : il EST
        # une latence, son « bypass » (passe-plat retardé) serait identique au signal traité. Un retard d'EFFET (défaut
        # depuis 0.4.171) se contourne comme un effet : le sec est l'entrée, sans retard, après le fondu.
        wet = (self._st(eid + "/bp", ("gain",), lambda: Gain(0.0 if p.get("bypass") else 1.0))
               if t != "delay" or not p.get("compensated") else None)
        bp_refresh = (lambda: setattr(wet, "target", 0.0 if p.get("bypass") else 1.0)) if wet else (lambda: None)
        bp_refresh()
        # réduction lue : 0 tant que le module est bypassé (l'état, lui, reste chaud)
        live = (lambda: wet.target != 0.0) if wet else (lambda: True)
        wet_p = lambda: _addr(wet.a) if wet is not None else 0

        def reg(refresh):
            def both():
                refresh()
                bp_refresh()
            self.ctl[key] = _Ctl(p, spec["params"], both, latency_param=lat_param)
        ptr = lambda a: int(a.ctypes.data)
        L_dry = 0                                 # latence du module : le sec doit la subir aussi
        if t == "filter":
            # une cascade de 4 biquads, quelle que soit la pente : changer de pente à chaud ne recalcule
            # que les coefficients (sections inutilisées neutres), sans reconstruire le plan
            ns = dm.SLOPE_MAX_SECTIONS
            coef = np.zeros((ns, 5), np.float64)
            act = np.ones(1, np.int32)
            zs = self._st(eid, ("biquad", nch, ns), lambda: [dm.biquad_state(ns) for _ in range(nch)])

            def refresh():
                coef[:] = dm.slope_filter(p["mode"], p["freq"], p.get("slope", "12"), fs)
            refresh()
            reg(refresh)
            cp, zp, bc = ptr(coef), [ptr(z) for z in zs], F.biquad_chain

            def run():
                for c in range(nch):
                    bc(cur.p[c], cur.p[c], B, cp, zp[c], ns)
            ops.append(Op("biquad", run, nch, key,
                          lambda: [_row(OP_EQ4, (), (), (cur.p[c], cp, zp[c], _addr(act))) for c in range(nch)]))
        elif t == "eq4":
            coef = np.zeros((4, 5), np.float64)
            act = np.zeros(1, np.int32)
            zs = self._st(eid, ("biquad", nch, 4), lambda: [dm.biquad_state(4) for _ in range(nch)])

            def refresh():
                en = False
                for i, b in enumerate(("b1", "b2", "b3", "b4")):
                    bp = p[b]
                    if bp["enabled"]:
                        en = True
                        fn = {"peak": dm.peaking, "lowshelf": dm.lowshelf, "highshelf": dm.highshelf}[bp["type"]]
                        coef[i] = fn(bp["freq"], bp["gain"], bp["q"], fs)
                    else:
                        coef[i] = (1.0, 0.0, 0.0, 0.0, 0.0)
                act[0] = int(en)
            refresh()
            reg(refresh)
            cp, zp, bc = ptr(coef), [ptr(z) for z in zs], F.biquad_chain

            def run():
                if act[0]:
                    for c in range(nch):
                        bc(cur.p[c], cur.p[c], B, cp, zp[c], 4)
            ops.append(Op("eq4", run, nch, key,
                          lambda: [_row(OP_EQ4, (), (), (cur.p[c], cp, zp[c], _addr(act))) for c in range(nch)]))
        elif t == "duck":                         # ducker : TOUJOURS sur un key (validé : jamais self), cf. _keyed_dyn
            prm = np.zeros(6, np.float64)
            mk = lambda: [dm.duck_state() for _ in range(nch)]

            def refresh():
                prm[:] = dm.duck_params(p["threshold"], p["range_db"], p["attack_ms"], p["hold_ms"], p["release_ms"])
            kspec = el.get("key") if isinstance(el.get("key"), dict) else {"kind": "self"}
            return self._keyed_dyn(t, el, p, kspec, cur=cur, nch=nch, slot=slot, live=live, wet=wet,
                                   wet_p=wet_p, prm=prm, mk=mk, refresh=refresh, reg=reg)
        elif t in ("comp", "gate"):
            prm = np.zeros(7 if t == "comp" else 6, np.float64)
            if t == "comp":
                mk = lambda: [dm.comp_state() for _ in range(nch)]

                def refresh():
                    prm[:] = dm.comp_params(p["threshold"], p["ratio"], p["knee_db"], p["attack_ms"],
                                            p["release_ms"], p["makeup_db"])
            else:
                mk = lambda: [dm.gate_state(p["range_db"]) for _ in range(nch)]

                def refresh():
                    prm[:] = dm.gate_params(p["threshold"], p["range_db"], p["attack_ms"],
                                            p["hold_ms"], p["release_ms"])
            kspec = el.get("key") if isinstance(el.get("key"), dict) else {"kind": "self"}
            if kspec.get("kind", "self") != "self" or p.get("key_hpf", 0.0) > 0.0:
                return self._keyed_dyn(t, el, p, kspec, cur=cur, nch=nch, slot=slot, live=live, wet=wet,
                                       wet_p=wet_p, prm=prm, mk=mk, refresh=refresh, reg=reg)
            link = bool(p.get("link")) and nch == 2
            if link:                              # LIÉ : un détecteur sur max(|G|, |D|), le même gain sur les deux canaux
                sts = self._st(eid, (t, "link"), lambda: mk()[:1])
                refresh()
                reg(refresh)
                pp, sp1 = ptr(prm), ptr(sts[0])
                kb, gb = self._buf(1), self._buf(1)
                det, amx, mul, kind = getattr(F, t + "_det"), F.absmax2, F.mulg, (0 if t == "comp" else 1)

                def run_l():
                    amx(cur.p[0], cur.p[1], kb.p[0], B)
                    det(kb.p[0], gb.p[0], B, pp, sp1)
                    for c in range(nch):
                        mul(cur.p[c], gb.p[0], B)
                    if slot is not None and live():
                        s_ = sts[0]
                        v = s_[2] if t == "comp" else -s_[3]
                        i0, ic = (3, 9) if t == "comp" else (4, 11)
                        slot[i0] = max(slot[i0], v)
                        for c in range(nch):
                            slot[ic + c] = max(slot[ic + c], v)
                ops.append(Op(t, run_l, nch, key,
                              lambda: [_row(OP_ABSMAX2, (), (), (cur.p[0], cur.p[1], kb.p[0])),
                                       _row(OP_DYN_DET, (kind, nch, 0), (), (kb.p[0], pp, sp1, _addr(slot) if slot is not None else 0,
                                                                          wet_p(), gb.p[0])),
                                       _row(OP_MULG, (nch,), (), (cur.p[0], gb.p[0]))]))
                return self._bypass_ops(ops, key, eid, cur, wet, 0) if wet else ops
            sts = self._st(eid, (t, nch), mk)
            refresh()
            reg(refresh)
            pp, sp, fn = ptr(prm), [ptr(s) for s in sts], getattr(F, t)

            def run():
                for c in range(nch):
                    fn(cur.p[c], cur.p[c], B, pp, sp[c])
                if slot is not None and live():
                    for c, s_ in enumerate(sts):
                        if t == "comp":
                            slot[3] = max(slot[3], s_[2])
                            slot[9 + c] = max(slot[9 + c], s_[2])
                        else:
                            slot[4] = max(slot[4], -s_[3])
                            slot[11 + c] = max(slot[11 + c], -s_[3])
            code = OP_COMP if t == "comp" else OP_GATE
            ops.append(Op(t, run, nch, key,
                          lambda: [_row(code, (c,), (), (cur.p[c], pp, sp[c], _addr(slot) if slot is not None else 0,
                                                         wet_p())) for c in range(nch)]))
        elif t in ("limiter", "limiter_tp"):
            # limiter : crête d'échantillon, latence L ; limiter_tp : crête vraie (×4), latence L + retard du filtre
            # (la règle de modules.json, extra_samples, fait foi ; le noyau la confirme : dsp_limtp_latency)
            tp = t == "limiter_tp"
            L = int(round(p["lookahead_ms"] * fs / 1000.0))
            L_dry = cm.module_latency_samples(el, self.lib, fs) if tp else L
            prm = np.zeros(2, np.float64)
            sts = self._st(eid, (t, nch, L), lambda: [(dm.limtp_state if tp else dm.limiter_state)(L) for _ in range(nch)])

            def refresh():
                prm[:] = dm.limiter_params(db_lin(p["ceiling_db"]), p["release_ms"])
            refresh()
            reg(refresh)
            pp, sp, lm = ptr(prm), [ptr(s) for s in sts], (F.limtp if tp else F.limiter)

            def run():
                for c in range(nch):
                    lm(cur.p[c], cur.p[c], B, L, pp, sp[c])
                if slot is not None and live():
                    for c, s_ in enumerate(sts):
                        v = -20.0 * math.log10(max(s_[3], 1e-9))
                        slot[13] = max(slot[13], v)
                        slot[14 + c] = max(slot[14 + c], v)
            ops.append(Op(t, run, nch, key,
                          lambda: [_row(OP_LIMTP if tp else OP_LIMITER, (L, c), (), (cur.p[c], pp, sp[c],
                                                                _addr(slot) if slot is not None else 0, wet_p()))
                                   for c in range(nch)]))
        elif t == "plugin":
            return self._plugin_ops(el, key, cur, wet, reg)
        elif t == "delay":
            d = int(round(p["ms"] * fs / 1000.0))
            reg(lambda: None)
            if d > 0:
                dr = self._delay_run(eid, cur, cur, d)
                ops.append(Op("delay", dr, nch, key, dr.emit))
        else:
            raise PlanError([{"code": "unknown_module", "path": key, "message": t}])
        if wet is not None and ops:
            ops = self._bypass_ops(ops, key, eid, cur, wet, L_dry)
        return ops

    def _plugin_host(self, eid, p, nch):
        """L'hôte (co-processus) d'un insert plugin, REPRIS d'un plan à l'autre tant que plugin, largeur, bloc et
        fréquence sont les mêmes : modifier un réglage ou la structure autour ne le relance pas. L'état (`state`)
        n'est PAS dans la signature : il ne sert qu'au chargement — l'enregistrer dans le document après coup ne
        doit pas relancer le plugin qui l'a produit. Compté par plan (`plans`) : `retire` ferme celui qu'aucun plan
        vivant ne tient plus."""
        uri = p.get("uri") or ""
        if not uri:
            return None
        sig = ("plugin", uri, nch, self.B, self.fs)

        def make():
            if not self._spawn_hosts:
                return None
            try:
                state = base64.b64decode(p.get("state") or "", validate=True)
            except ValueError:
                state = b""
            h = plugin_host.PluginHost(uri, nch, self.B, int(self.fs), lv2_path=PLUGIN_LV2_PATH,
                                       budget_ns=plugin_host.block_budget_ns(self.B, self.fs)).bind(self.dsp.lib)
            h.plans = 0
            h.supervise(values=p.get("values") or {}, state=state)
            return h
        h = self._st("plugin:" + eid, sig, make)
        if h is not None:
            h.plans += 1
            self._hosts[eid] = h
        return h

    def _plugin_ops(self, el, key, cur, wet, reg):
        """Insert PLUGIN TIERS : le bloc part au co-processus et revient traité, ou passe SEC (hôte absent, en
        retard, occupé, sortie non finie — tools/plugin_shm.h). La latence déclarée du module (`latency_samples`,
        compensée par latency_plan comme celle des autres modules) est TENUE dans les deux cas : le sec traverse
        une ligne à retard de L alimentée en continu (celle du bypass) et remplace la sortie quand le plugin ne
        répond pas — un plugin qui décroche ne décale jamais le calage."""
        eid, p, nch, B = el["id"], el["params"], cur.nch, self.B
        L = int(p.get("latency_samples") or 0)
        host = self._plugin_host(eid, p, nch)
        self._plugin_meta[eid] = {"path": key, "uri": p.get("uri") or "", "latency_doc": L,
                                  "latency_max": int(self.lib["modules"]["plugin"]["params"]["latency_samples"]["max"])}

        def refresh():
            if host is not None:
                host.set_values(p.get("values") or {})
        reg(refresh)
        if host is None:                                  # pas de plugin choisi (ou plan de validation) : sec
            if L > 0:
                dr = self._delay_run(eid + "/pl", cur, cur, L)
                return [Op("delay", dr, nch, key, dr.emit)]
            return []
        dry_out = []
        seg, pst, dl, pr = host.base, host.pst.ctypes.data, _addr(self._plug_deadline), self.F.plugin_run

        def run():
            r = pr(seg, pst, cur.p[0], cur.p[min(1, nch - 1)], nch, B, dl)
            if r != 0 and L > 0:
                np.copyto(cur.arr, dry_out[0].arr)
        op = Op("plugin", run, 1, key,
                lambda: [_row(OP_PLUGIN, (nch,), (), (cur.p[0], seg, pst, dl, dry_out[0].p[0] if L > 0 else 0))])
        return self._bypass_ops([op], key, eid, cur, wet, L, dry_out=dry_out)

    def plugins(self):
        """{eid: état de l'insert plugin} — informatif (assaini par plugin_host), pour l'affichage. `latency_doc` =
        la latence que le plan COMPENSE ; `latency_mismatch` = le plugin en déclare (ou en mesure) une autre : le
        calage est faux tant qu'on ne l'a pas reportée dans le document (geste de l'exploitant : un saut de
        latence à l'antenne ne se décide pas tout seul)."""
        out = {}
        for eid, m in self._plugin_meta.items():
            h = self._hosts.get(eid)
            i = h.info() if h is not None else {"ready": False, "error": "no_plugin" if not m["uri"] else "no_host"}
            i.update(m)
            lat = i.get("latency_measured") if (i.get("latency_measured") or -1) >= 0 else i.get("latency_declared")
            i["latency_mismatch"] = bool(i.get("ready")) and lat is not None and lat >= 0 and lat != m["latency_doc"]
            # au-delà de ce que le document compense (latency_samples.max, la fenêtre de mesure de l'hôte aussi) :
            # « Compenser » échouerait à la validation — l'interface le dit au lieu de le proposer
            i["latency_too_long"] = bool(i.get("ready")) and lat is not None and lat > m["latency_max"]
            # l'impulsion de la qualification n'a rien rendu dans la fenêtre (porte, plugin muet, latence > max)
            # et le plugin ne déclare rien : le calage n'est PAS vérifié — dit, jamais tu
            i["latency_unverified"] = bool(i.get("ready")) and i.get("latency_measured") == -1 and not i.get("latency_declared")
            out[eid] = i
        return out

    def plugin_host(self, eid):
        return self._hosts.get(eid)

    def plugin_caps(self):
        """{eid: {uri, params: {symbol: {type, label, min, max, default, step}}}} — BORNES des réglages d'entrée de
        chaque insert, telles que le plugin les a décrites à son hôte (assainies par plugin_host). Publié dans
        /state.caps.plugin_ports : l'arbre des macros (param_tree_id, `map_caps`) en tire les feuilles
        `…params.values.<symbole>`. Hôte absent ou pas encore décrit : l'insert n'y figure pas (on ne devine rien).
        Un interrupteur (toggled) reste un NOMBRE 0/1 : la map `values` n'accepte que des nombres."""
        out = {}
        for eid, m in self._plugin_meta.items():
            h = self._hosts.get(eid)
            if h is None or not h.params:
                continue
            ps = {}
            for p in h.params:
                if p["output"]:
                    continue
                f = p["flags"]
                if f & plugin_host.PLUG_PF_TOGGLED:
                    ps[p["symbol"]] = {"type": "int", "label": p["name"], "min": 0, "max": 1,
                                       "default": 1 if p["default"] >= 0.5 else 0, "step": 1}
                elif f & plugin_host.PLUG_PF_INTEGER:          # une énumération NON entière (0, 0,333…) reste un réel
                    lo, hi = math.ceil(p["min"]), math.floor(p["max"])
                    if lo > hi:
                        continue
                    ps[p["symbol"]] = {"type": "int", "label": p["name"], "min": lo, "max": hi,
                                       "default": min(max(round(p["default"]), lo), hi), "step": 1}
                else:
                    span = p["max"] - p["min"]
                    ps[p["symbol"]] = {"type": "float", "label": p["name"], "min": p["min"], "max": p["max"],
                                       "default": p["default"], "step": float("%.3g" % (span / 1000.0)) if span > 0 else 0.01}
            out[eid] = {"uri": m["uri"], "params": ps}
        return out

    def _insert_ops(self, el, key, cur, path, lat):
        """Insert : ENVOI = copie du signal ici (signal « <sid>/<eid> », publié par le patch, au plus tôt) ;
        RETOUR lu sur sa prise au même index que les entrées, donc revenu avec L = bloc + marge + traitement
        externe ; le sec traverse une ligne à retard de L (alimentée en continu) et le fondu enchaîné
        retour ↔ sec suit `on` ET la présence du retour, décidée par bloc (OP_INS_GATE, en tête de table).
        Inactif ou retour absent : le sec passe, à la même latence — jamais de silence à l'antenne."""
        eid, p, nch, B = el["id"], el["params"], cur.nch, self.B
        sid = path.split(".")[1]
        snd = self._buf(nch)
        ops = [Op("copy", lambda: np.copyto(snd.arr, cur.arr), 1, key + ".send",
                  lambda: [_row(OP_COPY, (nch * B,), (), (cur.p[0], snd.p[0]))])]
        self._insert_sends.append(("%s/%s" % (sid, eid), snd))
        ret = el["return"]
        L = cm.module_latency_samples(el, self.lib, self.fs, B, cm.read_margin(self.doc, self.lib))
        miss = self._st("missing_ins:" + sid + "/" + eid, ("cnt",), lambda: np.zeros(1, np.int64))
        wet = self._st(eid + "/ins", ("gain",), lambda: Gain(0.0))
        read = self._input_op({"id": sid, "input": ret}, cur, miss, inp=ret, key=sid + "/" + eid, path=key + ".return")
        flow, need = ret.get("flow") or "", max(ret.get("channels") or [0]) + 1
        on_w = np.array([1.0 if p.get("on", True) else 0.0], np.float64)   # « on » lu par OP_INS_GATE (mot aligné)
        if flow:
            self.inputs_needed.add(flow)                 # la porte lit sa présence dans le même tableau que la lecture
        self._keep.append(on_w)
        self._pre["gate"].append(lambda: [_row(OP_INS_GATE, (self._flow_idx.get(flow, -1), need), (), (_addr(wet.a), _addr(on_w)))])
        self._insert_miss[sid + "/" + eid] = miss
        self._insert_wet[sid + "/" + eid] = wet
        self.ctl[key] = _Ctl(p, self.lib["elements"][cm.INSERT]["params"],
                             lambda: on_w.__setitem__(0, 1.0 if p.get("on", True) else 0.0),
                             latency_param="ext_latency_ms")
        return ops + self._bypass_ops([read], key, eid, cur, wet, L)

    def _bypass_ops(self, ops, key, eid, cur, wet, L, dry_out=None):
        """Enveloppe d'un module bypassable : [sec] + traitement + fondu enchaîné.
        L = 0 : le sec est une COPIE de l'entrée, prise seulement en transition ou bypassé (hors de là,
        deux tests de drapeau). L > 0 (limiteur) : le sec traverse une ligne à retard de L échantillons
        alimentée EN CONTINU, pour qu'au moment du bypass elle contienne déjà le passé du signal."""
        nch, B = cur.nch, self.B
        dry = self._buf(nch)
        if dry_out is not None:
            dry_out.append(dry)
        xf, pk = self.F.xfade, (lambda: _addr(wet.a))
        pre = []
        if L > 0:
            tmp = self._buf(nch)
            pre.append(Op("copy", lambda: np.copyto(tmp.arr, cur.arr), 1, key + ".bypass",
                          lambda: [_row(OP_COPY, (nch * B,), (), (cur.p[0], tmp.p[0]))]))
            dr = self._delay_run(eid + "/bp", tmp, dry, L)
            pre.append(Op("delay", dr, nch, key + ".bypass", dr.emit))
        else:
            def save():
                if wet.cur != 1.0 or wet.target != 1.0:
                    np.copyto(dry.arr, cur.arr)
            pre.append(Op("bp_save", save, 1, key + ".bypass",
                          lambda: [_row(OP_BP_SAVE, (nch * B,), (), (cur.p[0], dry.p[0], pk()))]))

        def mix():
            g0, g1 = wet.cur, wet.target
            if g0 != 1.0 or g1 != 1.0:
                for c in range(nch):
                    xf(cur.p[c], dry.p[c], B, g0, g1)
            wet.cur = g1
        post = Op("bp_mix", mix, nch, key + ".bypass",
                  lambda: [_row(OP_BP_MIX, (nch,), (), (cur.p[0], dry.p[0], pk()))])
        return pre + ops + [post]

    # ------------------------------------------------------------------ construction
    def _build(self):
        d, B, lib = self.doc, self.B, self.lib
        self._latency_tables()
        buses = {b["id"]: b for b in d["buses"]}
        acc = {b["id"]: self._buf64(b["width"]) for b in d["buses"]}          # sommes (float64)
        bus32 = {b["id"]: self._buf(b["width"], zero=True) for b in d["buses"] if b["kind"] != "mixminus"}
        contrib = {}
        for s in d["strips"]:
            mo = s.get("mixminus_out")
            if mo:
                contrib[(s["id"], mo["bus"])] = self._buf64(buses[mo["bus"]]["width"])
        self.slots = {}
        self._mod_slots = {}                     # id(slot parent) -> [(id du module, type, slot du module)]
        self._mirrors = []                       # (chemin du départ suivi, rafraîchissement du miroir) — N-1 qui suit
        self._vca_refresh = []                   # rafraîchissements des faders / mutes des membres de VCA
        self._key_sig, self._key_feed = {}, {}  # key « signal » : id du module -> tampon ; id de la source -> tampons
        for o in d["strips"] + d["buses"]:
            for e in o.get("chain") or []:
                k = e.get("key") if e.get("kind") == "module" and e.get("type") in cm.KEY_MODULES else None
                if isinstance(k, dict) and k.get("kind") == "signal" and k.get("src"):
                    kb = self._buf(1)            # persistant : garde le bloc d'avant si la source est calculée après
                    self._key_sig[e["id"]] = kb
                    self._key_feed.setdefault(k["src"], []).append(kb)
        self._acc = acc
        self._bus32 = bus32                      # tranches de retour : leur entrée lit la sortie (avant retard) d'un bus
        rets = {s["id"] for s in d["strips"] if cm.bus_inputs(s)}
        ret_ops = {}                             # tranche de retour -> ses opérations, posées APRÈS son bus (_lp["order"])
        self._listens = [b for b in d["buses"] if b["kind"] == cm.LISTEN]
        listen = self._listen = self._listens[0] if self._listens else None
        strip_ops, direct_ops = [], []
        self._automix_setup(d)
        self._build_talkback_input(strip_ops)

        normal_ops = strip_ops
        for s in d["strips"]:
            sid, w = s["id"], s["width"]
            strip_ops = normal_ops
            if sid in rets:                      # tranche de retour : ses opérations à part, placées après son bus
                strip_ops = ret_ops.setdefault(sid, [])
            slot = self.slots.setdefault(("strip", sid), np.zeros(SLOT_N))
            miss = self._st("missing:" + sid, ("cnt",), lambda: np.zeros(1, np.int64))
            sp = "strips.%s" % sid
            buf0 = self._buf(w)
            strip_ops.extend(self._dual_input_ops(s, buf0, miss))
            strip_ops.extend(self._input_mode_ops(s, buf0))                 # G↔D, G/D seule, mono, M/S
            strip_ops.extend(self._gen_overlay_ops(s, sp, buf0))       # surimpression : À L'ENTRÉE
            by_tap = {}
            for x in s["sends"]:
                by_tap.setdefault(x["after"], []).append(x)
            douts = {}
            for dr in s["direct_outs"]:
                douts.setdefault(dr["after"], []).append(dr)
            dcopy = {}
            pfl_after = cm.pfl_tap(s["chain"]) if listen else None
            mtaps = {}                               # point de prélèvement -> slot du VU-mètre (cf. cm.meter_taps)
            if self.metering:
                fixed, pre, post = cm.meter_taps(s, d)
                if fixed is not None:
                    mtaps[fixed] = ("strip", sid)
                else:                                # suit `strip_meter` : mesuré aux DEUX points, l'affichage
                    mtaps[post] = ("strip", sid)     # choisit (bascule à chaud, sans recompiler)
                    if pre != post:
                        mtaps[pre] = ("strip_pre", sid)
                        self._meter_pre.add(sid)

            def tap_cb(eid, cur, lat, ops, s=s, by_tap=by_tap, douts=douts, dcopy=dcopy, pfl_after=pfl_after,
                       mtaps=mtaps):
                mk = mtaps.get(eid)
                if mk is not None:
                    ops.append(self._meter_op(cur, self.slots.setdefault(mk, np.zeros(SLOT_N)), None, None))
                    self._slot_nch[mk] = cur.nch
                for x in by_tap.get(eid, []):
                    ops.append(self._send_op(s, x, cur, lat, acc, contrib, buses))
                if listen and eid == pfl_after:
                    ops += self._pfl_op(s, "strips.%s" % s["id"], cur, lat)
                for dr in douts.get(eid, []):        # chaque sortie directe : sa copie au point de prélèvement
                    cp = self._buf(cur.nch)
                    arr = cp.arr
                    src = cur
                    ops.append(Op("copy", lambda src=src, arr=arr: np.copyto(arr, src.arr), 1,
                                  "%s.direct_outs.%s" % (sp, dr["id"]),
                                  lambda src=src, cp=cp: [_row(OP_COPY, (src.nch * B,), (), (src.p[0], cp.p[0]))]))
                    dcopy[dr["id"]] = (cp, lat)
            # tranche de retour : sa chaîne part de la latence de son bus (latency_plan, strip_in) ; 0 sinon
            lat0 = self._lp["strip_in"][sid][self._lp["group_of"][sid]] if sid in rets else 0
            ops, cur, lat = self._chain(s["chain"], buf0, sp, slot, tap_cb, lat0)
            strip_ops += ops
            strip_ops += self._key_feed_ops(sid, cur)        # key / sidechain d'autres modules : fin de chaîne
            if listen and pfl_after != cm.afl_tap(s["chain"]):       # AFL : fin de chaîne (cf. _pfl_op)
                strip_ops += self._pfl_op(s, sp, cur, lat, afl=True)
            for dr in s["direct_outs"]:
                cp, tl = dcopy[dr["id"]]
                oid = "%s/%s" % (sid, dr["id"])
                dslot = self.slots.setdefault(("direct", oid), np.zeros(SLOT_N))
                ops, dcur, _ = self._chain(dr["chain"], cp, "%s.direct_outs.%s" % (sp, dr["id"]), dslot, None, tl)
                direct_ops.append((oid, ops, dcur))
        strip_ops = normal_ops
        self.ops += self._automix_ops() + strip_ops   # le partage est calculé AVANT les tranches (mesures du bloc d'avant)
        vref = list(self._vca_refresh)           # régler un VCA (niveau, mute) : tous les membres, dans le même bloc
        for v in d.get("vcas", []):
            self.ctl["vcas.%s" % v["id"]] = _Ctl(v, {"level_db": lib["fields"]["vca.level_db"], "mute": lib["fields"]["vca.mute"]},
                                                 lambda vref=vref: [r() for r in vref], strip_params=False)
        for path, mref in self._mirrors:         # régler le départ suivi règle aussi son miroir (même bloc)
            c = self.ctl.get(path)
            if c is not None:
                c.refresh = (lambda a, b: lambda: (a(), b()))(c.refresh, mref)
        ret_sends = {}                               # envois d'insert des tranches de retour : posés avec elles
        for oid, snd in self._insert_sends:          # envois d'insert : signaux du patch, au plus tôt
            if oid.split("/", 1)[0] in rets:
                ret_sends.setdefault(oid.split("/", 1)[0], []).append((oid, snd))
                continue
            self._finish_output(oid, snd)
        ret_direct = {}
        for oid, ops, dcur in direct_ops:
            if oid.split("/", 1)[0] in rets:
                ret_direct.setdefault(oid.split("/", 1)[0], []).append((oid, ops, dcur))
                continue
            self.ops += ops
            self._finish_output(oid, dcur)

        # Bus (hors écoute) et tranches de retour : ordre TOPOLOGIQUE (cm.compute_order, stable sur les étages fixes
        # groupes → masters, aux, N-1 → matrices ; sans tranche de retour, l'ordre d'avant). Une tranche de retour
        # vient après son bus source et avant les bus qu'elle alimente : même bloc, aucun bloc de latence ajouté.
        late = self._lp["late"]
        for unit, uid in self._lp["order"]:
            if unit == "strip":                  # tranche de retour : entrée (sortie du bus), chaîne, départs, sorties
                self.ops += ret_ops.get(uid, [])
                for oid, snd in ret_sends.get(uid, []):
                    self._finish_output(oid, snd)
                for oid, ops, dcur in ret_direct.get(uid, []):
                    self.ops += ops
                    self._finish_output(oid, dcur)
                continue
            bid = uid
            b = buses[bid]
            if b["kind"] == "group":             # groupes : chaîne puis routage ALIGNÉ vers les masters
                gid = bid
                self._bus_ops(b, acc[gid], bus32[gid])
                for mid in b.get("route_to", []):
                    dl = self._bus_route_dl(mid, gid)
                    self._route(gid + ">" + mid, bus32[gid], acc[mid], None, dl)
                if b.get("output"):
                    self._finish_output(gid, bus32[gid])
                continue
            if b["kind"] == "mixminus":
                for s in d["strips"]:
                    mo = s.get("mixminus_out")
                    if mo and mo["bus"] == bid:
                        self._nminus_ops(s, mo, acc[bid], contrib[(s["id"], bid)])
                continue
            if b["kind"] == "matrix":
                for x in b["sources"]:
                    if x["bus"] in buses:
                        tgt = lambda x=x: db_lin(x["level_db"]) if x.get("on", True) else 0.0     # coupée : rampe vers 0, niveau conservé
                        g = self._st("src:%s:%s" % (bid, x["bus"]), ("gain",), lambda tgt=tgt: Gain(tgt()))
                        refresh = lambda g=g, tgt=tgt: setattr(g, "target", tgt())
                        refresh()
                        self.ctl["buses.%s.sources.%s" % (bid, x["bus"])] = _Ctl(
                            x, {"level_db": lib["fields"]["matrix_source.level_db"], "on": lib["fields"]["matrix_source.on"]},
                            refresh, strip_params=False)
                        # source « en retard » (coupée, fermerait une boucle) : sans alignement, jamais rallumée
                        dl = 0 if ("src", bid, x["bus"]) in late else self._bus_route_dl(bid, x["bus"])
                        self._route("%s<%s" % (bid, x["bus"]), bus32[x["bus"]], acc[bid], g, dl)
            self._bus_ops(b, acc[bid], bus32[bid])
            if b.get("output"):
                self._finish_output(bid, bus32[bid])
        stages = cm.execution_order(d)
        solo_spec = {n["id"]: lib["fields"]["pfl"]
                     for n in d["strips"] + [b for b in d["buses"] if b["kind"] in cm.PFL_KINDS]}
        for bid in (stages[4] if len(stages) > 4 else []):       # écoute : lit tout ce qui précède
            b = buses[bid]
            fb = b.get("fallback")
            fbg = self._st("listen_fb:" + bid, ("gain",), lambda: Gain(1.0))

            def lrefresh(b=b, fbg=fbg):             # SA sélection, SON mode ; repli tant qu'AUCUN PFL n'y est actif
                for owner, tap, same, g in self._solo_gains.get(b["id"], []):
                    g.target = self._solo_target(b, owner, tap, same)
                fbg.target = 0.0 if any(b["solo"].values()) else 1.0
            lrefresh()
            self._listen_refresh[bid] = lrefresh
            self.ctl["buses.%s.solo" % bid] = _Ctl(b["solo"], solo_spec, lrefresh, strip_params=False)
            ext = next((x for x in b.get("externals") or [] if x["id"] == fb), None)
            if fb in buses:
                self._route("%s<%s" % (bid, fb), bus32[fb], acc[bid], fbg, self._bus_route_dl(bid, fb))
            elif ext is not None:                # source d'écoute externe : lue au plus tôt, sans alignement
                xb = self._buf(b["width"])
                xm = self._st("missing:" + ext["id"], ("cnt",), lambda: np.zeros(1, np.int64))
                self.ops.append(self._input_op({"id": ext["id"]}, xb, xm, inp=ext["input"], key=ext["id"],
                                               path="buses.%s.externals.%s" % (bid, ext["id"])))
                self._route("%s<%s" % (bid, ext["id"]), xb, acc[bid], fbg, 0)
            self._bus_ops(b, acc[bid], bus32[bid])
            if b.get("output"):
                self._finish_output(bid, bus32[bid])
            self.listen_outs[bid] = self.outputs.get(bid) if b.get("output") else bus32[bid]
        self.listen_out = self.listen_outs.get(listen["id"]) if listen is not None else None
        root, routes = {"strip_meter": lib["fields"]["strip_meter"]}, {}     # racine (chemins à un segment)
        if listen is not None:                   # alias : `listen_mode` = mode du PREMIER monitoring
            root["listen_mode"] = lib["fields"]["listen_mode"]
            routes["listen_mode"] = (listen, "mode")
        # strip_meter : rien à rafraîchir, meters() lit le document à chaque lecture
        self.ctl[""] = _Ctl(_Redirect(d, routes), root,
                            lambda: [fn() for fn in self._listen_refresh.values()], strip_params=False)
        self._afv_controls(d)
        self._publish_flows(d)
        for pool in (self._pool, self._pool64):
            pool.finish()
            for b in pool.bufs:
                b.bind(pool.mem[b.off:b.off + b.nch * B].reshape(b.nch, B))
        self._runs = [o.run for o in self.ops]

    def _publish_flows(self, d):
        """Flux PUBLIÉS (2026-10-15) : les sorties de 8 canaux remplies par le patch, et les bus exposés
        (bus sur les canaux 1..largeur). Simples copies de rangées depuis les signaux, déjà alignés ;
        tampons du pool, remis à zéro à chaque bloc : un canal non patché est du silence. Les signaux
        eux-mêmes (`self.outputs`) ne sont plus publiés."""
        self.flows_out = {}
        B, n8 = self.B, cm.OUT_CHANNELS

        def build(fid, pairs):
            buf = self._buf(n8, zero=True)

            def run():
                for ch, src, c in pairs:
                    np.copyto(buf.rows[ch], src.rows[c])
            self.ops.append(Op("flow_out", run, 0, fid,
                               lambda: [_row(OP_COPY, (B,), (), (src.p[c], buf.p[ch])) for ch, src, c in pairs]))
            self.flows_out[fid] = buf
        for b in d["buses"]:
            if b.get("expose") and b["id"] in self.outputs:
                src = self.outputs[b["id"]]
                build(b["id"], [(c, src, c) for c in range(min(src.nch, n8))])
        for o in d.get("outputs", []):
            build(o["id"], [(x["ch"], self.outputs[x["src"]], x["c"]) for x in o["patch"] if x["src"] in self.outputs])

    def published(self):
        """{id de flux publié: float32 (8, B)} du dernier bloc calculé (après `process`)."""
        with self.lock:
            return {fid: b.arr.copy() for fid, b in self.flows_out.items()}

    def _input_op(self, s, buf, miss, inp=None, key=None, path=None):
        """Lecture d'UNE entrée (A par défaut ; `inp`/`key`/`path` pour l'entrée B) dans `buf`."""
        B = self.B
        inp = s["input"] if inp is None else inp
        sid = s["id"] if key is None else key
        path = path or "strips.%s.input" % s["id"]
        if inp["kind"] == "generator":
            lvl = db_lin(inp["level_dbfs"])
            gen = self.F
            if inp["gen"] == "tone":
                ph = self._st("gen:" + sid, ("tone",), lambda: self.dsp_mod.sine_state())
                pph = int(ph.ctypes.data)

                def run():
                    gen.sine(buf.p[0], B, lvl, GEN_TONE_HZ, pph)
                    for c in range(1, buf.nch):
                        np.copyto(buf.rows[c], buf.rows[0])
                emit = lambda: [_row(OP_GEN_TONE, (buf.nch,), (lvl, GEN_TONE_HZ), (buf.p[0], pph))]
            else:
                st = self._st("gen:" + sid, ("pink",), lambda: self.dsp_mod.pink_state(zlib.crc32(sid.encode()) or 1))
                pst = int(st.ctypes.data)

                def run():
                    gen.pink(buf.p[0], B, lvl, pst)
                    for c in range(1, buf.nch):
                        np.copyto(buf.rows[c], buf.rows[0])
                emit = lambda: [_row(OP_GEN_PINK, (buf.nch,), (lvl,), (buf.p[0], pst))]

            def refresh_lvl():
                pass
            return Op("generator", run, 1, path, emit)
        if inp["kind"] == "bus":
            return self._bus_input_op(inp["bus"], buf, path)
        flow, chs = inp["flow"], list(inp["channels"])
        if not flow:                                  # entrée non câblée : silence, aucun compteur
            zeros = np.zeros(buf.nch * B, np.float32)
            self._keep.append(zeros)

            def run_unwired():
                buf.arr.fill(0.0)
            return Op("input", run_unwired, 0, path,
                      lambda: [_row(OP_COPY, (buf.nch * B,), (), (_addr(zeros), buf.p[0]))])
        self.inputs_needed.add(flow)
        self._note_flow_delay(flow, s.get("id"))
        need = (max(chs) + 1) if chs else 1
        plan = self
        chs_a = np.array(chs, np.int32)
        self._keep.append(chs_a)

        def run():
            arr = plan._inputs.get(flow)
            if arr is not None:
                arr = np.asarray(arr, np.float32)
                if arr.ndim == 2 and arr.shape[1] == B and arr.shape[0] >= need:
                    for i, c in enumerate(chs):
                        np.copyto(buf.rows[i], arr[c])
                    return
            buf.arr.fill(0.0)
            miss[0] += 1
        return Op("input", run, 0, path,
                  lambda: [_row(OP_INPUT, (plan._flow_idx[flow], need, len(chs)), (),
                                (buf.p[0], _addr(miss), _addr(chs_a)))])

    def _note_flow_delay(self, flow, sid):
        """Délai de lecture de `flow` : celui du groupe de calage de la tranche `sid` (0 hors tranche : insert, clé,
        voix). Lu par plusieurs groupes de délais différents : le plus grand (jamais une lecture à sec), écart noté."""
        if flow == WEB_FLOW or flow.startswith(VOICE_PREFIX):     # pas un flux MXL : rien n'est lu sur le bus
            return
        st = self._strips_by_id.get(sid)
        key = cm.align_key(st, self.doc) if st is not None else None
        d = cm.group_read_delay(self.doc, key) if key is not None else 0
        fol = key is not None and cm.group_follows(self.doc, key)       # insert, clé, voix : calés (hors tranche)
        self._flow_follow[flow] = fol and self._flow_follow.get(flow, True)
        prev = self.flow_delay.get(flow)
        if prev is not None and prev != d:
            self.flow_delay_conflicts.setdefault(flow, {prev}).add(d)
        self.flow_delay[flow] = max(d, prev or 0)

    @property
    def follow_flows(self):
        """Flux lus derrière leur tête d'écriture, délai automatique : ceux que SEULS des groupes « au fil de l'eau »
        lisent. Un flux lu aussi par un groupe calé reste calé — `follow_mixed` les nomme."""
        return {f for f, v in self._flow_follow.items() if v}

    @property
    def follow_mixed(self):
        """Flux lus à la fois par un groupe « au fil de l'eau » et par un groupe calé (le calage l'emporte)."""
        fol = {i.get("flow") for s in self.doc.get("strips") or [] for i in (s.get("input"), s.get("input_b"))
               if isinstance(i, dict) and i.get("flow") and cm.group_follows(self.doc, cm.align_key(s, self.doc))}
        return sorted(f for f in fol if f in self._flow_follow and not self._flow_follow[f])

    def _bus_input_op(self, bid, buf, path):
        """Entrée d'une TRANCHE DE RETOUR (2026-10-17) : la sortie du bus `bid` (après sa chaîne et sa surimpression,
        AVANT son retard de sortie), calculée plus tôt dans le MÊME bloc (cm.compute_order). Largeur : identique =
        copie ; bus mono → tranche stéréo = dupliqué ; bus stéréo → tranche mono = (G+D)·½, la loi d'un départ
        stéréo vers un bus mono (zéro puis OP_MIXF à gain fixe 1, comme l'ordre vers une sortie N-1). Aucune
        opération nouvelle pour l'exécuteur C : OP_COPY et OP_MIXF (ABI inchangée)."""
        src, B, nch = self._bus32[bid], self.B, buf.nch
        if src.nch == nch:
            return Op("input_bus", lambda: np.copyto(buf.arr, src.arr), 1, path,
                      lambda: [_row(OP_COPY, (nch * B,), (), (src.p[0], buf.p[0]))])
        if src.nch == 1:                                 # mono → stéréo : le même signal des deux côtés
            def dup():
                for c in range(nch):
                    np.copyto(buf.rows[c], src.rows[0])
            return Op("input_bus", dup, nch, path,
                      lambda: [_row(OP_COPY, (B,), (), (src.p[0], buf.p[c])) for c in range(nch)])
        one = Gain(1.0)                                  # stéréo → mono : (G+D)·½
        zeros = self._zeros_b()
        self._keep.append(one.a)
        mixer = self._mixer32(src.nch, nch)

        def down():
            buf.arr.fill(0.0)
            mixer(src, buf, 1.0, 1.0)
        return Op("input_bus", down, 1 + src.nch, path,
                  lambda: [_row(OP_COPY, (B,), (), (_addr(zeros), buf.p[0])),
                           _row(OP_MIXF, (src.nch, nch), (), (src.p[0], buf.p[0], 0, _addr(one.a)))])

    def _padded_input(self, s, buf, miss, k, inp=None, key=None, path=None):
        """Lecture d'une entrée de tranche, retardée de `input_pad` (latency_plan) quand la tranche est une tranche de
        retour dont l'AUTRE entrée arrive plus tard (deux bus de latences différentes, ou un bus et une prise) : les
        deux entrées de la bascule A/B sont à la même latence. Rien d'ajouté sinon."""
        pad = self._lp["input_pad"].get(s["id"], {}).get(k, 0)
        if pad <= 0:
            return [self._input_op(s, buf, miss, inp=inp, key=key, path=path)]
        tmp = self._buf(buf.nch)
        dr = self._delay_run((path or "strips.%s.%s" % (s["id"], k)) + "/inpad", tmp, buf, pad)
        return [self._input_op(s, tmp, miss, inp=inp, key=key, path=path),
                Op("input_pad", dr, buf.nch, path or "strips.%s.%s" % (s["id"], k), dr.emit)]

    AB_FADE_S = 0.020                           # fondu enchaîné de la bascule A ↔ B (décision 2026-10-15)

    def _ctl_add(self, key, node, specs, refresh):
        """Inscrit un réglage sous `key`, en FUSIONNANT avec celui qui y serait déjà (ex. `strips.<sid>`
        porte `pfl` ET `input_active`) : un seul _Ctl par clé, sinon le second masquerait le premier."""
        old = self.ctl.get(key)
        if old is None:
            self.ctl[key] = _Ctl(node, dict(specs), refresh, strip_params=False)
            return
        prev = old.refresh

        def both():
            prev()
            refresh()
        params = node if isinstance(node, _Redirect) or not isinstance(old.params, _Redirect) else old.params
        self.ctl[key] = _Ctl(params, dict(old.specs, **specs), both, strip_params=False)

    def _dual_input_ops(self, s, buf, miss):
        """Entrée A (principale) et B (secours), chacune avec SON gain, puis le mélange
        buf = w·A + (1−w)·B, w passant de 1 à 0 (ou l'inverse) en AB_FADE_S. L'entrée B est lue même
        inactive : la bascule est immédiate, sans réouverture de flux. Poids stable à 1 : aucun calcul."""
        sid, sp, nch = s["id"], "strips.%s" % s["id"], buf.nch
        ops = self._padded_input(s, buf, miss, "input")
        fld = self.lib["fields"]
        ia, ib = s["input"], s["input_b"]
        ga = self._st("in_gain:" + sid, ("gain",), lambda: Gain(db_lin(ia.get("gain_db", 0.0))))
        ga.target = db_lin(ia.get("gain_db", 0.0))
        ops.append(self._gain_op(ga, buf, sp + ".input.gain_db"))
        self._ctl_add(sp + ".input", ia, {"gain_db": fld["input.gain_db"]},
                      lambda: setattr(ga, "target", db_lin(ia.get("gain_db", 0.0))))
        bufb = self._buf(nch)
        missb = self._st("missing_b:" + sid, ("cnt",), lambda: np.zeros(1, np.int64))
        ops += self._padded_input(s, bufb, missb, "input_b", inp=ib, key=sid + "/b", path=sp + ".input_b")
        gb = self._st("in_gain_b:" + sid, ("gain",), lambda: Gain(db_lin(ib.get("gain_db", 0.0))))
        gb.target = db_lin(ib.get("gain_db", 0.0))
        ops.append(self._gain_op(gb, bufb, sp + ".input_b.gain_db"))
        self._ctl_add(sp + ".input_b", ib, {"gain_db": fld["input.gain_db"]},
                      lambda: setattr(gb, "target", db_lin(ib.get("gain_db", 0.0))))
        want = lambda: 1.0 if s.get("input_active", "a") == "a" else 0.0
        w = self._st("in_ab:" + sid, ("gain",), lambda: Gain(want()))
        if w.target not in (0.0, 1.0) or w.target != want():      # repris en plein fondu, ou état changé
            w.cur = w.target = want()
        self._ctl_add(sp, s, {"input_active": fld["input_active"]}, lambda: self._ab_fade(w, want()))
        xf, B = self.F.xfade, self.B

        def mix():
            g0, g1 = w.cur, w.target
            if g0 != 1.0 or g1 != 1.0:
                for c in range(nch):
                    xf(buf.p[c], bufb.p[c], B, g0, g1)
            w.cur = g1
        ops.append(Op("ab_mix", mix, nch, sp + ".input_active",
                      lambda: [_row(OP_BP_MIX, (nch,), (), (buf.p[0], bufb.p[0], _addr(w.a)))]))
        return ops

    def _keyed_dyn(self, t, el, p, key, cur, nch, slot, live, wet, wet_p, prm, mk, refresh, reg):
        """Compresseur / gate / ducker dont le détecteur écoute un KEY (autre tranche / bus, prise patchée) ou son propre signal
        FILTRÉ (coupe-bas `key_hpf`) : détecteurs séparés (OP_DYN_DET) puis gain appliqué (OP_MULG)."""
        eid, F, B, dm, fs = el["id"], self.F, self.B, self.dsp_mod, self.fs
        kind = DYN_KIND[t]
        refresh()
        ops, groups = [], []                      # [(lignes de commande, premier canal ciblé, nb canaux ciblés)]
        if key.get("kind") == "signal":
            kb_src = self._key_sig.get(eid)
            groups.append(([(kb_src, 0)] if kb_src is not None else [], 0, nch))
        elif key.get("kind") == "flow":
            kin = self._buf(max(1, len(key.get("channels") or [0])))
            miss = self._st("keymiss:" + eid, ("cnt",), lambda: np.zeros(1, np.int64))
            ops.append(self._input_op({"id": eid, "input": key}, kin, miss, inp=key, key=eid + "/key",
                                      path="key:" + eid))
            groups.append(([(kin, c) for c in range(kin.nch)], 0, nch))
        elif bool(p.get("link")) and nch == 2:
            groups.append(([(cur, 0), (cur, 1)], 0, 2))
        else:
            groups.extend(([(cur, c)], c, 1) for c in range(nch))
        # (tampon, canal) : les adresses ne sont connues qu'à la fin de la compilation (pool) — résolues à l'exécution
        ns = dm.SLOPE_MAX_SECTIONS
        hp_on = np.zeros(1, np.int32)
        coefs = []
        det, amx, mul, bq = getattr(F, t + "_det"), F.absmax2, F.mulg, F.biquad_chain
        for gi, (src_rows, c0, cn) in enumerate(groups):
            kb, gb = self._buf(1), self._buf(1)
            st = self._st(eid, (t, "det", gi, len(groups)), lambda: mk()[:1])[0]
            coef = np.zeros((ns, 5), np.float64)
            zs = self._st(eid + "/khp%d" % gi, ("biquad", 1, ns), lambda: [dm.biquad_state(ns)])[0]
            coefs.append(coef)
            pp, sp, cp, zp = int(prm.ctypes.data), int(st.ctypes.data), int(coef.ctypes.data), int(zs.ctypes.data)
            src = list(src_rows)

            def run(src=src, kb=kb, gb=gb, pp=pp, sp=sp, cp=cp, zp=zp, c0=c0, cn=cn, st=st):
                src_rows = [b_.p[c_] for b_, c_ in src]
                if len(src_rows) == 2:
                    amx(src_rows[0], src_rows[1], kb.p[0], B)
                elif len(src_rows) == 1:
                    ctypes.memmove(kb.p[0], src_rows[0], B * 4)
                else:
                    kb.arr.fill(0.0)
                if hp_on[0]:
                    bq(kb.p[0], kb.p[0], B, cp, zp, ns)
                det(kb.p[0], gb.p[0], B, pp, sp)
                mul(cur.p[c0], gb.p[0], B) if cn == 1 else [mul(cur.p[c0 + c], gb.p[0], B) for c in range(cn)]
                if slot is not None and live():
                    v = st[2] if t == "comp" else -st[3]
                    i0, ic = GR_IDX[t]
                    slot[i0] = max(slot[i0], v)
                    for c in range(c0, c0 + cn):
                        slot[ic + c] = max(slot[ic + c], v)

            def emit(src=src, kb=kb, gb=gb, pp=pp, sp=sp, cp=cp, zp=zp, c0=c0, cn=cn):
                src_rows = [b_.p[c_] for b_, c_ in src]
                r = []
                if len(src_rows) == 2:
                    r.append(_row(OP_ABSMAX2, (), (), (src_rows[0], src_rows[1], kb.p[0])))
                elif len(src_rows) == 1:
                    r.append(_row(OP_COPY, (B,), (), (src_rows[0], kb.p[0])))
                else:
                    r.append(_row(OP_COPY, (B,), (), (_addr(self._zeros_b()), kb.p[0])))
                r.append(_row(OP_EQ4, (), (), (kb.p[0], cp, zp, _addr(hp_on))))
                r.append(_row(OP_DYN_DET, (kind, cn, c0), (), (kb.p[0], pp, sp, _addr(slot) if slot is not None else 0, wet_p(), gb.p[0])))
                r.append(_row(OP_MULG, (cn,), (), (cur.p[c0], gb.p[0])))
                return r
            ops.append(Op(t, run, cn, "key:" + eid, emit))
        self._keep.append(hp_on)

        def refresh_all():
            refresh()
            f = float(p.get("key_hpf", 0.0) or 0.0)
            hp_on[0] = 1 if f > 0.0 else 0
            if f > 0.0:
                for coef in coefs:
                    coef[:] = dm.slope_filter("hpf", f, "12", fs)
        refresh_all()
        reg(refresh_all)
        return self._bypass_ops(ops, "key:" + eid, eid, cur, wet, 0) if wet is not None else ops

    def _zeros_b(self):
        z = getattr(self, "_zb", None)
        if z is None or z.size != self.B:
            z = self._zb = np.zeros(self.B, np.float32)
            self._keep.append(z)
        return z

    def _key_feed_ops(self, src_id, cur):
        """Copie (mono : canal ; stéréo : max(|G|, |D|)) de la fin de chaîne de `src_id` vers les tampons de key
        des modules qui l'écoutent."""
        out, B = [], self.B
        for kb in self._key_feed.get(src_id, []):
            if cur.nch == 2:
                amx = self.F.absmax2
                out.append(Op("key_feed", lambda kb=kb: amx(cur.p[0], cur.p[1], kb.p[0], B), 1, "key:" + src_id,
                              lambda kb=kb: [_row(OP_ABSMAX2, (), (), (cur.p[0], cur.p[1], kb.p[0]))]))
            else:
                out.append(Op("key_feed", lambda kb=kb: np.copyto(kb.arr[0], cur.arr[0]), 1, "key:" + src_id,
                              lambda kb=kb: [_row(OP_COPY, (B,), (), (cur.p[0], kb.p[0]))]))
        return out

    def _input_mode_ops(self, s, buf):
        """Mode d'entrée d'une tranche stéréo (structure ; cf. console_model.INPUT_MODES)."""
        mode = s.get("input_mode", "normal")
        if buf.nch != 2 or mode == "normal":
            return []
        B, path = self.B, "strips.%s.input_mode" % s["id"]
        L, R = buf.p[0], buf.p[1]
        if mode in ("left", "right"):
            src, dst = (0, 1) if mode == "left" else (1, 0)
            return [Op("copy", lambda: np.copyto(buf.arr[dst], buf.arr[src]), 1, path,
                       lambda: [_row(OP_COPY, (B,), (), (buf.p[src], buf.p[dst]))])]
        if mode == "swap":
            tmp = self._buf(1)
            return [Op("swap", lambda: (np.copyto(tmp.arr[0], buf.arr[0]), np.copyto(buf.arr[0], buf.arr[1]), np.copyto(buf.arr[1], tmp.arr[0])), 1, path,
                       lambda: [_row(OP_COPY, (B,), (), (L, tmp.p[0])), _row(OP_COPY, (B,), (), (R, L)), _row(OP_COPY, (B,), (), (tmp.p[0], R))])]
        if mode == "mono":
            one = self._st("in_mono:" + s["id"], ("gain",), lambda: Gain(1.0))
            one.cur = one.target = 1.0
            mx = self.F.mono_xfade
            return [Op("mono", lambda: mx(L, R, B, 1.0, 1.0, MONO_K), 1, path,
                       lambda: [_row(OP_MONO, (), (MONO_K,), (L, _addr(one.a)))])]
        ms = self.F.ms_decode
        return [Op("ms", lambda: ms(L, R, B, MONO_K), 1, path, lambda: [_row(OP_MS, (), (MONO_K,), (L,))])]

    def _gen_overlay_ops(self, node, path, buf):
        """Surimpression du générateur (`node.gen`) sur `buf` : buf = w·buf + (1 − w)·générateur, w de 1 (coupé)
        à 0 (en service) en AB_FADE_S. Sinus ET rose sont posés, chacun ne calcule que s'il est le signal
        choisi ; coupé (w stable à 1), RIEN n'est calculé — ni génération ni mélange. Niveau et signal à chaud
        (lus à chaque bloc par le noyau, ABI 5). Réglages `<path>.gen.on | sig | level_dbfs`."""
        g, nid, nch, B, F = node["gen"], node["id"], buf.nch, self.B, self.F
        want = lambda: 0.0 if g["on"] else 1.0
        w = self._st("gen_w:" + nid, ("gain",), lambda: Gain(want()))
        if w.target not in (0.0, 1.0) or w.target != want():      # repris en plein fondu, ou état changé
            w.cur = w.target = want()
        amp = self._st("gen_lvl:" + nid, ("lvl",), lambda: np.zeros(1, np.float64))
        sel = self._st("gen_sel:" + nid, ("sel",), lambda: np.zeros(1, np.float64))
        last = {"on": g["on"]}
        self._fade_slot(w)

        def refresh():
            amp[0] = db_lin(g["level_dbfs"])
            sel[0] = GEN_SEL.get(g["sig"], 0.0)
            if g["on"] != last["on"]:
                last["on"] = g["on"]
                self._block_fade(w, want())
        refresh()
        self.ctl[path + ".gen"] = _Ctl(g, {k: self.lib["fields"]["gen." + k] for k in cm.GEN_FIELDS}, refresh,
                                       strip_params=False)
        gbuf = self._buf(nch)
        ph = self._st("gen_tone:" + nid, ("tone",), lambda: self.dsp_mod.sine_state())
        pk = self._st("gen_pink:" + nid, ("pink",), lambda: self.dsp_mod.pink_state(zlib.crc32((nid + "/gen").encode()) or 1))
        pph, ppk = int(ph.ctypes.data), int(pk.ctypes.data)
        off = lambda: w.cur == 1.0 and w.target == 1.0
        # voix : flux fictif fourni par le runtime (clip synthétisé, en boucle, au niveau du générateur) ;
        # lu AVANT le sinus et le rose, qui ne s'écrivent que s'ils sont le signal choisi — absent : silence.
        vflow = VOICE_PREFIX + nid
        self.voice_feeds[vflow] = g
        vmiss = self._st("voice_miss:" + nid, ("cnt",), lambda: np.zeros(1, np.int64))
        vop = self._input_op({"id": nid}, gbuf, vmiss, inp={"kind": "flow", "flow": vflow, "channels": [0] * nch},
                             key=nid + "/voice", path=path + ".gen.voice")

        def tone():
            if off() or sel[0] != 0.0:
                return
            F.sine(gbuf.p[0], B, float(amp[0]), GEN_TONE_HZ, pph)
            for c in range(1, nch):
                np.copyto(gbuf.rows[c], gbuf.rows[0])

        def pink():
            if off() or sel[0] != 1.0:
                return
            F.pink(gbuf.p[0], B, float(amp[0]), ppk)
            for c in range(1, nch):
                np.copyto(gbuf.rows[c], gbuf.rows[0])
        xf = F.xfade

        def mix():
            g0, g1 = w.cur, w.target
            if g0 != 1.0 or g1 != 1.0:
                for c in range(nch):
                    xf(buf.p[c], gbuf.p[c], B, g0, g1)
            w.cur = g1
        gate = lambda: (_addr(w.a), _addr(amp), _addr(sel))
        return [vop, Op("gen_tone", tone, 1, path + ".gen",
                   lambda: [_row(OP_GEN_TONE, (nch, 0), (0.0, GEN_TONE_HZ), (gbuf.p[0], pph) + gate())]),
                Op("gen_pink", pink, 1, path + ".gen",
                   lambda: [_row(OP_GEN_PINK, (nch, 1), (0.0,), (gbuf.p[0], ppk) + gate())]),
                Op("gen_mix", mix, nch, path + ".gen.on",
                   lambda: [_row(OP_BP_MIX, (nch,), (), (buf.p[0], gbuf.p[0], _addr(w.a)))])]

    def _fade_slot(self, w):
        """Commande double[5] {séquence, génération, final, pas, fait} du fondu du poids `w` + son OP_FADE."""
        c = self._fade_slots[id(w)] = np.zeros(5, np.float64)
        self._keep.append(c)
        self._pre["fade"].append(lambda: [_row(OP_FADE, (), (), (_addr(w.a), _addr(c)))])
        return c

    def _block_fade(self, w, final):
        """Amène le poids `w` à `final` en AB_FADE_S, un pas PAR BLOC (OP_FADE, en tête de table, avant chaque
        bloc : le noyau fait la rampe intra-bloc cur → cible). Compté en blocs et non en temps : Python et C, ou deux
        exécutions, entendent le même fondu au même bloc. Une nouvelle commande remplace la précédente."""
        steps = max(1, int(round(self.AB_FADE_S * self.fs / self.B)))
        c = self._fade_slots[id(w)]                  # alloué à la compilation (_fade_slot) : aucune allocation ici
        c[0] += 1.0                                  # verrou de séquence : cf. audio_plan.c, cmd_read
        c[2], c[3] = final, 1.0 / steps
        c[1] += 1.0                                  # nouvelle génération : le C la prend au bloc suivant, l'accuse dans c[4]
        c[0] += 1.0

    def _ab_fade(self, w, final):
        """Amène le poids A/B à `final` en AB_FADE_S : la cible avance d'un pas par bloc (le noyau fait la
        rampe intra-bloc, cur → cible). Fil court, hors du fil audio ; une nouvelle bascule l'interrompt."""
        steps = max(1, int(round(self.AB_FADE_S * self.fs / self.B)))
        start = w.target
        token = object()
        w_token = self._ab_tokens
        w_token[id(w)] = token
        period = self.B / float(self.fs)

        def run():
            for k in range(1, steps + 1):
                if w_token.get(id(w)) is not token:
                    return
                w.target = start + (final - start) * k / steps
                if k < steps:
                    time.sleep(period)
        if steps == 1:
            w.target = final
            return
        threading.Thread(target=run, daemon=True, name="ab-fade").start()

    def _send_op(self, s, x, cur, lat, acc, contrib, buses):
        bus = buses[x["bus"]]
        src = next((y for y in s["sends"] if y["id"] == x.get("mirror")), None) if x.get("mirror") else None
        if src is not None:                       # miroir d'un N-1 qui suit un bus : le gain du départ SUIVI
            tgt = lambda: db_lin(src["level_db"]) if src.get("on", True) else 0.0
        else:
            tgt = lambda: db_lin(x["level_db"]) if x.get("on", True) else 0.0     # off : rampe vers 0, niveau conservé
        g = self._st(x["id"], ("gain",), lambda: Gain(tgt()))
        refresh = lambda: setattr(g, "target", tgt())
        refresh()
        if src is not None:
            self._mirrors.append(("strips.%s.sends.%s" % (s["id"], src["id"]), refresh))
        spec = {"on": self.lib["fields"]["send.on"]}        # affectation (groupe, master) : on seulement
        if src is not None:
            spec = {}                                       # miroir : rien à régler, il suit
        elif bus["kind"] not in cm.ASSIGN_KINDS:
            spec["level_db"] = self.lib["fields"]["send.level_db"]
        self.ctl["strips.%s.sends.%s" % (s["id"], x["id"])] = _Ctl(x, spec, refresh, strip_params=False)
        return self._feed("send", "strips.%s.sends.%s" % (s["id"], x["id"]), x["id"] + "/align", g, cur, lat,
                          bus, acc, contrib.get((s["id"], bus["id"])), self._lp["group_of"][s["id"]],
                          late=("send", s["id"], x["id"]) in self._lp["late"])

    def _feed(self, kind, path, align_key, g, cur, lat, bus, acc, cb=None, grp=None, late=False):
        """Départ de `cur` (latence `lat`, groupe de calage `grp`) vers `bus` : retard d'alignement, puis
        dst += g·src (float64).
        `cb` : accumulateur de contribution N-1 (somme du bus ET contribution propre).
        `late` : départ coupé d'une tranche de retour qui fermerait une boucle (cm.compute_order) — calculé après
        son bus, sans alignement ; nul tant qu'il est coupé, et le rallumer est refusé (Console._loop_guard)."""
        bid = bus["id"]
        if late or bid in self._direct:           # bus direct : la source entre avec la latence de son chemin
            dl = 0
        else:
            dl = self._in_lat(bid, grp) - lat
        src = cur
        pre = None
        if dl > 0:
            tmp = self._buf(cur.nch)
            pre = self._delay_run(align_key, cur, tmp, dl)
            src = tmp
        dst_main = acc[bid]
        mixer = self._mixer(src.nch, bus["width"])
        accadd, bw = self.F.acc_add, bus["width"]

        def emit():
            rows = pre.emit() if pre else []
            return rows + [_row(OP_MIX, (src.nch, bus["width"], int(cb is not None)), (),
                                (src.p[0], dst_main.p[0], cb.p[0] if cb is not None else 0, _addr(g.a)))]

        def run():
            if pre:
                pre()
            g0, g1 = g.cur, g.target
            if g0 != 0.0 or g1 != 0.0:
                if cb is None:
                    mixer(src, dst_main, g0, g1)
                else:
                    mixer(src, cb, g0, g1)
                    for c in range(bw):
                        accadd(cb.p[c], dst_main.p[c], self.B)
            g.cur = g1
        return Op(kind, run, 2 * src.nch + (bus["width"] if cb else 0), path, emit)

    def _route(self, key, src, dst, g, dl):
        """dst += g·src (g None = 1), source retardée de `dl` pour l'alignement dans le bus."""
        mixer = self._mixer(src.nch, dst.nch)
        s2, pre = src, None
        if dl > 0:
            s2 = self._buf(src.nch)
            pre = self._delay_run(key + "/align", src, s2, dl)

        def emit():
            rows = pre.emit() if pre else []
            return rows + [_row(OP_MIX, (s2.nch, dst.nch, 0), (),
                                (s2.p[0], dst.p[0], 0, _addr(g.a) if g is not None else 0))]

        def run():
            if pre:
                pre()
            if g is None:
                mixer(s2, dst, 1.0, 1.0)
            else:
                g0, g1 = g.cur, g.target
                if g0 != 0.0 or g1 != 0.0:
                    mixer(s2, dst, g0, g1)
                g.cur = g1
        self.ops.append(Op("route", run, 2 * src.nch, key, emit))

    def _bus_ops(self, b, acc64, buf):
        """Convertit la somme float64 du bus (UN arrondi) vers `buf` float32, puis joue la chaîne."""
        bid = b["id"]
        slot = self.slots.setdefault(("bus", bid), np.zeros(SLOT_N))
        self._slot_nch[("bus", bid)] = buf.nch
        n, cv = acc64.nch * self.B, self.F.f64_to_f32
        self.ops.append(Op("conv", lambda: cv(acc64.p[0], buf.p[0], n), 1, "buses.%s" % bid,
                           lambda: [_row(OP_CONV, (n,), (), (acc64.p[0], buf.p[0]))]))
        tap_cb, lat0 = None, 0
        if self._listen is not None and b["kind"] in cm.PFL_KINDS:       # PFL du bus : avant son fader
            pfl_after = cm.pfl_tap(b["chain"])
            lat0 = self._in_lat(bid, self._grp(bid))

            def pfl_tap_cb(eid, cur, lat, ops, b=b, pfl_after=pfl_after):
                if eid == pfl_after:
                    ops += self._pfl_op(b, "buses.%s" % b["id"], cur, lat)
            tap_cb = pfl_tap_cb
        ops, cur, lat = self._chain(b["chain"], buf, "buses.%s" % bid, slot, tap_cb, lat0)
        self.ops += ops
        self.ops += self._key_feed_ops(bid, cur)
        if tap_cb is not None and cm.pfl_tap(b["chain"]) != cm.afl_tap(b["chain"]):
            self.ops += self._pfl_op(b, "buses.%s" % bid, cur, lat, afl=True)
        if b["kind"] in cm.GEN_KINDS:            # surimpression : EN SORTIE, après la chaîne (niveau fixe)
            self.ops += self._gen_overlay_ops(b, "buses.%s" % bid, buf)
        if b["kind"] == cm.LISTEN:
            self.ops += self._monitor_ops(b, cur)
        if self.metering:
            extra = None
            if b["width"] == 2:
                extra = self._st("corr:" + bid, ("corr",), lambda: self.dsp_mod.corr_state())
            r128 = None
            if b["kind"] == "master":
                r128 = self._r128(bid, buf.nch)
            en = np.zeros(buf.nch, np.float64) if r128 else None     # énergies K du bloc, écrites par OP_METER
            self.ops.append(self._meter_op(buf, slot, extra, r128, en))
            if r128:
                self.ops.append(self._r128_op(r128[0], en))

    def _r128(self, bid, nch):
        dm = self.dsp_mod
        if 4800 % self.B:
            return None
        return self._st("r128:" + bid, ("r128", nch, self.B),
                        lambda: (self.dsp.r128(self.B), [dm.kweight_state() for _ in range(nch)]))

    def _meter_op(self, buf, slot, corr, r128, en=None):
        F, B = self.F, self.B
        if buf.nch > 2:
            raise PlanError([{"code": "bad_width", "path": "", "message": "mesure : 2 canaux au plus"}])
        pk, ss, ca, ke = F.peak, F.sumsq, F.corr_accum, F.kweight_energy
        if r128:
            r, kst = r128
            kp = [int(k.ctypes.data) for k in kst]
        cp = int(corr.ctypes.data) if corr is not None else None
        if r128:
            kpa = np.array(kp, np.uint64)
            self._keep += [en, kpa]

        def run():
            m = slot[0]
            t = 0.0
            for c, p in enumerate(buf.p):
                v = pk(p, B)
                q = ss(p, B)
                if v > m:
                    m = v
                t += q
                if v > slot[5 + c]:
                    slot[5 + c] = v
                slot[7 + c] += q
            slot[0] = m
            slot[1] += t
            slot[2] += B * buf.nch
            if cp is not None:
                ca(buf.p[0], buf.p[1], B, cp)
            if r128:
                for c in range(buf.nch):
                    en[c] = ke(buf.p[c], B, kp[c])
        return Op("meter", run, 2 * buf.nch + (1 if cp else 0) + (buf.nch if r128 else 0), "",
                  lambda: [_row(OP_METER, (buf.nch,), (),
                                (buf.p[0], _addr(slot), cp or 0, _addr(kpa) if r128 else 0, _addr(en) if r128 else 0))])

    def _r128_op(self, r, en):
        """Accumulation de la sonie R128 : UNE opération du plan (ABI 10), après la mesure qui écrit `en`.
        L'exécuteur C la fait lui-même, sans repasser par Python. L'exécuteur Python (référence des tests)
        appelle la MÊME fonction C et non une copie en Python : deux codes à tenir identiques pour toujours
        ne prouveraient qu'un accord entre eux ; la référence absolue est la norme (tests/verif_console_plan_c.py).
        L'état (`r.mem`) est possédé par Python, alloué une fois ; le fil audio ne fait que l'écrire."""
        add, mem, enp, nch = r._add, r.addr, _addr(en), len(en)
        return Op("r128", lambda: add(mem, enp, nch), 1, "",
                  lambda: [_row(OP_R128, (nch,), (), (mem, enp))])

    def _nminus_ops(self, s, mo, total, cb):
        """Sortie N-1 : somme propre − contribution propre, puis la chaîne de la sortie."""
        B = self.B
        out = self._buf(total.nch)
        sub = self.F.sub_gain64               # somme et contribution float64, un seul arrondi

        def run():
            for c in range(total.nch):
                sub(total.p[c], cb.p[c], out.p[c], B, 1.0, 1.0)
        self.ops.append(Op("nminus", run, total.nch, "strips.%s.mixminus_out" % s["id"],
                           lambda: [_row(OP_NMINUS, (total.nch,), (), (total.p[0], cb.p[0], out.p[0]))]))
        path = "strips.%s.mixminus_out" % s["id"]
        slot = self.slots.setdefault(("mm", s["id"]), np.zeros(SLOT_N))
        ops, cur, _ = self._chain(mo["chain"], out, path, slot)
        self.ops += ops
        self._finish_output(s["id"] + "/mixminus_out", cur, self._talk_ctl(s, mo))

    # ------------------------------------------------------------------ écoute (PFL) et ordre
    def _solo_target(self, lb, owner, tap, same):
        """Gain cible (0/1) du départ d'écoute de `owner` dans le monitoring `lb` : sélectionné dans SON `solo`
        ET prise choisie par SON `mode`. Prises confondues (`same`) : un seul départ, indifférent au mode."""
        if not lb["solo"].get(owner):
            return 0.0
        mode = lb["mode"]
        if mode == "auto":                       # selon le type (2026-10-17) : tranche → PFL, bus → AFL (console de diffusion)
            mode = "pfl" if owner in self._strip_ids else "afl"
        return 1.0 if same or mode == tap else 0.0

    def _pfl_op(self, node, path, cur, lat, afl=False):
        """Départs d'écoute permanents de `node` (tranche ou bus) : prise PFL (avant le premier mute/fader) ou,
        avec afl=True, prise AFL (fin de chaîne = ce qui va au mix), pris en `cur` (latence `lat`). Retardée
        UNE fois (tous les bus d'écoute ont la même latence d'entrée, cf. latency_plan), puis mélangée dans
        CHAQUE monitoring avec SON gain 0/1 en rampe (sa sélection, son mode) : un départ à zéro ne coûte
        rien. Les deux prises existent TOUJOURS : changer de mode ne fait que permuter des gains.
        Retourne la liste des opérations. Alias : `<path>.pfl` pilote le PREMIER monitoring."""
        owner = node["id"]
        chain = node.get("chain") or []
        same = cm.pfl_tap(chain) == cm.afl_tap(chain)
        tap = "afl" if afl else "pfl"
        first = self._listens[0]
        grp = self._lp["group_of"][owner] if path.startswith("strips.") else self._grp(owner)
        dl = self._in_lat(first["id"], grp) - lat
        ops, src = [], cur
        if all(lb["id"] in self._direct for lb in self._listens):
            dl = 0                                 # écoutes toutes directes : aucune prise retardée
        if dl > 0:
            src = self._buf(cur.nch)
            pre = self._delay_run(owner + "/" + tap + "/align", cur, src, dl)
            ops.append(Op("pfl_align", pre, cur.nch, path + "." + tap, pre.emit))
        for lb in self._listens:
            lid = lb["id"]
            key = owner + "/" + tap + ("" if lb is first else "@" + lid)     # le premier garde sa clé d'avant
            g = self._st(key, ("gain",), lambda lb=lb: Gain(self._solo_target(lb, owner, tap, same)))
            g.target = self._solo_target(lb, owner, tap, same)
            self._solo_gains.setdefault(lid, []).append((owner, tap, same, g))
            ops.append(self._mix_op("pfl", "%s.%s@%s" % (path, tap, lid), cur if lid in self._direct else src, lb, g))
        if not afl:
            fid = first["id"]
            self._ctl_add(path, _Redirect(node, {"pfl": (first["solo"], owner)}), {"pfl": self.lib["fields"]["pfl"]},
                          lambda: self._listen_refresh[fid]())
        return ops

    def _mix_op(self, kind, path, src, bus, g):
        """acc[bus] += g·src (float64), gain en rampe ; rien quand le gain est nul de bout en bout."""
        dst = self._acc[bus["id"]]
        mixer = self._mixer(src.nch, bus["width"])

        def run():
            g0, g1 = g.cur, g.target
            if g0 != 0.0 or g1 != 0.0:
                mixer(src, dst, g0, g1)
            g.cur = g1
        return Op(kind, run, 2 * src.nch, path,
                  lambda: [_row(OP_MIX, (src.nch, bus["width"], 0), (), (src.p[0], dst.p[0], 0, _addr(g.a)))])

    def _monitor_ops(self, b, buf):
        """Contrôles de moniteur du bus d'écoute, EN SORTIE de sa chaîne (donc avant la mesure et la sortie) :
        mono (fondu enchaîné vers (L+R)·MONO_K, stéréo seulement) puis UN gain en rampe
        = cut ? 0 : level × (dim ? dim_db : 1). Défauts (0 dB, rien d'actif) : aucune opération coûteuse."""
        bid, path, f = b["id"], "buses.%s" % b["id"], self.lib["fields"]
        gt = lambda: 0.0 if b["cut"] else db_lin(b["level_db"]) * (db_lin(b["dim_db"]) if b["dim"] else 1.0)
        mt = lambda: 1.0 if (b["mono"] and buf.nch == 2) else 0.0
        gg = self._st("listen_gain:" + bid, ("gain",), lambda: Gain(gt()))
        mg = self._st("listen_mono:" + bid, ("gain",), lambda: Gain(mt()))

        def refresh():
            gg.target, mg.target = gt(), mt()
        refresh()
        specs = dict({k: f["listen." + k] for k in cm.LISTEN_FIELDS}, mode=f["listen_mode"])
        self.ctl[path] = _Ctl(b, specs, lambda: (refresh(), self._listen_refresh[bid]()), strip_params=False)
        ops = []
        if buf.nch == 2:
            mono, B = self.F.mono_xfade, self.B

            def run():
                m0, m1 = mg.cur, mg.target
                mono(buf.p[0], buf.p[1], B, m0, m1, MONO_K)
                mg.cur = m1
            ops.append(Op("monitor_mono", run, 1, path + ".mono",
                          lambda: [_row(OP_MONO, (), (MONO_K,), (buf.p[0], _addr(mg.a)))]))
        ops.append(self._gain_op(gg, buf, path + ".level"))
        return ops

    def _build_talkback_input(self, strip_ops):
        """Entrée de l'ordre : lue comme une entrée de tranche (inputs_needed), à l'index commun.
        Rien n'est construit sans source câblée ni sortie N-1 : l'ordre est alors un silence, sans coût."""
        d = self.doc
        tb = d.get("talkback") if isinstance(d.get("talkback"), dict) else None
        self._tbbuf = None
        if tb is None:
            return
        f = self.lib["fields"]
        self.ctl["talkback"] = _Ctl(tb, {"level_db": f["talkback.level_db"], "dim_db": f["talkback.dim_db"]},
                                    lambda: [fn() for fn in self._tb_refresh], strip_params=False)
        web = tb["input"].get("kind") == "web"
        self.talk_web = web
        if (not web and not tb["input"].get("flow")) or not any(s.get("mixminus_out") for s in d["strips"]):
            return
        self._tbbuf = self._buf(len(tb["input"]["channels"]))
        miss = self._st("missing:talkback", ("cnt",), lambda: np.zeros(1, np.int64))
        inp = ({"kind": "flow", "flow": WEB_FLOW, "channels": [0]} if web else tb["input"])
        strip_ops.append(self._input_op({"id": "talkback", "input": inp}, self._tbbuf, miss))
        slot = self.slots.setdefault(("talkback", "tb"), np.zeros(SLOT_N))
        self._slot_nch[("talkback", "tb")] = self._tbbuf.nch
        if self.metering:
            strip_ops.append(self._meter_op(self._tbbuf, slot, None, None))

    def _talk_ctl(self, s, mo):
        """Commande `talk` de la sortie N-1 de `s` ; retourne (gain d'atténuation, gain d'ordre) ou None
        si aucune source n'est câblée (la commande est alors acceptée et mémorisée, sans effet audio)."""
        path = "strips.%s.mixminus_out" % s["id"]
        spec = {"talk": self.lib["fields"]["mixminus_out.talk"]}
        if self._tbbuf is None:
            self.ctl[path] = _Ctl(mo, spec, lambda: None, strip_params=False)
            return None
        tb = self.doc["talkback"]
        tg = self._st(s["id"] + "/talk", ("gain",), lambda: Gain(0.0))
        dg = self._st(s["id"] + "/dim", ("gain",), lambda: Gain(1.0))

        def refresh():
            on = bool(mo["talk"])
            tg.target = db_lin(tb["level_db"]) if on else 0.0
            dg.target = db_lin(tb["dim_db"]) if on else 1.0
        refresh()
        self._tb_refresh.append(refresh)
        self.ctl[path] = _Ctl(mo, spec, refresh, strip_params=False)
        return dg, tg

    def _mixf_op(self, src, dst, g, path):
        """dst(float32) += g·src(float32), conversion de largeur, gain en rampe (ordre -> sortie N-1)."""
        mixer = self._mixer32(src.nch, dst.nch)

        def run():
            g0, g1 = g.cur, g.target
            if g0 != 0.0 or g1 != 0.0:
                mixer(src, dst, g0, g1)
            g.cur = g1
        return Op("talk", run, 2 * src.nch, path,
                  lambda: [_row(OP_MIXF, (src.nch, dst.nch), (), (src.p[0], dst.p[0], 0, _addr(g.a)))])

    def _finish_output(self, oid, buf, talk=None):
        mode, path = self._out_path[oid]
        extra = path                           # retard de sortie (latency_plan : pad, 0 en minimal)
        if extra > 0:
            dst = self._buf(buf.nch)
            dr = self._delay_run(oid + "/outdelay", buf, dst, extra)
            self.ops.append(Op("outdelay", dr, buf.nch, oid, dr.emit))
            buf = dst
        if talk is not None:               # APRÈS soustraction, chaîne et alignement : jamais retardé ni traité
            dg, tg = talk
            self.ops.append(self._gain_op(dg, buf, oid + ".dim"))
            self.ops.append(self._mixf_op(self._tbbuf, buf, tg, oid + ".talk"))
        self.outputs[oid] = buf
        slot = self.over[oid] = np.zeros(4)      # {compte, verrou, crête linéaire, max par appel}
        sp, ov, B = _addr(slot), self.F.over, self.B

        def run():
            for p in buf.p:
                ov(p, B, sp)
        self.ops.append(Op("over", run, buf.nch, oid,
                           lambda: [_row(OP_OVER, (), (), (buf.p[c], sp)) for c in range(buf.nch)]))

    # ------------------------------------------------------------------ table C
    def _check_c_abi(self):
        """Résout dsp_plan_run ; LÈVE si le .so ne convient pas : pas de repli."""
        lib = getattr(self.dsp, "lib", None)
        try:
            lib.dsp_plan_abi_version.restype = _I
            lib.dsp_plan_op_size.restype = _I
            run_fn = lib.dsp_plan_run
        except (AttributeError, TypeError):
            raise RuntimeError("noyau sans exécuteur de plan (dsp_plan_run) : rebuild de tools/build_dsp.sh")
        if lib.dsp_plan_abi_version() != PLAN_ABI or lib.dsp_plan_op_size() != OP_DTYPE.itemsize:
            raise RuntimeError("ABI de l'exécuteur de plan inattendue : v%d, %d octets (attendu v%d, %d)"
                               % (lib.dsp_plan_abi_version(), lib.dsp_plan_op_size(), PLAN_ABI, OP_DTYPE.itemsize))
        run_fn.restype = _I
        run_fn.argtypes = [_VP, _I, _VP, ctypes.c_int64, _VP, ctypes.c_int64, _I, _VP, _VP, _I]
        self._run_fn = run_fn
        try:
            exec_fn = lib.dsp_plan_exec
        except AttributeError:
            raise RuntimeError("noyau sans dsp_plan_exec (ABI 11) : rebuild de tools/build_dsp.sh")
        exec_fn.restype = _I
        exec_fn.argtypes = [_VP, _I, _I, _VP, _VP]
        self._exec_fn = exec_fn

    def _build_pre(self):
        """Préambule du bloc (ABI 11) : fondus, AFV, portes des inserts, échéance des plugins — en TÊTE de la table
        du plan C. Ordre = celui de l'ancien `_run_block` Python. L'exécuteur Python (référence) exécute ces mêmes
        enregistrements par `dsp_plan_exec`, le MÊME code C : cf. _run_block pour le choix."""
        self._flow_names = sorted(self.inputs_needed)
        self._flow_idx = {f: i for i, f in enumerate(self._flow_names)}
        rows = []
        for key in ("fade", "afv", "gate"):
            for gen in self._pre[key]:
                rows += gen()
        if self._hosts:                                   # échéance commune posée EN C (CLOCK_MONOTONIC) + budget compilé
            rows.append(_row(OP_DEADLINE, (plugin_host.block_budget_ns(self.B, self.fs),), (), (_addr(self._plug_deadline),)))
        self._pre_rows = rows
        self._pre_tab = self._rows_to_table(rows)
        self._pre_p = _addr(self._pre_tab)
        self._fp = np.zeros(max(len(self._flow_names), 1), np.uint64)
        self._fr = np.zeros(max(len(self._flow_names), 1), np.int32)
        self._fp_p, self._fr_p = _addr(self._fp), _addr(self._fr)

    @staticmethod
    def _rows_to_table(rows):
        tab = np.zeros(max(len(rows), 1), OP_DTYPE)
        for k, (code, i, d, p) in enumerate(rows):
            if len(i) > 7 or len(d) > 2 or len(p) > 6:
                raise RuntimeError("enregistrement trop large : code %d" % code)
            tab["i"][k, 0] = code
            tab["i"][k, 1:1 + len(i)] = i
            tab["d"][k, :len(d)] = d
            tab["p"][k, :len(p)] = p
        return tab

    def _build_table(self):
        """Table plate des opérations pour dsp_plan_run (immuable ensuite) : préambule, puis les opérations."""
        rows = list(self._pre_rows)
        for o in self.ops:
            if o.emit is None:
                raise RuntimeError("opération %s (%s) sans enregistrement C" % (o.kind, o.path))
            rows += o.emit()
        tab = self._rows_to_table(rows)
        self.table, self.nrows = tab, len(rows)
        self._tab_p, self._pool_p = _addr(tab), _addr(self._pool.mem)
        self._pool64_p = _addr(self._pool64.mem)

    def _stage_inputs(self, inputs):
        """Pointeurs des flux d'entrée (fp/fr) pour le bloc : la SEULE préparation Python du bloc. Retourne les
        tableaux à garder en vie pendant l'appel C."""
        B, fp, fr, keep = self.B, self._fp, self._fr, []
        for i, f in enumerate(self._flow_names):
            arr = inputs.get(f)
            fp[i], fr[i] = 0, 0
            if arr is not None:
                arr = np.ascontiguousarray(arr, np.float32)
                if arr.ndim == 2 and arr.shape[1] == B:
                    keep.append(arr)
                    fp[i], fr[i] = arr.ctypes.data, arr.shape[0]
        return keep

    def _process_c(self, inputs):
        B = self.B
        keep = self._stage_inputs(inputs)
        rc = self._run_fn(self._tab_p, self.nrows, self._pool_p, self._pool.mem.size,
                          self._pool64_p, self._pool64.mem.size, B,
                          self._fp_p, self._fr_p, len(self._flow_names))
        del keep
        if rc:
            raise RuntimeError("dsp_plan_run : opération %d inconnue" % (-rc - 1))

    # ------------------------------------------------------------------ exécution
    def process(self, inputs):
        """inputs : {flux: float32 (canaux, B)} pour UN index commun. Flux absent/court = silence
        de la tranche + compteur. Retourne les SIGNAUX {id: float32 (largeur, B)} (bus, directs, N-1)."""
        with self.lock:
            self._run_block(inputs)
            return {oid: b.arr.copy() for oid, b in self.outputs.items()}

    def process_published(self, inputs):
        """Comme `process`, mais retourne les FLUX PUBLIÉS {id: float32 (8, B)} — ce que le runtime écrit."""
        with self.lock:
            self._run_block(inputs)
            return {fid: b.arr.copy() for fid, b in self.flows_out.items()}

    def _run_block(self, inputs):
        """Un bloc, appelé sous self.lock. Exécuteur C : UN appel (le préambule — fondus, AFV, portes des inserts,
        échéance des plugins — est en tête de la table, ABI 11) ; Python ne prépare que les pointeurs d'entrée.
        Exécuteur Python (RÉFÉRENCE des tests) : exécute le préambule par `dsp_plan_exec`, c'est-à-dire les MÊMES
        fonctions C — comme le R128 (ABI 10) et pour la même raison : un second code Python à tenir identique
        n'aurait prouvé qu'un accord entre deux copies ; l'identité à la norme est prouvée par des modèles
        indépendants dans tests/verif_console_plan_c.py (fondu, AFV, porte, échéance)."""
        B = self.B
        if self.executor == "c":
            self._process_c(inputs)
            return
        keep = self._stage_inputs(inputs)
        self._exec_fn(self._pre_p, len(self._pre_rows), B, self._fp_p, self._fr_p)
        del keep
        self._inputs = inputs
        self._pool.mem.fill(0.0)
        self._pool64.mem.fill(0.0)
        old = self.dsp.ftz_enter()                   # FTZ|DAZ comme l'exécuteur C, restauré en sortie
        try:
            for r in self._runs:
                r()
        finally:
            self.dsp.ftz_leave(old)

    def retire(self):
        """Casse les cycles d'un plan SORTI DU SERVICE (opérations → méthodes liées → plan) pour que le
        comptage de références le libère sans le ramasse-miettes cyclique : un plan de 89 tranches
        laissait ≈ 32 000 objets en cycles, et la collecte complète qui les récupérait bloquait le fil
        audio jusqu'à 130 ms (mesuré 2026-10-14). Les états REPRIS par le plan suivant ne sont pas
        touchés : celui-ci les référence directement. Après `retire`, le plan est inutilisable."""
        with self.lock:
            for h in getattr(self, "_hosts", {}).values():
                h.plans -= 1
                if h.plans <= 0:
                    h.close()
            # entrées AFV : st["refresh"] → refresh → lambda tgt → st, un cycle PAR TRANCHE qui retenait le sous-arbre du
            # document (≈ 1 800 objets, 1,3 Mo par modification à 64 tranches, mesuré 2026-10-17 : RSS 59 → 207 Mo en
            # 145 applications) — et que `housekeeping` gèle avec le plan, donc qu'aucune collecte ne reprenait. Le
            # tableau `t` partagé avec le plan suivant (état repris) n'est pas touché : seul le dict d'ici est vidé.
            for st in getattr(self, "_afv", {}).values():
                st.clear()
            self.__dict__.clear()

    # ------------------------------------------------------------------ réglages à chaud
    def param_spec(self, path):
        """Spec of a HOT-settable path (what `set` would accept), or None: unknown path, latency or structure
        parameter. Reads nothing in the audio path; used by scenes (capture / recall) to know what can glide."""
        try:
            ctl, rest, spec = self._resolve(path)
        except ValueError:
            return None
        if (ctl.latency_param and rest[0] == ctl.latency_param) or (isinstance(spec, dict) and spec.get("structure")):
            return None
        return spec

    def param_value(self, path):
        """Live value of a hot path (the node `set` writes), or raises ValueError (unknown path)."""
        ctl, rest, _ = self._resolve(path)
        node = ctl.params
        try:
            for k in rest[:-1]:
                node = node[k]
            return node[rest[-1]]
        except (KeyError, IndexError, TypeError):
            raise _unknown_path(path)

    def _resolve(self, path):
        # memo per plan: the réglage points (self.ctl) are fixed once compiled; a scene fade resolves the same paths
        # 50 times a second (measured 2026-10-17: 30 µs each, 4 ms per step at 144 paths, without the memo)
        memo = self.__dict__.setdefault("_rmemo", {})
        r = memo.get(path)
        if r is None:
            r = memo[path] = self._resolve_raw(path)
        return r

    def _resolve_raw(self, path):
        parts = path.split(".")
        for n in range(len(parts) - 1, -1, -1):          # n = 0 : la racine du document (clé "")
            ctl = self.ctl.get(".".join(parts[:n]))
            if ctl is not None:
                rest = parts[n:]
                break
        else:
            raise _unknown_path(path)
        if ctl.strip_params:
            if rest[0] != "params":
                raise _unknown_path(path)
            rest = rest[1:]
        try:
            s = ctl.specs
            if len(rest) == 2 and s.get(rest[0], {}).get("type") == "map":
                # réglage d'un plugin tiers par symbole : borné par l'hôte aux limites que le plugin déclare
                spec = {"type": "float", "min": -1e30, "max": 1e30}
            else:
                for k in rest[:-1]:
                    s = s[k]["params"]
                spec = s[rest[-1]]
        except (KeyError, IndexError, TypeError, AttributeError):
            raise _unknown_path(path)
        return ctl, rest, spec

    def set(self, path, value):
        """Réglage par chemin (console_model.param_paths). Retourne la valeur acceptée. Les gains
        montent en rampe sur le bloc suivant ; un paramètre qui change une latence lève
        StructureChange. Valeur hors bornes : ValueError."""
        ctl, rest, spec = self._resolve(path)
        errs = []
        cm._check_value(spec, value, path, errs)
        if errs:
            raise ParamError(errs)
        if ctl.latency_param and rest[0] == ctl.latency_param:
            raise StructureChange("%s change une latence : reconfiguration de structure" % path)
        if isinstance(spec, dict) and spec.get("structure"):
            raise StructureChange("%s change la structure du plan : reconfiguration de structure" % path)
        if spec["type"] == "float":
            value = float(value)
        elif spec["type"] == "int":
            value = int(value)
        with self.lock:
            node = ctl.params
            for k in rest[:-1]:
                node = node[k]
            node[rest[-1]] = value
            ctl.refresh()
        return value

    def set_many(self, items):
        """[(path, value)] -> [(path, accepted value | None if refused)], each réglage point refreshed ONCE: a scene fade
        step writes the 4 bands of an EQ, that is one coefficient design, not four. The lock is held per point (as
        `set` does), never for the whole lot: the Python audio loop takes it every block."""
        out, groups = [], {}
        for path, value in items:
            try:
                ctl, rest, spec = self._resolve(path)
            except ValueError:
                out.append((path, None))
                continue
            errs = []
            cm._check_value(spec, value, path, errs)
            if errs or (ctl.latency_param and rest[0] == ctl.latency_param) or (isinstance(spec, dict) and spec.get("structure")):
                out.append((path, None))
                continue
            value = float(value) if spec["type"] == "float" else int(value) if spec["type"] == "int" else value
            groups.setdefault(id(ctl), (ctl, []))[1].append((rest, value))
            out.append((path, value))
        for ctl, writes in groups.values():
            with self.lock:
                for rest, value in writes:
                    node = ctl.params
                    for k in rest[:-1]:
                        node = node[k]
                    node[rest[-1]] = value
                ctl.refresh()
        return out

    # ------------------------------------------------------------------ mesures
    def meters(self, reset=True, snap=None):
        """Vu-mètres. `snap` (fil audio en C, 0.4.55) : instantané publié par le fil {id(tableau): copie, "r128:<id>":
        6 valeurs} — la MÊME mise en forme lit les copies ; la remise à zéro a déjà été faite par le fil audio, entre
        deux blocs (`reset` ignoré). Sans `snap` : lecture des tableaux vivants, comme toujours."""
        if snap is not None:
            V, reset = (lambda a: snap[id(a)]), False
        else:
            V = lambda a: a
        out = {"strips": {}, "buses": {}, "outputs": {}}
        with self.lock:
            for (kind, eid), sl0 in self.slots.items():
                if kind not in ("strip", "bus", "talkback"):
                    continue
                sl = V(sl0)
                # par canal ; peak_db / rms_db = MAX des canaux (compatibles avec l'ancien champ unique)
                nch = max(1, min(2, self._slot_nch.get((kind, eid), 1)))
                lv, lnch = sl, nch                        # niveaux : slot du point de mesure affiché
                pre = kind == "strip" and eid in self._meter_pre
                if pre and self.doc.get("strip_meter") == "pre":
                    lv = V(self.slots[("strip_pre", eid)])
                    lnch = max(1, min(2, self._slot_nch.get(("strip_pre", eid), 1)))
                n = lv[2] / lnch                          # échantillons par canal
                pk = [_dbfs(lv[5 + c]) for c in range(lnch)]
                rm = [_dbfs(math.sqrt(lv[7 + c] / n) if n else 0.0) for c in range(lnch)]
                chs = range(nch)                          # réduction de gain : toujours le slot de la tranche
                mods = {}
                duck = None                               # ducker : son propre champ (le gate_db reste celui des gates)
                for mid, mt, ms0 in self._mod_slots.get(id(sl0), ()):
                    ms = V(ms0)
                    i0, ic = GR_IDX[mt]
                    if mt == "duck":
                        d0 = duck or [0.0, [0.0 for _ in chs]]
                        duck = [max(d0[0], float(ms[i0])), [max(d0[1][c], float(ms[ic + c])) for c in chs]]
                    else:
                        for i in (i0, ic, ic + 1):
                            sl[i] = max(sl[i], ms[i])
                    mods[mid] = {"type": mt, "gr_db": float(ms[i0]), "gr_db_ch": [float(ms[ic + c]) for c in chs]}
                    if reset:
                        ms[:] = 0.0
                # gr_db : réduction la plus forte, compresseur OU limiteur (champ historique) ;
                # comp_db / lim_db : chacun séparément, pour les courbes de la fiche
                m = {"peak_db": max(pk), "rms_db": max(rm), "peak_db_ch": pk, "rms_db_ch": rm,
                     "gr_db": max(sl[3], sl[13]), "gr_db_ch": [float(max(sl[9 + c], sl[14 + c])) for c in chs],
                     "comp_db": float(sl[3]), "lim_db": float(sl[13]),
                     "gate_db": sl[4], "gate_db_ch": [float(sl[11 + c]) for c in chs]}
                if mods:
                    m["modules"] = mods                   # réduction PAR module (id d'élément de chaîne)
                if duck is not None:
                    m["duck_db"], m["duck_db_ch"] = duck  # atténuation des duckers de la tranche / du bus (max)
                if kind == "talkback":
                    out["talkback"] = dict(m, missing_blocks=int(V(self.states["missing:talkback"][1])[0]))
                elif kind == "strip":
                    m["missing_blocks"] = int(V(self.states["missing:" + eid][1])[0])
                    ins = {k.split("/", 1)[1]: {"missing_blocks": int(V(a)[0]), "return_live": float(V(w.a)[1]) == 1.0}
                           for k, a in self._insert_miss.items() if k.split("/", 1)[0] == eid
                           for w in [self._insert_wet[k]]}
                    if ins:
                        m["inserts"] = ins                  # retour : blocs manquants (cumul), retour en service
                    out["strips"][eid] = m
                else:
                    cs = self.states.get("corr:" + eid)
                    if cs is not None:
                        m["correlation"] = self.dsp_mod.correlation(V(cs[1]))
                    rs = self.states.get("r128:" + eid)
                    if rs is not None:
                        f = lambda v: None if v == -math.inf else v
                        if snap is not None:              # valeurs relevées par le fil audio au même bloc
                            rv = snap["r128:" + eid]
                            m["lufs_m"], m["lufs_s"] = f(float(rv[0])), f(float(rv[1]))
                            # The integrated value is NOT in the snapshot (0.4.177): walking its 8 000-bin histogram
                            # cost the real-time thread up to 266 µs. Read here, off that thread (sequence lock).
                            ii = rs[1][0].integ_info()
                        else:
                            r = rs[1][0]
                            m["lufs_m"], m["lufs_s"] = f(r.momentary()), f(r.short_term())
                            ii = r.integ_info()           # intégré : seulement entre départ et arrêt manuels
                        m["lufs_i"], m["lufs_i_state"], m["lufs_i_s"] = ii["lufs_i"], ii["state"], ii["seconds"]
                    out["buses"][eid] = m
                if reset:
                    sl[:] = 0.0
                    if pre:
                        self.slots[("strip_pre", eid)][:] = 0.0
                    if kind == "bus" and ("corr:" + eid) in self.states:
                        self.states["corr:" + eid][1][:] = 0.0
            for sid, (gid, g) in self._am_strip.items():       # mixage automatique : atténuation courante
                m = out["strips"].get(sid)
                if m is not None:
                    m["automix_db"] = _dbfs(float(V(g.a)[0]))
            if self._am_groups:                                # état des groupes (maintien, gain total, référence)
                out["automix"] = self.automix_status()
            # témoin de dépassement 0 dBFS : compte et surcrête depuis la dernière lecture ;
            # le drapeau « over » est VERROUILLÉ jusqu'à reset_over()
            for oid, sl0 in self.over.items():
                sl = V(sl0)
                out["outputs"][oid] = {"over": bool(sl[1]), "over_count": int(sl[0]),
                                       "over_db": 20.0 * math.log10(sl[2]) if sl[2] > 1.0 else 0.0,
                                       "over_block_max": int(sl[3])}
                if reset:
                    sl[0] = sl[2] = sl[3] = 0.0
        return out

    def meter_layout(self):
        """Ce que le fil audio C relève à chaque relève (0.4.55) : [(tableau, masque)] — mots de 8 octets copiés dans
        l'instantané, bit w du masque = mot remis à zéro après la relève (ce que meters(reset=True) remet à zéro) —
        et les ids des bus dont la sonie R128 est ajoutée (6 valeurs). MIROIR de meters() : tout tableau que meters()
        lit y figure, sinon la mise en forme de l'instantané lève (KeyError), jamais une valeur vivante en douce."""
        segs, seen = [], set()

        def add(a, mask):
            if id(a) in seen:
                return
            if a.dtype.itemsize != 8 or a.ndim != 1 or a.size > 64 or not a.flags["C_CONTIGUOUS"]:
                raise RuntimeError("zone de mesure inattendue : %s %s" % (a.dtype, a.shape))
            seen.add(id(a))
            segs.append((a, mask))
        full = lambda a: (1 << a.size) - 1
        r128 = []
        for (kind, eid), sl in self.slots.items():
            if kind not in ("strip", "bus", "talkback"):
                continue
            add(sl, full(sl))
            for _mid, _mt, ms in self._mod_slots.get(id(sl), ()):
                add(ms, full(ms))
            if kind == "strip" and eid in self._meter_pre:
                pre = self.slots[("strip_pre", eid)]
                add(pre, full(pre))
            if kind == "talkback":
                add(self.states["missing:talkback"][1], 0)
            elif kind == "strip":
                add(self.states["missing:" + eid][1], 0)
                for k, a in self._insert_miss.items():
                    if k.split("/", 1)[0] == eid:
                        add(a, 0)
                        add(self._insert_wet[k].a, 0)
            else:
                cs = self.states.get("corr:" + eid)
                if cs is not None:
                    add(cs[1], full(cs[1]))
                if self.states.get("r128:" + eid) is not None:
                    r128.append(eid)
        for _sid, (_gid, g) in self._am_strip.items():
            add(g.a, 0)
        for _oid, sl in self.over.items():
            add(sl, 0b1101)                               # compte, crête, max par appel ; le verrou (mot 1) reste
        return segs, r128

    def loudness_meters(self):
        """{id de bus master: R128} — les seuls bus qui portent une mesure de loudness."""
        return {k[len("r128:"):]: v[1][0] for k, v in self.states.items() if k.startswith("r128:")}

    def loudness(self, bid, action):
        """Commande de la mesure INTÉGRÉE (start | stop | reset) d'un master, ou de tous (`bid` None).
        Jamais persistée : une mesure en cours ne survit pas à un redémarrage. KeyError : bus sans
        mesure ; ValueError : action inconnue."""
        if action not in ("start", "stop", "reset"):
            raise ValueError("action : start, stop ou reset")
        meters = self.loudness_meters()
        if bid is not None:
            if bid not in meters:
                raise KeyError(bid)
            meters = {bid: meters[bid]}
        for r in meters.values():
            getattr(r, "integ_" + action)()
        return {b: r.integ_info() for b, r in meters.items()}

    def live_state(self):
        """État vivant des fonctions de ce lot, lu dans le document (les `set` y écrivent) :
        bypass, PFL / écoute, ordre, point de mesure général des tranches."""
        d = self.doc
        chains = []
        for s in d["strips"]:
            chains += [s["chain"], (s.get("mixminus_out") or {}).get("chain", [])] + [x["chain"] for x in s["direct_outs"]]
        chains += [b.get("chain", []) for b in d["buses"]]
        out = {"bypassed": [e["id"] for ch in chains for e in ch
                            if e.get("kind") == "module" and e["params"].get("bypass")],
               "sends_off": [x["id"] for s in d["strips"] for x in s["sends"] if not x.get("on", True)],
               "listen": None, "talkback": None, "strip_meter": d.get("strip_meter", "post"),
               "loudness": {b: r.integ_info() for b, r in self.loudness_meters().items()},
               "afv": self.afv_state()}
        listens = {}
        for lb in self._listens:                 # chaque monitoring : SA sélection, son mode, ses contrôles
            sel = {k for k, v in lb["solo"].items() if v}
            on_s = [s["id"] for s in d["strips"] if s["id"] in sel]
            on_b = [b["id"] for b in d["buses"] if b["id"] in sel]
            listens[lb["id"]] = {"bus": lb["id"], "label": lb.get("label", ""), "fallback": lb.get("fallback") or None,
                                 "mode": lb["mode"], "level_db": lb["level_db"], "dim": lb["dim"],
                                 "dim_db": lb["dim_db"], "mono": lb["mono"], "cut": lb["cut"],
                                 "pfl_strips": on_s, "pfl_buses": on_b,
                                 "source": "pfl" if (on_s or on_b) else ("fallback" if lb.get("fallback") else "none")}
        if self._listen is not None:
            out["listen"] = listens[self._listen["id"]]          # le premier (forme d'avant)
            out["listens"] = listens
        out["automix"] = {g["id"]: {"on": g["on"], "members": [s["id"] for s in d["strips"] if s.get("automix") == g["id"]]}
                          for g in d.get("automix_groups", [])}
        tb = d.get("talkback")
        if isinstance(tb, dict):
            wired = self._tbbuf is not None
            out["talkback"] = {"kind": tb["input"].get("kind", "flow"), "flow": tb["input"].get("flow", ""),
                               "channels": list(tb["input"]["channels"]),
                               "wired": wired, "level_db": tb["level_db"], "dim_db": tb["dim_db"],
                               "active": [s["id"] for s in d["strips"]
                                          if wired and (s.get("mixminus_out") or {}).get("talk")]}
        return out

    def listen_block(self, lid=None):
        """Copie du dernier bloc du bus d'écoute `lid` (le premier par défaut) (largeur, B) float32, après
        contrôles de moniteur ; None s'il n'existe pas. À appeler depuis le fil qui appelle `process` (le
        tampon est réécrit au bloc suivant)."""
        buf = self.listen_out if lid is None else self.listen_outs.get(lid)
        return None if buf is None else buf.arr.copy()

    def reset_over(self):
        """Lève le verrou « over » de toutes les sorties (et remet les comptes à zéro)."""
        with self.lock:
            for sl in self.over.values():
                sl[:] = 0.0

    def op_summary(self):
        """{kind: (nombre, appels ctypes statiques)} — pour dimensionner un exécuteur C."""
        s = {}
        for o in self.ops:
            n, c = s.get(o.kind, (0, 0))
            s[o.kind] = (n + 1, c + o.ncalls)
        return s
