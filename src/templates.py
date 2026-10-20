# SPDX-License-Identifier: GPL-3.0-or-later
"""Console TEMPLATES and the first-open setup (2026-10-18, operator's decisions: memory console-nouvelle-modeles-decisions).

ONE place for every built-in template, parameterised by COUNTS so the creation wizard can scale them, and for the two
transforms a saved console goes through (recall, « save as template »). Pure library (stdlib + console_model, no I/O):
the container serves it (`GET /templates`, `POST /templates/build`, src/control.py), the offline guards import it.

Built-in models (decided by the operator, binding):
  standard  4 mono + 2 stereo inputs; on EVERY input a 4-band EQ (flat) and a compressor ON with neutral settings
            (ratio 1:1, nothing preset); Aux 1 and Aux 2, mono, unnamed (« Aux 1 », « Aux 2 »); a send on every strip
            at −∞, Aux 1 PRE-fader, Aux 2 POST-fader; 2 stereo subgroups « Groupe 1 », « Groupe 2 » routed to the
            PGM, no strip assigned; PGM with the TRUE-PEAK limiter at −1 dBTP; one Écoute. No generator strip, no
            VCA, no N-1. (Preselected.)
  blank     PGM (TP limiter) and Écoute only — the counts may still ask for bare strips and empty buses.
  duo       « Démo deux postes » (offered, never preselected): 32 inputs in two operator ZONES, PLATEAU (16 mic mono
            + 4 stereo duplex / video returns) and MACHINES (4 mono + 8 stereo: players, cart machine). Each zone owns
            its strips and buses; PGM, output matrices, N-1 and the general VCA belong to Plateau. One Écoute per zone
            (independent PFL). Mics: HPF 80 Hz + gate + EQ + comp, neutral except the HPF, in an automix group;
            machines: EQ + comp neutral; a delay (0 ms) on the duplex strips; subgroups Micros / Machines; VCAs Micros,
            Machines and Général (parent of both); two N-1 for the duplex correspondents (they follow the PGM); FX auxes
            Réverb and Delay with an EMPTY plugin slot (no plugin is shipped: the aux is ready, its return strip too);
            output matrices Diffusion / Enregistrement / Web fed by the PGM. Accounts are attached to the zones after
            creation (Réglages › Opérateurs).

Settings are NEUTRAL everywhere: a module present does not colour the sound (comp 1:1, gate threshold at its minimum,
EQ gains at 0, delay 0 ms); strips arrive MUTED (the console's rule: a strip must not go on air before someone decides
it — the same as « + tranche »), buses open, every fader at 0 dB. Ids are deterministic and readable (s_in1, b_pgm…),
so macros written against a template keep working on every console made from it.

NAMES are document content: French by default, the interface sends its own translations (`names`, keys of NAMES).

Setup state: a NEW console starts with the Vide content flagged `setup: "pending"` (plugin.json deploy_defaults) so
the wizard shows at its first open; ANY structure applied by the console clears the flag (runtime.Console.validate /
apply). A document without the field — every console created before 0.4.139 — is never pending.
"""
import copy
import re

try:
    from . import console_model as cm
except ImportError:
    import console_model as cm

COUNT_KEYS = ("mono", "stereo", "aux", "groups", "mixminus", "matrices", "listens", "vcas")
COUNT_LIMITS = {"mono": (0, 96), "stereo": (0, 48), "aux": (0, 16), "groups": (0, 8), "mixminus": (0, 8),
                "matrices": (0, 8), "listens": (1, 4), "vcas": (0, 16)}
PROC_KEYS = ("hpf", "gate", "eq", "comp", "delay")
DEFAULT_MODEL = "standard"
FLOWS_MAX = 64          # « Flux MXL » step: flows per side, each of cm.OUT_CHANNELS (8) channels — the other plugins
                        # (streamer, recorder, delay, avsync, stream_in) only handle 8-channel audio flows (2026-10-18)
MODEL_ORDER = ("standard", "duo", "blank")

_ZERO = {k: 0 for k in COUNT_KEYS}
MODELS = {
    "standard": {"counts": dict(_ZERO, mono=4, stereo=2, aux=2, groups=2, listens=1),
                 "procs": {"hpf": False, "gate": False, "eq": True, "comp": True, "delay": False}, "zones": 0,
                 "flows_in": 1, "flows_out": 1},
    "duo": {"counts": dict(_ZERO, mono=20, stereo=12, aux=2, groups=2, mixminus=2, matrices=3, listens=2, vcas=3),
            "procs": {"hpf": True, "gate": True, "eq": True, "comp": True, "delay": True}, "zones": 2,
            "flows_in": 6, "flows_out": 2},
    "blank": {"counts": dict(_ZERO, listens=1),
              "procs": {k: False for k in PROC_KEYS}, "zones": 0,
              "flows_in": 0, "flows_out": 1},
}
# Démo deux postes: split of the totals between the zones (defaults 16 + 4 mono, 4 + 8 stereo), kept when scaled
DUO_MACHINES_MONO = (4, 20)          # machines take 4/20 of the mono inputs
DUO_PLATEAU_STEREO = (4, 12)         # plateau takes 4/12 of the stereo inputs

NAMES = {
    "input": "Entrée {n}", "mic": "Micro {n}", "duplex": "Duplex {n}", "video_return": "Retour vidéo {n}",
    "machine": "Machine {n}", "player": "Lecteur {n}", "cart": "Cartouchier",
    "pgm": "PGM", "aux": "Aux {n}", "group": "Groupe {n}", "matrix": "Matrice {n}", "mixminus": "N-1 {n}",
    "listen": "Écoute", "listen_n": "Écoute {n}", "listen_zone": "Écoute {zone}", "vca": "VCA {n}",
    "zone_plateau": "Plateau", "zone_machines": "Machines",
    "grp_mics": "Micros", "grp_machines": "Machines", "vca_mics": "Micros", "vca_machines": "Machines",
    "vca_all": "Général", "automix": "Micros plateau", "fx_reverb": "Réverb", "fx_delay": "Delay",
    "fx_return": "Retour {name}", "mtx_air": "Diffusion", "mtx_rec": "Enregistrement", "mtx_web": "Web",
    "flow_in": "Flux d'entrée {n}", "flow_out": "Sortie {n}",
}

# NEUTRAL settings of a module (over the library defaults): present, switched on, not colouring the sound
NEUTRAL = {"comp": {"ratio": 1.0}, "gate": {"threshold": None}, "delay": {"ms": 0.0}}
MINUS_INF_DB = -120.0
SETUP_FIELD, SETUP_PENDING = cm.SETUP_FIELD, "pending"


class TemplateError(ValueError):
    """A refusal with a stable code (the interface translates it) and values."""

    def __init__(self, code, **params):
        super().__init__(code)
        self.code, self.params = code, params

    def body(self):
        return {"error": self.code, "error_code": self.code, "params": self.params}


# ── setup state ───────────────────────────────────────────────────────────────────────
def is_pending(doc):
    """True only for a console created from the 0.4.139+ deploy defaults and never structured since."""
    return isinstance(doc, dict) and doc.get(SETUP_FIELD) == SETUP_PENDING


def pending_doc():
    """The document a NEW console is deployed with (plugin.json deploy_defaults.console): the Vide content (PGM with
    its TP limiter, Écoute) flagged pending. Raw (not canonical) and deterministic."""
    d = _blank_raw(None, dict(MODELS["blank"]["counts"]), dict(MODELS["blank"]["procs"]))
    _declare_flows(_Ids_from(d), None, d, MODELS["blank"]["flows_in"], MODELS["blank"]["flows_out"])
    d[SETUP_FIELD] = SETUP_PENDING
    return d


