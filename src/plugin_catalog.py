# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Third-party plugin catalogue helpers (2026-10-17): FAMILY of each plugin, and the shared libraries its DSP binary
needs that the container does not have.

Family (`category`): the host lists EVERY rdf:type a plugin declares (`classes`); the rules that turn that, the
name and the URI into one family live in ONE table, lv2_categories.json next to this file (its _doc says the
order). The controller reads the same table for its Settings page (app/lv2_plugins.py) — it does not import this
module (no plugin code runs in the controller), so the evaluation is mirrored there and the test checks both agree.

Libraries (`missing_library`): a bundle built against a library the image lacks lists fine and then fails at
instantiation ("instantiate failed", seen with LSP before the image update). The DT_NEEDED entries of the ELF are
resolved against the plugin's RPATH / RUNPATH ($ORIGIN), then the container's library cache (/etc/ld.so.cache) and
the standard directories. Pure Python (struct), bounded reads, ONE check per binary (cached on path, size and
mtime). Not transitive: a dependency present whose own dependency is missing is not seen.
"""
import json
import os
import re
import struct
from urllib.parse import unquote

HERE = os.path.dirname(os.path.abspath(__file__))
TABLE_PATH = os.path.join(HERE, "lv2_categories.json")
LV2_CORE = "http://lv2plug.in/ns/lv2core#"
LD_CACHE = "/etc/ld.so.cache"
STD_LIB_DIRS = ("/lib", "/usr/lib", "/lib64", "/usr/lib64", "/lib/x86_64-linux-gnu", "/usr/lib/x86_64-linux-gnu",
                "/usr/local/lib", "/lib/aarch64-linux-gnu", "/usr/lib/aarch64-linux-gnu")
MAX_HEADER = 64 << 20             # never read an ELF structure past 64 MiB
_TABLE = {}
_LIBS = {}                        # (path, size, mtime_ns) -> [missing sonames] (None = not an ELF we could read)
_SYS = {"key": None, "names": frozenset()}


# ---------------------------------------------------------------------------- family
def table():
    """The rules (lv2_categories.json), compiled once."""
    if not _TABLE:
        with open(TABLE_PATH, encoding="utf-8") as f:
            t = json.load(f)
        rx = lambda s: re.compile(s, re.I)
        _TABLE.update(
            order=list(t["order"]),
            strip_re=rx(t["channel_strip"]["name_re"]), strip_uris=set(t["channel_strip"].get("uris") or []),
            uris=[(rx(r), c) for r, c in t["uris"]], classes=[(k, c) for k, c in t["classes"]],
            names=[(rx(r), c) for r, c in t["names"]], generic=[(k, c) for k, c in t["generic_classes"]],
            formats=[("clap:" + k, c) for k, c in t.get("clap_features") or []]
            + [("vst3:" + k, c) for k, c in t.get("vst3_subcategories") or []],
            block_pow2=set(t.get("block_pow2") or []))
    return _TABLE


def force_pow2(uri):
    """True when the exception list (lv2_categories.json « block_pow2 ») says this plugin must run on power-of-two blocks
    — for a plugin the host's own detection cannot see (see _block_pow2_doc)."""
    try:
        return str(uri or "") in table()["block_pow2"]
    except (OSError, ValueError, KeyError):
        return False


def short_classes(classes):
    """rdf:type URIs -> lv2core local names ('CompressorPlugin'); other vocabularies kept as full URIs, the
    meaningless doap:Project dropped."""
    out = []
    for c in classes or []:
        c = str(c)
        s = c[len(LV2_CORE):] if c.startswith(LV2_CORE) else c
        if s and s not in out and not c.endswith("doap#Project"):
            out.append(s)
    return out


def classify(name, uri, classes, audio_in=1):
    """One family among table()['order'] for a plugin (see lv2_categories.json _doc for the rule order)."""
    t = table()
    loc = set(short_classes(classes))
    name, uri = str(name or ""), str(uri or "")
    if not audio_in:
        return "generator"
    if uri in t["strip_uris"] or t["strip_re"].search(name):
        return "channel_strip"
    for r, c in t["uris"]:
        if r.search(uri):
            return c
    for k, c in t["classes"]:
        if k in loc:
            return c
    # CLAP features / VST3 sub-categories, compared without case (« Reverb », « reverb »), table order
    low = set(x.lower() for x in loc)
    for k, c in t.get("formats") or []:
        if k.lower() in low:
            return c
    for r, c in t["names"]:
        if r.search(name):
            return c
    for k, c in t["generic"]:
        if k in loc:
            return c
    return "utility"


