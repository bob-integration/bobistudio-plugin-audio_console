# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""LV2 ATOM messages between a plugin of the console and its NATIVE interface (plugin_gui), console side.

Why a translation at all: an atom is binary and full of URIDs (its type, an object's class, every property key, URID
values, a vector's element type…), and a URID is only an integer meaningful inside ONE process: the plugin's host maps
its URIs (host/src/lv2.rs), the interface's host maps its own (plugin_gui, bobi_ui_host). An atom cannot cross as it is.

The representation chosen: the atom stays in the LV2 BINARY layout, byte for byte — sizes, padding, floats untouched —
and every URID field is rewritten to a SESSION id; each direction of a session has its own table {id: URI}, defined by
the side that sends and transmitted with the first message that uses an id (`urids`), never again. So:
  * a curve of 2 000 points costs its 8 000 bytes (+ base64), not a text encoding of each float;
  * a URI travels once per session, not in every message (LSP's property URIs are 60-90 characters);
  * the walk that rewrites the URIDs IS the defensive parser: every size is checked against its container, the depth
    is bounded, an unknown id refuses the whole message. The same walk exists in C in plugin_gui (atom_wire.h).
Covered: Object (and the old Blank / Resource), Property, Sequence (events and their atoms), Tuple, Vector (a vector of
URIDs is rewritten element by element; a vector of containers is refused), URID, Literal (datatype, language); every
other type is plain data (Int, Long, Float, Double, Bool, String, Path, URI, Chunk, a plugin's own types).

Direction plugin -> interface: host URIDs -> URIs (the table the host publishes in the segment) -> ids of the session's
DOWN table, allocated here. Direction interface -> plugin: ids of the UP table (defined by the interface) -> URIs ->
host URIDs. A URI the plugin never mapped cannot be one it recognises (it compares URIDs with those it mapped): such a
message is dropped (`unknown_uri`), never given a URID behind the plugin's back.

One session per plugin insert (a console shows ONE native interface at a time); a new session id means: forget both
tables. Opening it is the interface's first exchange (s empty); the host is told to copy its output atoms for
SUB_HOLD_S after each exchange (plugin_shm.h sub_until): without an interface, nothing is copied at all.
"""
import base64
import binascii
import re
import secrets
import struct
import time

NS = "http://lv2plug.in/ns/ext/atom#"
KIND = {NS + "Object": "object", NS + "Blank": "object", NS + "Resource": "object", NS + "Property": "property",
        NS + "Sequence": "seq", NS + "Tuple": "tuple", NS + "Vector": "vector", NS + "URID": "urid",
        NS + "Literal": "literal"}
PATCH_SET = "http://lv2plug.in/ns/ext/patch#Set"
PATCH_PROPERTY = "http://lv2plug.in/ns/ext/patch#property"
PATCH_VALUE = "http://lv2plug.in/ns/ext/patch#value"
VALUE_TEXT_MAX = 120             # a patch:value shown in the operations journal (a file path, a mode name)

MAX_DEPTH = 8                    # nesting of containers in one atom
MAX_ATOM_OUT = 128 * 1024        # = PLUG_ATOM_REC_MAX_OUT
MAX_ATOM_IN = 16 * 1024          # = PLUG_ATOM_REC_MAX_IN
TABLE_MAX = 4096                 # ids per direction and per session
URI_MAX = 1024
SUB_HOLD_S = 2.0                 # the host copies outputs this long after the last exchange
RATE_BYTES_S = 1024 * 1024       # plugin -> interface, raw atom bytes per second and per session (measured LSP EQ: see report)
RATE_BURST = 256 * 1024
RESP_MAX = 256 * 1024            # raw atom bytes in one exchange's answer
REQ_MAX_MSGS = 256               # interface -> plugin messages in one exchange
REQ_MAX_B64 = 96 * 1024          # their base64, in total
SYM_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,47}$")
URI_RE = re.compile(r"^[\x21-\x7e]{1,%d}$" % URI_MAX)   # printable, no space: what a URI is


class AtomError(ValueError):
    def __init__(self, code):
        ValueError.__init__(self, code)
        self.code = code


def valid_uri(u):
    return isinstance(u, str) and bool(URI_RE.match(u))


def _pad8(n):
    return (n + 7) & ~7


def remap(buf, src_uri, dst_id, max_size=MAX_ATOM_OUT):
    """One atom (header + body) -> a COPY whose every URID field is rewritten: src_uri(id) -> URI or None,
    dst_id(URI) -> id or 0/None. Raises AtomError(code) on anything malformed — nothing partial comes out."""
    b = bytearray(buf)
    if len(b) > max_size:
        raise AtomError("too_big")
    if len(b) < 8:
        raise AtomError("truncated")
    if struct.unpack_from("<I", b, 0)[0] + 8 != len(b):
        raise AtomError("bad_size")
    _atom(b, 0, len(b), 0, src_uri, dst_id)
    return bytes(b)


def _uri(src_uri, u):
    s = src_uri(u)
    if s is None:
        raise AtomError("unknown_urid")
    return s


def _map(b, off, src_uri, dst_id):
    u = struct.unpack_from("<I", b, off)[0]
    if u == 0:                                   # 0 = no URID (blank object id, no context, frame-time unit)
        return
    d = dst_id(_uri(src_uri, u))
    if not d:
        raise AtomError("unknown_uri")
    struct.pack_into("<I", b, off, d)


def _atom(b, off, end, depth, src_uri, dst_id):
    if depth > MAX_DEPTH:
        raise AtomError("too_deep")
    if off + 8 > end:
        raise AtomError("truncated")
    size, ty = struct.unpack_from("<II", b, off)
    body, bend = off + 8, off + 8 + size
    if bend > end:
        raise AtomError("overflow")
    kind = KIND.get(_uri(src_uri, ty)) if ty else None
    _map(b, off + 4, src_uri, dst_id)
    m = lambda o: _map(b, o, src_uri, dst_id)                       # noqa: E731
    if kind == "object":
        if size < 8:
            raise AtomError("truncated")
        m(body)                                                     # id (0 = blank)
        m(body + 4)                                                 # otype
        p = body + 8
        while p < bend:
            if p + 16 > bend:
                raise AtomError("truncated")
            m(p)                                                    # key
            m(p + 4)                                                # context
            vs = struct.unpack_from("<I", b, p + 8)[0]
            _atom(b, p + 8, bend, depth + 1, src_uri, dst_id)
            p += _pad8(16 + vs)
    elif kind == "property":
        if size < 16:
            raise AtomError("truncated")
        m(body)
        m(body + 4)
        _atom(b, body + 8, bend, depth + 1, src_uri, dst_id)
    elif kind == "seq":
        if size < 8:
            raise AtomError("truncated")
        m(body)                                                     # unit (0 = frames)
        p = body + 8
        while p < bend:
            if p + 16 > bend:
                raise AtomError("truncated")
            vs = struct.unpack_from("<I", b, p + 8)[0]
            _atom(b, p + 8, bend, depth + 1, src_uri, dst_id)
            p += _pad8(16 + vs)
    elif kind == "tuple":
        p = body
        while p < bend:
            if p + 8 > bend:
                raise AtomError("truncated")
            vs = struct.unpack_from("<I", b, p)[0]
            _atom(b, p, bend, depth + 1, src_uri, dst_id)
            p += _pad8(8 + vs)
    elif kind == "vector":
        if size < 8:
            raise AtomError("truncated")
        csize, ctype = struct.unpack_from("<II", b, body)
        ck = KIND.get(_uri(src_uri, ctype)) if ctype else None
        n = size - 8
        if (csize == 0 and n) or (csize and n % csize):
            raise AtomError("bad_vector")
        if ck not in (None, "urid"):
            raise AtomError("bad_vector")                           # a vector holds plain values only
        m(body + 4)
        if ck == "urid":
            if csize != 4:
                raise AtomError("bad_vector")
            for o in range(body + 8, bend, 4):
                m(o)
    elif kind == "urid":
        if size != 4:
            raise AtomError("bad_size")
        m(body)
    elif kind == "literal":
        if size < 8:
            raise AtomError("truncated")
        m(body)                                                     # datatype
        m(body + 4)                                                 # lang
    # anything else: plain data, nothing to rewrite


def is_patch_set(buf, src_uri):
    """(True, property URI or None) when the atom is a patch:Set object — an operator's setting (journal)."""
    ps, prop, _v = patch_set_info(buf, src_uri)
    return ps, prop


def _simple_value(buf, at, size, ty_uri, src_uri):
    """A patch:value worth a line in the journal: a number, a boolean, a short text / path / URI. Else None."""
    t = (ty_uri or "")[len(NS):] if (ty_uri or "").startswith(NS) else None
    if t == "Float" and size == 4:
        return round(struct.unpack_from("<f", buf, at)[0], 6)
    if t == "Double" and size == 8:
        return round(struct.unpack_from("<d", buf, at)[0], 9)
    if t == "Int" and size == 4:
        return struct.unpack_from("<i", buf, at)[0]
    if t == "Long" and size == 8:
        return struct.unpack_from("<q", buf, at)[0]
    if t == "Bool" and size == 4:
        return bool(struct.unpack_from("<i", buf, at)[0])
    if t == "URID" and size == 4:
        return src_uri(struct.unpack_from("<I", buf, at)[0])
    if t in ("String", "Path", "URI") and size >= 1:
        raw = bytes(buf[at:at + size]).split(b"\0", 1)[0]
        txt = raw.decode("utf-8", "replace")
        return txt if len(txt) <= VALUE_TEXT_MAX else txt[:VALUE_TEXT_MAX - 1] + "…"
    return None


def patch_set_info(buf, src_uri):
    """(is a patch:Set, property URI or None, simple value or None) — the operator's setting the native interface
    sent, for the operations journal (2026-10-18). Read defensively: the atom was already walked by remap."""
    try:
        size, ty = struct.unpack_from("<II", buf, 0)
        if KIND.get(src_uri(ty) or "") != "object" or size < 8:
            return False, None, None
        if src_uri(struct.unpack_from("<I", buf, 12)[0]) != PATCH_SET:
            return False, None, None
        p, end = 16, min(8 + size, len(buf))
        prop = val = None
        while p + 16 <= end:
            k, _c, vs, vt = struct.unpack_from("<IIII", buf, p)
            if p + 16 + vs > end:
                break
            ku = src_uri(k)
            if ku == PATCH_PROPERTY and vs == 4:
                prop = src_uri(struct.unpack_from("<I", buf, p + 16)[0])
            elif ku == PATCH_VALUE:
                val = _simple_value(buf, p + 16, vs, src_uri(vt), src_uri)
            p += _pad8(16 + vs)
        return True, prop, val
    except (struct.error, TypeError):
        return False, None, None


def identity(slot, atom, uri_of):
    """What a message is ABOUT, read on the raw atom (host URIDs, consistent within one drain): an object is identified
    by its class and id, and for patch:Set-like objects (first property a URID: patch:property) by that value too —
    LSP: one id per curve (Mesh, id = port), meters as patch:Set of a property; x42: one class per measure. None for
    anything else (a plain atom, a malformed one): never merged."""
    if len(atom) < 16:
        return None
    size, ty, oid, otype = struct.unpack_from("<IIII", atom, 0)
    if KIND.get(uri_of(ty) or "") != "object":
        return None
    key = (slot, ty, oid, otype)
    if len(atom) >= 36 and size >= 28:
        k, _c, vs, _vt = struct.unpack_from("<IIII", atom, 16)
        if vs == 4 and uri_of(k) == PATCH_PROPERTY:
            key += (struct.unpack_from("<I", atom, 32)[0],)
    return key


def schedule(records, allow, sess, c, now, uri_of):
    """The plugin's messages of one exchange, within `allow` bytes. Under the budget: ALL of them, in order (an event
    stream — a scope's samples — is never thinned while the rate allows it). Over it: the LATEST message of each identity
    only (a meter, a curve, a position: the newest says it all), the identities served longest ago first, so that a
    message sent only on change (LSP: a filter's curve) is not starved by those sent every block (LSP: six spectra,
    5 KiB each, every block — measured 3.7 MB/s). What does not fit is dropped and counted (rate_dropped)."""
    total = sum(len(a) for _s, a in records)
    if total <= allow:
        for s_, a in records:
            k = identity(s_, a, uri_of)
            if k is not None:
                sess.served[k] = now
        return records
    latest, order = {}, []
    for i, (s_, a) in enumerate(records):
        k = identity(s_, a, uri_of)
        if k is None:
            k = ("plain", i)
        if k in latest:
            c["rate_dropped"] += 1             # superseded by a newer message about the same thing
        else:
            order.append(k)
        latest[k] = (i, s_, a)
    picked, used = [], 0
    for k in sorted(order, key=lambda k: sess.served.get(k, 0.0)):
        i, s_, a = latest[k]
        if used + len(a) > allow:
            c["rate_dropped"] += 1
            continue
        used += len(a)
        picked.append((i, s_, a))
        sess.served[k] = now
    if len(sess.served) > 4096:                # identities seen are bounded (a plugin inventing ids)
        sess.served = dict(sorted(sess.served.items(), key=lambda kv: kv[1])[-2048:])
    return [(s_, a) for i, s_, a in sorted(picked)]   # back in the plugin's order


class Table:
    """ids of one direction of a session (1..TABLE_MAX). `new` = definitions not yet sent."""

    def __init__(self):
        self.by_uri, self.by_id, self.new = {}, {}, {}

    def id_of(self, uri):
        i = self.by_uri.get(uri)
        if i is None:
            if len(self.by_id) >= TABLE_MAX or not valid_uri(uri):
                return 0
            i = len(self.by_id) + 1
            self.by_uri[uri], self.by_id[i] = i, uri
            self.new[str(i)] = uri
        return i

    def uri_of(self, i):
        return self.by_id.get(i)

    def define(self, i, uri):
        """A definition received from the other side: False when it contradicts the table or is invalid."""
        if not isinstance(i, int) or not 1 <= i <= TABLE_MAX or not valid_uri(uri):
            return False
        old = self.by_id.get(i)
        if old is not None:
            return old == uri
        self.by_id[i], self.by_uri[uri] = uri, i
        return True

    def take_new(self):
        n, self.new = self.new, {}
        return n


class Session:
    def __init__(self, now):
        self.sid = secrets.token_urlsafe(12)
        self.down, self.up = Table(), Table()
        self.created = now
        self.tokens, self.t_tokens = float(RATE_BURST), now
        self.window = []                    # (time, raw bytes) answered over the last second: measured rate
        self.served = {}                    # message identity -> last time sent (schedule)
        self.c = {"exchanges": 0, "out_msgs": 0, "out_bytes": 0, "out_bad": 0, "rate_dropped": 0, "in_msgs": 0,
                  "in_bytes": 0, "in_bad": 0, "in_full": 0, "in_unknown_uri": 0, "patch_set": 0, "stale": 0}
        self.last_patch_set = None

    def budget(self, now):
        self.tokens = min(float(RATE_BURST), self.tokens + (now - self.t_tokens) * RATE_BYTES_S)
        self.t_tokens = now
        return self.tokens

    def rate(self, now):
        self.window = [w for w in self.window if now - w[0] <= 1.0]
        return sum(w[1] for w in self.window)


def exchange(host, body, now=None, on_patch_set=None):
    """POST /plugins/atoms on one plugin insert. `host`: PluginHost (or a test double with the same methods).
    body {s?, urids?: {id: uri}, msgs?: [[symbol, base64]…]} -> (code, answer).
    `on_patch_set(property, port, value)`: called for each patch:Set the plugin ACCEPTED (operations journal)."""
    now = time.monotonic() if now is None else now
    if not isinstance(body, dict):
        return 400, {"error": "bad_request"}
    ports = host.atom_ports()
    if not ports:
        return 200, {"s": None, "ports": [], "msgs": [], "urids": {}}
    sess = getattr(host, "atom_session", None)
    s = body.get("s") or ""
    reset = False
    if sess is None or s != sess.sid:
        stale = bool(s)                     # an id we do not know: its messages use ids of a table we lost
        sess = Session(now)
        host.atom_session = sess
        reset = True
    else:
        stale = False
    c = sess.c
    c["exchanges"] += 1
    # ---- interface -> plugin
    urids, msgs = body.get("urids") or {}, body.get("msgs") or []
    if not isinstance(urids, dict) or not isinstance(msgs, list) or len(msgs) > REQ_MAX_MSGS or len(urids) > TABLE_MAX:
        return 400, {"error": "bad_request"}
    if sum(len(m[1]) for m in msgs if isinstance(m, list) and len(m) == 2 and isinstance(m[1], str)) > REQ_MAX_B64:
        return 413, {"error": "too_big"}
    if stale:
        c["stale"] += len(msgs)
        msgs = []
    else:
        for k, u in urids.items():
            try:
                ok = sess.up.define(int(k), u)
            except (TypeError, ValueError):
                ok = False
            if not ok:
                return 400, {"error": "bad_urid", "id": str(k)[:12]}
    ins = {p["symbol"]: p["slot"] for p in ports if not p["output"]}
    outs = {p["slot"]: p["symbol"] for p in ports if p["output"]}
    accepted = 0
    for m in msgs:
        if not (isinstance(m, list) and len(m) == 2 and isinstance(m[0], str) and isinstance(m[1], str)) \
                or m[0] not in ins:
            c["in_bad"] += 1
            continue
        try:
            raw = base64.b64decode(m[1], validate=True)
            atom = remap(raw, sess.up.uri_of, host.urid_id, MAX_ATOM_IN)
        except AtomError as e:
            c["in_unknown_uri" if e.code == "unknown_uri" else "in_bad"] += 1
            continue
        except (binascii.Error, ValueError):
            c["in_bad"] += 1
            continue
        ps, prop, pval = patch_set_info(raw, sess.up.uri_of)
        if host.atoms_write(ins[m[0]], atom):
            accepted += 1
            c["in_msgs"] += 1
            c["in_bytes"] += len(atom)
            if ps:                         # an operator's setting from the native interface (journal: see report)
                c["patch_set"] += 1
                sess.last_patch_set = {"property": prop, "port": m[0], "at": round(now, 3)}
                if on_patch_set is not None:
                    try:
                        on_patch_set(prop, m[0], pval)
                    except Exception:                                 # noqa: BLE001 (a journal never fails a set)
                        c["journal_errors"] = c.get("journal_errors", 0) + 1
        else:
            c["in_full"] += 1              # input ring full: dropped, never waited for
    # ---- plugin -> interface
    host.atoms_subscribe(now, SUB_HOLD_S)
    allow = min(sess.budget(now), float(RESP_MAX))
    out, sent = [], 0
    for slot, atom in schedule(host.atoms_read(), allow, sess, c, now, host.urid_uri):
        sym = outs.get(slot)
        if sym is None:
            c["out_bad"] += 1
            continue
        try:
            a = remap(atom, host.urid_uri, sess.down.id_of, MAX_ATOM_OUT)
        except AtomError:
            c["out_bad"] += 1
            continue
        out.append([sym, base64.b64encode(a).decode("ascii")])
        sent += len(a)
    sess.tokens -= sent
    sess.window.append((now, sent))
    c["out_msgs"] += len(out)
    c["out_bytes"] += sent
    stats = dict(c, rate_out_bytes_s=sess.rate(now), host=host.atom_counters(), accepted=accepted)
    return 200, {"s": sess.sid, "reset": reset, "ports": [{"symbol": p["symbol"], "output": p["output"]} for p in ports],
                 "urids": sess.down.take_new(), "msgs": out, "stats": stats, "last_patch_set": sess.last_patch_set}