# ── counts / options ──────────────────────────────────────────────────────────────────
def clamp_counts(counts, model=DEFAULT_MODEL):
    """Counts of `model` overridden by `counts`, each an int clamped to COUNT_LIMITS. Unknown keys refused."""
    base = dict(MODELS[model]["counts"])
    for k, v in (counts or {}).items():
        if k not in COUNT_LIMITS:
            raise TemplateError("bad_count", key=k)
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise TemplateError("bad_count", key=k)
        lo, hi = COUNT_LIMITS[k]
        base[k] = max(lo, min(hi, int(v)))
    return base


def clamp_procs(procs, model=DEFAULT_MODEL):
    base = dict(MODELS[model]["procs"])
    for k, v in (procs or {}).items():
        if k not in PROC_KEYS:
            raise TemplateError("bad_proc", key=k)
        base[k] = bool(v)
    return base


def catalogue():
    """What the wizard offers: models in order, their counts and default processing, the limits."""
    return {"models": [{"id": m, "counts": dict(MODELS[m]["counts"]), "procs": dict(MODELS[m]["procs"]),
                        "flows_in": MODELS[m]["flows_in"], "flows_out": MODELS[m]["flows_out"],
                        "zones": MODELS[m]["zones"], "default": m == DEFAULT_MODEL} for m in MODEL_ORDER],
            "count_keys": list(COUNT_KEYS), "limits": {k: list(v) for k, v in COUNT_LIMITS.items()},
            "proc_keys": list(PROC_KEYS), "default_model": DEFAULT_MODEL,
            "flow_limits": [0, FLOWS_MAX], "flow_channels": cm.OUT_CHANNELS}


# ── building blocks ───────────────────────────────────────────────────────────────────
class _Ids:
    """Deterministic readable ids: prefix + a name (+ a number when taken)."""

    def __init__(self):
        self.taken = set()

    def __call__(self, prefix, name):
        base = "".join(c for c in str(name).lower() if c.isalnum() and c.isascii()) or "x"
        cand, n = prefix + base, 2
        while cand in self.taken:
            cand, n = "%s%s%d" % (prefix, base, n), n + 1
        self.taken.add(cand)
        return cand


def _name(names, key, **kw):
    t = (names or {}).get(key) if isinstance((names or {}).get(key), str) and (names or {}).get(key).strip() else NAMES[key]
    for k, v in kw.items():
        t = t.replace("{%s}" % k, str(v))
    return t[:80]


def _el(ids, sid, kind, **params):
    return {"id": ids(cm.PREFIX_ELEMENT, sid + kind), "kind": kind, "params": params}


def _mod(ids, sid, typ, **params):
    return {"id": ids(cm.PREFIX_MODULE, sid + typ), "kind": "module", "type": typ, "params": params}


def _neutral(typ, library):
    """Params of a module at their NEUTRAL value (library defaults + NEUTRAL)."""
    out = {}
    for k, v in NEUTRAL.get(typ, {}).items():
        out[k] = library["modules"][typ]["params"][k]["min"] if v is None else v
    return out


def _strip(ids, library, key, label, width, procs, muted=True):
    """A source strip: trim, the chosen processing (HPF, gate, EQ, comp, delay — neutral), mute, fader, pan."""
    sid = ids(cm.PREFIX_STRIP, key)
    k = sid[len(cm.PREFIX_STRIP):]
    chain = [_el(ids, k, "trim", gain_db=0.0)]
    if procs.get("hpf"):
        chain.append(_mod(ids, k, "filter", mode="hpf", freq=80.0))
    if procs.get("gate"):
        chain.append(_mod(ids, k, "gate", **_neutral("gate", library)))
    if procs.get("eq"):
        chain.append(_mod(ids, k, "eq4"))
    if procs.get("comp"):
        chain.append(_mod(ids, k, "comp", **_neutral("comp", library)))
    if procs.get("delay"):
        chain.append(_mod(ids, k, "delay", **_neutral("delay", library)))
    chain += [_el(ids, k, "mute", on=bool(muted)), _el(ids, k, "fader", gain_db=0.0), _el(ids, k, "pan", pos=0.0)]
    return {"id": sid, "label": label, "short": "", "width": width,
            "input": {"kind": "flow", "flow": "", "channels": [0, 1] if width == 2 else [0]},
            "chain": chain, "sends": [], "direct_outs": [], "mixminus_out": None}


def _pre_tap(s):
    """Element just before the first mute / fader (pre-fader), else the input — the console's PFL rule."""
    prev = cm.INPUT
    for e in s["chain"]:
        if e["kind"] in ("mute", "fader"):
            return prev
        prev = e["id"]
    return prev


def _assign(ids, s, bus):
    s["sends"].append({"id": ids(cm.PREFIX_SEND, s["id"][2:] + bus[2:]), "bus": bus, "after": cm.strip_end(s), "level_db": 0.0})


def _send(ids, s, bus, pre):
    s["sends"].append({"id": ids(cm.PREFIX_SEND, s["id"][2:] + bus[2:]), "bus": bus,
                       "after": _pre_tap(s) if pre else cm.strip_end(s), "level_db": MINUS_INF_DB, "on": True})


def _bus(ids, kind, key, label, width, **extra):
    bid = ids(cm.PREFIX_BUS, key)
    b = {"id": bid, "kind": kind, "label": label, "short": "", "width": width}
    if kind == "mixminus":
        b["chain"] = []
    elif kind == cm.LISTEN:
        b.update(chain=[], output=True, expose=False, compensation="minimal", solo={}, mode="pfl")
    else:
        k = bid[len(cm.PREFIX_BUS):]
        b.update(chain=[_el(ids, k, "mute", on=False), _el(ids, k, "fader", gain_db=0.0)], output=True, expose=False)
    b.update(extra)
    return b


def _pgm(ids, names):
    b = _bus(ids, "master", "pgm", _name(names, "pgm"), 2)
    b["chain"].append(_mod(ids, "pgm", "limiter_tp", ceiling_db=-1.0))
    return b


def clamp_flows(n, default):
    """Number of flows of one side (the model's when None), clamped to 0..FLOWS_MAX; TemplateError if not a number."""
    if n is None:
        n = default
    if isinstance(n, bool) or not isinstance(n, (int, float)):
        raise TemplateError("bad_flows")
    return max(0, min(FLOWS_MAX, int(n)))


def _declare_flows(ids, names, d, flows_in, flows_out):
    """The console's MXL flow DECLARATIONS (operator, 2026-10-18: no routing in the wizard), 8 channels each: input
    ports wired to producers later (Câbles), no strip patched on them; output flows with an EMPTY patch, filled later
    from the console's I/O view — never one flow per bus."""
    for n in range(1, flows_in + 1):
        d["inputs"].append({"id": ids(cm.PREFIX_INPUT, "in%d" % n), "label": _name(names, "flow_in", n=n), "short": "", "flow": ""})
    for n in range(1, flows_out + 1):
        d["outputs"].append({"id": ids(cm.PREFIX_OUTPUT, "out%d" % n), "label": _name(names, "flow_out", n=n), "short": "",
                             "channels": cm.OUT_CHANNELS, "patch": []})


def _base_doc():
    return {"version": 1, "block_samples": 240, "zones": [], "strips": [], "buses": [], "inputs": [], "outputs": [],
            "vcas": [], "automix_groups": [], "strip_meter": "post"}


def _listens(ids, names, n, pgm_id, zone_labels=()):
    out = []
    for k in range(n):
        if k < len(zone_labels):
            label = _name(names, "listen_zone", zone=zone_labels[k])
        else:
            label = _name(names, "listen") if n == 1 else _name(names, "listen_n", n=k + 1)
        out.append(_bus(ids, cm.LISTEN, "lst%d" % (k + 1), label, 2, fallback=pgm_id))
    return out


