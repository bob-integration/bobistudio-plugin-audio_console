# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Tool memories and copy / paste of the audio console (docs/chantiers/CONSOLE_MEMOIRES.md, lot 2, 2026-10-17).

A TOOL is one processing element of a strip or bus chain: a module (filter, eq4, comp, gate, duck, limiter, delay,
gain, third-party plugin) or the strip's trim. A captured tool is
    {"type": <module type | "trim">, "params": {"<relative path>": value}}                  built-in tools
    {"type": "plugin", "uri": <plugin uri>, "values": {"<symbol>": number}, "state"?: <base64>}   third-party plugin
Relative paths flatten groups ("b1.freq" for the first band of an eq4). The bypass is never captured: switching a tool
in or out is the operator's, not the memory's. Structure parameters (a compressor's stereo `link`) are not captured
either; the plugin `state` is, and pasting it is a STRUCTURE application (the orchestrator does it, console.build).

`paste_plan` is the « best effort » rule, a pure function (tests/verif_console_memoires.py):
  - same tool (same type, or same plugin uri): everything passes;
  - same FAMILY, different shape (two dynamics, two plugins of different uris…): the parameters with the same relative
    path (the same symbol for plugins) pass, the target's other parameters stay as they are (`kept`), the source's
    other parameters are dropped (`ignored`); the interface warns BEFORE pasting and the operator confirms;
  - different families (an EQ onto a compressor, a plugin onto a built-in tool): refused, `incompatible_tools`;
  - every passed value is bounded by the TARGET's spec (modules.json, or the plugin's own port description): what was
    bounded is listed in `clamped`; an enum value the target does not offer is `ignored`;
  - a LATENCY parameter (delay `ms`, limiter `lookahead_ms`) is never changed hot: a different value is listed in
    `latency` and left as is (a latency jump on air would move every aligned output). Same value: nothing to do.
