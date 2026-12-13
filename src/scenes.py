# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Scenes of the audio console: capture, recall plan, fade law (docs/chantiers/CONSOLE_MEMOIRES.md, 2026-10-17).

A scene is the console's VALUES, not its structure: everything `Plan.set` accepts hot (faders, mutes, pans, trims,
sends level + on, EQ, dynamics, filters, generator, VCA level / mute, A/B input choice, module / plugin bypass,
third-party plugin parameters by symbol, automix) plus labels and colors (written in place, no recompile).
Momentary or personal states are never captured: PFL / solo, talkback, monitoring controls, AFV open / follow
(driven by the orchestrator), the meter point. A node's own AFV TRANSITION (2026-10-18) is a value and is captured.

Stored shape, in `doc.scenes[]` (cf. console_model._canon_scenes):
    {id "q_…", number, name, fade_ms, switch_at "end"|"start", scope null|[ids],
     values: {"strips.<sid>": {"<relative path>": v}, "buses.<bid>": {…}, "vcas.<vid>": {…}, "automix_groups.<aid>": {…}},
     sends:  {"<sid>": {"<bus id>": {"on": bool, "level_db"?: dB}}},     # keyed by BUS: survives a send re-created
     labels: {"<id>": {"label", "short", "color"}}}

Pure functions (no I/O, no thread): the runtime (runtime.Console.scene_*) owns locking, the fade thread and the
document writes. Codes in reports are stable strings, translated by the interface.
"""
try:
    from . import console_model as cm
except ImportError:
    import console_model as cm

COLLS = ("strips", "buses", "vcas", "automix_groups")
LABEL_FIELDS = ("label", "short", "color")
DB_FLOOR = -100.0            # at or below: "-inf" side of a fader / send (the wire floor is -120)
DB_FADE_FROM = -80.0         # a fade from / to -inf travels from / to -80 dB, linear in dB (fader-like), then lands exact
MODULE_TOOL = {"eq4": "eq", "comp": "dyn", "gate": "dyn", "limiter": "dyn", "limiter_tp": "dyn", "filter": "filter", "gain": "gain",
               "delay": "gain", "plugin": "plugins"}
ELEMENT_TOOL = {"fader": "fader", "mute": "mute", "pan": "pan", "trim": "trim", "insert": "inserts"}


class SceneError(Exception):
    """A refused scene operation: stable `code` (translated by the interface), HTTP `status`, values in `extra`."""

    def __init__(self, code, status=400, **extra):
        super().__init__(code)
        self.code, self.status, self.extra = code, status, extra


def owner(path):
    """("strips", "s_x") for "strips.s_x.…", None for a console-level path."""
    parts = path.split(".", 2)
    if len(parts) < 3 or parts[0] not in COLLS:
        return None
    return parts[0], parts[1]


def node_index(doc):
    """{id: (collection, object)} of every scene-addressable node, and {element id: (kind, module type)}."""
    nodes, elems = {}, {}
    for coll in COLLS:
        for o in doc.get(coll) or []:
            if isinstance(o, dict) and isinstance(o.get("id"), str):
                nodes[o["id"]] = (coll, o)
    for s in (doc.get("strips") or []) + (doc.get("buses") or []):
        chains = [s.get("chain") or []]
        chains += [d.get("chain") or [] for d in s.get("direct_outs") or []]
        if isinstance(s.get("mixminus_out"), dict):
            chains.append(s["mixminus_out"].get("chain") or [])
        for ch in chains:
            for e in ch:
                if isinstance(e, dict) and e.get("id"):
                    elems[e["id"]] = (e.get("kind"), e.get("type"))
    return nodes, elems


def tool_of(coll, rel, elems):
    """Safe TOOL a relative path belongs to (console_model.SAFE_TOOLS)."""
    head = rel.split(".", 1)[0]
    if coll == "vcas":
        return "mute" if rel == "mute" else "fader"
    if coll == "automix_groups" or head in ("automix_weight", "automix_mode"):
        return "automix"
    if head in ("input", "input_b", "input_active"):
        return "input"
    if head in ("sends", "sources"):
        return "sends"
    if head == "gen":
        return "gen"
    if head in ("direct_outs", "mixminus_out"):
        return "outs"
    if head == "chain":
        kind, typ = elems.get(rel.split(".")[1], (None, None))
        if kind == "module":
            return MODULE_TOOL.get(typ, "gain")
        return ELEMENT_TOOL.get(kind, "gain")
    return "gain"


def excluded(doc, coll, oid, rel):
    """Never part of a scene: momentary / personal / orchestrator-driven states."""
    if rel == "pfl" or rel.startswith("solo.") or rel.endswith("mixminus_out.talk") or rel == "mixminus_out.talk":
        return True
    if rel.startswith("afv."):
        # AFV : `open` / `on` / `ramp_ms` sont pilotés par l'orchestrateur ou par l'exploitant, jamais par une scène.
        # La TRANSITION d'un nœud (2026-10-18) en fait partie : `own`, et ses champs quand il a la sienne (un nœud
        # qui suit la console n'a pas de valeurs propres à rappeler).
        f = rel[4:]
        if f == "own" or f in cm.AFV_TRANSITION:
            o = next((x for x in doc.get(coll) or [] if isinstance(x, dict) and x.get("id") == oid), None)
            return not ((o or {}).get("afv") or {}).get("own")
        return True
    if coll == "buses":
        b = next((x for x in doc.get("buses") or [] if x.get("id") == oid), None)
        if b is not None and b.get("kind") == cm.LISTEN:
            return True                      # a monitoring bus: listening controls are the operator's, not the show's
    return False


def safe_hit(safe, extra, oid, tool):
    tools = set(safe.get(oid) or ()) | set((extra or {}).get(oid) or ())
    return cm.SAFE_ALL in tools or tool in tools


def capture(plan, doc, scope=None):
    """(values, sends, labels) of the live console, limited to node ids in `scope` (None = all)."""
    keep = None if scope is None else set(scope)
    values, sends, labels = {}, {}, {}
    for path in cm.param_paths(doc):
        own = owner(path)
        if own is None:
            continue
        coll, oid = own
        rel = path[len(coll) + len(oid) + 2:]
        if (keep is not None and oid not in keep) or rel.startswith("sends.") or excluded(doc, coll, oid, rel):
            continue
        if plan.param_spec(path) is None:
            continue
        try:
            v = plan.param_value(path)
        except ValueError:
            continue
        values.setdefault("%s.%s" % (coll, oid), {})[rel] = v
    kinds = {b.get("id"): b.get("kind") for b in doc.get("buses") or []}
    for s in doc.get("strips") or []:
        if keep is not None and s["id"] not in keep:
            continue
        for x in s.get("sends") or []:
            if x.get("mirror"):
                continue
            e = {"on": bool(x.get("on", True))}
            if kinds.get(x.get("bus")) not in cm.ASSIGN_KINDS:
                e["level_db"] = float(x.get("level_db", 0.0))
            sends.setdefault(s["id"], {})[x["bus"]] = e
    nodes, _ = node_index(doc)
    for oid, (coll, o) in nodes.items():
        if coll == "automix_groups" or (keep is not None and oid not in keep):
            continue
        labels[oid] = {"label": o.get("label") or "", "short": o.get("short") or "", "color": o.get("color")}
    return values, sends, labels


def glides(spec, path, caps):
    """True if the value travels during the fade, False if it switches (bool, enum, int, plugin toggle / integer)."""
    if not isinstance(spec, dict) or spec.get("type") != "float":
        return False
    parts = path.split(".")
    if "values" in parts and "chain" in parts:            # third-party plugin port: its own description decides
        eid = parts[parts.index("chain") + 1]
        p = ((caps.get(eid) or {}).get("params") or {}).get(parts[-1])
        return p is None or p.get("type") == "float"
    return True


def interp(spec, a, b, t):
    """Value at fraction t (0..1) of a fade a -> b. Frequencies glide geometrically, a dB value going to / from -inf
    travels from -80 dB linearly (as a fader would), everything else linearly. t = 1 lands exactly on b."""
    if t >= 1.0:
        return b
    try:
        a, b = float(a), float(b)
    except (TypeError, ValueError):
        return b
    unit = (spec or {}).get("unit") or ""
    if (unit == "Hz" or (spec or {}).get("scale") == "log") and a > 0 and b > 0:
        return a * (b / a) ** t
    if unit.startswith("dB") and (a <= DB_FLOOR or b <= DB_FLOOR):
        a2, b2 = max(a, DB_FADE_FROM), max(b, DB_FADE_FROM)
        return a2 + (b2 - a2) * t
    return a + (b - a) * t


def plan_recall(plan, doc, scene, safe=None, extra_safe=None, only=None):
    """What a recall would do, without doing it. Returns
        {"glide": [(path, from, to, spec)], "switch": [(path, to)], "labels": [(id, {fields})],
         "report": {"skipped_zone": [ids], "skipped_safe": {id: [tools]}, "missing_sends": [{strip, bus}],
                    "missing": [paths…] (first 20), "missing_count": n, "unchanged": n}}
    `only` (list of ids, from the orchestrator's zone filter) = what the operator may touch; None = everything."""
    safe = safe or {}
    keep = None if only is None else set(only)
    nodes, elems = node_index(doc)
    caps = plan.plugin_caps() if hasattr(plan, "plugin_caps") else {}
    out = {"glide": [], "switch": [], "labels": []}
    zone, safed, miss, miss_sends = set(), {}, [], []
    unchanged = 0

    def gate(oid, tool):
        if keep is not None and oid not in keep:
            zone.add(oid)
            return False
        if safe_hit(safe, extra_safe, oid, tool):
            safed.setdefault(oid, set()).add(tool)
            return False
        return True

    def target(path, v, coll, rel):
        nonlocal unchanged
        spec = plan.param_spec(path)
        if spec is None:
            miss.append(path)
            return
        try:
            cur = plan.param_value(path)
        except ValueError:
            miss.append(path)
            return
        if cur == v:
            unchanged += 1
            return
        if glides(spec, path, caps):
            out["glide"].append((path, cur, v, spec))
        else:
            out["switch"].append((path, v))

    for key, vals in (scene.get("values") or {}).items():
        coll, _, oid = key.partition(".")
        if oid not in nodes or not isinstance(vals, dict):
            miss.extend("%s.%s" % (key, r) for r in (vals or {}))
            continue
        for rel, v in vals.items():
            if excluded(doc, coll, oid, rel) or not gate(oid, tool_of(coll, rel, elems)):
                continue
            target("%s.%s" % (key, rel), v, coll, rel)
    for sid, per_bus in (scene.get("sends") or {}).items():
        st = nodes.get(sid)
        if st is None or st[0] != "strips" or not isinstance(per_bus, dict):
            miss_sends.extend({"strip": sid, "bus": b} for b in per_bus or {})
            continue
        if not gate(sid, "sends"):
            continue
        for bus, e in per_bus.items():
            x = next((y for y in st[1].get("sends") or [] if y.get("bus") == bus and not y.get("mirror")), None)
            if x is None:
                miss_sends.append({"strip": sid, "bus": bus})        # an assignment needs a send: SIGNALED, never created
                continue
            for f in ("on", "level_db"):
                if f in (e or {}):
                    target("strips.%s.sends.%s.%s" % (sid, x["id"], f), e[f], "strips", "sends")
    for oid, lab in (scene.get("labels") or {}).items():
        if oid not in nodes or not isinstance(lab, dict) or not gate(oid, "name"):
            continue
        o = nodes[oid][1]
        diff = {}
        for f in LABEL_FIELDS:
            if f not in lab:
                continue
            if f == "color":                 # closed palette: "" / null = none, an unknown name is never written
                try:
                    c = cm.color_value(lab[f])
                except ValueError:
                    miss.append("%s.%s.color" % (nodes[oid][0], oid))
                    continue
                if o.get("color") != c:
                    diff[f] = c
            elif (o.get(f) or "") != (lab[f] or ""):
                diff[f] = str(lab[f])[:200]
        if diff:
            out["labels"].append((oid, diff))
    out["report"] = {"skipped_zone": sorted(zone), "skipped_safe": {k: sorted(v) for k, v in safed.items()},
                     "missing_sends": miss_sends, "missing": miss[:20], "missing_count": len(miss), "unchanged": unchanged}
    return out


def doc_set(doc, path, value):
    """Writes `value` at an id-addressed path of a plain document copy (lists stepped by `id`, or `bus` for matrix
    sources) — used to show the fade's TARGETS in the persisted /doc. False if the path does not resolve."""
    cur = doc
    parts = path.split(".")
    for p in parts[:-1]:
        if isinstance(cur, list):
            cur = next((x for x in cur if isinstance(x, dict) and (x.get("id") == p or x.get("bus") == p)), None)
        elif isinstance(cur, dict):
            cur = cur.get(p)
        else:
            return False
        if cur is None:
            return False
    if not isinstance(cur, dict):
        return False
    cur[parts[-1]] = value
    return True


def sorted_scenes(doc):
    return sorted([x for x in doc.get("scenes") or [] if isinstance(x, dict)], key=lambda x: x.get("number") or 0)


def find(doc, ident):
    """Scene by id ("q_…") or by number (2, "2.5")."""
    for x in doc.get("scenes") or []:
        if isinstance(x, dict) and x.get("id") == ident:
            return x
    try:
        n = cm.scene_number(float(ident)) if not isinstance(ident, bool) else None
    except (TypeError, ValueError):
        n = None
    if n is None:
        return None
    return next((x for x in doc.get("scenes") or [] if isinstance(x, dict) and x.get("number") == n), None)


def summary(sc):
    """A scene without its values (lists, macros, /state)."""
    vals = sum(len(v) for v in (sc.get("values") or {}).values() if isinstance(v, dict))
    return {"id": sc.get("id"), "number": sc.get("number"), "name": sc.get("name") or "", "fade_ms": sc.get("fade_ms", 0),
            "switch_at": sc.get("switch_at", "end"), "scope": sc.get("scope"), "values": vals,
            "nodes": sorted({k.partition(".")[2] for k in (sc.get("values") or {})} | set(sc.get("sends") or {}))}