def _matrix(ids, label, key, pgm_id):
    return _bus(ids, "matrix", key, label, 2, sources=[{"bus": pgm_id, "level_db": 0.0, "on": True}])


def _mixminus_on(ids, names, strips, n, pgm_id):
    """`n` N-1 buses following the PGM, one per strip of `strips` in order (capped by their number)."""
    buses = []
    for k, s in enumerate(strips[:n]):
        b = _bus(ids, "mixminus", "nm%d" % (k + 1), _name(names, "mixminus", n=k + 1), 2, follow=pgm_id)
        s["mixminus_out"] = {"bus": b["id"], "chain": [], "compensation": "minimal", "talk": False}
        buses.append(b)
    return buses


# ── generic builder (standard, blank) ─────────────────────────────────────────────────
def _generic_raw(names, counts, procs, model):
    ids = _Ids()
    d = _base_doc()
    pgm = _pgm(ids, names)
    strips = []
    n = 0
    for w, cnt in ((1, counts["mono"]), (2, counts["stereo"])):
        for _ in range(cnt):
            n += 1
            strips.append(_strip(ids, LIB_CACHE["lib"], "in%d" % n, _name(names, "input", n=n), w, procs))
    auxes = [_bus(ids, "aux", "aux%d" % (k + 1), _name(names, "aux", n=k + 1), 1) for k in range(counts["aux"])]
    groups = [_bus(ids, "group", "grp%d" % (k + 1), _name(names, "group", n=k + 1), 2, route_to=[pgm["id"]])
              for k in range(counts["groups"])]
    for s in strips:
        _assign(ids, s, pgm["id"])
        for k, a in enumerate(auxes):
            _send(ids, s, a["id"], pre=(k % 2 == 0))          # Aux 1 PRE, Aux 2 POST, alternating beyond
    nm_order = [s for s in strips if s["width"] == 2] + [s for s in strips if s["width"] == 1]
    mms = _mixminus_on(ids, names, nm_order, counts["mixminus"], pgm["id"])
    mtx = [_matrix(ids, _name(names, "matrix", n=k + 1), "mtx%d" % (k + 1), pgm["id"]) for k in range(counts["matrices"])]
    lst = _listens(ids, names, counts["listens"], pgm["id"])
    d["strips"] = strips
    d["buses"] = [pgm] + auxes + groups + mtx + mms + lst
    d["vcas"] = [{"id": ids(cm.PREFIX_VCA, "vca%d" % (k + 1)), "label": _name(names, "vca", n=k + 1), "short": "",
                  "level_db": 0.0, "mute": False, "vcas": []} for k in range(counts["vcas"])]
    if mms:
        d["talkback"] = {"input": {"kind": "flow", "flow": "", "channels": [0]}, "level_db": 0.0, "dim_db": -20.0}
    return d


def _blank_raw(names, counts, procs):
    return _generic_raw(names, counts, procs, "blank")


# ── Démo deux postes ──────────────────────────────────────────────────────────────────
def _split(total, part):
    """Share of `total` given by the ratio `part` (num, den), rounded half up, never more than `total`."""
    num, den = part
    return min(total, (total * num * 2 + den) // (den * 2))


def _duo_raw(names, counts, procs):
    lib = LIB_CACHE["lib"]
    ids = _Ids()
    d = _base_doc()
    pgm = _pgm(ids, names)
    m_mono = _split(counts["mono"], DUO_MACHINES_MONO)
    p_mono = counts["mono"] - m_mono
    p_st = _split(counts["stereo"], DUO_PLATEAU_STEREO)
    m_st = counts["stereo"] - p_st
    n_duplex = (p_st + 1) // 2
    mic_p = {k: procs[k] for k in ("hpf", "gate", "eq", "comp")}
    mach_p = {"eq": procs["eq"], "comp": procs["comp"]}
    dup_p = {"eq": procs["eq"], "comp": procs["comp"], "delay": procs["delay"]}
    mics = [_strip(ids, lib, "mic%d" % (k + 1), _name(names, "mic", n=k + 1), 1, mic_p) for k in range(p_mono)]
    duplex = [_strip(ids, lib, "dup%d" % (k + 1), _name(names, "duplex", n=k + 1), 2, dup_p) for k in range(n_duplex)]
    vret = [_strip(ids, lib, "vid%d" % (k + 1), _name(names, "video_return", n=k + 1), 2, mach_p) for k in range(p_st - n_duplex)]
    mach = [_strip(ids, lib, "mac%d" % (k + 1), _name(names, "machine", n=k + 1), 1, mach_p) for k in range(m_mono)]
    players = []
    for k in range(m_st):
        last = m_st >= 2 and k == m_st - 1
        players.append(_strip(ids, lib, "cart" if last else "ply%d" % (k + 1),
                              _name(names, "cart") if last else _name(names, "player", n=k + 1), 2, mach_p))
    plateau_src, machines_src = mics + duplex + vret, mach + players
    sources = plateau_src + machines_src
    # subgroups: Micros (mics), Machines (machine strips), extra « Groupe n » unassigned
    grp_names = [("mics", _name(names, "grp_mics")), ("machines", _name(names, "grp_machines"))]
    groups = []
    for k in range(counts["groups"]):
        key, label = grp_names[k] if k < 2 else ("grp%d" % (k + 1), _name(names, "group", n=k + 1))
        groups.append(_bus(ids, "group", key, label, 2, route_to=[pgm["id"]]))
    g_mics = groups[0]["id"] if len(groups) >= 1 else None
    g_mach = groups[1]["id"] if len(groups) >= 2 else None
    for s in mics:
        _assign(ids, s, g_mics or pgm["id"])
    for s in machines_src:
        _assign(ids, s, g_mach or pgm["id"])
    for s in duplex + vret:
        _assign(ids, s, pgm["id"])
    # FX auxes (stereo, an EMPTY plugin slot) and their return strips; extra auxes mono, unnamed, alternating pre/post
    fx_names = [("rev", _name(names, "fx_reverb")), ("dly", _name(names, "fx_delay"))]
    auxes, fx_returns = [], []
    for k in range(counts["aux"]):
        if k < 2:
            key, label = fx_names[k]
            a = _bus(ids, "aux", key, label, 2)
            a["chain"].insert(0, _mod(ids, key, "plugin"))           # empty slot: uri "" (no plugin shipped)
            auxes.append(a)
            r = _strip(ids, lib, key + "ret", _name(names, "fx_return", name=label), 2, {})
            r["input"] = {"kind": "bus", "bus": a["id"]}
            r["chain"] = [e for e in r["chain"] if e["kind"] != "trim"]
            _assign(ids, r, pgm["id"])
            fx_returns.append(r)
        else:
            auxes.append(_bus(ids, "aux", "aux%d" % (k + 1), _name(names, "aux", n=k + 1), 1))
    for s in sources:
        for k, a in enumerate(auxes):
            _send(ids, s, a["id"], pre=(k >= 2 and k % 2 == 0))      # FX sends POST-fader
    mms = _mixminus_on(ids, names, duplex + vret, counts["mixminus"], pgm["id"])
    mtx_names = [("air", _name(names, "mtx_air")), ("rec", _name(names, "mtx_rec")), ("web", _name(names, "mtx_web"))]
    mtx = [_matrix(ids, mtx_names[k][1] if k < 3 else _name(names, "matrix", n=k + 1),
                   mtx_names[k][0] if k < 3 else "mtx%d" % (k + 1), pgm["id"]) for k in range(counts["matrices"])]
    z_labels = (_name(names, "zone_plateau"), _name(names, "zone_machines"))
    lst = _listens(ids, names, counts["listens"], pgm["id"], zone_labels=z_labels)
    # VCAs: Micros, Machines, Général (parent of both), extra « VCA n »
    vdefs = [("mics", _name(names, "vca_mics")), ("machines", _name(names, "vca_machines")), ("all", _name(names, "vca_all"))]
    vcas = []
    for k in range(counts["vcas"]):
        key, label = vdefs[k] if k < 3 else ("vca%d" % (k + 1), _name(names, "vca", n=k + 1))
        vcas.append({"id": ids(cm.PREFIX_VCA, key), "label": label, "short": "", "level_db": 0.0, "mute": False, "vcas": []})
    v_mics = vcas[0]["id"] if len(vcas) >= 1 else None
    v_mach = vcas[1]["id"] if len(vcas) >= 2 else None
    if len(vcas) >= 3:
        vcas[0]["vcas"] = [vcas[2]["id"]]
        vcas[1]["vcas"] = [vcas[2]["id"]]
    for s in mics:
        s["vcas"] = [v_mics] if v_mics else []
    for s in machines_src:
        s["vcas"] = [v_mach] if v_mach else []
    # automix: every mic
    if mics:
        am = ids(cm.PREFIX_AUTOMIX, "mics")
        d["automix_groups"] = [{"id": am, "label": _name(names, "automix"), "on": True, "mode": "share"}]   # in service, pure sharing (operator, 0.4.141)
        for s in mics:
            s["automix"] = am
    d["strips"] = plateau_src + machines_src + fx_returns
    d["buses"] = [pgm] + groups + auxes + mtx + mms + lst
    d["vcas"] = vcas
    if mms:
        d["talkback"] = {"input": {"kind": "flow", "flow": "", "channels": [0]}, "level_db": 0.0, "dim_db": -20.0}
    # zones: Plateau owns the general things (PGM, matrices, N-1, Général, FX), Machines its strips and buses
    plateau = ([s["id"] for s in plateau_src + fx_returns] + [pgm["id"]] + [g["id"] for g in groups if g["id"] != g_mach]
               + [a["id"] for a in auxes] + [m["id"] for m in mtx + mms] + ([lst[0]["id"]] if lst else [])
               + [v["id"] for v in vcas if v["id"] != v_mach])
    machines = ([s["id"] for s in machines_src] + ([g_mach] if g_mach else []) + ([lst[1]["id"]] if len(lst) > 1 else [])
                + ([v_mach] if v_mach else []))
    d["zones"] = [{"id": ids(cm.PREFIX_ZONE, "plateau"), "label": z_labels[0], "members": plateau},
                  {"id": ids(cm.PREFIX_ZONE, "machines"), "label": z_labels[1], "members": machines}]
    return d


LIB_CACHE = {"lib": None}
_BUILDERS = {"standard": lambda n, c, p: _generic_raw(n, c, p, "standard"), "blank": _blank_raw, "duo": _duo_raw}


def _lib(library):
    if library is None:
        library = LIB_CACHE["lib"] or cm.load_library()
    LIB_CACHE["lib"] = library
    return library


def build(model=DEFAULT_MODEL, library=None, counts=None, procs=None, names=None, flows_in=None, flows_out=None):
    """Canonical, VALIDATED document of a built-in model. `counts` / `procs` override the model's (clamped);
    `flows_in` / `flows_out` = numbers of 8-channel MXL flows the console declares (the model's when None).
    No strip is patched. TemplateError if the model is unknown or the result does not validate (a bug: the guards
    build every model)."""
    lib = _lib(library)
    if model not in _BUILDERS:
        raise TemplateError("unknown_model", model=model, models=list(MODEL_ORDER))
    raw = _BUILDERS[model](names, clamp_counts(counts, model), clamp_procs(procs, model))
    _declare_flows(_Ids_from(raw), names, raw, clamp_flows(flows_in, MODELS[model]["flows_in"]),
                   clamp_flows(flows_out, MODELS[model]["flows_out"]))
    return finish(raw, lib)


def _Ids_from(doc):
    ids = _Ids()
    def walk(o):
        if isinstance(o, dict):
            if isinstance(o.get("id"), str):
                ids.taken.add(o["id"])
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)
    walk(doc)
    return ids


