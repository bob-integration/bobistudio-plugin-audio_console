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
    dropped), faders / trims / pans / input gains at 0, strips muted and buses open, sends at −∞ (assignments stay at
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
            elif e.get("kind") in ("fader", "trim"):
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
    {from_doc, settings?, wiring?, zones?, flows?, template?} for a saved console (`template: true` → as_template).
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
    else:
        names = body.get("names") if isinstance(body.get("names"), dict) else None
        d = build(str(body.get("model") or DEFAULT_MODEL), library, counts=body.get("counts"), procs=body.get("procs"),
                  names=names, flows_in=body.get("flows_in"), flows_out=body.get("flows_out"))
    return {"ok": True, "doc": d, "summary": summarize(d),
            "outputs": [{"label": lab, "flow": f} for lab, f in output_names(d, hostname)]}