# ---------------------------------------------------------------------------- libraries
def _system_names():
    """Sonames known to the dynamic loader: /etc/ld.so.cache (new format) + the standard directories."""
    try:
        st = os.stat(LD_CACHE)
        key = (st.st_size, st.st_mtime_ns)
    except OSError:
        key = None
    if _SYS["key"] == key and _SYS["names"]:
        return _SYS["names"]
    names = set()
    try:
        with open(LD_CACHE, "rb") as f:
            data = f.read(MAX_HEADER)
        magic = b"glibc-ld.so.cache1.1"
        base = data.find(magic)
        if base >= 0 and base + 48 <= len(data):
            nlibs = struct.unpack_from("<I", data, base + 20)[0]
            off = base + 48
            for i in range(min(nlibs, 100000)):
                e = off + i * 24
                if e + 24 > len(data):
                    break
                _flags, k = struct.unpack_from("<iI", data, e)
                p = base + k if base + k < len(data) else k
                end = data.find(b"\0", p)
                if end > p:
                    names.add(data[p:end].decode("utf-8", "replace"))
    except (OSError, struct.error):
        pass
    for d in STD_LIB_DIRS:
        try:
            names.update(os.listdir(d))
        except OSError:
            pass
    _SYS.update(key=key, names=frozenset(names))
    return _SYS["names"]


def elf_needed(path):
    """(needed sonames, rpath/runpath directories) of an ELF shared object, or None if it is not one we can read.
    Bounded: a hostile file can only make this return None."""
    try:
        with open(path, "rb") as f:
            hdr = f.read(64)
            if len(hdr) < 52 or hdr[:4] != b"\x7fELF" or hdr[4] not in (1, 2) or hdr[5] not in (1, 2):
                return None
            is64, en = hdr[4] == 2, "<" if hdr[5] == 1 else ">"
            if is64:
                phoff, = struct.unpack_from(en + "Q", hdr, 32)
                phentsize, phnum = struct.unpack_from(en + "HH", hdr, 54)
            else:
                phoff, = struct.unpack_from(en + "I", hdr, 28)
                phentsize, phnum = struct.unpack_from(en + "HH", hdr, 42)
            if phnum == 0 or phnum > 512 or phentsize < (56 if is64 else 32) or phoff > MAX_HEADER:
                return None
            f.seek(phoff)
            ph = f.read(phentsize * phnum)
            loads, dyn = [], None
            for i in range(phnum):
                o = i * phentsize
                if o + phentsize > len(ph):
                    return None
                if is64:
                    p_type, _fl, p_offset, p_vaddr, _pa, p_filesz = struct.unpack_from(en + "IIQQQQ", ph, o)
                else:
                    p_type, p_offset, p_vaddr, _pa, p_filesz = struct.unpack_from(en + "IIIII", ph, o)
                if p_type == 1:
                    loads.append((p_vaddr, p_offset, p_filesz))
                elif p_type == 2:
                    dyn = (p_offset, p_filesz)
            if dyn is None:
                return [], []                       # static: needs nothing
            if dyn[0] > MAX_HEADER or dyn[1] > (1 << 20):
                return None
            f.seek(dyn[0])
            d = f.read(dyn[1])
            esz = 16 if is64 else 8
            fmt = en + ("qQ" if is64 else "iI")
            needed, paths, strtab = [], [], None
            for o in range(0, len(d) - esz + 1, esz):
                tag, val = struct.unpack_from(fmt, d, o)
                if tag == 0:
                    break
                if tag == 1:
                    needed.append(val)
                elif tag in (15, 29):
                    paths.append(val)
                elif tag == 5:
                    strtab = val

            def vaddr_off(v):
                for va, off, sz in loads:
                    if va <= v < va + sz:
                        return off + (v - va)
                return None

            so = vaddr_off(strtab) if strtab is not None else None
            if so is None or so > MAX_HEADER:
                return None

            def cstr(rel):
                f.seek(so + rel)
                b = f.read(512)
                n = b.find(b"\0")
                return b[:n if n >= 0 else len(b)].decode("utf-8", "replace")

            origin = os.path.dirname(os.path.abspath(path))
            dirs = []
            for p in paths[:8]:
                for x in cstr(p).split(":"):
                    x = x.replace("$ORIGIN", origin).replace("${ORIGIN}", origin)
                    if x:
                        dirs.append(x)
            return [cstr(n) for n in needed[:256]], dirs
    except (OSError, struct.error, ValueError):
        return None


def missing_libraries(path):
    """Sonames the binary needs and the container cannot provide ([] = all found), or None when the file is not a
    readable ELF (not judged: the host will say at load). ONE check per binary, cached on (path, size, mtime)."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    key = (path, st.st_size, st.st_mtime_ns)
    if key in _LIBS:
        return _LIBS[key]
    r = elf_needed(path)
    if r is None:
        out = None
    else:
        needed, dirs = r
        sysn = _system_names()
        out = []
        for n in needed:
            if not n or n in sysn or "/" in n and os.path.exists(n):
                continue
            if any(os.path.exists(os.path.join(d, n)) for d in dirs):
                continue
            out.append(n)
    _LIBS[key] = out
    return out


def library_path(uri, roots):
    """lv2:binary file URI -> local path, only if it lies under one of the LV2 directories (roots)."""
    s = str(uri or "")
    if not s.startswith("file://"):
        return None
    p = unquote(s[len("file://"):])
    if p.startswith("localhost/"):
        p = p[len("localhost"):]
    p = os.path.normpath(p)
    for r in roots:
        r = os.path.normpath(r)
        if r.startswith("/") and (p == r or p.startswith(r + os.sep)):
            return p
    return None