def finish(raw, library):
    d = cm.canonicalize(raw, library)
    d.pop(SETUP_FIELD, None)
    errs = cm.validate(d, library)
    if errs:
        raise TemplateError("invalid_template", errors=errs[:20])
    return d


# ── saved consoles: recall options, template capture ─────────────────────────────────
def neutralize(doc, library):
    """Settings of a (canonical) document brought back to NEUTRAL, the structure untouched: module params to the library
    defaults + NEUTRAL (structural params — plugin uri, latency, stereo link — kept; a plugin's values and state
    dropped), faders / trims / pans / input gains at 0 (trim polarity normal), strips muted and buses open, sends at −∞ (assignments stay at
    0 dB, the model's rule), matrix sources at 0 dB on, VCAs at 0 dB open, monitors at their defaults, generators off,
    scenes and recall protections removed. Labels, colours, zones and wiring are not settings: kept."""
    d = copy.deepcopy(doc)
    lib = library

    def chain(items, is_strip):
        for e in items or []:
            if not isinstance(e, dict):
                continue
            if e.get("kind") == "module":
                spec = lib["modules"].get(e.get("type")) or {}
                old = e.get("params") or {}
                new = {}
                for k, ps in (spec.get("params") or {}).items():
                    if ps.get("structure") and k in old:
                        new[k] = old[k]
                    elif ps.get("type") == "group":
                        new[k] = {kk: vv["default"] for kk, vv in ps["params"].items()}
                    else:
                        new[k] = ps.get("default")
                if e.get("type") == "plugin":
                    new["state"], new["values"] = "", {}
                new.update(_neutral(e.get("type"), lib))
                e["params"] = new
            elif e.get("kind") == "trim":
                e["params"] = dict(e.get("params") or {}, gain_db=0.0, invert=False)
            elif e.get("kind") == "fader":
                e["params"] = dict(e.get("params") or {}, gain_db=0.0)
            elif e.get("kind") == "pan":
                e["params"] = dict(e.get("params") or {}, pos=0.0)
            elif e.get("kind") == "mute":
                e["params"] = dict(e.get("params") or {}, on=bool(is_strip))
    kinds = {b.get("id"): b.get("kind") for b in d.get("buses") or [] if isinstance(b, dict)}
    for s in d.get("strips") or []:
        chain(s.get("chain"), True)
        for o in s.get("direct_outs") or []:
            chain((o or {}).get("chain"), False)
        if isinstance(s.get("mixminus_out"), dict):
            chain(s["mixminus_out"].get("chain"), False)
            s["mixminus_out"]["talk"] = False
        for k in ("input", "input_b"):
            if isinstance(s.get(k), dict):
                s[k]["gain_db"] = 0.0
        s["input_active"] = "a"
        for x in s.get("sends") or []:
            if isinstance(x, dict):
                x["level_db"] = 0.0 if kinds.get(x.get("bus")) in cm.ASSIGN_KINDS else MINUS_INF_DB
                x["on"] = True
        if isinstance(s.get("gen"), dict):
            s["gen"]["on"] = False
        if s.get("automix"):
            s["automix_weight"] = lib["fields"]["automix_weight"]["default"]
            s["automix_mode"] = lib["fields"]["automix_mode"]["default"]
    for b in d.get("buses") or []:
        chain(b.get("chain"), False)
        if isinstance(b.get("gen"), dict):
            b["gen"]["on"] = False
        for q in b.get("sources") or []:
            if isinstance(q, dict):
                q["level_db"], q["on"] = 0.0, True
        if b.get("kind") == cm.LISTEN:
            for f in cm.LISTEN_FIELDS:
                b[f] = lib["fields"]["listen." + f]["default"]
            b["solo"] = {}
    for v in d.get("vcas") or []:
        if isinstance(v, dict):
            v["level_db"], v["mute"] = 0.0, False
    for g in d.get("automix_groups") or []:
        if isinstance(g, dict):
            for f in cm.AUTOMIX_FIELDS:
                if f != "mode":                   # the LAW of the group is a choice of structure, kept (0.4.141)
                    g[f] = lib["fields"]["automix_group." + f]["default"]
    if isinstance(d.get("talkback"), dict):
        d["talkback"]["level_db"] = lib["fields"]["talkback.level_db"]["default"]
        d["talkback"]["dim_db"] = lib["fields"]["talkback.dim_db"]["default"]
    for k in cm.SCENE_FIELDS:
        d.pop(k, None)
    return d