Codes, never sentences: the interface translates.
"""
import base64

MODULE_TOOLS = ("filter", "eq4", "comp", "gate", "duck", "limiter", "limiter_tp", "delay", "gain", "plugin")
ELEMENT_TOOLS = ("trim",)
FAMILY = {"filter": "filter", "eq4": "eq", "comp": "dyn", "gate": "dyn", "duck": "dyn", "limiter": "dyn", "limiter_tp": "dyn",
          "delay": "delay", "gain": "gain", "trim": "gain", "plugin": "plugin"}
NOT_CAPTURED = ("bypass",)
MAX_PARAMS = 64
MAX_VALUES = 256
STATE_MAX = 1500000
URI_MAX = 300


class ToolError(Exception):
    """A refused tool operation: stable `code`, HTTP `status`, values in `extra`."""

    def __init__(self, code, status=400, **extra):
        super().__init__(code)
        self.code, self.status, self.extra = code, status, extra


def tool_of(el):
    """(type, uri) of a chain element that is a tool, (None, None) otherwise."""
    if not isinstance(el, dict):
        return None, None
    if el.get("kind") == "module" and el.get("type") in MODULE_TOOLS:
        if el["type"] == "plugin":
            return "plugin", str((el.get("params") or {}).get("uri") or "")
        return el["type"], None
    if el.get("kind") in ELEMENT_TOOLS:
        return el["kind"], None
    return None, None


def tool_key(tool):
    """Library key of a tool: its type, or "plugin:<uri>" (a plugin's memories live with the plugin)."""
    if tool.get("type") == "plugin":
        return "plugin:" + str(tool.get("uri") or "")
    return str(tool.get("type") or "")


def specs(lib, typ):
    """{relative path: spec} of the settable, capturable parameters of a built-in tool (groups flattened)."""
    if typ in ELEMENT_TOOLS:
        ps = ((lib.get("elements") or {}).get(typ) or {}).get("params") or {}
    else:
        ps = ((lib.get("modules") or {}).get(typ) or {}).get("params") or {}
    out = {}

    def walk(prefix, d):
        for k, sp in d.items():
            if not isinstance(sp, dict) or k in NOT_CAPTURED:
                continue
            if sp.get("type") == "group":
                walk(prefix + k + ".", sp.get("params") or {})
            elif not sp.get("structure"):
                out[prefix + k] = sp
    walk("", ps)
    return out


def latency_param(lib, typ):
    """The parameter of a built-in tool that sets its latency (delay `ms`, limiter `lookahead_ms`), or None."""
    lat = ((lib.get("modules") or {}).get(typ) or {}).get("latency") or {}
    return lat.get("param") if lat.get("kind") == "param_ms" else None


def _get(params, rel):
    cur = params
    for k in rel.split("."):
        if not isinstance(cur, dict) or k not in cur:
            return None
        cur = cur[k]
    return cur


def element_at(doc, path):
    """(owner collection, owner id, element) for an element path ("strips.<sid>.chain.<eid>", also under a direct
    output or the mix-minus output), or None."""
    parts = path.split(".") if isinstance(path, str) else []
    if len(parts) < 4 or parts[0] not in ("strips", "buses") or parts[-2] != "chain":
        return None
    cur = doc
    for p in parts:
        if isinstance(cur, list):
            cur = next((x for x in cur if isinstance(x, dict) and x.get("id") == p), None)
        elif isinstance(cur, dict):
            cur = cur.get(p)
        else:
            return None
        if cur is None:
            return None
    return (parts[0], parts[1], cur) if isinstance(cur, dict) else None


def tool_elements(doc):
    """[(path, owner object, element)] of every tool of the document's strips and buses (macro options)."""
    out = []
    for coll in ("strips", "buses"):
        for o in doc.get(coll) or []:
            if not isinstance(o, dict) or not o.get("id"):
                continue
            chains = [("%s.%s" % (coll, o["id"]), o.get("chain") or [])]
            chains += [("%s.%s.direct_outs.%s" % (coll, o["id"], d.get("id")), d.get("chain") or [])
                       for d in o.get("direct_outs") or [] if isinstance(d, dict)]
            if isinstance(o.get("mixminus_out"), dict):
                chains.append(("%s.%s.mixminus_out" % (coll, o["id"]), o["mixminus_out"].get("chain") or []))
            for base, ch in chains:
                for e in ch:
                    if isinstance(e, dict) and e.get("id") and tool_of(e)[0]:
                        out.append(("%s.chain.%s" % (base, e["id"]), o, e))
    return out


def capture(el, lib, read=None, plugin_values=None, plugin_state=None):
    """Tool dict of element `el`. `read(rel)` returns the LIVE value of a hot parameter (raise / None = take the
    document's); for a plugin, `plugin_values` = its live values, `plugin_state` = its opaque state (base64)."""
    typ, uri = tool_of(el)
    if typ is None:
        raise ToolError("not_a_tool", 400)
    params = el.get("params") or {}
    if typ == "plugin":
        vals = plugin_values if isinstance(plugin_values, dict) else (params.get("values") or {})
        out = {"type": "plugin", "uri": uri,
               "values": {str(k): float(v) for k, v in vals.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}}
        st = plugin_state if plugin_state is not None else params.get("state")
        if st:
            out["state"] = st
        return out
    vals = {}
    for rel in specs(lib, typ):
        v = None
        if read is not None:
            try:
                v = read(rel)
            except (ValueError, KeyError):
                v = None
        if v is None:
            v = _get(params, rel)
        if v is not None:
            vals[rel] = v
    return {"type": typ, "params": vals}


def check_tool(tool):
    """Canonical copy of a tool dict coming from outside (memory, clipboard), or ToolError("bad_tool")."""
    if not isinstance(tool, dict):
        raise ToolError("bad_tool")
    typ = tool.get("type")
    if typ not in FAMILY:
        raise ToolError("bad_tool", field="type")
    if typ == "plugin":
        uri, vals, st = tool.get("uri"), tool.get("values") or {}, tool.get("state")
        if not isinstance(uri, str) or not uri or len(uri) > URI_MAX:
            raise ToolError("bad_tool", field="uri")
        if not isinstance(vals, dict) or len(vals) > MAX_VALUES or not all(
                isinstance(k, str) and isinstance(v, (int, float)) and not isinstance(v, bool) for k, v in vals.items()):
            raise ToolError("bad_tool", field="values")
        out = {"type": "plugin", "uri": uri, "values": {k: float(v) for k, v in vals.items()}}
        if st not in (None, ""):
            if not isinstance(st, str) or len(st) > STATE_MAX:
                raise ToolError("bad_tool", field="state")
            try:
                base64.b64decode(st, validate=True)
            except (ValueError, TypeError):
                raise ToolError("bad_tool", field="state")
            out["state"] = st
        return out
    ps = tool.get("params")
    if not isinstance(ps, dict) or len(ps) > MAX_PARAMS or not all(
            isinstance(k, str) and len(k) <= 64 and (v is None or isinstance(v, (int, float, str, bool)))
            for k, v in ps.items()):
        raise ToolError("bad_tool", field="params")
    return {"type": typ, "params": dict(ps)}


def _bound(spec, v):
    """(accepted value, clamped: bool) or (None, False) if the value cannot be given to this spec."""
    t = spec.get("type")
    if t == "bool":
        return (v, False) if isinstance(v, bool) else (None, False)
    if t == "enum":
        v = str(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else v
        return (v, False) if v in (spec.get("options") or []) else (None, False)
    if t in ("float", "int"):
        if isinstance(v, bool) or not isinstance(v, (int, float)) or v != v:
            return None, False
        x = float(v)
        lo, hi = spec.get("min"), spec.get("max")
        y = x
        if lo is not None and y < lo:
            y = float(lo)
        if hi is not None and y > hi:
            y = float(hi)
        if t == "int":
            y = int(round(y))
            return y, y != x
        return y, y != x
    return None, False


def paste_plan(src, el, lib, caps=None):
    """What pasting tool `src` onto element `el` would do (pure). `caps` = this plugin insert's port description
    (Plan.plugin_caps()[eid]) when the target is a plugin. Returns
        {"same", "family", "src": {type, uri}, "dst": {type, uri}, "passed": [rel], "kept": [rel], "ignored": [rel],
         "clamped": [{param, from, to}], "latency": [{param, from, to}], "state": None | "same" | "structure",
         "sets": [(rel, value)]}     (rel under `params.`: "values.<symbol>" for a plugin)
    ToolError: incompatible_tools (409), target_not_ready (409, plugin target whose ports are not described yet)."""
    src = check_tool(src)
    typ, uri = tool_of(el)
    if typ is None:
        raise ToolError("not_a_tool", 400)
    s_typ, s_uri = src["type"], src.get("uri")
    if FAMILY.get(s_typ) != FAMILY.get(typ):
        raise ToolError("incompatible_tools", 409, src=s_typ, dst=typ)
    same = s_typ == typ and (typ != "plugin" or s_uri == uri)
    rep = {"same": same, "family": FAMILY[typ], "src": {"type": s_typ, "uri": s_uri}, "dst": {"type": typ, "uri": uri},
           "passed": [], "kept": [], "ignored": [], "clamped": [], "latency": [], "state": None, "sets": []}
    params = el.get("params") or {}
    if typ == "plugin":
        ports = (caps or {}).get("params")
        if not isinstance(ports, dict) or not ports:
            raise ToolError("target_not_ready", 409)
        sv = src.get("values") or {}
        for sym in sorted(sv):
            sp = ports.get(sym)
            if sp is None:
                rep["ignored"].append(sym)
                continue
            v, cl = _bound(sp, sv[sym])
            if v is None:
                rep["ignored"].append(sym)
                continue
            if cl:
                rep["clamped"].append({"param": sym, "from": sv[sym], "to": v})
            rep["passed"].append(sym)
            rep["sets"].append(("values." + sym, float(v)))
        rep["kept"] = sorted(s for s in ports if s not in sv)
        st = src.get("state")
        if st and same:
            rep["state"] = "same" if st == (params.get("state") or "") else "structure"
        elif st:
            rep["ignored"].append("state")
        return rep
    tsp, ssp = specs(lib, typ), src.get("params") or {}
    lat = latency_param(lib, typ)
    for rel in sorted(ssp):
        sp = tsp.get(rel)
        if sp is None:
            rep["ignored"].append(rel)
            continue
        v, cl = _bound(sp, ssp[rel])
        if v is None:
            rep["ignored"].append(rel)
            continue
        if rel == lat:
            cur = _get(params, rel)
            if cur is None or float(cur) != float(v):
                rep["latency"].append({"param": rel, "from": cur, "to": v})
            continue
        if cl:
            rep["clamped"].append({"param": rel, "from": ssp[rel], "to": v})
        rep["passed"].append(rel)
        rep["sets"].append((rel, v))
    rep["kept"] = sorted(r for r in tsp if r not in ssp)
    return rep


def public(rep):
    """A paste plan without its `sets` (what goes back to the interface)."""
    return {k: v for k, v in rep.items() if k != "sets"}


def label_of(owner, el):
    """« Voix 1 · comp » style label of a tool (macro options): the owner's name and the tool type."""
    typ, uri = tool_of(el)
    name = (owner or {}).get("label") or (owner or {}).get("id") or ""
    what = (uri.rstrip("/#").rsplit("/", 1)[-1].rsplit("#", 1)[-1] if typ == "plugin" and uri else typ)
    return "%s · %s" % (name, what)


__all__ = ["ToolError", "tool_of", "tool_key", "specs", "latency_param", "element_at", "tool_elements", "capture",
           "check_tool", "paste_plan", "public", "label_of"]