def from_saved(doc, library=None, settings=True, wiring=True, zones=True, flows=None):
    """A saved console (show or template document) made ready to apply as THIS console's structure.
    settings False → neutral settings (cf. neutralize); wiring False → every input port unwired; wiring True with
    `flows` (names present here) → a port whose flow is not among them is unwired (no error); zones False → none.
    Returns the canonical, validated document (TemplateError otherwise)."""
    lib = _lib(library)
    if not isinstance(doc, dict) or not isinstance(doc.get("strips", []), list):
        raise TemplateError("bad_document")
    d = cm.canonicalize(copy.deepcopy(doc), lib)
    d.pop("version", None)
    d.pop(SETUP_FIELD, None)
    flows = set(flows) if flows is not None else None
    for p in d.get("inputs") or []:
        if isinstance(p, dict) and p.get("flow") and (not wiring or (flows is not None and p["flow"] not in flows)):
            p["flow"] = ""
    if not zones:
        d["zones"] = []
    if not settings:
        d = neutralize(d, lib)
    return finish(d, lib)


def as_template(doc, library=None):
    """What « save as template » stores: the STRUCTURE (zones included), neutral settings, no wired flow."""
    return from_saved(doc, library, settings=False, wiring=False, zones=True)


# ── « Mes modèles » adjusted (0.4.142): the same −/+ dimensions as the built-in models ─────────────
# Starting from a SAVED template, the wizard asks for target counts; the document is changed DETERMINISTICALLY:
#   + a new element copies the template's OWN convention for its kind — the last element of that kind is the example
#     (processing chain, sends and their taps, assignments, VCA, automix group, zone membership; a strip of the other
#     width when none of this width exists) — or the built-in defaults (Standard) when the template has no example;
#   − elements are taken FROM THE END (document order, return strips never counted as inputs), and whatever referred
#     to a removed element (sends, N-1 outputs, return strips, feeds, keys, patch, zones, VCA members…) is cleaned AND
#     REPORTED: `removed[].impacts`, shown in the wizard before anything is created.
# Pure, like the rest of this module; the result is canonicalised and validated by finish().
ADJUST_KEYS = COUNT_KEYS + ("flows_in", "flows_out")
_BUS_OF = {"aux": "aux", "groups": "group", "mixminus": "mixminus", "matrices": "matrix", "listens": cm.LISTEN}
_LABEL_NUM = re.compile(r"^(.*?)(\d+)$")


def _is_return(s):
    return (s.get("input") or {}).get("kind") == "bus"


def _sources(d, width=None):
    return [s for s in d.get("strips") or [] if isinstance(s, dict) and not _is_return(s)
            and (width is None or s.get("width", 1) == width)]


def counts_of(doc):
    """The template's own dimensions, in the wizard's terms (COUNT_KEYS + flows_in / flows_out)."""
    buses = [b for b in doc.get("buses") or [] if isinstance(b, dict)]
    out = {"mono": len(_sources(doc, 1)), "stereo": len(_sources(doc, 2)), "vcas": len(doc.get("vcas") or []),
           "flows_in": len(doc.get("inputs") or []), "flows_out": len(doc.get("outputs") or [])}
    for k, kind in _BUS_OF.items():
        out[k] = sum(1 for b in buses if b.get("kind") == kind)
    return out


def adjust_limits(base):
    """Bounds of each dimension for a template: COUNT_LIMITS / FLOWS_MAX, widened to what the template already has."""
    lim = {k: [lo, max(hi, base.get(k, 0))] for k, (lo, hi) in COUNT_LIMITS.items()}
    for k in ("flows_in", "flows_out"):
        lim[k] = [0, max(FLOWS_MAX, base.get(k, 0))]
    return lim


def _series(labels, taken, fallback):
    """Next label of a series, from the labels of the kind in document order: the LAST numbered one gives the series
    (« Lecteur 7 », then « Cartouchier » → « Lecteur 8 »), continued after the highest number of that prefix; none
    numbered → `fallback(k)` (the built-in name), k raised until the label is free."""
    label = next((x for x in reversed(list(labels)) if _LABEL_NUM.match(x or "")), "")
    m = _LABEL_NUM.match(label or "")
    if m:
        pre, n = m.group(1), int(m.group(2))
        for t in taken:
            mm = _LABEL_NUM.match(t or "")
            if mm and mm.group(1) == pre:
                n = max(n, int(mm.group(2)))
        return (pre + str(n + 1))[:80]
    lab, k = fallback(1), 1
    while lab in taken:
        k += 1
        lab = fallback(k)
    return lab[:80]


def _clone(ids, ex, prefix, key):
    """Deep copy of `ex` with a fresh id (prefix + key) and fresh ids for everything inside it; references INSIDE the
    copy (taps, mirrors) follow, references outside (buses, VCA, automix group) are kept."""
    c = copy.deepcopy(ex)
    old_key = str(ex.get("id", ""))[len(prefix):]
    new_id = ids(prefix, key)
    new_key = new_id[len(prefix):]
    idmap = {ex.get("id"): new_id}

    def regen(o, top):
        if isinstance(o, dict):
            if not top and isinstance(o.get("id"), str) and len(o["id"]) > 2 and o["id"][1] == "_":
                p, rest = o["id"][:2], o["id"][2:]
                rest = new_key + rest[len(old_key):] if old_key and rest.startswith(old_key) else new_key + rest
                nid = ids(p, rest)
                idmap[o["id"]] = nid
                o["id"] = nid
            for k, v in o.items():
                if k != "id":
                    regen(v, False)
        elif isinstance(o, list):
            for v in o:
                regen(v, False)
    regen(c, True)
    c["id"] = new_id

    def remap(o):
        if isinstance(o, dict):
            for k, v in list(o.items()):
                if k != "id" and isinstance(v, str) and v in idmap:
                    o[k] = idmap[v]
                else:
                    remap(v)
        elif isinstance(o, list):
            for i, v in enumerate(o):
                if isinstance(v, str) and v in idmap:
                    o[i] = idmap[v]
                else:
                    remap(v)
    for k, v in c.items():
        if k != "id":
            remap(v)
    return c


def _join_zones(d, ex_id, new_id):
    for z in d.get("zones") or []:
        if isinstance(z, dict) and ex_id in (z.get("members") or []):
            z["members"].append(new_id)


def _insert_after(lst, anchor, item):
    i = next((n for n, x in enumerate(lst) if x is anchor), None)
    lst.insert(len(lst) if i is None else i + 1, item)


def _master(d):
    return next((b for b in d.get("buses") or [] if b.get("kind") == "master"), None)


def _unpatched_input(width):
    return {"kind": "flow", "src": "", "flow": "", "channels": [0, 1] if width == 2 else [0], "gain_db": 0.0}


def _add_strip(d, ids, lib, names, width, added):
    taken = {s.get("label") for s in d.get("strips") or []}
    same, other = _sources(d, width), _sources(d, 3 - width)
    ex = (same or other or [None])[-1]
    label = _series([x.get("label") for x in same or other], taken, lambda k: _name(names, "input", n=len(_sources(d)) + k))
    if ex is None:                                   # nothing to copy: the built-in Standard strip and sends
        s = _strip(ids, lib, "in%d" % (len(_sources(d)) + 1), label, width, MODELS["standard"]["procs"])
        m = _master(d)
        if m:
            _assign(ids, s, m["id"])
        for k, a in enumerate(b for b in d.get("buses") or [] if b.get("kind") == "aux"):
            _send(ids, s, a["id"], pre=(k % 2 == 0))
        at = next((i for i, x in enumerate(d["strips"]) if _is_return(x)), len(d["strips"]))
        d["strips"].insert(at, s)
        added.append({"kind": "mono" if width == 1 else "stereo", "label": label, "example": None})
        return
    s = _clone(ids, ex, cm.PREFIX_STRIP, label)
    s.update(label=label, short="", width=width, input=_unpatched_input(width), input_active="a", direct_outs=[],
             mixminus_out=None)
    for k in ("input_b", "afv", "pfl"):
        s.pop(k, None)
    if width == 1:
        s.pop("input_mode", None)
    s["sends"] = [x for x in s.get("sends") or [] if isinstance(x, dict) and not x.get("mirror")]
    for e in s.get("chain") or []:                   # an insert's return arrives unpatched, like the input
        if isinstance(e, dict) and isinstance(e.get("return"), dict):
            e["return"] = dict(e["return"], src="", flow="")
    _insert_after(d["strips"], (same or [ex])[-1], s)
    _join_zones(d, ex["id"], s["id"])
    added.append({"kind": "mono" if width == 1 else "stereo", "label": label, "example": ex.get("label") or ex["id"]})


def _add_bus(d, ids, names, key, added):
    kind = _BUS_OF[key]
    buses = d["buses"]
    same = [b for b in buses if b.get("kind") == kind]
    ex = same[-1] if same else None
    taken = {b.get("label") for b in buses}
    n = len(same) + 1
    fb = {"aux": lambda k: _name(names, "aux", n=n + k - 1), "groups": lambda k: _name(names, "group", n=n + k - 1),
          "mixminus": lambda k: _name(names, "mixminus", n=n + k - 1), "matrices": lambda k: _name(names, "matrix", n=n + k - 1),
          "listens": lambda k: _name(names, "listen_n", n=n + k - 1)}[key]
    label = _series([x.get("label") for x in same], taken, fb)
    m = _master(d)
    if ex is None:
        if kind == "aux":
            b = _bus(ids, "aux", label, label, 1)
        elif kind == "group":
            b = _bus(ids, "group", label, label, 2, route_to=[m["id"]] if m else [])
        elif kind == "mixminus":
            b = _bus(ids, "mixminus", label, label, 2, follow=m["id"] if m else None)
        elif kind == "matrix":
            b = _bus(ids, "matrix", label, label, 2, sources=[{"bus": m["id"], "level_db": 0.0, "on": True}] if m else [])
        else:
            b = _bus(ids, cm.LISTEN, label, label, 2, fallback=m["id"] if m else "")
    else:
        b = _clone(ids, ex, cm.PREFIX_BUS, label)
        b.update(label=label, short="")
        for k in ("afv",):
            b.pop(k, None)
        if "expose" in b:
            b["expose"] = False
        if kind == cm.LISTEN:
            b["solo"] = {}
        if kind == "mixminus":
            b["chain"] = []
    buses.insert(len(buses) if ex is None else buses.index(ex) + 1, b)
    if ex is not None:
        _join_zones(d, ex["id"], b["id"])
    if kind == "aux":                                # an aux is available everywhere: its sends, at −∞
        k_aux = len(same)
        for s in d.get("strips") or []:
            ref = next((x for x in s.get("sends") or [] if isinstance(x, dict) and ex and x.get("bus") == ex["id"]), None)
            if ex is not None and ref is None:
                continue                             # the template's convention: no send where the example has none
            if ex is None and _is_return(s):
                continue
            if ref is not None:
                s["sends"].append({"id": ids(cm.PREFIX_SEND, s["id"][2:] + b["id"][2:]), "bus": b["id"],
                                   "after": ref.get("after"), "level_db": MINUS_INF_DB, "on": True})
            else:
                _send(ids, s, b["id"], pre=(k_aux % 2 == 0))
    if kind == "mixminus":                           # fed by the next strip without an N-1 output (stereo first)
        free = [s for s in _sources(d, 2) + _sources(d, 1) if not s.get("mixminus_out")]
        tpl_out = next((s.get("mixminus_out") for s in d.get("strips") or []
                        if ex and (s.get("mixminus_out") or {}).get("bus") == ex["id"]), None)
        if free:
            mo = copy.deepcopy(tpl_out) if isinstance(tpl_out, dict) else {"chain": [], "compensation": "minimal"}
            mo.update(bus=b["id"], talk=False)
            mo["chain"] = []
            free[0]["mixminus_out"] = mo
        if not isinstance(d.get("talkback"), dict):
            d["talkback"] = {"input": {"kind": "flow", "flow": "", "channels": [0]}, "level_db": 0.0, "dim_db": -20.0}
    added.append({"kind": key, "label": label, "example": (ex.get("label") or ex["id"]) if ex else None,
                  "unassigned": kind == "mixminus" and not any((s.get("mixminus_out") or {}).get("bus") == b["id"]
                                                              for s in d.get("strips") or [])})


def _add_vca(d, ids, names, added):
    vcas = d.setdefault("vcas", [])
    ex = vcas[-1] if vcas else None
    label = _series([v.get("label") for v in vcas], {v.get("label") for v in vcas},
                    lambda k: _name(names, "vca", n=len(vcas) + k))
    v = {"id": ids(cm.PREFIX_VCA, label), "label": label, "short": "", "level_db": 0.0, "mute": False,
         "vcas": list(cm.vca_parents(ex)) if ex else []}
    if ex is not None and ex.get("color"):
        v["color"] = ex["color"]
    vcas.append(v)
    if ex is not None:
        _join_zones(d, ex["id"], v["id"])
    added.append({"kind": "vcas", "label": label, "example": (ex.get("label") or ex["id"]) if ex else None})


def _add_flow(d, ids, names, side, added):
    lst = d.setdefault("inputs" if side == "flows_in" else "outputs", [])
    ex = lst[-1] if lst else None
    key = "flow_in" if side == "flows_in" else "flow_out"
    label = _series([x.get("label") for x in lst], {x.get("label") for x in lst}, lambda k: _name(names, key, n=len(lst) + k))
    if side == "flows_in":
        lst.append({"id": ids(cm.PREFIX_INPUT, "in%d" % (len(lst) + 1)), "label": label, "short": "", "flow": ""})
    else:
        lst.append({"id": ids(cm.PREFIX_OUTPUT, "out%d" % (len(lst) + 1)), "label": label, "short": "",
                    "channels": cm.OUT_CHANNELS, "patch": []})
    added.append({"kind": side, "label": label, "example": (ex.get("label") or ex["id"]) if ex else None})


def _imp(out, code, n=None, labels=None):
    """Add an impact to `out`; one entry per code (counts added, labels joined)."""
    if not (n or labels):
        return
    n = n if n is not None else len(labels)
    had = next((x for x in out if x["code"] == code), None)
    if had is None:
        out.append({"code": code, "n": n, "labels": list(labels or [])[:8]})
        return
    had["n"] += n
    had["labels"] = (had["labels"] + [x for x in labels or [] if x not in had["labels"]])[:8]


def _lab(o):
    return o.get("label") or o.get("id")


def _drop_patch(d, ids_):
    """Patch entries of the output flows whose source is one of `ids_` (or a signal under it) — removed, counted."""
    n = 0
    for o in d.get("outputs") or []:
        keep = []
        for x in o.get("patch") or []:
            src = (x or {}).get("src", "") if isinstance(x, dict) else ""
            if any(src == i or src.startswith(i + "/") for i in ids_):
                n += 1
            else:
                keep.append(x)
        o["patch"] = keep
    return n


def _drop_keys(d, rid):
    n = 0
    for o in (d.get("strips") or []) + (d.get("buses") or []):
        for e in o.get("chain") or []:
            k = e.get("key") if isinstance(e, dict) else None
            if isinstance(k, dict) and k.get("kind") == "signal" and k.get("src") == rid:
                e["key"] = ({"kind": "flow", "src": "", "channels": [0]} if e.get("type") in cm.KEY_REQUIRED
                            else {"kind": "self"})
                n += 1
    return n


def _drop_common(d, rid, impacts):
    zs = [z for z in d.get("zones") or [] if rid in (z.get("members") or [])]
    for z in zs:
        z["members"] = [m for m in z["members"] if m != rid]
    for b in d.get("buses") or []:
        if isinstance(b.get("solo"), dict):
            b["solo"].pop(rid, None)
    _imp(impacts, "keys", _drop_keys(d, rid))
    _imp(impacts, "zones", labels=[_lab(z) for z in zs])


def _remove_strip(d, s):
    impacts = []
    d["strips"] = [x for x in d["strips"] if x is not s]
    _imp(impacts, "patch", _drop_patch(d, [s["id"]]))
    if s.get("mixminus_out"):
        b = next((x for x in d.get("buses") or [] if x.get("id") == s["mixminus_out"].get("bus")), None)
        _imp(impacts, "nm_out", labels=[_lab(b)] if b else [s["mixminus_out"].get("bus")])
    if s.get("direct_outs"):
        _imp(impacts, "directs", len(s["direct_outs"]))
    _drop_common(d, s["id"], impacts)
    return impacts


def _remove_bus(d, b):
    impacts, bid = [], b["id"]
    d["buses"] = [x for x in d["buses"] if x is not b]
    sends = [s for s in d.get("strips") or [] if any(isinstance(x, dict) and x.get("bus") == bid for x in s.get("sends") or [])]
    nm = [s for s in d.get("strips") or [] if (s.get("mixminus_out") or {}).get("bus") == bid]
    rets = [s for s in d.get("strips") or [] if any((s.get(k) or {}).get("kind") == "bus" and s[k].get("bus") == bid
                                                    for k in ("input", "input_b"))]
    feeds = [x for x in d["buses"] if bid in (x.get("route_to") or []) or x.get("fallback") == bid or x.get("follow") == bid
             or any(isinstance(q, dict) and q.get("bus") == bid for q in x.get("sources") or [])]
    # its RETURN strips go with it (an FX aux and its return are one thing; left behind, a return would become an
    # unpatched input and change the inputs' count) — said, with what they took along
    ret_impacts = []
    for s in [s for s in rets if (s.get("input") or {}).get("kind") == "bus" and s["input"].get("bus") == bid]:
        ret_impacts += _remove_strip(d, s)
    for s in d.get("strips") or []:
        s["sends"] = [x for x in s.get("sends") or [] if not (isinstance(x, dict) and x.get("bus") == bid)]
        if (s.get("mixminus_out") or {}).get("bus") == bid:
            s["mixminus_out"] = None
        for k in ("input", "input_b"):
            if (s.get(k) or {}).get("kind") == "bus" and s[k].get("bus") == bid:
                s[k] = dict(_unpatched_input(s.get("width", 1)), gain_db=s[k].get("gain_db", 0.0))
        if b.get("kind") == cm.LISTEN:
            s["pfl"] = False
    for x in d["buses"]:
        if x.get("route_to"):
            x["route_to"] = [t for t in x["route_to"] if t != bid]
        if x.get("sources"):
            x["sources"] = [q for q in x["sources"] if not (isinstance(q, dict) and q.get("bus") == bid)]
        if x.get("fallback") == bid:
            x["fallback"] = ""
        if x.get("follow") == bid:
            x["follow"] = None
        if b.get("kind") == cm.LISTEN and "pfl" in x:
            x["pfl"] = False
    _imp(impacts, "sends", len(sends))
    _imp(impacts, "nm_outs", len(nm))
    gone = [s for s in rets if (s.get("input") or {}).get("kind") == "bus" and s["input"].get("bus") == bid]
    _imp(impacts, "returns_removed", labels=[_lab(s) for s in gone])
    _imp(impacts, "returns", labels=[_lab(s) for s in rets if s not in gone])      # input B only: unwired
    for i in ret_impacts:
        _imp(impacts, i["code"], i["n"], i["labels"])
    _imp(impacts, "feeds", labels=[_lab(x) for x in feeds])
    _imp(impacts, "patch", _drop_patch(d, [bid]))
    _drop_common(d, bid, impacts)
    return impacts


def _remove_vca(d, v):
    impacts, vid = [], v["id"]
    d["vcas"] = [x for x in d["vcas"] if x is not v]
    members = 0
    for o in (d.get("strips") or []) + (d.get("buses") or []):
        ps = cm.vca_parents(o)
        if vid in ps:
            o.pop("vca", None)
            o["vcas"] = [p for p in ps if p != vid]
            members += 1
    children = []
    for x in d["vcas"]:                              # its children climb to its parents
        ps = cm.vca_parents(x)
        if vid in ps:
            x.pop("vca", None)
            x["vcas"] = [p for p in ps if p != vid] + [p for p in cm.vca_parents(v) if p not in ps and p != x["id"]]
            children.append(_lab(x))
    _imp(impacts, "vca_members", members)
    _imp(impacts, "vca_children", labels=children)
    _drop_common(d, vid, impacts)
    return impacts


def _remove_flow(d, side, o):
    impacts, oid = [], o["id"]
    if side == "flows_out":
        d["outputs"] = [x for x in d["outputs"] if x is not o]
        _imp(impacts, "flow_patch", len(o.get("patch") or []))
        return impacts
    d["inputs"] = [x for x in d["inputs"] if x is not o]
    users = []

    def clear(inp, who):
        if isinstance(inp, dict) and inp.get("src") == oid:
            inp["src"], inp["flow"] = "", ""
            users.append(who)
    for s in d.get("strips") or []:
        clear(s.get("input"), _lab(s))
        clear(s.get("input_b"), _lab(s))
        for e in s.get("chain") or []:
            if isinstance(e, dict):
                clear(e.get("return"), _lab(s))
                clear(e.get("key") if (e.get("key") or {}).get("kind") == "flow" else None, _lab(s))
    for b in d.get("buses") or []:
        for e in b.get("chain") or []:
            if isinstance(e, dict):
                clear(e.get("key") if (e.get("key") or {}).get("kind") == "flow" else None, _lab(b))
        for x in b.get("externals") or []:
            if isinstance(x, dict):
                clear(x.get("input"), _lab(b))
    if isinstance(d.get("talkback"), dict):
        clear(d["talkback"].get("input"), "talkback")
    _imp(impacts, "port_users", labels=sorted(set(users)))
    return impacts


def adjust(doc, targets, library=None, names=None):
    """The (canonical) template `doc` brought to the dimensions `targets` ({key: count} of ADJUST_KEYS; a missing key
    keeps the template's). Returns (validated document, report {base, counts, limits, added[], removed[]}).
    TemplateError if a count is not a number or the result does not validate."""
    lib = _lib(library)
    d = copy.deepcopy(doc)
    for k in ("strips", "buses", "vcas", "inputs", "outputs", "zones"):
        d.setdefault(k, [])
    base = counts_of(d)
    lim = adjust_limits(base)
    want = dict(base)
    for k, v in (targets or {}).items():
        if k not in ADJUST_KEYS or isinstance(v, bool) or not isinstance(v, (int, float)):
            raise TemplateError("bad_count", key=k)
        want[k] = max(lim[k][0], min(lim[k][1], int(v)))
    ids = _Ids_from(d)
    added, removed = [], []

    def rm(kind, o, impacts):
        removed.append({"kind": kind, "id": o.get("id"), "label": _lab(o), "impacts": impacts})
    # removals first, from the end of each kind
    for key, w in (("mono", 1), ("stereo", 2)):
        while len(_sources(d, w)) > want[key]:
            s = _sources(d, w)[-1]
            rm(key, s, _remove_strip(d, s))
    for key, kind in _BUS_OF.items():
        while sum(1 for b in d["buses"] if b.get("kind") == kind) > want[key]:
            b = [x for x in d["buses"] if x.get("kind") == kind][-1]
            rm(key, b, _remove_bus(d, b))
    while len(d["vcas"]) > want["vcas"]:
        v = d["vcas"][-1]
        rm("vcas", v, _remove_vca(d, v))
    for side, coll in (("flows_in", "inputs"), ("flows_out", "outputs")):
        while len(d[coll]) > want[side]:
            o = d[coll][-1]
            rm(side, o, _remove_flow(d, side, o))
    # additions: strips before auxes (a new aux sends from the new strips too), N-1 after the strips they feed
    for key in ("groups", "matrices", "listens"):
        while sum(1 for b in d["buses"] if b.get("kind") == _BUS_OF[key]) < want[key]:
            _add_bus(d, ids, names, key, added)
    while len(d["vcas"]) < want["vcas"]:
        _add_vca(d, ids, names, added)
    for key, w in (("mono", 1), ("stereo", 2)):
        while len(_sources(d, w)) < want[key]:
            _add_strip(d, ids, lib, names, w, added)
    for key in ("aux", "mixminus"):
        while sum(1 for b in d["buses"] if b.get("kind") == _BUS_OF[key]) < want[key]:
            _add_bus(d, ids, names, key, added)
    for side, coll in (("flows_in", "inputs"), ("flows_out", "outputs")):
        while len(d[coll]) < want[side]:
            _add_flow(d, ids, names, side, added)
    # the mirror sends of the N-1 that follow a bus: seeded here with readable ids — canonicalize would draw random ones,
    # and the same template with the same counts must give the same document (macros, guards)
    for mm in d["buses"]:
        if mm.get("kind") == "mixminus" and mm.get("follow"):
            for s in d["strips"]:
                if not any(isinstance(x, dict) and x.get("bus") == mm["id"] for x in s.get("sends") or []):
                    s.setdefault("sends", []).append({"id": ids(cm.PREFIX_SEND, s["id"][2:] + mm["id"][2:]), "bus": mm["id"]})
    out = finish(d, lib)
    return out, {"base": base, "counts": counts_of(out), "limits": lim, "added": added, "removed": removed}


def summarize(doc):
    """Counts the wizard shows: strips (mono / stereo / return), buses by kind, zones, VCAs, output flows, wired ports."""
    strips = [s for s in doc.get("strips") or [] if isinstance(s, dict)]
    buses = [b for b in doc.get("buses") or [] if isinstance(b, dict)]
    by_kind = {}
    for b in buses:
        by_kind[b.get("kind")] = by_kind.get(b.get("kind"), 0) + 1
    ret = sum(1 for s in strips if (s.get("input") or {}).get("kind") == "bus")
    return {"strips": len(strips), "mono": sum(1 for s in strips if s.get("width", 1) == 1 and (s.get("input") or {}).get("kind") != "bus"),
            "stereo": sum(1 for s in strips if s.get("width", 1) == 2 and (s.get("input") or {}).get("kind") != "bus"),
            "returns": ret, "buses": len(buses), "by_kind": by_kind, "zones": len(doc.get("zones") or []),
            "vcas": len(doc.get("vcas") or []),
            "outputs": len(doc.get("outputs") or []) + sum(1 for b in buses if b.get("expose")),
            "flows_in": sum(1 for p in doc.get("inputs") or [] if isinstance(p, dict)),
            "flows_out": len(doc.get("outputs") or []) + sum(1 for b in buses if b.get("expose")),
            "wired": sum(1 for p in doc.get("inputs") or [] if isinstance(p, dict) and p.get("flow")),
            "patched": sum(1 for s in strips for k in ("input", "input_b")
                           if (s.get(k) or {}).get("kind", "flow") == "flow" and (s.get(k) or {}).get("src"))}


def output_names(doc, hostname=""):
    """[(label, flow name)] of the flows the console will publish (output flows, exposed buses)."""
    out = [(o.get("label") or o["id"], cm.out_flow_name(hostname, o["id"])) for o in doc.get("outputs") or [] if isinstance(o, dict)]
    out += [(b.get("label") or b["id"], cm.out_flow_name(hostname, b["id"])) for b in doc.get("buses") or []
            if isinstance(b, dict) and b.get("expose")]
    return out


def handle(body, library=None, hostname=""):
    """POST /templates/build. Body: {model, counts?, procs?, names?, flows_in?, flows_out?} for a built-in model, or
    {from_doc, settings?, wiring?, zones?, flows?, template?} for a saved console (`template: true` → as_template);
    with `adjust: {key: count}` (ADJUST_KEYS, {} = unchanged) + names? a saved template is brought to those dimensions
    (cf. adjust) and the answer carries `adjust: {base, counts, limits, added, removed}`.
    Nothing is applied. Returns {ok, doc, summary, outputs}; TemplateError otherwise."""
    if not isinstance(body, dict):
        raise TemplateError("bad_request")
    if isinstance(body.get("from_doc"), dict):
        if body.get("template") is True:
            d = as_template(body["from_doc"], library)
        else:
            fl = body.get("flows")
            if fl is not None and not (isinstance(fl, list) and all(isinstance(x, str) for x in fl)):
                raise TemplateError("bad_flows")
            d = from_saved(body["from_doc"], library, settings=body.get("settings") is not False,
                           wiring=body.get("wiring") is not False, zones=body.get("zones") is not False, flows=fl)
            if isinstance(body.get("adjust"), dict):      # « Mes modèles » with the −/+ dimensions
                names = body.get("names") if isinstance(body.get("names"), dict) else None
                d, rep = adjust(d, body["adjust"], library, names)
                return {"ok": True, "doc": d, "summary": summarize(d), "adjust": rep,
                        "outputs": [{"label": lab, "flow": f} for lab, f in output_names(d, hostname)]}
    else:
        names = body.get("names") if isinstance(body.get("names"), dict) else None
        d = build(str(body.get("model") or DEFAULT_MODEL), library, counts=body.get("counts"), procs=body.get("procs"),
                  names=names, flows_in=body.get("flows_in"), flows_out=body.get("flows_out"))
    return {"ok": True, "doc": d, "summary": summarize(d),
            "outputs": [{"label": lab, "flow": f} for lab, f in output_names(d, hostname)]}
