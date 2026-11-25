// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// Operator UI of the audio console (plugin audio_console).
// The orchestrator calls window.MXLPlugins.audio_console.mount(el, vmid, ctx).
//
// Two views of the SAME document (CONSOLE_AUDIO.md §3, §12):
//   * "console"  (view D) — operation: one column per strip / bus, controls in fixed places.
//   * "chain"    (view A) — signal-order editor of ONE strip or bus (structure edits).
//   * "config"   — the SHAPE of the console: strips (count, order, names, width, source) and buses.
//
// Rules this file follows:
//   * every control comes from the shared catalogue (BobiControls) — no private control styling;
//   * ONE function builds every URL (`api`) — public-page contract (ctx.base);
//   * settings (values) go through /set (last write wins, coalesced per path);
//   * structure edits build a NEW document -> /structure/validate -> /structure/apply with
//     base_version; stale_version (409) reloads the document and says what changed;
//   * paths are addressed by ID (strips.<sid>.chain.<eid>.params.<p>), never by position.
(function () {
  "use strict";

  const TYPE = "audio_console";

  // ★ ONE TABLE for every engine path / stream the monitoring section relies on (assumed names:
  // adjust here only). Bus paths take the listen bus id.
  const PATHS = {
    listenLevel: (id) => "buses." + id + ".level_db",
    listenDim: (id) => "buses." + id + ".dim",
    listenDimDb: (id) => "buses." + id + ".dim_db",
    listenMono: (id) => "buses." + id + ".mono",
    listenCut: (id) => "buses." + id + ".cut",
    listenMode: "listen_mode",              // "pfl" | "afl"   (console level)
    stripMeter: "strip_meter",              // "post" | "pre"  (console level, live): strip VU-meters
    talkLevel: "talkback.level_db",
    talkDim: "talkback.dim_db",
    talkOf: (base) => base + ".mixminus_out.talk",
    listenStream: "/listen.pcm",            // GET  audio/L16;rate=48000;channels=2, chunked
    talkStream: "/talk.pcm",                // POST ?seq=N&ch=1, int16 LE mono 48 kHz, 40 ms
    cablesPage: "/cables",
  };
  let EL = null, VMID = null, BASE = null, PUBLIC = false, TOAST = () => {};
  let WIN = null;                        // "fiche": mounted alone in a detached window (orchestrator /plugin-window)
  let DOC = null, STATE = null;          // live document, last /state
  let RENDERED_SM;                       // strip_meter the views were last drawn with (cf. fetchDoc)
  let VIEW = "console";                  // "console" (compact, default) | "detail" | "chain" | "config"
  let DOCK_OPEN = true;
  let CUR = null;                        // id of the strip / bus edited in the chain view
  let SEL = null;                        // {kind:"block"|"tap"|"input", id} selection in the chain view
  let alive = false, pollTimer = null, polling = false, docBusy = false, lastDocAt = 0;
  let editBusy = false, notice = null;
  // Right after an apply, /doc may still serve the previous version for a block or two (the new plan is
  // swapped in by the audio thread): a selection on the element just created must survive that render.
  let selHoldUntil = 0;
  const selHeld = () => editBusy || Date.now() < selHoldUntil;
  let ME = { restricted: false, zones: [] };        // /api/console-zones/<vmid>/me
  let CURDIS = false;                                // controls being built are not operable by this user
  const ZUI = { open: false, users: [], groups: [], grants: null, err: null, sel: {}, draft: "" };
  let ZEL = null, MEL = null, lastMeAt = 0;
  const MON = { open: false, micMeter: null, lstMeter: null, stat: null };

  // ★ PUBLIC-PAGE CONTRACT: every URL goes through api().
  // Orchestrator zone API: NOT behind the plugin proxy, so it does not exist on a public page.
  const orch = (p) => BASE ? null : ("/api/console-zones/" + VMID + p);
  const api = (p) => BASE ? (BASE + "/plugin" + p) : ("/api/containers/" + VMID + "/plugin" + p);

  const T = (k, fb) => {
    const key = "plugin.audio_console." + k;
    const v = window.I18N && window.I18N[key];
    return (v && v !== key) ? v : fb;
  };
  const fmt = (s, o) => String(s).replace(/\{(\w+)\}/g, (m, k) => (o && o[k] != null ? o[k] : m));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const BC = () => window.BobiControls;
  const num = (v, o) => BC().fmtNumber(v, o);

  // ─── Library mirror (modules.json is not served by the control API: a gap, see report) ─────
  const DB = { unit: "dB" };
  const MODS = {
    gain: { params: [
      { k: "gain_db", min: -48, max: 48, step: 0.1, unit: "dB", def: 0 },
      { k: "invert", type: "bool", def: false }] },
    filter: { params: [
      { k: "mode", type: "enum", options: ["hpf", "lpf"], def: "hpf" },
      { k: "freq", min: 10, max: 20000, unit: "Hz", scale: "log", def: 80 },
      { k: "slope", type: "enum", options: ["6", "12", "18", "24"], def: "12", unit: "dB/oct" }] },
    eq4: { bands: ["b1", "b2", "b3", "b4"], params: [
      { k: "type", type: "enum", options: ["peak", "lowshelf", "highshelf"], def: "peak" },
      { k: "freq", min: 20, max: 20000, unit: "Hz", scale: "log", def: 1000 },
      { k: "gain", min: -18, max: 18, step: 0.1, unit: "dB", def: 0 },
      { k: "q", min: 0.1, max: 18, step: 0.01, def: 1 },
      { k: "enabled", type: "bool", def: false }] },
    comp: { params: [
      { k: "threshold", min: -60, max: 0, step: 0.5, unit: "dB", def: -18 },
      { k: "ratio", min: 1, max: 20, step: 0.1, unit: ":1", def: 3 },
      { k: "attack_ms", min: 0.1, max: 200, step: 0.1, unit: "ms", def: 10 },
      { k: "release_ms", min: 5, max: 2000, step: 1, unit: "ms", def: 120 },
      { k: "makeup_db", min: 0, max: 24, step: 0.1, unit: "dB", def: 0 },
      { k: "knee_db", min: 0, max: 24, step: 0.1, unit: "dB", def: 0 },
      { k: "key_hpf", min: 0, max: 1000, step: 1, unit: "Hz", def: 0 },
      { k: "link", type: "bool", def: true, structural: true, stereo: true }] },
    gate: { params: [
      { k: "threshold", min: -90, max: 0, step: 0.5, unit: "dB", def: -50 },
      { k: "range_db", min: 0, max: 90, step: 0.5, unit: "dB", def: 40 },
      { k: "attack_ms", min: 0.1, max: 100, step: 0.1, unit: "ms", def: 2 },
      { k: "hold_ms", min: 0, max: 2000, step: 1, unit: "ms", def: 50 },
      { k: "release_ms", min: 5, max: 2000, step: 1, unit: "ms", def: 150 },
      { k: "key_hpf", min: 0, max: 1000, step: 1, unit: "Hz", def: 0 },
      { k: "link", type: "bool", def: true, structural: true, stereo: true }] },
    duck: { params: [        // ducker (0.4.70) : key OBLIGATOIRE (jamais « propre »), lié par construction — pas de `link`
      { k: "threshold", min: -60, max: 0, step: 0.5, unit: "dB", def: -30 },
      { k: "range_db", min: 1, max: 40, step: 0.5, unit: "dB", def: 15 },
      { k: "attack_ms", min: 0.1, max: 500, step: 0.1, unit: "ms", def: 10 },
      { k: "hold_ms", min: 0, max: 5000, step: 10, unit: "ms", def: 300 },
      { k: "release_ms", min: 10, max: 5000, step: 10, unit: "ms", def: 500 },
      { k: "key_hpf", min: 0, max: 1000, step: 1, unit: "Hz", def: 0 }] },
    limiter: { params: [
      { k: "ceiling_db", min: -24, max: 0, step: 0.1, unit: "dB", def: -1 },
      { k: "lookahead_ms", min: 0, max: 20, step: 0.1, unit: "ms", def: 1, structural: true },
      { k: "release_ms", min: 5, max: 1000, step: 1, unit: "ms", def: 50 }] },
    // limiteur TRUE PEAK (0.4.103) : plafond en dBTP (crête reconstruite, suréchantillonnage ×4) ; l'anticipation
    // change la latence (structure) mais se règle AUSSI dans sa fiche (`fiche`), comme l'exploitant l'attend
    limiter_tp: { params: [
      { k: "ceiling_db", min: -24, max: 0, step: 0.1, unit: "dBTP", def: -1 },
      { k: "lookahead_ms", min: 0.5, max: 20, step: 0.1, unit: "ms", def: 0.5, structural: true, fiche: true },
      { k: "release_ms", min: 5, max: 1000, step: 1, unit: "ms", def: 50 }] },
    delay: { params: [
      { k: "ms", min: 0, max: 1000, step: 0.1, unit: "ms", def: 0, structural: true },
      // EFFET par défaut (2026-11-07) : décale SA tranche, jamais compensé sur les autres ; « compensé » = ancien sens
      { k: "compensated", type: "bool", def: false, structural: true, fiche: true }] },
    plugin: { params: [] },   // third-party plugin: its settings come from the plugin itself (/plugins/params)
  };
  const MOD_ORDER = ["filter", "eq4", "comp", "gate", "limiter", "limiter_tp", "delay", "gain"];
  const MOD_LABEL = (t) => T("mod." + t, ({ filter: "Filtre", eq4: "EQ 4 bandes", comp: "Compresseur",
    gate: "Gate", duck: "Ducker", limiter: "Limiteur", limiter_tp: "Limiteur TP", delay: "Retard", gain: "Gain / polarité", plugin: "Plugin" })[t] || t);
  const FIXED_LABEL = (k) => ({ trim: T("el.trim", "Trim"), mute: T("el.mute", "Mute"),
    fader: T("el.fader", "Fader"), pan: T("el.pan", "Pan"), insert: T("el.insert", "Insert") })[k] || k;
  const SP_TRIM = { k: "gain_db", min: -24, max: 24, step: 0.1, unit: "dB", def: 0 };
  const SP_TRIM_INV = { k: "invert", type: "bool", def: false };   // trim polarity (0.4.155)
  const SP_PAN = { k: "pos", min: -1, max: 1, step: 0.01, def: 0 };
  const SP_FADER = { k: "gain_db", min: -Infinity, max: 10, scale: "db", unit: "dB", def: 0, inf: true };
  const SP_LISTEN = { k: "level_db", min: -120, max: 10, scale: "db", unit: "dB", def: 0 };   // niveau d'écoute (bornes de listen.level_db)
  const SP_SEND = { k: "level_db", min: -Infinity, max: 10, scale: "db", unit: "dB", def: 0, inf: true };
  const WIRE_FLOOR = -120;
  // sp.num : a toggle whose wire value is a NUMBER (plugin "toggled" port: max when on, min when off)
  // sp.pts : a CHOICE among a plugin's named values — the control holds the INDEX, the wire the value (nearest on read:
  // a float32 value never equals its scale point as text). sp.lin : a plugin's LINEAR gain shown and set in dB.
  const toWire = (v, sp) => (sp && sp.pts ? sp.pts[Math.max(0, Math.min(sp.pts.length - 1, Math.round(Number(v) || 0)))]
    : sp && sp.lin ? Math.max(sp.lin.min, Math.min(sp.lin.max, v <= sp.lin.lo && sp.lin.min <= 0 ? 0 : puiDbToLin(v)))
    : sp && sp.num ? (v ? sp.max : sp.min) : sp && sp.inv ? !v : (sp && sp.inf && v === -Infinity ? WIRE_FLOOR : v));
  const fromWire = (v, sp) => (sp && sp.pts ? puiNearest(sp.pts, Number(v)) : sp && sp.lin ? puiLinToDb(Number(v), sp.lin.lo)
    : sp && sp.num ? Number(v) > (sp.min + sp.max) / 2 : sp && sp.inv ? !v
    : (sp && sp.inf && typeof v === "number" && v <= WIRE_FLOOR ? -Infinity : v));
  const SP_IN = { k: "bypass", type: "bool", inv: true };      // module "in" = NOT bypass

  // ─── HTTP ───────────────────────────────────────────────────────────────────────────────────
  async function getJSON(p) {
    const r = await fetch(api(p), { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.json();
  }
  // INTEGRATED loudness: started by hand (start → end of a recording), never running continuously.
  // The button starts a NEW measurement (reset) or stops it (value frozen); ↺ clears it.
  const fmtDur = (sec) => { sec = Math.floor(sec || 0); const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, x = sec % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(x).padStart(2, "0"); };
  function integratedControls(host, o) {
    const info = () => ((STATE && STATE.loudness) || {})[o.id] || { state: "idle", lufs_i: null, seconds: 0 };
    const val = div("ac-integ-val", host);
    const send = (action) => post("/loudness", { bus: o.id, action }).then((r) => {
      if (writeRefused(r)) return;
      if (!r.ok) toastErr(T("integ.err", "Mesure intégrée refusée"));
      else { STATE = STATE || {}; STATE.loudness = Object.assign({}, STATE.loudness, (r.body && r.body.buses) || {}); TEXTS.forEach((f) => f()); }
    });
    let run = null, rst = null;
    if (!PUBLIC) {
      const btns = div("ac-integ-btns", host);
      run = mk("toggle", btns, { label: T("integ.run", "INT"), size: "small", tone: "warn", value: info().state === "running" });
      run.on("change", (on) => send(on ? "start" : "stop"));
      rst = mk("toggle", btns, { label: "↺", mode: "momentary", size: "small" });
      rst.on("change", (on) => { if (on) send("reset"); });
      CTLS.push(run, rst);
    }
    TEXTS.push(() => {
      const i = info();
      if (run) run.set(i.state === "running");
      val.classList.toggle("ac-integ--run", i.state === "running");
      val.textContent = i.state === "idle" ? T("integ.idle", "LUFS I —")
        : "LUFS I " + (i.lufs_i == null ? "—" : i.lufs_i.toFixed(1)) + " · " + fmtDur(i.seconds) + (i.state === "stopped" ? " ■" : "");
    });
  }

  async function post(p, body) {
    const r = await fetch(api(p), { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}) });
    let b = null;
    try { b = await r.json(); } catch (e) { b = { error: "http_" + r.status }; }
    return { status: r.status, ok: r.ok, body: b || {} };
  }

  // ─── Id-based path access on the document ──────────────────────────────────────────────────
  function stepInto(cur, part) {
    if (Array.isArray(cur)) return cur.find((x) => x && (x.id === part || x.bus === part));
    return cur == null ? undefined : cur[part];
  }
  function getAt(doc, path) {
    let cur = doc;
    for (const p of path.split(".")) { cur = stepInto(cur, p); if (cur === undefined) return undefined; }
    return cur;
  }
  function setAt(doc, path, value) {
    const parts = path.split(".");
    let cur = doc;
    for (let i = 0; i < parts.length - 1; i++) { cur = stepInto(cur, parts[i]); if (cur == null) return false; }
    cur[parts[parts.length - 1]] = value;
    return true;
  }

  // ─── Settings writes: last write wins, coalesced per path, one request in flight per path ──
  const pend = new Map(), busy = new Set();
  const writing = (path) => pend.has(path) || busy.has(path);
  function sendSet(path, value) {
    if (PUBLIC) return;
    setAt(DOC, path, value);
    pend.set(path, value);
    flushSet(path);
  }
  async function flushSet(path) {
    if (busy.has(path)) return;
    busy.add(path);
    try {
      while (pend.has(path)) {
        const v = pend.get(path); pend.delete(path);
        let r;
        try { r = await post("/set", { path, value: v }); } catch (e) { toastErr(e.message); continue; }
        if (writeRefused(r)) { fetchDoc(true); continue; }
        if (!r.ok) {
          const m = r.body && (r.body.message || r.body.error) || ("HTTP " + r.status);
          if (r.status === 409 && r.body.error === "structure_change")
            toastErr(T("err.structure_change", "Ce réglage change une latence : passez par une modification de structure."));
          else toastErr(fmt(T("err.set", "Réglage refusé ({m})"), { m: (r.body && r.body.errors || []).length ? r.body.errors.map((e) => errText(e)).join(" ; ") : m }));
          fetchDoc(true);
        }
      }
    } finally { busy.delete(path); }
  }
  function toastErr(m) { TOAST(m, "error"); }
  // A zone refusal: 403 {error:"forbidden", refused:[{id|path}]} (nothing applied) or a 200 carrying
  // `refused:[…]` (mixed batch: the allowed part went through). Says WHICH element.
  function writeRefused(r) {
    const b = r.body || {};
    const list = Array.isArray(b.refused) ? b.refused : [];
    if (r.status === 403 || list.length) {
      if (list.length) {
        const names = list.map((x) => { const it = x.id && findItem(x.id); return it ? (it.o.label || it.o.id) : (x.id || x.path || "?"); });
        toastErr(fmt(T("err.zone", "Zone non attribuée : {names}"), { names: names.join(", ") }));
      } else if (b.missing_permission) {
        toastErr(fmt(T("err.perm", "Droit manquant : {p}"), { p: b.missing_permission }));
      } else toastErr(T("err.forbidden", "Action refusée"));
      return true;
    }
    return false;
  }
  const hueOf = (id) => { let h = 2166136261; for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0; return (h >>> 7) % 360; };
  const zonesOf = (id) => ((DOC && DOC.zones) || []).filter((z) => (z.members || []).indexOf(id) >= 0);
  // Decided rule: restricted user -> only strips in a granted zone, plus strips in NO zone.
  function canOperate(id) {
    if (PUBLIC || !ME.restricted) return true;
    const zs = zonesOf(id);
    return !zs.length || zs.some((z) => ME.zones.indexOf(z.id) >= 0);
  }

  // ─── Registries for the current rendering ──────────────────────────────────────────────────
  let CTLS = [], SYNC = [], METERS = [], READS = [], TEXTS = [], GRAPHS = [];   // GRAPHS: redrawn at each /state
  function resetRegistries() {
    CTLS.forEach((c) => { try { c.destroy(); } catch (e) { /* already gone */ } });
    CTLS = []; SYNC = []; METERS = []; READS = []; TEXTS = []; GRAPHS = [];
  }
  // VALUE UNCHANGED -> NOTHING PAINTED (2026-10-18). Every document sync (~1.5 s) re-set every control of the view
  // (1 745 in the classic view at 60 strips) and each set() repainted it: knob SVG rebuilt, value text, aria. The
  // comparison is made against the CONTROL'S OWN value (inst.get(): what it shows), never against what the document
  // said last time — so a refused write (the control shows the dragged value, the document comes back with the old
  // one) still repaints, and so does any outside change (another operator, scene recall, macro, undo). A control
  // being written or dragged is protected upstream (`writing(path)`, `state.dragging` in the library), unchanged.
  // Meters are not concerned (their value is an object that changes at every /state).
  const SAME_KINDS = { knob: 1, fader: 1, toggle: 1, buttons: 1, select: 1, readout: 1 };
  function sameAsShown(inst, v) {
    let cur;
    try { cur = inst.get(); } catch (e) { return false; }
    switch (inst.kind) {
      case "knob": case "fader": {
        const p = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN;
        if (p !== p) return false;                                     // NaN / junk: let set() decide (it ignores it)
        const c = inst.scale && inst.scale.clamp ? inst.scale.clamp(p) : p;
        return c === cur;                                              // -Infinity === -Infinity: an empty fader stays put
      }
      case "toggle": return !!v === cur;
      case "readout": return typeof v === "number" && typeof cur === "number" && (v === cur || (v !== v && cur !== cur));
      case "select": return v != null && cur != null && String(v) === String(cur);
      case "buttons": {
        if (inst.opts && inst.opts.multiple) {
          if (!Array.isArray(v) || !Array.isArray(cur) || v.length !== cur.length) return false;
          return v.every((x, i) => String(x) === String(cur[i]));
        }
        return (v == null && cur == null) || (v != null && cur != null && String(v) === String(cur));
      }
      default: return false;
    }
  }
  function mk(kind, host, opts) {
    const inst = BC().create(kind, host, opts);
    if (PUBLIC || CURDIS) inst.setDisabled(true);
    if (SAME_KINDS[kind] && typeof inst.set === "function" && typeof inst.get === "function") {
      const paint = inst.set;
      inst.set = (v) => { if (!sameAsShown(inst, v)) paint(v); };
    }
    CTLS.push(inst);
    return inst;
  }
  // Same markup as last painted by this helper -> no write (a sync repainted these each poll, unchanged).
  function htmlIf(el, html) {
    if (el._acHtml === html) return false;
    el._acHtml = html; el.innerHTML = html;
    return true;
  }
  // Same for one attribute / one property: a sync re-posting an unchanged aria-pressed still goes through the
  // browser's attribute-change steps (mutation record, style invalidation check).
  function attrIf(el, k, v) { v = String(v); if (el.getAttribute(k) !== v) el.setAttribute(k, v); }
  function propIf(el, k, v) { if (el[k] !== v) el[k] = v; }
  function textIf(el, t) { t = String(t); if (el.textContent !== t) el.textContent = t; }
  function cssIf(el, prop, v) {             // only these paints write these properties: the last written value is kept on the node
    const m = el._acCss || (el._acCss = {}); if (m[prop] === v) return; m[prop] = v;
    if (prop.indexOf("--") === 0) el.style.setProperty(prop, v); else el.style[prop] = v;
  }
  function div(cls, parent, html) {
    const d = document.createElement("div");
    if (cls) d.className = cls;
    if (html != null) d.innerHTML = html;
    if (parent) parent.appendChild(d);
    return d;
  }

  function knobOpts(sp, extra) {
    const o = { draw: "index", min: sp.min, max: sp.max, unit: sp.unit || "", default: sp.def };
    if (sp.step) o.step = sp.step;
    if (sp.scale) o.scale = sp.scale;
    return Object.assign(o, extra || {});
  }
  const specLabel = (sp) => T("p." + sp.k, ({ gain_db: "Gain", invert: "Inverser", mode: "Mode", freq: "Fréq.", slope: "Pente", q: "Q",
    type: "Type", gain: "Gain", enabled: "Actif", threshold: "Seuil", ratio: "Ratio", attack_ms: "Attaque",
    release_ms: "Relâche", makeup_db: "Makeup", knee_db: "Genou", range_db: "Plage", hold_ms: "Maintien",
    ceiling_db: "Plafond", lookahead_ms: "Anticipation", ms: "Retard", pos: "Pan", level_db: "Niveau", link: "Lien stéréo", key_hpf: "Coupe-bas key",
    compensated: "Compensé par le calage" })[sp.k] || sp.k);

  // A control bound to one document path.
  function bindParam(kind, host, opts, path, sp) {
    const cur = getAt(DOC, path);
    const o = Object.assign({}, opts);
    if (cur !== undefined) o.value = fromWire(cur, sp); else if (sp.inv) o.value = true;
    const inst = mk(kind, host, o);
    if (sp.structural) {
      inst.on("change", (v) => editStructure((nd) => { setAt(nd, path, toWire(v, sp)); }));
    } else {
      inst.on("input", (v) => sendSet(path, toWire(v, sp)));
    }
    SYNC.push(() => {
      if (writing(path)) return;
      const v = getAt(DOC, path);
      if (v !== undefined) inst.set(fromWire(v, sp));
    });
    return inst;
  }

  // One control for one parameter spec (bool -> toggle, enum -> buttons, number -> index knob).
  function paramControl(host, path, sp, extra) {
    if (sp.type === "bool") return bindParam("toggle", host, Object.assign({ label: specLabel(sp), size: "small", led: true }, extra), path, sp);   // switch: LED
    if (sp.type === "enum") {
      return bindParam("buttons", host, Object.assign({ label: specLabel(sp) + (sp.unit ? " (" + sp.unit + ")" : ""),
        options: sp.options.map((v) => ({ value: v, label: T("opt." + v, v.toUpperCase()) })) }, extra), path, sp);
    }
    return bindParam("knob", host, knobOpts(sp, Object.assign({ label: specLabel(sp) }, extra)), path, sp);
  }

  // Send: level knob; its integrated push = the REAL `on` parameter (level kept when off).
  // To a group or a master a send is an ASSIGNMENT (0.4.29): end of chain, 0 dB, one per bus — on/off only.
  const ASSIGN_KINDS = ["group", "master"];
  const isAssign = (x) => { const b = (DOC.buses || []).find((q) => q.id === x.bus); return !!b && ASSIGN_KINDS.indexOf(b.kind) >= 0; };
  function bindSend(host, base, x, label) {
    const path = base + ".sends." + x.id + ".level_db", onp = base + ".sends." + x.id + ".on";
    if (isAssign(x)) return bindParam("toggle", host, { label: label || busLabel(x.bus), size: "small", tone: "ok" }, onp, { k: "on", type: "bool" });
    const inst = mk("knob", host, knobOpts(SP_SEND, { label, push: { value: x.on !== false }, value: fromWire(x.level_db, SP_SEND) }));
    inst.on("input", (v) => sendSet(path, toWire(v, SP_SEND)));
    inst.on("push", (on) => sendSet(onp, !!on));
    SYNC.push(() => {
      if (!writing(path)) { const v = getAt(DOC, path); if (v !== undefined) inst.set(fromWire(v, SP_SEND)); }
      if (!writing(onp)) { const o = getAt(DOC, onp); if (o !== undefined) inst.setPush(o !== false); }
    });
    return inst;
  }

  // Filter-like knob with push = module "in" (NOT bypass).
  function bindModuleKnob(host, base, e, sp, label) {
    const path = base + ".chain." + e.id + ".params." + sp.k, bp = base + ".chain." + e.id + ".params.bypass";
    const inst = mk("knob", host, knobOpts(sp, { label, push: { value: !(e.params && e.params.bypass) }, value: getAt(DOC, path) }));
    inst.on("input", (v) => sendSet(path, v));
    inst.on("push", (on) => sendSet(bp, !on));
    SYNC.push(() => {
      if (!writing(path)) { const v = getAt(DOC, path); if (v !== undefined) inst.set(v); }
      if (!writing(bp)) { const b = getAt(DOC, bp); inst.setPush(!b); }
    });
    return inst;
  }

  // Latched toggle bound to a path (PFL ...) and MOMENTARY toggle (ORDRE): a held button is never
  // flipped by a document refresh.
  const HELD = new Set();
  function bindFlag(host, path, opts, sp) {
    const inst = mk("toggle", host, Object.assign({ value: !!fromWire(getAt(DOC, path), sp) }, opts));
    inst.on("change", (v) => sendSet(path, toWire(!!v, sp)));
    SYNC.push(() => { if (writing(path)) return; const v = getAt(DOC, path); if (v !== undefined) inst.set(!!fromWire(v, sp)); });
    return inst;
  }
  // Trim polarity (0.4.155): a ⌀ switch beside the trim knob, wherever the trim is drawn. The engine folds the sign
  // into the trim's gain (same as the gain module's invert): no other block to insert for a phase flip.
  function trimInvert(host, base, tr) {
    const inst = bindFlag(div("ac-trim-inv", host), base + ".chain." + tr.id + ".params.invert",
      { label: T("trim.invert_short", "⌀"), tone: "warn", size: "small" }, null);
    const tip = T("trim.invert_title", "Inverser la polarité (phase)"), btn = inst.el.querySelector("button");
    inst.el.title = tip;
    if (btn) btn.setAttribute("aria-label", tip);
    return inst;
  }
  function bindMomentary(host, path, opts) {
    const needsTalk = opts.needsTalk, dis0 = PUBLIC || CURDIS;
    const inst = mk("toggle", host, Object.assign({ mode: "momentary" }, opts));
    if (needsTalk) TEXTS.push(() => inst.setDisabled(dis0 || !talkOk()));
    inst.on("change", (on) => { if (on) HELD.add(path); else HELD.delete(path); sendSet(path, !!on); micGate(); });
    SYNC.push(() => { if (HELD.has(path) || writing(path)) return; const v = getAt(DOC, path); if (v !== undefined) inst.set(!!v); });
    return inst;
  }
  const talkOk = () => !!(STATE && STATE.talkback && STATE.talkback.wired);
  // Monitorings (0.4.16): as many listen buses as wanted; each operator uses the default one (the first)
  // or one of their own — the choice is per browser (a convenience, not shared state).
  const listens = () => (DOC.buses || []).filter((b) => b.kind === "listen");
  let MYMON = null;
  const monKey = () => "ac_mon_" + VMID;
  function listenBus() {
    const ls = listens();
    const sv = monCurrentId(), sb = sv && ls.find((b) => b.id === sv);     // server side first (ARRANGEMENTS / MONITOR)
    if (sb) return sb;
    if (MYMON == null) { try { MYMON = localStorage.getItem(monKey()) || ""; } catch (e) { MYMON = ""; } }
    return ls.find((b) => b.id === MYMON) || ls[0];
  }
  function pickMonitor(id) {
    if (monPick(id)) return;                           // kept by the server (ARRANGEMENTS / MONITOR)
    MYMON = id;
    try { localStorage.setItem(monKey(), id); } catch (e) { /* private window */ }
    if (LST.on) { listenStop(); listenStart(); }       // the browser follows the chosen monitoring
    render();
  }
  const listenState = () => { const lb = listenBus(); return lb && STATE && ((STATE.listens || {})[lb.id] || (STATE.listen && STATE.listen.bus === lb.id ? STATE.listen : null)); };
  const soloPath = (lb, id) => "buses." + lb.id + ".solo." + id;
  // PFL of `id` in the chosen monitoring; a deselected entry may vanish from the dict (= off).
  // PFL UN PAR UN par défaut (2026-10-17 : « le PFL c'est un par un, pas cumulatif ») : en activer un éteint les
  // autres du même monitoring. Le cumul est une préférence de l'opérateur (page Réglages, onglet Monitoring).
  // Les gestes de GROUPE (sélection multiple, VCA) écoutent tout le groupe et éteignent ce qui est hors du groupe.
  const soloCumul = () => { try { return localStorage.getItem("ac.pfl_cumul") === "1"; } catch (e) { return false; } };
  function soloClearExcept(lb, keep) {
    if (soloCumul()) return;
    const so = (getAt(DOC, "buses." + lb.id + ".solo")) || {};
    Object.keys(so).forEach((k) => { if (so[k] && !keep.has(k)) { const p = soloPath(lb, k); setAt(DOC, p, false); sendSet(p, false); } });
  }
  function soloApply(lb, id, on) {
    if (on) soloClearExcept(lb, new Set([id]));
    const p = soloPath(lb, id); setAt(DOC, p, on); sendSet(p, on);
  }
  function bindSolo(host, lb, id, opts) {
    const path = soloPath(lb, id);
    const inst = mk("toggle", host, Object.assign({ value: !!getAt(DOC, path) }, opts));
    inst.on("change", (v) => { soloApply(lb, id, !!v); syncAll(); });
    SYNC.push(() => { if (!writing(path)) inst.set(!!getAt(DOC, path)); });
    return inst;
  }
  async function addMonitor() {
    let made = null;
    await editStructure((nd) => {
      const ls = nd.buses.filter((b) => b.kind === "listen"), base = ls[0] || {};
      const id = freshId("b", idsOf(nd));
      const label = ME.user ? fmt(T("mon.mine_of", "Monitoring {u}"), { u: ME.user }) : fmt(T("mon.n", "Monitoring {n}"), { n: ls.length + 1 });
      nd.buses.push({ id, kind: "listen", label, short: "", width: base.width || 2, chain: [], fallback: base.fallback || "",
        output: true, compensation: "minimal", solo: {}, mode: base.mode || "pfl" });
      MYMON = id; made = id;
      try { localStorage.setItem(monKey(), id); } catch (e) { /* private window */ }
    });
    // le monitoring qu'on se crée est À SOI (2026-10-17) : le serveur l'attribue aussitôt à son créateur
    if (made && DOC && (DOC.buses || []).some((b) => b.id === made)) monClaim(made);
  }
  function monClaim(id) {
    const u = orch("/monitor/claim");
    if (!u) return;
    fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bus: id }) })
      .then((r) => r.json().then((j) => ({ r, j })))
      .then(({ r, j }) => {
        if (!r.ok) throw new Error(j.error_code || ("http_" + r.status));
        ME.monitor = j.monitor;
        if (LST.on) { listenStop(); listenStart(); }
        render();
      })
      .catch((e) => toastErr(T("mon.err_" + (e && e.message), T("mon.err_claim", "Monitoring créé, mais pas attribué par le serveur"))));
  }

  // ─── Document helpers ──────────────────────────────────────────────────────────────────────
  const itemsOf = () => [].concat(
    (DOC.strips || []).map((o) => ({ t: "strip", o })),
    (DOC.buses || []).map((o) => ({ t: "bus", o })));
  const baseOf = (it) => (it.t === "strip" ? "strips." : "buses.") + it.o.id;
  const findItem = (id) => itemsOf().find((i) => i.o.id === id);
  const elOf = (o, kind) => (o.chain || []).find((e) => e.kind === kind);
  const busLabel = (id) => { const b = (DOC.buses || []).find((x) => x.id === id); return b ? (b.label || b.id) : id; };
  const compLabel = (m) => T("comp." + (m || "aligned"), ({ aligned: "aligné", minimal: "minimal", direct: "direct" })[m || "aligned"] || m);
  // latency of a report entry (/state latency) in words: one figure, or min–max for a "direct" bus (each source at its own)
  const latText = (r) => r.min_ms != null && r.min_ms !== r.latency_ms
    ? num(r.min_ms, { precision: 1 }) + "–" + num(r.latency_ms, { unit: "ms", precision: 1 }) : num(r.latency_ms, { unit: "ms", precision: 1 });
  const busKindLabel = (k) => T("bus." + k, ({ group: "groupe", master: "master", aux: "aux", matrix: "matrice", mixminus: "N-1", listen: "écoute" })[k] || k);
  const rid = (p) => p + "_" + Math.random().toString(36).slice(2, 7);
  // A direct output's name: its own label, else « Sortie directe N » (its rank on the strip).
  // An insert's name: its own label, else « Insert N » (its rank among the strip's inserts).
  const insList = (s) => (s.chain || []).filter((e) => e.kind === "insert");
  const insName = (s, e) => e.label || (FIXED_LABEL("insert") + (insList(s).length > 1 ? " " + (insList(s).indexOf(e) + 1) : ""));
  const elName = (s, e) => e.kind === "module" ? MOD_LABEL(e.type) : e.kind === "insert" ? insName(s, e) : FIXED_LABEL(e.kind);
  // Width of the signal right before element `eid` (2 after a pan) — mirror of console_model.width_before.
  function widthBefore(s, eid) {
    let w = s.width || 1;
    for (const e of s.chain || []) { if (e.id === eid) return w; if (e.kind === "pan") w = 2; }
    return w;
  }
  const doutName = (s, d) => d.label || (T("direct", "Direct Out") + ((s.direct_outs || []).length > 1
    ? " " + ((s.direct_outs || []).indexOf(d) + 1) : ""));

  function summary(e) {
    const p = e.params || {};
    switch (e.type) {
      case "filter": return String(p.mode || "hpf").toUpperCase() + " " + num(p.freq, { scale: "log", unit: "Hz" }) + " · " + (p.slope || "12") + " dB/oct";
      case "eq4": { const n = ["b1", "b2", "b3", "b4"].filter((b) => p[b] && p[b].enabled).length;
        return fmt(T("sum.bands", "{n} bande(s) actives"), { n }); }
      case "comp": return num(p.ratio, { precision: 1 }) + ":1 · " + num(p.threshold, { unit: "dB", precision: 0 });
      case "gate": return num(p.threshold, { unit: "dB", precision: 0 });
      case "duck": return "−" + num(p.range_db, { unit: "dB", precision: 0 }) + " · " + num(p.threshold, { unit: "dB", precision: 0 });
      case "limiter": return num(p.ceiling_db, { unit: "dBFS", precision: 1 });   // crête ÉCHANTILLON (dsp_limiter, sans suréchantillonnage) : pas du dBTP
      case "limiter_tp": return num(p.ceiling_db, { unit: "dBTP", precision: 1 });  // crête VRAIE (dsp_limtp, ×4, BS.1770)
      case "delay": return num(p.ms, { unit: "ms", precision: 1 });
      case "gain": return num(p.gain_db, { unit: "dB", precision: 1 }) + (p.invert ? " ⌀" : "");
      case "plugin": return pluginName(p.uri);
      default: return "";
    }
  }
  function fixedText(e) {
    const p = e.params || {};
    if (e.kind === "trim") return num(p.gain_db, { unit: "dB", precision: 1 }) + (p.invert ? " ⌀" : "");
    if (e.kind === "fader") return num(fromWire(p.gain_db, SP_FADER), { unit: "dB", precision: 1 });
    if (e.kind === "pan") return Math.abs(p.pos) < 0.005 ? "C" : (p.pos < 0 ? "L" : "R") + Math.round(Math.abs(p.pos) * 100);
    if (e.kind === "mute") return p.on ? T("muted", "coupé") : "";
    if (e.kind === "insert") {
      if (p.on === false) return T("ins.inactive", "Inactif");
      const port = ((DOC && DOC.inputs) || []).find((i) => i.id === (e.return || {}).src);
      return port ? (port.label || port.flow || port.id) : T("ins.no_return", "retour non branché");
    }
    return "";
  }

  // ═══ Historique de niveau (2026-10-17) ═══════════════════════════════════════════════════════════
  // Gardé PAR LA CONSOLE (GET /history : il survit au rechargement de la page) ; l'interface s'en sert pour amorcer
  // une mémoire locale (60 s, une valeur par relève), puis l'allonge à chaque relève nouvelle (`meter_seq` de /state).
  // Toutes les vues (fiche, vue d'ensemble, encart d'écoute) y lisent.
  const HISTC = { d: {}, seeded: false, loading: false, seq: null };
  function histSeed() {
    if (HISTC.seeded || HISTC.loading) return;
    HISTC.loading = true;
    getJSON("/history?res=100&step=1").then((r) => {
      Object.entries((r && r.h) || {}).forEach(([id, v]) => { HISTC.d[id] = { pk: (v[0] || []).slice(-HIST_FINE), rm: (v[1] || []).slice(-HIST_FINE) }; });
      HISTC.seeded = true;
    }).catch(() => { HISTC.seeded = true; })                  // console sans /history (pas encore redéployée) : mémoire locale seule,
      .finally(() => { HISTC.loading = false; });           // jamais une requête retentée à chaque relève
  }
  const HIST_FINE = 600;
  function histAppend(s) {
    if (!HISTC.seeded) { histSeed(); return; }
    if (s.meter_seq == null || s.meter_seq === HISTC.seq) return;
    HISTC.seq = s.meter_seq;
    const M = s.meters || {};
    const mx = (a, b) => { const v = (a || [b]).filter((x) => typeof x === "number"); return v.length ? Math.max(-120, Math.max.apply(null, v)) : -120; };
    ["strips", "buses"].forEach((k) => Object.entries(M[k] || {}).forEach(([id, g]) => {
      const h = HISTC.d[id] || (HISTC.d[id] = { pk: [], rm: [] });
      h.pk.push(Math.round(mx(g.peak_db_ch, g.peak_db))); h.rm.push(Math.round(mx(g.rms_db_ch, g.rms_db)));
      if (h.pk.length > HIST_FINE) { h.pk.shift(); h.rm.shift(); }
    }));
  }
  // SVG d'un historique : aire RMS + ligne de crête, échelle -60…0 dBFS, repères à -6 et -18 dBFS
  function histSvg(pk, rm, n) {
    const N = n || HIST_FINE, y = (v) => (50 - Math.max(0, Math.min(1, (v + 60) / 60)) * 50).toFixed(1);
    const x = (i, len) => ((N - len + i) * 200 / (N - 1)).toFixed(1);
    const line = (a) => a.map((v, i) => x(i, a.length) + " " + y(v)).join(" L");
    const area = rm.length ? "M" + x(0, rm.length) + " 50 L" + line(rm) + " L" + x(rm.length - 1, rm.length) + " 50 Z" : "";
    return '<svg viewBox="0 0 200 50" preserveAspectRatio="none" aria-hidden="true">'
      + '<path class="ac-hist-grid" d="M0 ' + y(-6) + 'H200M0 ' + y(-18) + 'H200"/>'
      + (area ? '<path class="ac-hist-rms" d="' + area + '"/>' : "")
      + (pk.length ? '<path class="ac-hist-pk" d="M' + line(pk) + '"/>' : "") + "</svg>";
  }
  // Grand historique (popup) : 1 min en détail (mémoire locale) ou 10 min résumées (demandées à la console).
  function histPanel(host, id) {
    const bar = div("ac-frow", host);
    const span = mk("buttons", div("", bar), { label: "", value: TOOL.hspan || "60", options: [{ value: "60", label: "1 min" }, { value: "600", label: "10 min" }] });
    const g = div("ac-hist ac-hist--big", host);
    const legend = div("ac-hist-legend", host, esc(T("hist.legend", "Ligne : crête · aire : rms · repères -6 et -18 dBFS")));
    legend.setAttribute("aria-hidden", "true");
    let coarse = null, at = 0;
    const draw = () => {
      if ((TOOL.hspan || "60") === "600") {
        if (!coarse || Date.now() - at > 5000) { at = Date.now(); getJSON("/history?res=1000&step=1&ids=" + encodeURIComponent(id)).then((r) => {
          const v = ((r && r.h) || {})[id]; coarse = v ? { pk: v[0], rm: v[1] } : { pk: [], rm: [] }; g.innerHTML = histSvg(coarse.pk, coarse.rm, 600); }).catch(() => {}); }
        else g.innerHTML = histSvg(coarse.pk, coarse.rm, 600);
      } else { const h = HISTC.d[id]; g.innerHTML = histSvg(h ? h.pk : [], h ? h.rm : []); }
    };
    span.on("change", (v) => { TOOL.hspan = v; coarse = null; draw(); });
    draw(); GRAPHS.push(draw);
  }
  function histCell(host, id, onTap, label) {
    const b = document.createElement(onTap ? "button" : "div");
    if (onTap) { b.type = "button"; b.addEventListener("click", () => onTap(b)); }
    b.className = "ac-hist"; b.setAttribute("aria-label", label || T("hist.title", "Historique du niveau"));
    host.appendChild(b);
    const draw = () => { const h = HISTC.d[id]; b.innerHTML = histSvg(h ? h.pk : [], h ? h.rm : []); };
    draw(); GRAPHS.push(draw);
    return b;
  }

  // ═══ Saturation (2026-10-17) ══════════════════════════════════════════════════════════════════
  // Une crête à 0 dBFS ou plus sur une tranche ou un bus est RETENUE : alerte « CLIP » dans la barre du haut (nombre,
  // liste au toucher, acquittement) et témoin de chaque vu-mètre. Durée au choix de l'opérateur (page Réglages ›
  // Affichage) : quelques secondes, ou jusqu'à acquittement. 10 relèves par seconde suffisent : chaque relève porte
  // la crête MAXIMALE de sa fenêtre, aucune saturation brève n'est perdue.
  const CLIP = { items: {}, pop: null, server: null, rev: null, ev: [], loading: false };
  // Journal de la CONSOLE (GET /clips, 24 h, date et heure à la ms) : relu quand /state annonce un nouveau `clip_rev`.
  // L'alerte se déduit du journal (mode secondes : fin récente ; mode acquittement : postérieure au dernier
  // acquittement, retenu par console et par navigateur). Console sans /clips : suivi local d'avant.
  const clipAckKey = () => "ac.clip_ack_at." + VMID;
  const clipAckAt = () => { try { return parseFloat(localStorage.getItem(clipAckKey())) || 0; } catch (e) { return 0; } };
  function clipSync(s) {
    if (CLIP.server === false || s.clip_rev == null || s.clip_rev === CLIP.rev || CLIP.loading) return;
    CLIP.loading = true;
    const want = s.clip_rev;
    getJSON("/clips?since=" + Math.floor(Date.now() - 86400000)).then((r) => {
      CLIP.server = true; CLIP.rev = want; CLIP.ev = (r && r.events) || []; CLIP.skew = r && r.now ? Date.now() - r.now : 0; clipRecompute();
    }).catch(() => { CLIP.server = false; }).finally(() => { CLIP.loading = false; });
  }
  function clipRecompute() {
    // an acknowledgement holds in BOTH modes (0.4.145): in « a few seconds » mode an acknowledged clip used to come back at
    // the next /state for the rest of its seconds — the operator had to press again. Only a clip ending AFTER it is shown.
    const now = Date.now() - (CLIP.skew || 0), ack = clipAckAt() - (CLIP.skew || 0);
    const lim = clipMode() === "ack" ? ack : Math.max(ack, now - clipSecs() * 1000);
    const items = {};
    CLIP.ev.forEach((e) => { if (e.end > lim) { const it = items[e.id]; if (!it || e.end > it.last) items[e.id] = { id: e.id, label: e.label, first: e.start, last: e.end, max: e.max }; } });
    CLIP.items = items;
    clipPaint();
  }
  const clipMode = () => { try { return localStorage.getItem("ac.clip_mode") === "ack" ? "ack" : "secs"; } catch (e) { return "secs"; } };
  const clipSecs = () => { try { const v = parseFloat(localStorage.getItem("ac.clip_secs")); return v >= 1 && v <= 60 ? v : 3; } catch (e) { return 3; } };
  function clipTrack(M) {
    if (CLIP.server) { clipRecompute(); return; }          // le journal de la console fait foi
    const now = Date.now();
    if (now - clipAckAt() < 250) { clipPaint(); return; }  // a meter window that began before the acknowledgement is not a new clip
    [["strips", DOC.strips], ["buses", DOC.buses]].forEach(([k, list]) => {
      Object.entries(M[k] || {}).forEach(([id, g]) => {
        const pk = g.peak_db_ch || [g.peak_db];
        if (pk.some((v) => typeof v === "number" && v >= 0)) {
          const o = (list || []).find((x) => x.id === id);
          const it = CLIP.items[id] || (CLIP.items[id] = { id, label: (o && (o.label || o.id)) || id, first: now, n: 0 });
          it.last = now; it.n++; it.max = Math.max(it.max == null ? -Infinity : it.max, ...pk.filter((v) => typeof v === "number"));
        }
      });
    });
    if (clipMode() === "secs") {
      const lim = clipSecs() * 1000;
      Object.keys(CLIP.items).forEach((id) => { if (now - CLIP.items[id].last > lim) delete CLIP.items[id]; });
    }
    clipPaint();
  }
  function clipAck() {
    try { localStorage.setItem(clipAckKey(), String(Date.now())); } catch (e) { /* private window */ }
    CLIP.items = {}; METERS.forEach((m) => { if (m.inst.resetClip) m.inst.resetClip(); }); clipPaint(); clipPopClose();
  }
  function clipPaint() {
    const b = shell.clipBtn; if (!b) return;
    const ids = Object.keys(CLIP.items);
    b.hidden = !ids.length;
    b.textContent = "CLIP · " + ids.length;
    b.setAttribute("aria-label", fmt(T("clip.aria", "Saturation sur {n} élément(s) : voir la liste"), { n: ids.length }));
    if (CLIP.pop) clipPopFill();
  }
  function clipPopClose() { if (CLIP.pop) { CLIP.pop.remove(); CLIP.pop = null; document.removeEventListener("pointerdown", clipAway, true); } }
  function clipAway(ev) { if (CLIP.pop && !CLIP.pop.contains(ev.target) && ev.target !== shell.clipBtn) clipPopClose(); }
  // date et heure précises (à la milliseconde) d'un instant du journal, dans l'heure locale du poste
  const clipWhen = (ms) => { const d = new Date(ms + (CLIP.skew || 0)), p2 = (n) => String(n).padStart(2, "0");
    return p2(d.getDate()) + "/" + p2(d.getMonth() + 1) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds()) + "." + String(d.getMilliseconds()).padStart(3, "0"); };
  // The pop-over is BUILT ONCE and only its list is refreshed (0.4.145). It used to be rebuilt from scratch at every /state
  // (10 per second): the « Acquitter » button pressed was destroyed before the release, the click never came — the
  // operator had to press several times. The button now lives as long as the pop-over; the 24 h log is redrawn only
  // when the console announces a new one (clip_rev).
  function clipPopFill() {
    const P = CLIP.pop;
    if (!P.amList) {
      div("ac-pop-t", P, esc(T("clip.title", "Saturation atteinte")));
      P.amList = div("ac-clip-list", P); P.amLog = div("ac-clip-logbox", P); P.amRev = undefined;
      const a = document.createElement("button");
      a.type = "button"; a.className = "ac-fiche-btn ac-fiche-btn--wide ac-clip-ack"; a.textContent = T("clip.ack", "Acquitter");
      a.addEventListener("click", clipAck);
      P.appendChild(a);
      div("ac-clip-mode", P, esc(clipMode() === "ack" ? T("clip.mode_ack", "Retenu jusqu'à acquittement (Réglages › Affichage)")
        : fmt(T("clip.mode_secs", "Retenu {s} s (Réglages › Affichage)"), { s: clipSecs() })));
    }
    const L = P.amList; L.innerHTML = "";
    const now = Date.now() - (CLIP.skew || 0), list = Object.values(CLIP.items).sort((a, b) => b.last - a.last);
    if (!list.length) div("ac-empty", L, esc(T("clip.none", "Plus aucune saturation retenue.")));
    list.forEach((it) => {
      const r = div("ac-clip-row", L);
      div("ac-clip-n", r, esc(it.label));
      div("ac-clip-t", r, esc(fmt(T("clip.ago", "il y a {s} s · max {m} dBFS"), { s: Math.round((now - it.last) / 1000), m: (it.max || 0).toFixed(1) })));
    });
    const rev = CLIP.server ? String(CLIP.rev) + ":" + CLIP.ev.length : "";
    if (P.amRev !== rev) { P.amRev = rev; P.amLog.innerHTML = ""; if (CLIP.server && CLIP.ev.length) clipLogInto(P.amLog); }   // le journal des 24 h, le plus récent d'abord
  }
  function clipLogInto(host) {
    div("ac-fsec-k", host, esc(fmt(T("clip.log", "Journal · 24 h · {n} événement(s)"), { n: CLIP.ev.length })));
    const lg = div("ac-clip-log", host);
    CLIP.ev.slice().sort((a, b) => b.start - a.start).forEach((e) => {
      const r = div("ac-clip-lrow", lg);
      div("ac-clip-lt", r, esc(clipWhen(e.start)));
      div("ac-clip-ln", r, esc(e.label || e.id));
      const dur = Math.max(0, e.end - e.start);
      div("ac-clip-lv", r, esc((e.max >= 0 ? "+" : "") + Number(e.max).toFixed(1) + " dBFS" + (dur ? " · " + (dur / 1000).toFixed(1) + " s" : "")));
    });
  }
  // Onglet Journaux (plan des Réglages validé le 2026-10-17) : saturations des 24 h ; le journal d'exploitation
  // (qui a fait quoi, tenu par l'orchestrateur) viendra s'y ajouter.
  function renderJournalsTab(host) {
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("clip.title_log", "Saturations")));
    if (CLIP.server === false) div("ac-zones-note", sec, esc(T("clip.no_server", "Journal indisponible : console sans journal des saturations (redéploiement nécessaire).")));
    else if (!CLIP.ev.length) div("ac-empty", sec, esc(T("clip.log_empty", "Aucune saturation dans les dernières 24 h.")));
    else clipLogInto(sec);
    const a = document.createElement("button");
    a.type = "button"; a.className = "ac-fiche-btn"; a.textContent = T("clip.ack", "Acquitter");
    a.addEventListener("click", () => { clipAck(); render(); });
    sec.appendChild(a);
  }
  function clipPopOpen() {
    if (CLIP.pop) { clipPopClose(); return; }
    CLIP.pop = div("ac-pop ctl-dense ac-clip-pop", document.body);
    clipPopFill();
    const r = shell.clipBtn.getBoundingClientRect(), w = Math.min(440, window.innerWidth - 32);
    CLIP.pop.style.width = w + "px";
    CLIP.pop.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.right - w)) + "px";
    CLIP.pop.style.top = (r.bottom + 6) + "px";
    document.addEventListener("pointerdown", clipAway, true);
  }

  // ═══ Shell ════════════════════════════════════════════════════════════════════════════════════
  // Barre du haut sur UNE ligne (maquette B retenue le 2026-10-17) : vues en icônes, outils de la vue, état en
  // texte court, bascules Zones / Monitoring / Écoute en boutons-icônes de 44 px. Icônes en SVG au trait,
  // couleur du texte (currentColor) : le thème décide, aucune couleur ici.
  const ICON = (() => {
    const sv = (w, body) => '<svg width="' + w + '" height="' + w + '" viewBox="0 0 20 20" aria-hidden="true" focusable="false">' + body + "</svg>";
    const st = 'fill="none" stroke="currentColor" stroke-width="1.6"';
    return {
      console: sv(20, '<path d="M4 3v14M10 3v14M16 3v14" ' + st + '/><rect x="2" y="11" width="4" height="3" rx="1" fill="currentColor"/><rect x="8" y="6" width="4" height="3" rx="1" fill="currentColor"/><rect x="14" y="9" width="4" height="3" rx="1" fill="currentColor"/>'),
      // VUE CLASSIQUE (2026-10-18, choisie par l'exploitant) : un cadre de tranche, trois rotatifs sans aiguille, trois faders
      classic: sv(20, '<path d="M2 2h16v16H2zM6.9 5.6a1.6 1.6 0 1 1-3.2 0a1.6 1.6 0 1 1 3.2 0M11.6 5.6a1.6 1.6 0 1 1-3.2 0a1.6 1.6 0 1 1 3.2 0M16.3 5.6a1.6 1.6 0 1 1-3.2 0a1.6 1.6 0 1 1 3.2 0M5.3 9.5v6.5M10 9.5v6.5M14.7 9.5v6.5" ' + st + '/><path d="M3.7 13.4h3.2v1.8H3.7zM8.4 10.2h3.2v1.8H8.4zM13.1 11.8h3.2v1.8h-3.2z" fill="currentColor"/>'),
      chain: sv(20, '<rect x="1.5" y="7" width="4.5" height="6" rx="1" ' + st + '/><rect x="7.75" y="7" width="4.5" height="6" rx="1" ' + st + '/><rect x="14" y="7" width="4.5" height="6" rx="1" ' + st + '/>'),
      synoptic: sv(20, '<circle cx="4" cy="5" r="2" ' + st + '/><circle cx="4" cy="15" r="2" ' + st + '/><circle cx="16" cy="10" r="2" ' + st + '/><path d="M6 5c5 0 5 5 8 5M6 15c5 0 5-5 8-5" ' + st + '/>'),
      config: sv(20, '<path d="M3 6h14M3 14h14" ' + st + '/><circle cx="8" cy="6" r="2.2" fill="var(--bg, transparent)" stroke="currentColor" stroke-width="1.6"/><circle cx="13" cy="14" r="2.2" fill="var(--bg, transparent)" stroke="currentColor" stroke-width="1.6"/>'),
      zones: sv(20, '<rect x="2.5" y="2.5" width="6" height="6" rx="1.2" ' + st + '/><rect x="11.5" y="2.5" width="6" height="6" rx="1.2" ' + st + '/><rect x="2.5" y="11.5" width="6" height="6" rx="1.2" ' + st + '/><rect x="11.5" y="11.5" width="6" height="6" rx="1.2" ' + st + '/>'),
      monitor: sv(20, '<path d="M4 11a6 6 0 0 1 12 0" ' + st + '/><path d="M10 11 13 7" ' + st + '/><path d="M3 15h14" ' + st + '/>'),
      listen: sv(22, '<path d="M3.5 12v-1.5a6.5 6.5 0 0 1 13 0V12" ' + st + '/><rect x="2.5" y="11.2" width="3.6" height="5.6" rx="1.4" fill="currentColor"/><rect x="13.9" y="11.2" width="3.6" height="5.6" rx="1.4" fill="currentColor"/>'),
      multi: sv(18, '<rect x="2.5" y="2.5" width="6" height="6" rx="1.2" ' + st + '/><rect x="11.5" y="2.5" width="6" height="6" rx="1.2" fill="currentColor"/><rect x="2.5" y="11.5" width="6" height="6" rx="1.2" fill="currentColor"/><rect x="11.5" y="11.5" width="6" height="6" rx="1.2" ' + st + '/>'),
      build: sv(18, '<path d="M3.5 16.5 13 7M11 4.5l4.5 4.5-2.3 2.3-4.5-4.5z" ' + st + '/>'),
      strips: sv(20, '<rect x="2.5" y="3" width="4" height="14" rx="1" ' + st + '/><rect x="8" y="3" width="4" height="14" rx="1" ' + st + '/><rect x="13.5" y="3" width="4" height="14" rx="1" ' + st + '/><path d="M3.5 7h2M9 11h2M14.5 9h2" ' + st + '/>'),
      // grille de routage (proposition 5, retenue le 2026-10-17) : la page Patch est une matrice de points de croisement
      io: sv(20, '<path d="M6 2.5v15M10 2.5v15M14 2.5v15M2.5 6h15M2.5 10h15M2.5 14h15" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="6" cy="10" r="1.8" fill="currentColor"/><circle cx="10" cy="6" r="1.8" fill="currentColor"/><circle cx="14" cy="14" r="1.8" fill="currentColor"/>'),
      settings: sv(20, '<path d="M3 5h8M15 5h2M3 10h2M9 10h8M3 15h10M17 15h0" ' + st + '/><circle cx="13" cy="5" r="2" ' + st + '/><circle cx="7" cy="10" r="2" ' + st + '/><circle cx="15" cy="15" r="2" ' + st + '/>'),
      chev: '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
    };
  })();
  // Bouton-icône de 44 px. `pressed` : bascule (aria-pressed), sinon simple bouton.
  // a tool button of the top bar that also shows its NAME under the icon when the view names are shown (2026-10-18)
  function labIconBtn(parent, icon, label, onClick, pressed, name) {
    const b = iconBtn(parent, icon, label, onClick, pressed);
    b.classList.add("ac-ib--lab");
    const lab = document.createElement("span"); lab.className = "ac-seg-lab"; lab.textContent = name || label; b.appendChild(lab);
    return b;
  }
  function iconBtn(parent, icon, label, onClick, pressed) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-ib"; b.innerHTML = ICON[icon] || "";
    b.setAttribute("aria-label", label); b.title = label;
    if (pressed !== undefined) b.setAttribute("aria-pressed", pressed ? "true" : "false");
    if (onClick) b.addEventListener("click", onClick);
    parent.appendChild(b);
    return b;
  }
  const VIEWS = () => [
    { value: "console", label: T("view.console", "Console") },
    { value: "detail", label: T("view.detail", "Vue classique"), icon: "classic" },   // valeur interne "detail" gardée (vue mémorisée, liens)
    { value: "chain", label: T("view.chain", "Ordre du signal") },
    { value: "synoptic", label: T("view.synoptic", "Synoptique") }].concat(PUBLIC ? [] : [
    // l'ancienne « Configuration » scindée (2026-10-17) : la FORME de la console (tranches, bus) et ses I/O (patch,
    // flux) ; « Configuration » est réservé aux réglages de la console (bouton Réglages, à droite)
    { value: "config", label: T("view.strips", "Tranches et bus"), icon: "strips" },
    { value: "io", label: T("view.io", "I/O"), icon: "io" }]);
  let ELV = null;   // view host
  function shell() {
    EL.innerHTML = "";
    const root = div("ac-root", EL);
    const top = div("ac-top", root);
    const nt = div("ac-notice", root); nt.id = "ac-notice"; nt.hidden = true;
    ELV = div("ac-view", root);
    ELV.id = "ac-view";
    shell.tools = null; shell.seg = null; shell.lstSync = null;
    if (WIN) {
      const stat = div("ac-stat", top);
      stat.innerHTML = '<span class="ac-conn" id="ac-conn"></span><span class="ac-ver" id="ac-ver"></span><span class="ac-st-txt" id="ac-st-txt"></span>';
      root.classList.add("ac-root--win"); ZEL = div("ac-zhost", root); ZEL.hidden = true; MEL = div("ac-zhost", root); MEL.hidden = true;
      root.insertBefore(ZEL, ELV); root.insertBefore(MEL, ELV); return;
    }
    // le NOM de la console en tête (2026-10-17) : visible sur la page publique seulement. Dans l'orchestrateur, la
    // bande de sous-menu (plugin_section.html, 66c1139) affiche déjà l'instance et son statut : ici il ferait
    // doublon, il reste pour les lecteurs d'écran
    const nm = div("ac-name", top); nm.id = "ac-name"; nm.textContent = (STATE && STATE.hostname) || "";
    if (!PUBLIC) nm.classList.add("ac-sr");
    const seg = div("ac-seg", top);
    seg.setAttribute("role", "tablist"); seg.setAttribute("aria-label", T("view.label", "Vue"));
    // LIBELLÉS sous les icônes par défaut (2026-10-18) ; un bouton au bout de la barre la réduit aux icônes seules
    // (l'ancien rendu). Choix mémorisé par navigateur.
    const SEGK = "ac.seglabels";
    const segLabels = () => { try { return localStorage.getItem(SEGK) !== "0"; } catch (e) { return true; } };
    VIEWS().forEach((v) => { const b = iconBtn(seg, v.icon || v.value, v.label, () => setView(v.value)); b.classList.add("ac-seg-b"); b.setAttribute("role", "tab"); b.dataset.v = v.value;
      const lab = document.createElement("span"); lab.className = "ac-seg-lab"; lab.textContent = v.label; b.appendChild(lab); });
    const fold = document.createElement("button");
    fold.type = "button"; fold.className = "ac-seg-fold";
    const foldPaint = () => { const on = segLabels(); seg.classList.toggle("ac-seg--labels", on); top.classList.toggle("ac-top--labels", on);
      fold.textContent = on ? "‹" : "›";
      fold.title = on ? T("view.fold", "Réduire : icônes seules") : T("view.unfold", "Afficher les noms des vues");
      fold.setAttribute("aria-label", fold.title); fold.setAttribute("aria-expanded", on ? "true" : "false"); };
    fold.addEventListener("click", () => { try { localStorage.setItem(SEGK, segLabels() ? "0" : "1"); } catch (e) { /* private window */ } foldPaint(); });
    seg.appendChild(fold); foldPaint();
    shell.seg = seg; segSync();
    shell.tools = div("ac-top-tools", top);            // outils de la vue courante, reconstruits à chaque rendu
    div("ac-top-sp", top);
    const cb = document.createElement("button");             // alerte de saturation : cachée tant que rien n'a saturé
    cb.type = "button"; cb.className = "ac-clip-btn"; cb.hidden = true;
    cb.addEventListener("click", clipPopOpen);
    top.appendChild(cb); shell.clipBtn = cb; clipPaint();
    const stat = div("ac-stat", top);
    stat.innerHTML = '<span class="ac-conn" id="ac-conn"></span><span class="ac-ver" id="ac-ver"></span><span class="ac-st-txt" id="ac-st-txt"></span>';
    if (!PUBLIC) { const sf = div("ac-surf", top); sf.id = "ac-surf"; sf.hidden = true; surfPaint(); }
    if (!PUBLIC) {
      const right = div("ac-top-r", top);
      const scb = labIconBtn(right, "scenes", T("scn.title", "Scènes"), () => { SCN.open = !SCN.open; scb.setAttribute("aria-pressed", SCN.open ? "true" : "false");
        if (SCN.open) scnLoad().then(renderScenes); else renderScenes(); }, SCN.open);   // SCENES / SAFE
      // CART PANEL: shown when a cart feeds a port of the console, or is chosen in Réglages → Cartouchier
      CRBTN = labIconBtn(right, "cart", T("cart.title", "Cartouchier"), cartToggle, SRC.open);
      CRBTN.hidden = !cartList().length || !window.MXLPluginUI;
      const zb = labIconBtn(right, "zones", T("zones", "Zones"), () => { ZUI.open = !ZUI.open; zb.setAttribute("aria-pressed", ZUI.open ? "true" : "false");
        if (ZUI.open) loadZoneData().then(render); else render(); }, ZUI.open);
      // monitoring (listen, talkback) is operators' business: never on a public page
      // RÉGLAGES de la console (2026-10-17) : le panneau s'ouvre sur l'onglet Monitoring (écoute, ordre) ; d'autres
      // onglets (préférences de l'opérateur…) viendront s'y ranger. Icône + mot : l'icône seule ne se comprenait pas.
      // une PAGE à part entière (2026-10-17 : « une nouvelle page qui se charge, pas un élément qui se rajoute en
      // haut ») : elle remplace la vue courante ; un second appui ramène à la vue d'où l'on venait
      const mb = iconBtn(right, "settings", T("cfgp.title", "Réglages de la console"), () => {
        if (VIEW === "settings") setView(shell.prevView || "console"); else { shell.prevView = VIEW; setView("settings"); } }, VIEW === "settings");
      shell.cfgBtn = mb;
      mb.classList.add("ac-ib--text");
      const ml = document.createElement("span"); ml.textContent = T("cfgp.short", "Réglages"); mb.appendChild(ml);
      // Écouter la console d'un appui, sans passer par le panneau Monitoring (demande du 2026-10-17)
      // Au retour sur la page, le navigateur (Safari sur iPad d'abord) bloque l'audio jusqu'au premier toucher : ce
      // toucher, s'il tombe sur le casque, REPREND l'écoute — il la coupait aussitôt (le pointerdown la reprenait, le
      // clic du même geste la basculait à l'arrêt ; 2026-10-17).
      const lb = labIconBtn(right, "listen", T("lst.head_off", "Écouter la console"), () => {
        if (LST.on && (listenWaiting() || Date.now() - (LST.resumedAt || 0) < 800)) { listenResumeNow(); return; }
        const on = !LST.on; listenRemember(on); if (on) listenStart(); else listenStop(); }, LST.on, T("lst.short", "Écoute"));   // name under the icon when the names are shown (2026-10-18)
      lb.classList.add("ac-ib--listen");
      shell.lstSync = () => {
        const wait = listenWaiting();
        lb.setAttribute("aria-pressed", LST.on && !wait ? "true" : "false");
        lb.classList.toggle("ac-ib--wait", wait);                 // en attente d'un toucher : orange, pas une erreur
        lb.classList.toggle("ac-ib--err", !!LST.err && !wait);
        const t = wait ? T("lst.tap_resume", "Touchez la page pour reprendre l'écoute")
          : LST.err ? fmt(T("mon.error", "Erreur : {m}"), { m: LST.err }) : (LST.on ? T("lst.head_on", "Écoute active : appuyer pour couper") : T("lst.head_off", "Écouter la console"));
        lb.title = t; lb.setAttribute("aria-label", t);
      };
      shell.lstSync();
    }
    ZEL = div("ac-zhost", root); ZEL.hidden = true;
    root.insertBefore(ZEL, ELV);
    MEL = div("ac-zhost", root); MEL.hidden = true;
    root.insertBefore(MEL, ELV);
    SCEL = div("ac-zhost", root); SCEL.hidden = true;           // SCENES / SAFE : panneau de conduite
    root.insertBefore(SCEL, ELV);
    CREL = div("ac-zhost", root); CREL.hidden = true;           // CART PANEL: never rebuilt by render()
    root.insertBefore(CREL, ELV);
  }
  function segSync() {
    if (shell.cfgBtn) shell.cfgBtn.setAttribute("aria-pressed", VIEW === "settings" ? "true" : "false");
    if (!shell.seg) return;
    shell.seg.querySelectorAll(".ac-seg-b").forEach((b) => { const on = b.dataset.v === VIEW; b.setAttribute("aria-selected", on ? "true" : "false"); b.classList.toggle("on", on); });
  }
  // Toute surface qui montre l'état de l'écoute (panneau Monitoring, bouton casque de la barre) est resynchronisée ici.
  function lstSyncAll() {
    if (MON.syncLst) MON.syncLst();
    if (shell.lstSync) shell.lstSync();
  }

  function setView(v, id) {
    VIEW = v;
    if (id) { CUR = id; SEL = null; }
    try { localStorage.setItem("ac_view2", v); } catch (e) { /* private window */ }
    segSync();
    render();
  }

  // fond clair ? (luminance de la couleur de fond réelle) → html.ac-light : les couleurs des genres de bus passent aux tons
  // moyens lisibles sur clair (control.css). Lu à chaque rendu : un changement de thème est suivi sans recharger.
  function themeTone() {
    try {
      // le jeton --bg du thème d'abord (#rrggbb) ; à défaut la couleur de fond calculée du body
      const tok = (getComputedStyle(document.documentElement).getPropertyValue("--bg") || "").trim();
      const hx = /^#([0-9a-f]{6})$/i.exec(tok);
      const c = hx ? [0, 2, 4].map((i) => parseInt(hx[1].slice(i, i + 2), 16)) : (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) || []);
      const lin = (v) => { v = v / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      const L = c.length >= 3 ? 0.2126 * lin(+c[0]) + 0.7152 * lin(+c[1]) + 0.0722 * lin(+c[2]) : 0;
      document.documentElement.classList.toggle("ac-light", L > 0.5);
    } catch (e) { /* pas de DOM (tests) */ }
  }
  function render() {
    themeTone();
    if (!ELV || !DOC) return;
    if (VIEW === "synoptic" && SYNL.gesture && !WIN) { SYNL.pendingRender = true; return; }   // a hand on the synoptic: after it
    const ae = document.activeElement, fid = focusId || (ae && ae.classList && (ae.classList.contains("ac-blk") || ae.classList.contains("ac-st-label")) ? ae.dataset.id : null);
    focusId = null;
    // A rebuild must not move the page (2026-10-17, iPad: an assignment from the pop-up sent the page back to the
    // top): emptying ELV collapsed the document, the browser clamped the scroll to 0. The height is held during the
    // rebuild, then the page and every inner scroller (strip row, fiche) get their position back.
    const keep = scrollKeep();
    resetRegistries();
    ELV.style.minHeight = ELV.offsetHeight + "px";
    ELV.innerHTML = "";
    if (shell.tools) shell.tools.innerHTML = "";
    CURDIS = false;
    if ((VIEW === "config" || VIEW === "io" || VIEW === "settings") && PUBLIC) VIEW = "console";
    const wm = WIN || PUBLIC || VIEW === "settings" ? null : wizMode(DOC, LAY.loaded, canBuild(), wizLater(), WIZ.open);   // CREATION WIZARD
    if (WIN) renderFicheWin();
    else if (wm === "wizard") renderWizard(ELV);
    else if (wm === "waiting") renderWaiting(ELV);
    else if (VIEW === "chain") renderChain(ELV); else if (VIEW === "detail") renderDetail();
    else if (VIEW === "settings") renderSettings(); else if (VIEW === "config" || VIEW === "io") renderConfig(); else if (VIEW === "synoptic") renderSynoptic(); else renderCompact();
    if (FW.ch) { if (WIN) { if (FW.sent !== CUR && !FW.locked) { FW.sent = CUR; fwPost({ t: "sel", id: CUR }); } } else fwSendSel(false); }
    selPush();
    renderZones();
    renderScenes(); scnDecorate();                   // SCENES / SAFE
    if (VIEW !== "settings" || CFGP.tab !== "monitor") SETHOST = null;
    renderMonitor();
    syncAll();
    if (STATE) applyState(STATE);
    srcCheck();                                      // SOURCES: what feeds the strips (countdowns)
    if (!PUBLIC && !WIN && !SRC.links && !SRC.linksLoading) fsLoad();   // fader start badges
    if (fid) { const n = ELV.querySelector('.ac-blk[data-id="' + fid + '"], .ac-st-label[data-id="' + fid + '"]'); if (n) n.focus({ preventScroll: true }); }
    scrollRestore(keep);
    ELV.style.minHeight = "";
    if (TOOL.cur) toolBuild();                       // le popup d'outil survit à un rendu (ses commandes viennent d'être détruites)
    tmAllRebuild();                                  // TOOL MEMORIES: the full pop-up too
  }
  // Scroll positions of the page and of the scrolled elements of the view, keyed by class + rank (the rebuild makes
  // new nodes with the same classes, in the same order).
  function scrollKeep() {
    const k = { x: window.scrollX, y: window.scrollY, els: {} }, rank = {};
    const all = ELV.querySelectorAll("*");
    // most rebuilds have NOTHING scrolled inside the view: the class ranking (a split per element, 8 600 in the classic
    // view at 20 strips) is only done when something is
    let any = false;
    for (let j = 0; j < all.length && !any; j++) any = !!(all[j].scrollTop || all[j].scrollLeft);
    if (!any) return k;
    all.forEach((e) => {
      const c = e.className && typeof e.className === "string" ? e.className.split(" ")[0] : "";
      if (!c) return;
      const i = rank[c] = (rank[c] || 0) + 1;
      if (e.scrollTop || e.scrollLeft) k.els[c + "#" + i] = [e.scrollLeft, e.scrollTop];
    });
    return k;
  }
  function scrollRestore(k) {
    if (Object.keys(k.els).length) {
      const rank = {};
      ELV.querySelectorAll("*").forEach((e) => {
        const c = e.className && typeof e.className === "string" ? e.className.split(" ")[0] : "";
        if (!c) return;
        const i = rank[c] = (rank[c] || 0) + 1, v = k.els[c + "#" + i];
        if (v) { e.scrollLeft = v[0]; e.scrollTop = v[1]; }
      });
    }
    if (window.scrollX !== k.x || window.scrollY !== k.y) window.scrollTo(k.x, k.y);
  }

  // ═══ CLASSIC VIEW (2026-10-18) ═══ it replaces the former « Vue détaillée » (the internal value stays "detail": the
  // stored view and the links keep working). Traditional console strips, after the mockup the operator approved: one knob
  // or one push per parameter, everything shown, no text beyond the values. Blocks have a FIXED height, the same on every
  // strip (control.css, --clh-*), so the knobs line up in rows; a legend column on the left names them.
  //   * an absent tool: dashed « ghost » knobs (no needle, no value) and a dashed « + COMP » that really adds the module
  //     (console.build, the same insertion as « + traitement ») for whoever may configure the console;
  //   * several instances of a tool: 1 · 2 in the block head, the knobs then drive the chosen one (no rebuild: the
  //     bindings read the chosen instance at every gesture and every sync);
  //   * the « Blocs » bar hides a block on every strip; kept per browser (localStorage, like the other display
  //     preferences of the operator: labels of the views, legend, width of the fiche).
  // No N-1, no ducker, no Trim A / B here (operator's decision): those stay in the fiche.
  const CL_BLOCKS = [["src", "Source"], ["gen", "Générateur"], ["trim", "Trim"], ["hpf", "Filtre"], ["eq", "EQ"], ["dyn", "Dynamique"], ["am", "Automix"],
    ["dly", "Delay"], ["ins", "Inserts et plugins"], ["aux", "Aux"], ["pan", "Pan"], ["asg", "Affect."], ["mute", "Mute · PFL · Ordre"], ["fad", "Niveau"]];
  const CL_HIDE_KEY = "ac.classic_hide";
  const CLV = { inst: {}, band: {} };                 // chosen instance per node and tool, chosen EQ band per module
  const clLabel = (k) => { const b = CL_BLOCKS.find((x) => x[0] === k); return T("cl.blk." + k, b ? b[1] : k); };
  function clHidden() {
    try { const v = JSON.parse(localStorage.getItem(CL_HIDE_KEY) || "[]");
      return Array.isArray(v) ? v.filter((k) => CL_BLOCKS.some((b) => b[0] === k)) : []; } catch (e) { return []; }
  }
  function clSetHidden(list) { try { localStorage.setItem(CL_HIDE_KEY, JSON.stringify(list)); } catch (e) { /* private window */ } render(); }
  // nodes that carry processing (strips, groups, masters, aux, matrices — the same kinds as « + traitement »)
  const clTools = (it) => it.t === "strip" || (it.t === "bus" && ["group", "master", "aux", "matrix"].indexOf(it.o.kind) >= 0);
  const clMods = (o, type) => (o.chain || []).filter((e) => e.kind === "module" && e.type === type);
  function clPick(o, type) {
    const l = clMods(o, type);
    return l.length ? l[Math.min(CLV.inst[o.id + ":" + type] || 0, l.length - 1)] : null;
  }
  // where a tool added from this view goes: in the library order (filter, EQ, comp, gate, limiters, delay), before the
  // first module that comes later in that order, and always before pan / mute / fader (pre-fader processing)
  function clModAt(c, type) {
    const r = MOD_ORDER.indexOf(type);
    const i = c.findIndex((e) => e.kind === "pan" || e.kind === "mute" || e.kind === "fader" || (e.kind === "module" && MOD_ORDER.indexOf(e.type) > r));
    return i >= 0 ? i : c.length;
  }
  function clAddModule(it, type) {
    const o = it.o, spec = MODS[type];
    if (!spec) return;
    build(MOD_LABEL(type) + " → " + (o.short || o.label || o.id), (nd) => {
      const n = findIn(nd, o.id); if (!n) return false;
      const params = {};
      if (spec.bands) spec.bands.forEach((b) => { params[b] = {}; spec.params.forEach((sp) => { params[b][sp.k] = sp.def; }); });
      else spec.params.forEach((sp) => { params[sp.k] = sp.def; });
      const c = n.chain = n.chain || [];
      c.splice(clModAt(c, type), 0, { id: rid("m"), kind: "module", type, params });
    });
  }
  // « + COMP »: dashed, like the ghost knobs beside it; inert without the right to configure
  function clAdd(host, it, type, label) {
    const b = plusBtn(host, label, "ac-cl-add", () => clAddModule(it, type));
    b.dataset.add = type;
    if (!canBuild()) { b.disabled = true; b.title = BUILD_ONLY(); }
    return b;
  }
  function clGhost(host, label) {
    const g = div("ac-clg", host);
    div("ac-clg-n", g, esc(label));
    div("ac-clg-d", g).setAttribute("aria-hidden", "true");
    div("ac-clg-v", g);
    g.setAttribute("role", "img");
    g.setAttribute("aria-label", label + " · " + T("cl.absent", "absent"));
    return g;
  }
  // bindings whose PATH follows the chosen instance / band: read at every gesture and every sync
  function clKnob(host, sp, label, pathFn, extra, after) {
    const p0 = pathFn(), v0 = p0 ? getAt(DOC, p0) : undefined, o = knobOpts(sp, Object.assign({ label }, extra || {}));
    if (v0 !== undefined) o.value = fromWire(v0, sp);
    const inst = mk("knob", host, o);
    if (sp.structural) inst.on("change", (v) => { const p = pathFn(); if (p) editStructure((nd) => { setAt(nd, p, toWire(v, sp)); }); });
    else inst.on("input", (v) => { const p = pathFn(); if (!p) return; sendSet(p, toWire(v, sp)); if (after) after(); });
    const sync = () => { const p = pathFn(); if (!p || writing(p)) return; const v = getAt(DOC, p); if (v !== undefined) inst.set(fromWire(v, sp)); };
    SYNC.push(sync);
    return sync;
  }
  function clFlag(host, opts, pathFn, sp) {
    const p0 = pathFn();
    const inst = mk("toggle", host, Object.assign({ size: "small", value: !!fromWire(p0 ? getAt(DOC, p0) : undefined, sp) }, opts));
    inst.on("change", (v) => { const p = pathFn(); if (p) sendSet(p, toWire(!!v, sp)); });
    const sync = () => { const p = pathFn(); if (!p || writing(p)) return; const v = getAt(DOC, p); if (v !== undefined) inst.set(!!fromWire(v, sp)); };
    SYNC.push(sync);
    return sync;
  }
  // 1 · 2 when the node carries the tool more than once; nothing otherwise
  function clInst(host, it, type, onPick) {
    const l = clMods(it.o, type);
    if (l.length < 2) return;
    const box = div("ac-cl-inst", host);
    box.setAttribute("role", "group"); box.setAttribute("aria-label", fmt(T("cl.inst", "Exemplaire de {t}"), { t: MOD_LABEL(type) }));
    const paint = () => { const cur = clPick(it.o, type); btns.forEach((b, i) => b.setAttribute("aria-pressed", l[i] === cur ? "true" : "false")); };
    const btns = l.map((m, i) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ac-cl-inst-b"; b.textContent = String(i + 1); b.dataset.i = String(i);
      b.setAttribute("aria-label", MOD_LABEL(type) + " " + (i + 1));
      b.addEventListener("click", () => { CLV.inst[it.o.id + ":" + type] = i; paint(); onPick(); });
      box.appendChild(b);
      return b;
    });
    paint();
  }
  // head of a tool: its on / off push (module « in » = NOT bypass) and 1 · 2, or « + TOOL » when absent (false)
  function clToolHead(host, it, base, type, label, syncs) {
    if (!clPick(it.o, type)) { clAdd(host, it, type, label); return false; }
    syncs.push(clFlag(bypassable(div("ac-cl-on", host), it, () => clPick(it.o, type), null), { label, tone: "ok" }, () => { const x = clPick(it.o, type); return x && base + ".chain." + x.id + ".params.bypass"; }, SP_IN));
    clInst(host, it, type, () => syncs.forEach((f) => f()));
    return true;
  }
  function clToolKnobs(host, it, base, type, keys, syncs, has) {
    keys.forEach(([k, lk, fb]) => {
      const lab = T("cl.p." + lk, fb), sp = MODS[type].params.find((x) => x.k === k);
      if (!has) { clGhost(host, lab); return; }
      syncs.push(clKnob(div("ac-cl-k", host), sp, lab, () => { const x = clPick(it.o, type); return x && base + ".chain." + x.id + ".params." + k; }));
    });
  }
  function clGr(host, it, type, cls) {
    // no visible label: « RÉDUCTION » made the row taller only where the tool exists, so the rows below no longer lined
    // up from one strip to the next (2026-10-18) — the name stays in the tooltip
    const gh = div("ac-cl-gr" + (cls ? " " + cls : ""), host); gh.title = T("gr", "Réduction");
    const g = mk("grmeter", gh, { orientation: "horizontal", max: 20, readout: false, ticks: [], label: "" });
    METERS.push({ inst: g, kind: it.t, id: it.o.id, gr: true, field: GR_FIELD[type], get mod() { const m = clPick(it.o, type); return m ? m.id : null; } });
  }
  const CL_P = {
    comp: [["threshold", "thr", "Seuil"], ["ratio", "ratio", "Ratio"], ["attack_ms", "att", "Att."], ["release_ms", "rel", "Rel."]],
    gate: [["threshold", "thr", "Seuil"], ["range_db", "range", "Prof."]],
    limiter: [["ceiling_db", "ceil", "Plaf."], ["release_ms", "rel", "Rel."]],
    limiter_tp: [["ceiling_db", "ceil", "Plaf."], ["release_ms", "rel", "Rel."]],
    filter: [["freq", "freq", "Fréq"]], delay: [["ms", "ms", "ms"]] };
  const CLB = {
    am(c, it) { amCell(c, it); },                     // AUTOMIX (0.4.145): the same module as the row of the Console view
    src(c, it, base) {
      const o = it.o;
      if (it.t === "strip") { srcSelCell(c, o, base); return; }
      if (o.kind === "master") {          // a master's loudness (was in the former detailed view)
        const l = mk("readout", div("", c), { label: "LUFS M", unit: "LUFS", precision: 1, value: -120 });
        READS.push({ inst: l, f: (s) => { const m = s.meters && s.meters.buses && s.meters.buses[o.id]; return m && m.lufs_m != null ? m.lufs_m : -Infinity; } });
        integratedControls(div("ac-integ", c), o);
      } else if (o.width === 2 && it.t === "bus") {
        const r = mk("readout", div("", c), { label: T("corr", "Corrélation"), precision: 2, value: 0 });
        READS.push({ inst: r, f: (s) => { const m = s.meters && s.meters.buses && s.meters.buses[o.id]; return m && m.correlation != null ? m.correlation : 0; } });
      }
    },
    gen(c, it, base) {
      const o = it.o;
      if (!o.gen) return;
      const row = div("ac-cl-row", c);
      const sig = bindParam("buttons", div("ac-cl-gensig", row), { label: "", value: "tone", options: [
        { value: "tone", label: T("cl.gen.tone", "1 kHz") }, { value: "pink", label: T("cl.gen.pink", "Rose") }, { value: "voice", label: T("cl.gen.text", "Texte") }] },
      base + ".gen.sig", { k: "sig", type: "enum" });
      sig.on("input", (v) => {
        if (v !== "voice") return;
        if (TTS_OK === false) toastErr(T("ident.err_tts_not_installed", "Synthèse vocale non installée") + " — " + T("ident.install_hint", "Réglages → Synthèse vocale"));
        else { setAt(DOC, base + ".gen.sig", "voice"); identPush(o.id); }
      });
      bindParam("knob", div("ac-cl-k", row), knobOpts({ min: -60, max: 0, step: 0.1, unit: "dBFS", def: -18 }, { label: T("gen.level", "Niveau") }),
        base + ".gen.level_dbfs", { k: "level_dbfs" });
    },
    trim(c, it, base) {
      const tr = elOf(it.o, "trim");
      if (!tr) return;
      const row = div("ac-cl-row ac-cl-row--trim", c);
      bindParam("knob", div("ac-cl-k", row), knobOpts(SP_TRIM, { label: "" }), base + ".chain." + tr.id + ".params.gain_db", SP_TRIM);
      trimInvert(row, base, tr);
    },
    hpf(c, it, base) {
      if (!clTools(it)) return;
      const syncs = [], m = clPick(it.o, "filter"), row = div("ac-cl-row", c), hd = div("ac-cl-hd", row);
      const has = clToolHead(hd, it, base, "filter", m && (m.params || {}).mode === "lpf" ? "LPF" : T("chip.filter", "HPF"), syncs);
      clToolKnobs(row, it, base, "filter", CL_P.filter, syncs, has);
    },
    eq(c, it, base) {
      if (!clTools(it)) return;
      const o = it.o, syncs = [], h = div("ac-cl-row", c);
      const has = clToolHead(div("ac-cl-hd", h), it, base, "eq4", T("chip.eq4", "EQ"), syncs);
      div("ac-cl-cap", h, esc(T("cl.band", "Bande")));
      const cur = () => clPick(o, "eq4"), bkey = () => { const m = cur(); return o.id + ":" + (m ? m.id : ""); };
      const band = () => BANDS[Math.min(3, CLV.band[bkey()] || 0)];
      const bp = (b, k) => { const m = cur(); return m && base + ".chain." + m.id + ".params." + b + "." + k; };
      const bands = div("ac-cl-bands", c);
      const bb = BANDS.map((b, i) => {
        const x = document.createElement("button");
        x.type = "button"; x.className = "ac-cl-band"; x.textContent = T("cl.band." + b, ["LF", "LMF", "HMF", "HF"][i]); x.disabled = !has; x.dataset.b = b;
        x.addEventListener("click", () => { CLV.band[bkey()] = i; syncs.forEach((f) => f()); });
        bands.appendChild(x);
        return x;
      });
      // a band switched off shows dimmed; turning one of its knobs switches it on (a traditional EQ has no band switch)
      const paintB = () => bb.forEach((x, i) => { const p = bp(BANDS[i], "enabled");
        attrIf(x, "aria-pressed", has && BANDS[i] === band() ? "true" : "false");
        x.classList.toggle("ac-cl-band--off", has && !(p && getAt(DOC, p))); });
      paintB(); syncs.push(paintB); SYNC.push(paintB);
      const wake = () => { const p = bp(band(), "enabled"); if (p && !getAt(DOC, p)) { sendSet(p, true); paintB(); } };
      const kn = div("ac-cl-row ac-cl-row--k3", c);
      [["freq", "Fréq"], ["gain", "Gain"], ["q", "Q"]].forEach(([k, fb]) => {
        const lab = T("cl.p." + k, fb), sp = MODS.eq4.params.find((x) => x.k === k);
        if (!has) { clGhost(kn, lab); return; }
        syncs.push(clKnob(div("ac-cl-k", kn), sp, lab, () => bp(band(), k), k === "gain" ? { zero: 0 } : null, wake));
      });
      if (!has) { div("ac-cl-curve ac-cl-curve--ghost", c).setAttribute("aria-hidden", "true"); return; }
      const cv = document.createElement("button");
      cv.type = "button"; cv.className = "ac-cl-curve"; cv.setAttribute("aria-label", toolLabel("eq") + " · " + T("tool.open", "ouvrir les réglages"));
      bypassable(cv, it, cur, () => toolOpen(cv, it, "eq", cur()));
      cv.addEventListener("click", () => toolOpen(cv, it, "eq", cur()));
      c.appendChild(cv);
      const draw = () => { const m = cur(); htmlIf(cv, m ? eqSvg(getAt(DOC, base + ".chain." + m.id), null, 120, 26, { mini: true }) : ""); };
      draw(); SYNC.push(draw); syncs.push(draw);
    },
    dyn(c, it, base) {
      if (!clTools(it)) return;
      const syncs = [], h = div("ac-cl-row ac-cl-row--dynhd", c);
      const has = clToolHead(div("ac-cl-hd", h), it, base, "comp", T("chip.comp", "COMP"), syncs);
      if (has) clGr(h, it, "comp"); else div("ac-cl-gr ac-cl-gr--ghost", h);
      clToolKnobs(div("ac-cl-row ac-cl-row--k4", c), it, base, "comp", CL_P.comp, syncs, has);
      [["gate", "GATE"], ["limiter", "LIM"], ["limiter_tp", "LIM TP"]].forEach(([type, chip]) => {
        const s2 = [], r = div("ac-cl-row ac-cl-row--tool", c), hd = div("ac-cl-hd ac-cl-hd--col", r);
        const ok = clToolHead(hd, it, base, type, T("chip." + type, chip), s2);
        if (ok && type !== "gate") clGr(hd, it, type, "ac-cl-gr--mini");
        clToolKnobs(r, it, base, type, CL_P[type], s2, ok);
      });
    },
    dly(c, it, base) {
      if (!clTools(it)) return;
      const syncs = [], row = div("ac-cl-row", c);
      const has = clToolHead(div("ac-cl-hd", row), it, base, "delay", T("cl.delay", "DELAY"), syncs);
      clToolKnobs(row, it, base, "delay", CL_P.delay, syncs, has);
    },
    ins(c, it, base) {
      if (!clTools(it)) return;
      const o = it.o;
      (o.chain || []).forEach((e) => {
        const plug = e.kind === "module" && e.type === "plugin";
        if (!plug && e.kind !== "insert") return;
        const r = div("ac-cl-insrow", c), nm = plug ? pluginName((e.params || {}).uri) : insName(o, e);
        const ib = bypassable(div("ac-cl-insb", r), it, e, null);
        if (plug) bindParam("toggle", ib, { label: nm, size: "small", tone: "ok" }, base + ".chain." + e.id + ".params.bypass", SP_IN);
        else bindParam("toggle", ib, { label: nm, size: "small", tone: "ok" }, base + ".chain." + e.id + ".params.on", { k: "on", type: "bool" });
        const more = document.createElement("button");
        more.type = "button"; more.className = "ac-cl-more"; more.textContent = "⋯";
        more.setAttribute("aria-label", fmt(T("cl.open", "Réglages de {n}"), { n: nm })); more.title = more.getAttribute("aria-label");
        // a plugin opens in the tool pop-up (or the fiche, per the touch mode); an insert in the fiche (on / off, return)
        const openMore = () => { if (plug) toolOpen(more, it, "plug", e); else { CUR = o.id; DOCK_OPEN = true; FICHE.jump = null; render(); } };
        bypassable(more, it, e, openMore);
        more.addEventListener("click", openMore);
        r.appendChild(more);
      });
      if (PUBLIC) return;
      const add = plusBtn(c, T("mod.plugin_short", "Plugin"), "ac-cl-add ac-ins-add", (ev, bt) => pluginPicker(bt, (o.label || o.id) + " · " + T("mod.plugin_add", "Plugin…"), (pl) =>
        build(pluginName(pl.uri) + " → " + (o.short || o.label || o.id), (nd) => {
          const n = findIn(nd, o.id); if (!n) return false;
          const ch = n.chain = n.chain || [], fi = ch.findIndex((x) => x.kind === "mute" || x.kind === "fader");
          ch.splice(fi >= 0 ? fi : ch.length, 0, newPluginEl(pl));
        })));
      add.title = T("mod.plugin_add", "Plugin…");
      if (!canBuild()) { add.disabled = true; add.title = BUILD_ONLY(); }
    },
    aux(c, it, base) {
      const o = it.o, g = div("ac-cl-aux", c);
      if (o.kind === "matrix") {           // a matrix: the levels of its sources (was in the former detailed view)
        (o.sources || []).forEach((src) => bindParam("knob", div("ac-cl-auxk", g), knobOpts(SP_SEND, { label: busLabel(src.bus) }), base + ".sources." + src.bus + ".level_db", SP_SEND));
        return;
      }
      (DOC.buses || []).filter((b) => b.kind === "aux").forEach((bus) => {
        const cell = div("ac-cl-auxk", g), lab = bus.short || bus.label || bus.id;
        cell.title = bus.label || lab;             // the label is cut to one line: the full name on hover
        const x = (o.sends || []).find((q) => q.bus === bus.id && !q.mirror);
        if (x) {
          bindParam("knob", div("ac-cl-k", cell), knobOpts(SP_SEND, { label: lab }), base + ".sends." + x.id + ".level_db", SP_SEND);
          const onp = base + ".sends." + x.id + ".on";          // absent = on (a send is on until switched off)
          const t = mk("toggle", div("ac-cl-auxon", cell), { label: T("cl.on", "ON"), size: "small", tone: "warn", value: getAt(DOC, onp) !== false });
          t.on("change", (v) => sendSet(onp, !!v));
          SYNC.push(() => { if (!writing(onp)) t.set(getAt(DOC, onp) !== false); });
        } else if (it.t === "strip") {
          clGhost(cell, lab);
          const b = plusBtn(cell, "", "k-aux ac-cl-add", () => consAddSend(it, bus));
          b.setAttribute("aria-label", fmt(T("cl.add_send", "Départ vers {b}"), { b: lab }));
          if (!canBuild()) { b.disabled = true; b.title = BUILD_ONLY(); }
        }
      });
    },
    pan(c, it, base) {
      const pan = elOf(it.o, "pan");
      if (pan) bindParam("knob", div("ac-cl-k", c), knobOpts(SP_PAN, { label: "", zero: 0 }), base + ".chain." + pan.id + ".params.pos", SP_PAN);
    },
    asg(c, it) {
      const g = div("ac-cl-asg", c);
      assignTargets(it).forEach((t0) => {
        const live = () => { const fo = ((it.t === "strip" ? DOC.strips : DOC.buses) || []).find((x) => x.id === it.o.id);
          return (fo && assignTargets({ t: it.t, o: fo }).find((x) => x.bus.id === t0.bus.id)) || t0; };
        const same = (DOC.buses || []).filter((b) => b.kind === t0.bus.kind);
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = t0.bus.short || (busKindLabel(t0.bus.kind).charAt(0).toUpperCase() + (same.findIndex((x) => x.id === t0.bus.id) + 1));
        b.title = t0.bus.label || t0.bus.id;
        const paint = () => { const t = live();
          propIf(b, "className", "ac-asg-btn ac-cl-asgb " + KIND_CLS[t0.bus.kind] + (t.on ? " on" : ""));
          attrIf(b, "aria-pressed", t.on ? "true" : "false");
          propIf(b, "disabled", PUBLIC || CURDIS || (!t.path && !canBuild())); };
        paint(); SYNC.push(paint);
        b.addEventListener("click", () => { const t = live(); assignSet(it, t, !t.on); paint(); });
        g.appendChild(b);
      });
    },
    mute(c, it, base, lbus) {
      const row = div("ac-cl-row ac-cl-row--mute", c);
      // PFL / AFL only when there is a monitoring to listen in (as the Console view: no listen bus, no PFL row)
      ["mute"].concat(lbus ? ["pfl"] : [], ["talk"]).forEach((k) => compactCell(div("", row), { k }, it, 0, [], lbus));
    },
    fad(c, it, base, lbus) {
      const row = div("ac-cl-fadrow", c);
      compactCell(div("ac-cl-fm", row), { k: "fader" }, it, 0, [], lbus);
      const side = div("ac-cl-side", row);
      if (vcaList().length && vcaCanMember(it)) {
        div("ac-cl-side-t k-vca-t", side, "VCA");
        vcaList().forEach((v) => clSideBtn(side, v.short || v.label || v.id, v.label || v.id, "vca",
          () => vcaIdsOf(vcaLive(it)).indexOf(v.id) >= 0, (on) => vcaToggle(it, v.id, !on)));
      }
      if (it.t === "strip" && amList().length) {
        div("ac-cl-side-t k-am-t", side, esc(T("automix.short", "AUTO")));
        amList().forEach((g) => clSideBtn(side, g.short || g.label || g.id, g.label || g.id, "am",
          () => { const s = (DOC.strips || []).find((x) => x.id === it.o.id) || it.o; return s.automix === g.id; },
          (on) => editItem("strips", it.o.id, (x) => { const nv = on ? null : g.id; if ((x.automix || null) === nv) return false; x.automix = nv; if (!nv) delete x.automix_weight; delete x.automix_mode; })));
      }
    },
  };
  // VCA / AUTOMIX column along the fader: one button per VCA (per automix group), lit when member; a touch adds or
  // removes (structure: the right to configure)
  function clSideBtn(host, short, full, kind, isOn, toggle) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-cl-sideb ac-cl-sideb--" + kind; b.textContent = short; b.dataset.kind = kind;
    const paint = () => { const on = isOn();
      attrIf(b, "aria-pressed", on ? "true" : "false");
      attrIf(b, "aria-label", full + " · " + (on ? T("cl.member", "membre") : T("cl.not_member", "non membre")));
      propIf(b, "title", b.getAttribute("aria-label") + (canBuild() ? "" : " · " + BUILD_ONLY()));
      propIf(b, "disabled", PUBLIC || !canBuild()); };
    paint(); SYNC.push(paint);
    b.addEventListener("click", () => { if (!PUBLIC && canBuild()) toggle(isOn()); });
    host.appendChild(b);
    return b;
  }
  function clHead(c, it) {
    const o = it.o;
    const lb = document.createElement("button");
    lb.type = "button"; lb.className = "ac-st-label ac-cl-name"; lb.dataset.id = o.id; lb.textContent = o.label || o.id;
    if (it.t !== "vca") lb.addEventListener("click", () => selectStrip(o.id));
    c.appendChild(lb);
    const w = o.width === 2 ? T("stereo", "stéréo") : T("mono", "mono");
    const sub = it.t === "vca" ? "VCA" : it.t === "strip"
      ? [busInputText(DOC, o.input) || (o.input && o.input.flow) || (o.input && o.input.kind === "generator" ? T("generator", "Générateur") : ""), w].filter(Boolean).join(" · ")
      : busKindLabel(o.kind) + " · " + w;
    div("ac-st-sub", c, esc(sub)).title = sub;
    if (it.t === "strip") srcCell(c, o);              // the player line: file loaded or playing (srcPaint)
  }
  function clNum(c, it, n) {
    const o = it.o, b = document.createElement("button");
    b.type = "button"; b.className = "ac-st-num ac-cl-num" + (o.id === CUR || (it.t === "vca" && SPILL.id === o.id) ? " sel" : "");
    if (it.t === "vca") {
      b.textContent = "VCA " + (vcaList().findIndex((v) => v.id === o.id) + 1);
      b.setAttribute("aria-label", fmt(T("vca.spill", "Déployer le VCA {v} (seuls ses membres)"), { v: o.label || o.id }));
      b.addEventListener("click", () => { SPILL.id = SPILL.id === o.id ? null : o.id; render(); });
    } else {
      b.textContent = it.t === "strip" ? String(n) : busNumLabel(o);
      b.setAttribute("aria-label", fmt(T("lay.select", "Sélectionner {n}"), { n: o.label || o.id }));
      b.addEventListener("click", () => selectStrip(o.id));
    }
    c.appendChild(b);
  }
  // a VCA master in the classic view: mute and fader in their blocks, the others empty (same heights)
  function clVcaBlock(c, k, it) {
    const v = it.o;
    if (k === "mute") bindFlag(div("", div("ac-cl-row ac-cl-row--mute", c)), "vcas." + v.id + ".mute", { label: FIXED_LABEL("mute").toUpperCase(), tone: "danger", size: "small" }, null);
    else if (k === "fad") bindParam("fader", div("ac-fm-fader ac-vca-fader", div("ac-fm", div("ac-cl-fadrow", c))),
      { min: -Infinity, max: 10, scale: "db", unit: "dB", default: 0, label: "", ticks: [10, 0, -10, -30, -Infinity] }, "vcas." + v.id + ".level_db", SP_VCA);
  }
  function clBlockBar(host, hidden) {
    const bar = div("ac-cl-blocks", host);
    bar.setAttribute("role", "group"); bar.setAttribute("aria-label", T("cl.blocks", "Blocs"));
    div("ac-cl-blocks-t", bar, esc(T("cl.blocks", "Blocs")));
    const btn = (cls, label, pressed, fn) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ctl-push ctl-push--small " + cls;
      const s = document.createElement("span"); s.textContent = label; b.appendChild(s);
      if (pressed !== null) b.setAttribute("aria-pressed", pressed ? "true" : "false");
      b.addEventListener("click", fn); bar.appendChild(b);
      return b;
    };
    CL_BLOCKS.forEach(([k]) => {
      if (k === "am" && !amList().length) return;      // no automix group: nothing to show or hide
      const on = hidden.indexOf(k) < 0;
      const b = btn("ac-cl-blkbtn", clLabel(k), on, () => { const h = clHidden(), i = h.indexOf(k); if (i >= 0) h.splice(i, 1); else h.push(k); clSetHidden(h); });
      b.dataset.k = k;
      b.title = fmt(on ? T("cl.hide", "Masquer « {b} » sur toutes les tranches") : T("cl.show", "Afficher « {b} »"), { b: clLabel(k) });
    });
    btn("ac-cl-blkall", T("cl.show_all", "Tout afficher"), null, () => clSetHidden([])).disabled = !hidden.length;
  }
  function renderDetail() {
    const bar = shell.tools || div("ac-laybar", ELV);
    if (!PUBLIC) scrMenu(bar);                 // what this screen shows: whole console / an arrangement
    if (SPILL.id && !vcaList().find((v) => v.id === SPILL.id)) SPILL.id = null;   // a VCA gone: the whole console
    const AV = SPILL.id ? null : arrView();    // arrangement mode: the current page + the master, as the Console view
    if (AV) arrPageBar(bar, AV);
    if (SPILL.id) {
      const sb = mk("toggle", div("ac-fw-chip", bar), { label: fmt(T("vca.spilled", "VCA {v} déployé"), { v: vcaName(SPILL.id) }) + " · " + T("vca.unspill", "Tout"), mode: "momentary", size: "small" });
      sb.on("change", (on) => { if (on) { SPILL.id = null; render(); } });
    }
    const hidden = clHidden();
    clBlockBar(ELV, hidden);
    const auxes = (DOC.buses || []).filter((b) => b.kind === "aux");
    const hasMatrix = (DOC.buses || []).some((b) => b.kind === "matrix");
    const blocks = CL_BLOCKS.map((b) => b[0]).filter((k) => hidden.indexOf(k) < 0 && (k !== "aux" || auxes.length || hasMatrix) && (k !== "am" || amList().length));
    let list;
    if (AV) list = AV.list;
    else if (SPILL.id) { const sp = new Set(vcaMembers(SPILL.id).map((x) => x.o.id));
      list = [{ t: "vca", o: vcaList().find((v) => v.id === SPILL.id) }].concat(itemsOf().filter((it) => sp.has(it.o.id))); }
    else {                                     // whole console: strips, the VCA masters, then the buses (as the Console view)
      const all = itemsOf();
      list = all.filter((x) => x.t === "strip").concat(vcaList().map((v) => ({ t: "vca", o: v })), all.filter((x) => x.t === "bus"));
    }
    const wrap = div("ac-cw", ELV), scroll = div("ac-cm-scroll ac-cl-scroll", wrap);
    const grid = div("ac-cl ctl-dense", scroll);
    // the blocks whose height follows the CONSOLE (not the strip): the same on every strip
    const real = list.filter((x) => x && x.t !== "vca");
    const insN = Math.max(0, ...real.map((x) => (x.o.chain || []).filter((e) => e.kind === "insert" || (e.kind === "module" && e.type === "plugin")).length));
    grid.style.setProperty("--cl-ins-rows", String(Math.min(5, Math.max(1, insN + (PUBLIC ? 0 : 1)))));
    grid.style.setProperty("--cl-aux-rows", String(Math.max(1, Math.ceil(Math.max(auxes.length,
      ...real.filter((x) => x.o.kind === "matrix").map((x) => (x.o.sources || []).length)) / 3))));
    grid.style.setProperty("--cl-asg-rows", String(Math.min(3, Math.max(1, Math.ceil(Math.max(0, ...real.map((x) => assignTargets(x).length)) / 4)))));
    const lg = div("ac-cl-st ac-cl-st--legend", grid);
    lg.setAttribute("aria-hidden", "true");
    div("ac-clb ac-clb--head", lg);
    blocks.forEach((k) => { const c = div("ac-clb ac-clb--" + k + " ac-cl-lg", lg); div("ac-cl-lg-t", c, esc(clLabel(k))); });
    div("ac-clb ac-clb--num", lg);
    const lbus = listenBus();
    list.forEach((it, n) => {
      if (!it || !it.o) { div("ac-cl-st ac-cl-st--gap", grid).setAttribute("aria-hidden", "true"); return; }   // empty slot of the arrangement
      const o = it.o, base = it.t === "vca" ? "vcas." + o.id : baseOf(it);
      CURDIS = !canOperate(o.id);
      const col = div("ac-cl-st ac-cl-st--" + it.t + (o.id === CUR && it.t !== "vca" ? " sel" : "") + (CURDIS ? " ac-cl-st--dim" : "")
        + (it.m ? " ac-cl-st--master" : "") + (it.t === "bus" && list[n - 1] && list[n - 1].t !== "bus" ? " ac-cl-st--first-bus" : ""), grid);
      col.dataset.id = o.id;
      clHead(div("ac-clb ac-clb--head", col), it);
      blocks.forEach((k) => {
        const c = div("ac-clb ac-clb--" + k, col);
        if (it.t === "vca") clVcaBlock(c, k, it); else CLB[k](c, it, base, lbus);
      });
      clNum(div("ac-clb ac-clb--num", col), it, (DOC.strips || []).indexOf(o) + 1);
    });
    CURDIS = false;
    if (!list.length) div("ac-empty", scroll, esc(T("empty", "La console est vide.")));
    if (CUR && findItem(CUR) && DOCK_OPEN && !FW.detached) ficheSide(wrap);
  }
  // ═══ END CLASSIC VIEW

  // ═══ RETURN STRIPS (2026-10-17) ═══ a strip whose SOURCE is a bus of this console — the effect return: aux →
  // reverb on the strip → master. Mirror of console_model.INPUT_BUS_KINDS (never an N-1 nor a monitoring); a loop
  // (the strip sending back to the bus that feeds it) is refused by the model (verr.internal_loop).
  const INPUT_BUS_KINDS = ["aux", "group", "master", "matrix"];
  const busSrcLabel = (b) => T("in.bus", "Bus") + " · " + (b.label || b.id);
  function busSrcOpts(nd) {
    return (nd.buses || []).filter((b) => INPUT_BUS_KINDS.indexOf(b.kind) >= 0).map((b) => ({ value: "@bus:" + b.id, label: busSrcLabel(b) }));
  }
  // The input as a NAME: « Bus · FX1 » for a bus input, "" otherwise (an unknown bus keeps its id).
  function busInputText(nd, inp) {
    if (!inp || inp.kind !== "bus") return "";
    const b = (nd.buses || []).find((x) => x.id === inp.bus);
    return b ? busSrcLabel(b) : T("in.bus", "Bus") + " · " + (inp.bus || "?");
  }
  // « Create the return strip » (aux card): source = this bus, at its width, assigned to the first master, and NO
  // send back to the bus (that would be a loop). Arrives muted, like any new strip: nothing goes on air undecided.
  function returnStripFor(nd, busId, taken) {
    const b = (nd.buses || []).find((x) => x.id === busId);
    if (!b || INPUT_BUS_KINDS.indexOf(b.kind) < 0) return null;
    const master = (nd.buses || []).find((x) => x.kind === "master" && x.id !== b.id);
    const w = b.width === 2 ? 2 : 1;
    const s = { id: freshId("s", taken), label: seriesLabels(fmt(T("ret.label", "Retour {l}"), { l: b.label || b.id }), 1, nd.strips || [])[0],
      short: "", width: w, input: { kind: "bus", bus: b.id, gain_db: 0 },
      chain: fixedChain(taken, ["trim", "mute", "fader", "pan"], true), sends: [], direct_outs: [], mixminus_out: null };
    if (master) s.sends.push({ id: freshId("x", taken), bus: master.id, after: mixTap(s), level_db: 0 });
    return s;
  }
  // Patch grid of the inputs (I/O view, 2026-10-17): one ROW per permitted bus (« Bus · FX1 », same names and same
  // kinds as the strip card) ; only the A / B columns take it. A touch takes this bus as the source, a touch on the bus
  // already there unpatches (like a generator). The gain of the input is kept. A loop closed by the choice is refused
  // by the model on validate (verr.internal_loop), shown in the reader's language by structureFailure.
  function busPatchRows(nd) {
    return (nd.buses || []).filter((b) => INPUT_BUS_KINDS.indexOf(b.kind) >= 0).map((b) => ({ id: b.id, label: busSrcLabel(b) }));
  }
  function busPatchValue(cur, busId, w) {
    const d = cur || {};
    const v = d.kind === "bus" && d.bus === busId
      ? { kind: "flow", src: "", flow: "", channels: Array.from({ length: w }, (_, k) => k) }
      : { kind: "bus", bus: busId };
    if ("gain_db" in d) v.gain_db = d.gain_db;
    return v;
  }
  // ═══ END RETURN STRIPS

  // A strip's two inputs (0.4.9): A main, B backup, each with its own gain; the switch is live (20 ms
  // crossfade, never automatic). Sources are patched in Configuration → Patch.
  function srcText(inp) {
    if (!inp) return "—";
    if (inp.kind === "generator") return T("generator", "Générateur") + " · " + (inp.gen === "pink" ? T("gen.pink", "Bruit rose") : T("gen.tone", "1 kHz"));
    if (inp.kind === "bus") return busInputText(DOC, inp);
    const pt = (DOC.inputs || []).find((x) => x.id === inp.src);
    return pt ? (pt.label || pt.flow || pt.id) + " · " + chText(inp.channels || [0]) : T("cfg.no_src", "— aucune");
  }

  // Generator overlay (0.4.17): on a strip it replaces the input (through the chain and fader), on a bus it
  // replaces the output after its chain. Everything live; off, it costs nothing.
  const GEN_SIGS = () => [{ value: "tone", label: T("gen.tone", "1 kHz") }, { value: "pink", label: T("gen.pink", "Bruit rose") },
    { value: "voice", label: T("gen.voice", "Voix") }];
  // Voice ident (0.4.24): the orchestrator synthesises the announcement (optional « tts » service, cached by
  // text) and pushes it to the console, which loops it. What is said: long name, short name or a free text.
  let TTS_OK = null;
  async function ttsCheck() {
    if (PUBLIC || BASE) { TTS_OK = false; return; }
    try { const r = await fetch("/api/tts/status", { cache: "no-store" }); TTS_OK = r.ok && (await r.json()).state === "ready"; } catch (e) { TTS_OK = false; }
  }
  const identText = (o) => { const g = o.gen || {}; return g.say === "custom" ? (g.text || o.label || o.id) : g.say === "short" ? shortOf(o) : (o.label || o.id); };
  const identSent = {};
  async function identPush(nid, quiet) {
    const u = orch("/ident"); if (!u) return;
    const o = (DOC.strips || []).concat(DOC.buses || []).find((x) => x.id === nid);
    if (!o || !o.gen) return;
    identSent[nid] = Date.now();
    try {
      const r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ node: nid, text: identText(o), lang: o.gen.lang || "fr" }) });
      if (!r.ok && !quiet) {
        const b = await r.json().catch(() => ({}));
        toastErr(T("ident.err_" + (b.error || "x"), T("ident.err", "Annonce impossible")) + (b.error === "tts_not_installed" ? " — " + T("ident.install_hint", "Réglages → Synthèse vocale") : ""));
      }
    } catch (e) { if (!quiet) toastErr(T("ident.err", "Annonce impossible")); }
  }
  // a console that restarted lost its clips: send them again (cache hit on the controller, about instant)
  function identRepair(s) {
    if (!TTS_OK || !DOC || PUBLIC) return;
    const have = s.voices || {};
    (DOC.strips || []).concat(DOC.buses || []).forEach((o) => {
      if (o.gen && o.gen.sig === "voice" && !have[o.id] && Date.now() - (identSent[o.id] || 0) > 20000) identPush(o.id, true);
    });
  }
  function genControls(host, base) {
    const g = div("ac-gen", host);
    div("ac-sec", g, esc(T("gen.title", "Générateur")));
    const row = div("ac-gen-row", g);
    const nid = base.split(".")[1];
    bindFlag(div("", row), base + ".gen.on", { label: T("gen.short", "GÉN"), tone: "warn", size: "small", led: true }, null);   // switch beside choices: LED
    const sig = bindParam("buttons", div("", row), { label: "", options: GEN_SIGS(), value: "tone" }, base + ".gen.sig", { k: "sig", type: "enum" });
    sig.on("input", (v) => {
      if (v !== "voice") return;
      if (TTS_OK === false) toastErr(T("ident.err_tts_not_installed", "Synthèse vocale non installée") + " — " + T("ident.install_hint", "Réglages → Synthèse vocale"));
      else { setAt(DOC, base + ".gen.sig", "voice"); identPush(nid); }
    });
    bindParam("knob", div("", row), knobOpts({ min: -60, max: 0, step: 0.1, unit: "dBFS", def: -18 }, { label: T("gen.level", "Niveau") }),
      base + ".gen.level_dbfs", { k: "level_dbfs" });
    // what is said (shown only for the voice)
    const vr = div("ac-gen-row ac-gen-voice", g);
    const say = bindParam("buttons", div("", vr), { label: T("ident.say", "Annonce"), value: "long", options: [
      { value: "long", label: T("ident.long", "Nom long") }, { value: "short", label: T("ident.short", "Nom court") },
      { value: "custom", label: T("ident.custom", "Texte") }] }, base + ".gen.say", { k: "say", type: "enum" });
    const txt = document.createElement("input");
    txt.type = "text"; txt.maxLength = 200; txt.className = "ac-zinput"; txt.disabled = PUBLIC;
    txt.setAttribute("aria-label", T("ident.text", "Texte annoncé")); txt.placeholder = T("ident.text", "Texte annoncé");
    div("", vr).appendChild(txt);
    const lang = bindParam("buttons", div("", vr), { label: T("ident.lang", "Langue"), value: "fr", options: [{ value: "fr", label: "FR" }, { value: "en", label: "EN" }] },
      base + ".gen.lang", { k: "lang", type: "enum" });
    const again = (path, v) => { setAt(DOC, path, v); if ((getAt(DOC, base + ".gen.sig")) === "voice") identPush(nid); };
    say.on("input", (v) => again(base + ".gen.say", v));
    lang.on("input", (v) => again(base + ".gen.lang", v));
    txt.addEventListener("change", () => { sendSet(base + ".gen.text", txt.value); again(base + ".gen.text", txt.value); });
    const sync = () => {
      const gg = getAt(DOC, base + ".gen") || {};
      vr.hidden = gg.sig !== "voice";
      txt.hidden = gg.say !== "custom";
      if (document.activeElement !== txt) txt.value = gg.text || "";
    };
    sync(); SYNC.push(sync);
  }

  // ═══ View "console" — compact, the DEFAULT ═══════════════════════════════════════════════════
  // One narrow column per strip, rows ALIGNED across strips (CSS subgrid): the same row is the
  // same function / the same aux bus. Selecting a strip docks its full settings (the signal-order
  // editor of that ONE strip) above the grid.
  let focusId = null;
  const pickItem = (id) => { CUR = id; SEL = null; render(); };

  function renderCompact() {
    const auxes = (DOC.buses || []).filter((b) => b.kind === "aux");
    const lbus = listenBus(), hasTalk = (DOC.strips || []).some((x) => x.mixminus_out);
    const L = activeLayout();
    lastLayId = L.id;
    // the layout's rows, expanded against THIS document: one row per aux bus, a send row only if
    // its bus exists, PFL / talkback rows only where they mean something
    const rows = [];
    L.rows.forEach((r) => {
      if (!ROW_KINDS[r.k]) return;                                   // newer vocabulary: skipped
      if (r.k === "auxes") auxes.forEach((a) => rows.push({ k: "send", o: a.id }));
      else if (r.k === "send") { if ((DOC.buses || []).some((b) => b.id === r.o)) rows.push(r); }
      else if (r.k === "pfl") { if (lbus) rows.push(r); }
      else if (r.k === "talk") { if (hasTalk) rows.push(r); }
      else if (r.k === "src") { if (srcHasPorts()) rows.push(r); }   // only when a port has a status-publishing producer
      else if (r.k === "vca") { if (vcaList().length) rows.push(r); }   // only when the console has VCAs
      else if (r.k === "automix") { if (amList().length) rows.push(r); }   // only when the console has automix groups
      else rows.push(r);
    });
    if (CONS.on && canBuild()) {            // construction: rows to add an aux row, a direct out, a mix-minus
      // à leur place dans l'ordre du signal (2026-10-17) : « + Aux » JUSTE SOUS les départs aux ; N-1 et sorties
      // directes après l'ordre (ou, sans rangée d'ordre, après « + Aux »). Sans départ aux affiché : avant le premier
      // élément d'aval (pan, affectations, mute, PFL, fader).
      const DOWN = ["pan", "assign", "mute", "pfl", "fader", "num"];
      const lastSend = rows.map((r) => r.k).lastIndexOf("send");
      const firstDown = rows.findIndex((r) => DOWN.indexOf(r.k) >= 0);
      const ai = lastSend >= 0 ? lastSend + 1 : (firstDown >= 0 ? firstDown : rows.length);
      rows.splice(ai, 0, { k: "c_aux" });
      const ti = rows.findIndex((r) => r.k === "talk");
      rows.splice(ti >= 0 && ti > ai ? ti + 1 : ai + 1, 0, { k: "c_nm" }, { k: "c_do" });
    } else if (CONS.on) CONS.on = false;
    // dispositions, sélection multiple et construction : dans la barre du haut (maquette B) ; l'écoute et l'ordre
    // ne prennent plus de bandeau ici (bouton casque + panneau Monitoring)
    const bar = shell.tools || div("ac-laybar", ELV);
    layMenu(bar, L);
    if (!PUBLIC) scrMenu(bar);                // what this screen shows: whole console / an arrangement (ARRANGEMENT EDITOR)
    if (!PUBLIC) {
      multiBar(bar);
      consBar(bar);
      if (SPILL.id) { const sb = mk("toggle", div("ac-fw-chip", bar), { label: fmt(T("vca.spilled", "VCA {v} déployé"), { v: vcaName(SPILL.id) }) + " · " + T("vca.unspill", "Tout"), mode: "momentary", size: "small" });
        sb.on("change", (on) => { if (on) { SPILL.id = null; render(); } }); }
      if (FW.detached) {
        const fb = mk("toggle", div("ac-fw-chip", bar), { label: T("fw.away", "Fiche dans l'autre fenêtre") + " · " + T("fw.attach", "Rattacher"), mode: "momentary", size: "small" });
        fb.on("change", (on) => { if (!on) return; fwPost({ t: "attach_req" }); try { if (FW.ref && !FW.ref.closed) FW.ref.close(); } catch (e) { /* not ours */ }
          FW.detached = false; DOCK_OPEN = true; render(); });
      }
    }
    if (LAY.edit) { renderLayoutEditor(ELV); return; }
    const wrap = div("ac-cw", ELV);
    const scroll = div("ac-cm-scroll", wrap);
    consPending(ELV);
    // colonne des libellés de rangées : masquable (Réglages › Affichage, par navigateur) — elle n'apprend plus rien une fois
    // la console connue ; toujours là en mode construction (le « + Aux » y vit)
    const showLegend = CONS.on || legendShown();
    const grid = div("ac-cm ac-cm--" + (L.width || "normal") + (CONS.on ? " ac-cm--build" : "") + (showLegend ? "" : " ac-cm--nolegend") + " ctl-dense ctl-tight", scroll);
    grid.style.setProperty("--ac-rows", rows.length);
    const lg = showLegend ? div("ac-st ac-st--legend", grid) : document.createElement("div");
    const LG = { trim: T("el.trim", "Trim"), hpf: T("legend.hpf", "Filtre"), pan: T("el.pan", "Pan"), fader: T("legend.level", "Niveau"), pfl: (((lbus && lbus.mode) || "auto") === "auto" ? "PFL · AFL" : ((lbus && lbus.mode) || "pfl").toUpperCase()),
      talk: T("legend.talk", "Ordre"), gen: T("legend.gen", "Générateur"), input: T("legend.input", "Entrée"), eq: T("legend.eq", "EQ"), dyn: T("legend.dyn", "Dynamique"),
      assign: T("legend.assign", "Affect."), src: T("legend.player", "Lecteur"), srcsel: T("legend.srcsel", "Source"), ins: T("legend.ins_plug", "Inserts et plugins"), auxbars: T("legend.auxbars", "Aux"), dout: T("legend.dout", "Direct out"), lvlhist: T("legend.hist", "Historique"), vca: "VCA", automix: T("legend.automix", "Automix") };
    const CLG = { c_do: "Direct Out", c_nm: T("asg.nm", "N-1") };
    rows.forEach((r) => {
      if (r.k === "c_aux") { const c = div("ac-cell ac-lg", lg); plusBtn(c, T("cons.aux", "Aux"), "k-aux", () => (CONS.batch ? build("Aux", (nd) => { addBusTo(nd, "aux", 2); }) : addBus("aux", 2))); return; }
      const t = r.k === "send" ? busLabel(r.o) : (CLG[r.k] || LG[r.k] || "");
      const c = div("ac-cell ac-lg" + (r.k === "send" ? " ac-lg--aux" : r.k === "automix" ? " ac-lg--am" : ""), lg, esc(t)); if (t) c.title = t;
    });
    if (SPILL.id && !vcaList().some((v) => v.id === SPILL.id)) SPILL.id = null;
    const AV = SPILL.id ? null : arrView();  // arrangement mode: the current page + the master (ARRANGEMENTS)
    if (AV) arrPageBar(bar, AV);
    // VCA : en tête quand on déplie (« spill ») un VCA ; sinon APRÈS les tranches et AVANT les bus (2026-10-18, demandé par
    // l'exploitant pour « Toute la console »)
    else if (SPILL.id) vcaColumns(grid, rows);
    const spilled = SPILL.id ? new Set(vcaMembers(SPILL.id).map((x) => x.o.id)) : null;
    const list = AV ? AV.list : itemsOf().filter((it) => !spilled || spilled.has(it.o.id));
    let vcaPlaced = !!AV || !!SPILL.id;
    list.forEach((it, n) => {
      if (!vcaPlaced && it && it.t === "bus") { vcaColumns(grid, rows); vcaPlaced = true; }
      if (!it) { const g = div("ac-st ac-st--gap", grid); g.setAttribute("aria-hidden", "true"); return; }   // emplacement vide de la répartition
      if (it.t === "vca") { vcaColumns(grid, rows, it.o.id); return; }
      const o = it.o, base = baseOf(it);
      CURDIS = !canOperate(o.id);
      const msel = MULTI.on && MULTI.sel.indexOf(o.id) >= 0;
      const col = div("ac-st ac-st--" + it.t + (!MULTI.on && o.id === CUR ? " sel" : "") + (msel ? " ac-st--msel" : "") + (CURDIS ? " ac-st--dim" : "") + (it.m ? " ac-st--master" : "") + (it.t === "bus" && list[n - 1] && list[n - 1].t === "strip" ? " ac-st--first-bus" : ""), grid);
      col.dataset.id = o.id;
      rows.forEach((r) => compactCell(div("ac-cell" + (CELL_CLS[r.k] ? " " + CELL_CLS[r.k] : ""), col), r, it, n, list, lbus));
    });
    CURDIS = false;
    if (!vcaPlaced) vcaColumns(grid, rows);   // console sans bus : les VCA après les tranches
    if (CONS.on) {
      const add = (label, fn) => { const col = div("ac-st ac-st--add", grid); plusBtn(div("ac-cell ac-cell--addcol", col), label, "", fn); };
      add(T("cons.strip", "Tranche"), () => (CONS.batch ? build(T("cons.strip", "Tranche"), (nd) => { addStripTo(nd); }) : addStrips(1, 1, T("cfg.strip_tpl", "Entrée {n}"))));
      add(T("cons.bus", "Bus"), (ev, b) => consAddBus(b));
      add("VCA", () => build("VCA", (nd) => { addVca(nd); }));
    }
    if (!list.length) div("ac-empty", scroll, esc(T("empty", "La console est vide.")));
    if (MULTI.on) multiPanel(ELV);
    else if (CUR && findItem(CUR) && DOCK_OPEN && !FW.detached) ficheSide(wrap);
  }
  // nom d'un bus sous son fader (2026-10-17) : le genre, numéroté quand il y en a plusieurs (« Master 1 », « Aux 2 »), dans
  // l'ordre des bus de la console — le même ordre que les carrés des affectations
  function busNumLabel(o) {
    const same = (DOC.buses || []).filter((b) => b.kind === o.kind), k = busKindLabel(o.kind);
    const name = k.charAt(0).toUpperCase() + k.slice(1);
    return same.length > 1 ? name + " " + (same.findIndex((b) => b.id === o.id) + 1) : name;
  }
  const CELL_CLS = { hpf: "ac-cell--chip", src: "ac-cell--src", c_do: "ac-cell--cons", c_nm: "ac-cell--cons", name: "ac-cell--label", eq: "ac-cell--chip", dyn: "ac-cell--chip", fader: "ac-cell--fader", num: "ac-cell--num",
    ins: "ac-cell--chip ac-cell--ins", auxbars: "ac-cell--chip", dout: "ac-cell--cons", lvlhist: "ac-cell--chip", vca: "ac-cell--chip", automix: "ac-cell--chip" };
  // Selecting = touching the strip's NUMBER (at the bottom, under the thumb) or its name.
  function selectStrip(id) { CUR = id; DOCK_OPEN = true; SEL = null; render(); }
  function compactCell(c, r, it, n, list, lbus) {
    const o = it.o, base = baseOf(it);
    switch (r.k) {
      case "name": {
        const lb = document.createElement("button");
        lb.type = "button"; lb.className = "ac-st-label"; lb.dataset.id = o.id;
        const sub = it.t === "strip" ? (busInputText(DOC, o.input) || (o.input && o.input.flow) || (o.input && o.input.kind === "generator" ? T("generator", "Générateur") : "")) : busKindLabel(o.kind);
        lb.textContent = o.label || o.id; lb.title = (o.label || o.id) + (sub ? " · " + sub : "");
        lb.addEventListener("click", () => (MULTI.on ? toggleMember(o.id) : selectStrip(o.id)));
        lb.addEventListener("keydown", (ev) => {
          if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
          ev.preventDefault();
          const i = list.findIndex((x) => x.o.id === o.id) + (ev.key === "ArrowLeft" ? -1 : 1);
          if (i >= 0 && i < list.length) { focusId = list[i].o.id; selectStrip(list[i].o.id); }
        });
        c.appendChild(lb);
        div("ac-st-sub", c, esc(sub)).title = sub;
        zoneMarker(c, o.id);
        vcaChip(c, o);
        if (it.t === "strip") amChip(c, o);
        if (it.t === "strip") readDelayChip(c, o);
        afvChip(c, it.t === "strip" ? "strips" : "buses", o);
        if (it.t === "strip") fsChip(c, o);
        return;
      }
      case "src": if (it.t === "strip") srcCell(c, o); return;
      case "srcsel": if (it.t === "strip") srcSelCell(c, o, base); return;
      case "input":
        if (it.t === "strip" && o.input) bindParam("buttons", div("", c), { label: "", value: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
          base + ".input_active", { k: "input_active", type: "enum" });
        return;
      case "trim": { const trim = elOf(o, "trim");
        if (trim) { bindParam("knob", div("", c), knobOpts(SP_TRIM, { label: "" }), base + ".chain." + trim.id + ".params.gain_db", SP_TRIM); trimInvert(c, base, trim); }
        return; }
      case "hpf": itemCell(c, it, base, r); return;        // own row, own chip: the filter is not the EQ (2026-10-17)
      case "eq": case "dyn": itemCell(c, it, base, r);
        if (CONS.on && r.k === "dyn" && (it.t === "strip" || ["group", "master", "aux", "matrix"].indexOf(o.kind) >= 0)) plusBtn(c, "", "", (ev, b) => consAddModule(b, it));
        return;
      case "assign": assignCell(c, it); return;
      case "vca": vcaCell(c, it); return;
      case "automix": amCell(c, it); return;
      case "send": { const x = (o.sends || []).find((q) => q.bus === r.o);
        if (x) bindSend(div("", c), base, x, "");
        else if (CONS.on && it.t === "strip") { const bb = (DOC.buses || []).find((q) => q.id === r.o); if (bb) plusBtn(c, "", "k-aux", () => consAddSend(it, bb)); }
        return; }
      case "c_aux": return;
      case "ins": insPlugCell(c, it, base); return;
      case "lvlhist": histCell(c, o.id, (b) => toolOpen(b, it, "hist")); return;
      case "auxbars": auxBars(c, it, base); return;
      case "dout":
        if (it.t !== "strip") return;
        if (!(o.direct_outs || []).length) return;
        { const b = document.createElement("button");          // UNE cible de 44 px pour toutes les sorties de la tranche
          b.type = "button"; b.className = "ac-douts";
          b.setAttribute("aria-label", T("fiche.outs", "Sorties") + " · " + (o.direct_outs || []).map((d) => doutName(o, d)).join(", ") + " · " + T("tool.open", "ouvrir les réglages"));
          (o.direct_outs || []).forEach((d) => div("ac-cons-tag k-do", b, esc(doutName(o, d))));
          b.addEventListener("click", () => toolOpen(b, it, "outs")); c.appendChild(b); }
        return;
      case "c_do":
        if (it.t !== "strip") return;
        (o.direct_outs || []).forEach((d) => div("ac-cons-tag k-do", c, esc(doutName(o, d))));
        plusBtn(c, "DO", "k-do", () => consAddDirect(it));
        return;
      case "c_nm":
        if (it.t !== "strip") return;
        if (o.mixminus_out) div("ac-cons-tag k-nm", c, esc(busLabel(o.mixminus_out.bus)));
        else plusBtn(c, "N-1", "k-nm", () => consAddNm(it));
        return;
      case "pan": { const pan = elOf(o, "pan");
        if (pan) bindParam("knob", div("", c), knobOpts(SP_PAN, { label: "", zero: 0 }), base + ".chain." + pan.id + ".params.pos", SP_PAN);
        return; }
      case "mute": { const mute = elOf(o, "mute");
        if (!mute) return;
        const mp = base + ".chain." + mute.id + ".params.on";
        const m = mk("toggle", div("", c), { label: FIXED_LABEL("mute").toUpperCase(), tone: "danger", size: "small", value: !!getAt(DOC, mp) });
        m.on("change", (on) => { if (PUBLIC) return; setAt(DOC, mp, on); mutePending[o.id] = Date.now();
          post("/mute", { id: o.id, on }).then((rr) => { if (writeRefused(rr)) fetchDoc(true); else if (!rr.ok) { toastErr(T("err.mute", "Mute refusé")); fetchDoc(true); } }); });
        SYNC.push(() => { if (Date.now() - (mutePending[o.id] || 0) < 800) return; const v = getAt(DOC, mp); if (v !== undefined) m.set(!!v); });
        return; }
      case "pfl":
        if (it.t === "strip" || ["group", "master", "aux", "matrix"].indexOf(o.kind) >= 0)
          bindSolo(div("", c), lbus, o.id, { label: synTap(lbus, it.t === "strip"), tone: "warn", size: "small" });   // PFL ou AFL selon le mode
        return;
      case "talk":
        if (o.mixminus_out) bindMomentary(div("", c), base + ".mixminus_out.talk", { label: T("talkback", "ORDRE"), tone: "warn", size: "small", needsTalk: true });
        return;
      case "gen":
        if (o.gen) bindFlag(div("", c), base + ".gen.on", { label: T("gen.short", "GÉN"), tone: "warn", size: "small" }, null);
        return;
      case "fader": {
        const fad = elOf(o, "fader"), fr = div("ac-fm", c);
        METERS.push({ inst: mk("meter", div("ac-fm-meter", fr), { channels: o.width === 2 ? 2 : 1, floor: -60, ceil: 0, warnAt: -12, errAt: -3, readout: false, holdMs: 1500,
          label: T("meter", "Niveau") }), kind: it.t, id: o.id });
        if (it.t === "strip") amGainBar(fr, o);
        const fh = div("ac-fm-fader", fr);
        if (fad) { const fi = bindParam("fader", fh, { min: -Infinity, max: 10, scale: "db", unit: "dB", default: 0, label: "", ticks: [10, 0, -10, -30, -Infinity] },
          base + ".chain." + fad.id + ".params.gain_db", SP_FADER);
          if (vcaIdsOf(o).length) vcaMark(fi, base + ".chain." + fad.id + ".params.gain_db", o);
          if (o.afv) afvGhost(fi, o.id); }
        // ÉCOUTE (2026-10-18) : le bus d'écoute n'a pas de fader dans sa chaîne, son niveau est `level_db` (contrôle de
        // moniteur, réglable en direct, persisté) — le fader de la tranche Écoute le règle
        else if (o.kind === "listen") bindParam("fader", fh, { min: -120, max: 10, scale: "db", unit: "dB", default: 0, label: "", ticks: [10, 0, -10, -30, -60] },
          base + ".level_db", SP_LISTEN);
        return; }
      case "num": {
        const b = document.createElement("button");
        const on = MULTI.on ? MULTI.sel.indexOf(o.id) >= 0 : o.id === CUR;
        b.type = "button"; b.className = "ac-st-num" + (on ? " sel" : "") + (MULTI.on ? " ac-st-num--multi" : "");
        b.textContent = (MULTI.on ? (on ? "✓ " : "") : "") + (it.t === "strip" ? String(n + 1) : busNumLabel(o));
        b.title = o.label || o.id;
        b.setAttribute("aria-pressed", on ? "true" : "false");
        b.setAttribute("aria-label", fmt(MULTI.on ? T("multi.toggle", "Ajouter ou retirer {n}") : T("lay.select", "Sélectionner {n}"), { n: o.label || o.id }));
        b.addEventListener("click", () => (MULTI.on ? toggleMember(o.id) : selectStrip(o.id)));
        c.appendChild(b);
        return; }
      default:
    }
  }
  function zoneMarker(host, id) {
    const zs = zonesOf(id);
    const m = div("ac-zone" + (zs.length ? "" : " ac-zone--none"), host);
    if (!zs.length) return;
    m.style.setProperty("--ac-zh", hueOf(zs[0].id));
    m.textContent = (zs[0].label || zs[0].id) + (zs.length > 1 ? " +" + (zs.length - 1) : "");
    m.title = zs.map((z) => z.label || z.id).join(", ");
  }

  // Listen bus + talkback block: source in use, talkback level / dim.
  // Menu des dispositions (maquette B) : un bouton qui dit la disposition active, une liste au toucher ; la gestion
  // (éditeur) en dernière ligne. Fermé par un second toucher, Échap ou un toucher ailleurs.
  function layMenu(bar, L) {
    const w = div("ac-laym", bar);
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-laym-b"; b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
    const auto = layChoice() === "auto";
    const cur = (auto ? T("lay.auto_short", "Auto") + " · " : "") + layName(L);
    b.innerHTML = esc(cur) + ICON.chev;
    b.setAttribute("aria-label", T("lay.layout", "Vue des tranches") + " : " + cur); b.title = T("lay.layout", "Vue des tranches");
    w.appendChild(b);
    let pop = null;
    const close = () => { if (pop) { pop.remove(); pop = null; b.setAttribute("aria-expanded", "false"); document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", esc_); } };
    const outside = (e) => { if (pop && !w.contains(e.target)) close(); };
    const esc_ = (e) => { if (e.key === "Escape") close(); };
    const item = (label, on, fn, cls) => {
      const it = document.createElement("button");
      it.type = "button"; it.className = "ac-laym-i" + (on ? " on" : "") + (cls ? " " + cls : ""); it.setAttribute("role", "menuitemradio");
      it.setAttribute("aria-checked", on ? "true" : "false"); it.textContent = label;
      it.addEventListener("click", () => { close(); fn(); });
      pop.appendChild(it);
    };
    b.addEventListener("click", () => {
      if (pop) { close(); return; }
      pop = div("ac-laym-pop", w); pop.setAttribute("role", "menu");
      item(T("lay.auto_short", "Auto") + " · " + layName(L), auto, () => setLayChoice("auto"));
      layAll().forEach((l) => item(layName(l), !auto && l.id === L.id, () => setLayChoice(l.id)));
      if (!PUBLIC) { div("ac-laym-sep", pop); item(T("lay.edit", "Vues des tranches…"), false, () => openLayoutEditor(), "ac-laym-i--manage"); pop.lastChild.setAttribute("role", "menuitem"); pop.lastChild.removeAttribute("aria-checked"); }
      b.setAttribute("aria-expanded", "true");
      document.addEventListener("pointerdown", outside, true); document.addEventListener("keydown", esc_);
    });
  }
  // ═══ Layouts of the Console view (0.4.25) ═════════════════════════════════════════════════════
  // A layout says which rows each strip shows, in which order, and which ELEMENTS a row carries
  // (EQ on/off, a band's gain, the compressor threshold…) and in which form (knob | value).
  // Stored by the orchestrator (/api/console-zones/<vmid>/layouts): the operator's own ones and the
  // console's shared ones; the built-in ones always exist. The choice is per browser (localStorage).
  const LAY = { mine: [], shared: [], canShare: false, loaded: false, edit: null };
  const BUILTIN_LAYOUTS = [
    { id: "std", builtin: true, width: "normal", auto_min: null, auto_max: null, rows: [
      // ORDRE DU SIGNAL, de haut en bas (2026-10-17) : source (générateur), trim, filtre, EQ, dynamique, départs aux,
      // ordre, pan, affectations, mute / PFL, puis le fader — la tranche se lit comme le signal la traverse
      { k: "name" }, { k: "src" }, { k: "gen" }, { k: "trim" }, { k: "hpf", items: [{ el: "hpf.on" }, { el: "hpf.freq" }] }, { k: "eq", items: [{ el: "on" }] },
      { k: "dyn", items: [{ el: "comp.on" }, { el: "comp.gr" }, { el: "gate.on" }, { el: "gate.gr" }, { el: "lim.on" }, { el: "lim.gr" },
        { el: "limtp.on" }, { el: "limtp.gr" }] },
      { k: "auxes" }, { k: "talk" }, { k: "pan" }, { k: "assign" }, { k: "vca" }, { k: "mute" }, { k: "pfl" }, { k: "fader" }, { k: "num" }] },
    // VUE D'ENSEMBLE (2026-10-17) : tout se VOIT (courbe d'EQ, historique de réduction de gain, inserts et plugins,
    // niveaux des départs aux, sorties directes, affectations), un toucher ouvre l'outil (mode popup). Même ordre
    // du signal que Standard ; les départs aux sont alignés bus par bus d'une tranche à l'autre.
    { id: "overview", builtin: true, width: "wide", auto_min: null, auto_max: null, rows: [
      // 2026-10-18 : Source (A / B / GÉN / TEXTE) en tête à la place de Générateur ; Lecteur juste au-dessus de l'historique
      { k: "name" }, { k: "srcsel" }, { k: "trim" }, { k: "hpf", items: [{ el: "hpf.curve" }] }, { k: "eq", items: [{ el: "curve" }] },
      { k: "dyn", items: [{ el: "comp.on" }, { el: "comp.hist" }, { el: "gate.on" }, { el: "gate.gr" }, { el: "lim.on" }, { el: "lim.gr" },
        { el: "limtp.on" }, { el: "limtp.gr" }] },
      // AUTOMIX (0.4.145) juste après la dynamique : n'apparaît que sur une console qui a des groupes d'automix
      { k: "automix" }, { k: "ins" }, { k: "auxbars" }, { k: "talk" }, { k: "dout" }, { k: "pan" }, { k: "assign" }, { k: "vca" }, { k: "mute" }, { k: "pfl" }, { k: "src" }, { k: "lvlhist" }, { k: "fader" }, { k: "num" }] },
    { id: "phone", builtin: true, width: "narrow", auto_min: null, auto_max: 600, rows: [
      { k: "name" }, { k: "mute" }, { k: "pfl" }, { k: "fader" }, { k: "num" }] },
  ];
  // Rows an operator can place. `fixed`: always there (name, level, number). `items`: elements to pick,
  // [key, takes a form]. The vocabulary is the UI's: the server keeps unknown keys, an older UI skips them.
  const BANDS = ["b1", "b2", "b3", "b4"];
  const ROW_KINDS = {
    name: { fixed: true }, input: {}, trim: {},
    // filter and EQ: two rows, two tools (2026-10-17). A saved layout whose EQ row still carries hpf.* keeps working.
    hpf: { items: [["hpf.on"], ["hpf.curve"], ["hpf.freq", 1], ["hpf.slope"]], def: [{ el: "hpf.freq" }] },
    eq: { items: [["on"], ["curve"]].concat(
      [].concat(...BANDS.map((b) => [[b + ".gain", 1], [b + ".freq", 1], [b + ".q", 1]]))), def: [{ el: "on" }] },
    dyn: { items: [["comp.on"], ["comp.gr"], ["comp.threshold", 1], ["comp.ratio", 1], ["comp.makeup_db", 1],
      ["gate.on"], ["gate.gr"], ["gate.threshold", 1], ["gate.range_db", 1], ["lim.on"], ["lim.gr"], ["lim.ceiling_db", 1],
      ["limtp.on"], ["limtp.gr"], ["limtp.ceiling_db", 1],
      ["comp.hist"], ["gate.hist"], ["lim.hist"], ["limtp.hist"]],
      def: [{ el: "comp.on" }, { el: "comp.gr" }] },
    assign: {}, auxes: {}, send: { bus: true }, pan: {}, mute: {}, pfl: {}, talk: {}, gen: {}, fader: { fixed: true }, num: { fixed: true },
    ins: {}, auxbars: {}, dout: {},          // vue d'ensemble (2026-10-17) : inserts / plugins, départs aux en barres, sorties directes
    lvlhist: {},                             // historique de niveau (gardé par la console)
    src: {},                                 // LECTEUR : fichier chargé ou en cours de la source (titre, durée / décompte, intro / fin)
    srcsel: {},                              // SOURCE : A / B / GÉN / TEXTE, un seul actif (2026-10-18), en plus de la rangée A / B
    vca: {},                                 // les VCA de l'élément (pastilles), un toucher ouvre les cases (18/10)
    automix: {},                             // AUTOMIX (0.4.145) : groupe + rôle (un toucher règle), poids, gain attribué
  };
  const ROW_LABEL = (k) => T("lay.row." + k, ({ name: "Nom", input: "Entrée A / B", trim: "Trim", hpf: "Filtre", eq: "Égaliseur", assign: "Affectations",
    dyn: "Dynamique", auxes: "Départs aux", send: "Départ", pan: "Pan", mute: "Mute", pfl: "PFL", talk: "Ordre",
    gen: "Générateur", fader: "Niveau", num: "Numéro", ins: "Inserts · plugins", auxbars: "Départs aux (barres)", dout: "Sorties directes", lvlhist: "Historique du niveau", src: "Lecteur (fichier chargé ou en cours)", srcsel: "Source (A / B / GÉN / TEXTE)", vca: "VCA", automix: "Automix (groupe, poids, rôle)" })[k] || k);
  const MODKEY = { comp: "comp", gate: "gate", lim: "limiter", limtp: "limiter_tp", hpf: "filter" };
  const elLabel = (el) => {
    const [a, b] = el.split(".");
    if (/^b[1-4]$/.test(a)) return fmt(T("lay.el.band", "Bande {n} · {p}"), { n: a.slice(1), p: T("lay.p." + b, b) });
    if (!b) return T("lay.el." + a, a);
    return (a === "hpf" ? T("lay.el.hpf", "Coupe-bas") : MOD_LABEL(MODKEY[a] || a)) + " · " + T("lay.p." + b, b);
  };
  // repli en clair : le catalogue i18n du plugin n'est relu qu'au redémarrage de l'orchestrateur (une disposition
  // fournie nouvelle s'afficherait sinon sous son identifiant)
  // « Son plateau » retirée le 2026-10-18 (un ingé retours n'a pas besoin de faders) : une préférence qui la nommait retombe sur « auto »
  const LAY_BUILTIN_NAME = { std: "Standard", phone: "Petit écran", overview: "Vue d'ensemble" };
  const layName = (l) => l.builtin ? T("lay.builtin." + l.id, LAY_BUILTIN_NAME[l.id] || l.id) : l.name;
  const layAll = () => LAY.mine.concat(LAY.shared, BUILTIN_LAYOUTS);
  const layKey = () => "ac_layout_" + VMID;
  function layChoice() { try { return localStorage.getItem(layKey()) || "auto"; } catch (e) { return "auto"; } }
  function setLayChoice(id) {
    try { localStorage.setItem(layKey(), id); } catch (e) { /* private window */ }
    const l = LAY.mine.find((x) => x.id === id) ? "mine" : LAY.shared.find((x) => x.id === id) ? "shared" : null;
    if (l) libUse("layout", id, l);                  // LIBRARIES: counted (built-in layouts are not a library)
    render();
  }
  // "auto": the first layout (mine, then shared, then built-in) whose bounds hold the screen width.
  function activeLayout() {
    const ra = arrRowsLayout(); if (ra) return ra;     // the active arrangement carries its rows layout
    const c = layChoice(), all = layAll();
    if (c !== "auto") { const l = all.find((x) => x.id === c); if (l) return l; }
    const w = window.innerWidth || 1280;
    return all.find((l) => (l.auto_min != null || l.auto_max != null) && (l.auto_min == null || w >= l.auto_min) && (l.auto_max == null || w <= l.auto_max))
      || LAY.mine[0] || LAY.shared[0] || BUILTIN_LAYOUTS[0];
  }
  async function loadLayouts() {
    const u = orch("/layouts");
    if (!u) { LAY.loaded = true; return; }
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (r.ok) { const j = await r.json(); LAY.mine = j.mine || []; LAY.shared = j.shared || []; LAY.canShare = !!j.can_share; }
    } catch (e) { /* built-in layouts stay usable */ }
    LAY.loaded = true;
  }
  async function saveLayouts(which, list) {
    const r = await fetch(orch("/layouts"), { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ which, layouts: list.map((l) => { const c = clone(l); delete c.builtin; return c; }) }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toastErr(T("lay.err." + (j.error_code || "save"), T("lay.err.save", "Vue des tranches non enregistrée"))); return false; }
    LAY[which] = j.layouts || [];
    return true;
  }


  // ═══ Routing: assignments, outputs, matrix sources (0.4.32, mockups I and K) ═════════════════
  // Colour per bus KIND, the same everywhere (decided 2026-10-16): master red, group blue, aux yellow,
  // matrix purple, mix-minus cyan, direct out grey. Turning an EXISTING assignment on/off is live; creating
  // one, a route, a source or an output is structure (console.build).
  const KIND_CLS = { master: "k-master", group: "k-group", aux: "k-aux", matrix: "k-matrix", mixminus: "k-nm", direct: "k-do" };
  const canBuild = () => !PUBLIC && LAY.canShare;
  const busesOf = (kinds) => (DOC.buses || []).filter((b) => kinds.indexOf(b.kind) >= 0);
  const sendTo = (o, bid) => (o.sends || []).find((x) => x.bus === bid);
  // [{bus, on, path|null}] — what a strip / group / matrix can be routed to, and its state now
  function assignTargets(it) {
    const o = it.o, base = baseOf(it);
    if (it.t === "strip") return busesOf(["group", "master"]).map((b) => { const x = sendTo(o, b.id);
      return { bus: b, on: !!x && x.on !== false, path: x ? base + ".sends." + x.id + ".on" : null }; });
    // un bus (master, groupe, aux) choisit, DEPUIS SA COLONNE, les matrices dans lesquelles il entre (2026-10-17 : la
    // cellule Affect. d'une matrice est réservée à ce qu'on fait de la matrice elle-même, pas à ses sources)
    const intoMatrices = () => busesOf(["matrix"]).filter((m) => m.id !== o.id).map((m) => { const x = (m.sources || []).find((q) => q.bus === o.id);
      return { bus: m, on: !!x && x.on !== false, path: x ? "buses." + m.id + ".sources." + o.id + ".on" : null, mtx: true, present: !!x }; });
    if (o.kind === "group") return busesOf(["master"]).map((b) => ({ bus: b, on: (o.route_to || []).indexOf(b.id) >= 0, path: null, route: true })).concat(intoMatrices());
    if (o.kind === "master" || o.kind === "aux") return intoMatrices();
    return [];
  }
  function assignSet(it, t, on) {
    const o = it.o;
    if (t.path) { setAt(DOC, t.path, on); sendSet(t.path, on); syncAll(); return; }          // live
    if (!canBuild()) { toastErr(T("asg.need_build", "Créer une affectation demande le droit de configurer la console")); return; }
    editStructure((nd) => {
      const n = (nd.strips || []).concat(nd.buses || []).find((x) => x.id === o.id); if (!n) return false;
      if (it.t === "strip") {
        if (!on) return false;
        const c = n.chain || [];
        (n.sends = n.sends || []).push({ id: rid("x"), bus: t.bus.id, after: c.length ? c[c.length - 1].id : "input", level_db: 0 });
      } else if (t.route) {
        const r = n.route_to || [];
        n.route_to = on ? r.concat(r.indexOf(t.bus.id) >= 0 ? [] : [t.bus.id]) : r.filter((x) => x !== t.bus.id);
      } else if (t.source) {
        if (!on) return false;
        (n.sources = n.sources || []).push({ bus: t.bus.id, level_db: 0, on: true });
      } else if (t.mtx) {                          // ce bus entre dans la matrice t.bus : c'est la MATRICE qui reçoit la source
        if (!on) return false;
        const m = (nd.buses || []).find((x) => x.id === t.bus.id); if (!m) return false;
        if ((m.sources || []).some((q) => q.bus === n.id)) return false;
        (m.sources = m.sources || []).push({ bus: n.id, level_db: 0, on: true });
      }
    });
  }
  // The row element: one small square per target bus, filled = routed; a touch opens the buttons.
  function assignCell(c, it) {
    const ts = assignTargets(it);
    if (!ts.length) return;
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-asg";
    b.setAttribute("aria-label", fmt(T("asg.open", "Affectations de {n}"), { n: it.o.label || it.o.id }));
    const paint = () => {
      // the LIVE object: `it.o` is the one of the last render, stale once the document has been re-fetched
      const fo = ((it.t === "strip" ? DOC.strips : DOC.buses) || []).find((x) => x.id === it.o.id) || it.o;
      const now = assignTargets({ t: it.t, o: fo }), rows = {};
      now.forEach((t) => (rows[t.bus.kind] = rows[t.bus.kind] || []).push(t));
      htmlIf(b, Object.keys(rows).map((k) => '<span class="ac-asg-row">' + rows[k].map((t) =>
        '<span class="ac-asg-sq ' + KIND_CLS[k] + (t.on ? " on" : "") + '" title="' + esc(t.bus.label || t.bus.id) + '"></span>').join("") + "</span>").join(""));
    };
    paint(); SYNC.push(paint);
    b.addEventListener("click", () => assignPop(b, it));
    c.appendChild(b);
  }
  let POP = null;
  function closePop(rebuild) { if (!rebuild) TOOL.cur = null; if (POP) { POP.remove(); POP = null; document.removeEventListener("pointerdown", popAway, true); document.removeEventListener("keydown", popEsc); } }
  function popEsc(ev) { if (ev.key === "Escape") closePop(); }
  function popAway(ev) { if (POP && !POP.contains(ev.target) && !ev.target.closest(".ac-asg, .ac-vcacell") && !ev.target.closest(".ac-chipbtn, .ac-mini-curve, .ac-tm-dlg")) closePop(); }
  function assignPop(anchor, it) {
    closePop();
    POP = div("ac-pop ctl-dense", document.body);
    div("ac-pop-t", POP, esc((it.o.label || it.o.id) + " · " + T("asg.title", "Affectations")));
    assignControls(POP, it, closePop);
    const r = anchor.getBoundingClientRect(), w = Math.min(440, window.innerWidth - 32);
    POP.style.width = w + "px";
    POP.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.left)) + "px";
    POP.style.top = Math.min(window.innerHeight - 40, r.bottom + 6) + "px";
    document.addEventListener("pointerdown", popAway, true);
    POP.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closePop(); });
  }
  // Toggle buttons, grouped by kind (shared by the pop-over and the panel's « Affectations » section)
  function assignControls(host, it, after) {
    const ts = assignTargets(it), byKind = {};
    ts.forEach((t) => (byKind[t.bus.kind] = byKind[t.bus.kind] || []).push(t));
    const KT = { group: T("asg.groups", "GROUPES"), master: T("asg.masters", "MASTERS"), aux: T("asg.auxes", "AUX"), matrix: T("asg.matrices", "MATRICES") };
    Object.keys(byKind).forEach((k) => {
      div("ac-asg-k " + KIND_CLS[k], host, esc(KT[k] || busKindLabel(k).toUpperCase()));
      const g = div("ac-asg-grid", host);
      byKind[k].forEach((t0) => {
        // The target is RE-READ from the live document (render, every sync, every click): the one captured at
        // render went stale after the first change — the button kept its colour until a page reload (iPad,
        // 2026-10-17), and a second press re-sent the same value.
        const live = () => {
          const fo = ((it.t === "strip" ? DOC.strips : DOC.buses) || []).find((x) => x.id === it.o.id);
          return (fo && assignTargets({ t: it.t, o: fo }).find((x) => x.bus.id === t0.bus.id)) || t0;
        };
        const btn = document.createElement("button");
        btn.type = "button"; btn.textContent = t0.bus.short || t0.bus.label || t0.bus.id;
        const paint = () => { const t = live();
          btn.className = "ac-asg-btn " + KIND_CLS[k] + (t.on ? " on" : "");
          btn.setAttribute("aria-pressed", t.on ? "true" : "false");
          btn.disabled = PUBLIC || CURDIS || (!t.path && !canBuild()); };
        paint();
        SYNC.push(paint);
        btn.addEventListener("click", () => { const t = live(); assignSet(it, t, !t.on); paint(); if (after) after(); });
        g.appendChild(btn);
      });
    });
    if (!ts.length) div("ac-empty", host, esc(T("asg.none", "Aucun bus à affecter.")));
  }
  // Panel « Sorties » of a strip: direct outs (tap point), mix-minus (followed mix, talkback)
  function ficheOutputs(s, it, base) {
    const o = it.o;
    div("ac-tag k-do", s, esc(T("asg.direct", "DIRECT OUT")));
    (o.direct_outs || []).forEach((d) => {
      const r = div("ac-frow ac-out-row", s);
      div("ac-out-name", r, esc(doutName(o, d)) + '<span class="ac-out-sub">' + esc(T("tap_after", "pris après") + " : " + tapLabel(o, d.after)) + "</span>");
      if (canBuild()) { const x = mk("toggle", div("", r), { label: "×", mode: "momentary", size: "small", tone: "danger" });
        x.el.setAttribute("aria-label", T("remove", "Retirer")); x.on("change", (on) => { if (on) editStructure((nd) => { const n = nd.strips.find((q) => q.id === o.id);
          n.direct_outs = (n.direct_outs || []).filter((q) => q.id !== d.id); }); }); }
    });
    if (canBuild()) {
      const r = div("ac-frow", s);
      const taps = [{ value: "input", label: T("tap.input", "entrée") }].concat((o.chain || []).map((e) => ({ value: e.id, label: tapLabel(o, e.id) })));
      let at = taps[taps.length - 1].value;
      const sel = mk("select", div("", r), { label: T("asg.tap", "Point de prise"), options: taps, value: at });
      sel.on("change", (v) => { at = v; });
      const add = mk("toggle", div("", r), { label: "+ " + T("asg.direct_add", "Direct Out"), mode: "momentary", size: "small" });
      add.on("change", (on) => { if (on) editStructure((nd) => { const n = nd.strips.find((q) => q.id === o.id);
        (n.direct_outs = n.direct_outs || []).push({ id: rid("d"), label: "", after: at, chain: [], compensation: "aligned" }); }); });
    }
    div("ac-tag k-nm", s, esc(T("asg.nm", "N-1")));
    const mo = o.mixminus_out;
    if (mo) {
      const nb = (DOC.buses || []).find((b) => b.id === mo.bus) || {};
      const box = div("ac-nm-box", s);
      div("ac-out-sub", box, esc(T("asg.nm_from", "Mélange d'origine (moins cette tranche)")));
      const opts = busesOf(["master", "group", "aux"]).map((b) => ({ value: b.id, label: b.short || b.label || b.id }))
        .concat([{ value: "", label: T("asg.nm_manual", "Manuel") }]);
      const fsel = mk("buttons", div("", box), { label: "", options: opts, value: nb.follow || "" });
      if (!canBuild()) fsel.setDisabled(true);
      fsel.on("change", (v) => { if ((nb.follow || "") === v) return; editStructure((nd) => { const b = nd.buses.find((q) => q.id === mo.bus); if (b) b.follow = v || null; }); });
      if (!nb.follow) div("ac-out-sub", box, esc(T("asg.nm_manual_hint", "Manuel : ce qui y entre se règle dans l'Ordre du signal (départs vers le N-1).")));
      const r = div("ac-frow", box);
      bindMomentary(div("", r), base + ".mixminus_out.talk", { label: T("talkback", "ORDRE"), tone: "warn", needsTalk: true });
    } else if (canBuild() && busesOf(["master"]).length) {
      const add = mk("toggle", div("", s), { label: "+ " + T("asg.nm_add", "Retour N-1"), mode: "momentary", size: "small" });
      add.on("change", (on) => { if (!on) return; editStructure((nd) => {
        const n = nd.strips.find((q) => q.id === o.id), m1 = (nd.buses || []).find((b) => b.kind === "master");
        const bid = freshId("b", idsOf(nd));
        nd.buses.push({ id: bid, kind: "mixminus", label: "N-1 " + (o.short || o.label || o.id), short: "", width: m1.width || 2, follow: m1.id });
        n.mixminus_out = { bus: bid, chain: [], compensation: "minimal", talk: false };
      }); });
      div("ac-out-sub", s, esc(T("asg.nm_add_hint", "Le retour suit le Master 1 (PGM) par défaut ; modifiable ensuite.")));
    }
  }
  // Panel « Sources » of a matrix: level, cut (level kept), remove; + source
  function ficheSources(s, it, base) {
    const o = it.o;
    (o.sources || []).forEach((x) => {
      const b = (DOC.buses || []).find((q) => q.id === x.bus) || { kind: "", label: x.bus };
      const r = div("ac-frow ac-src-row", s);
      div("ac-src-name " + (KIND_CLS[b.kind] || ""), r, esc(b.short || b.label || b.id));
      const sp = { k: "level_db", min: -Infinity, max: 12, scale: "db", unit: "dB", def: 0, inf: true };
      bindParam("knob", div("", r), knobOpts(sp, { label: "" }), base + ".sources." + x.bus + ".level_db", sp);
      bindParam("toggle", div("", r), { label: T("asg.src_on", "ACTIVE"), size: "small", tone: "ok" }, base + ".sources." + x.bus + ".on", { k: "on", type: "bool" });
      if (canBuild()) { const rm = mk("toggle", div("", r), { label: "×", mode: "momentary", size: "small", tone: "danger" });
        rm.el.setAttribute("aria-label", T("remove", "Retirer"));
        rm.on("change", (on) => { if (on) editStructure((nd) => { const n = nd.buses.find((q) => q.id === o.id); n.sources = (n.sources || []).filter((q) => q.bus !== x.bus); }); }); }
    });
    const free = busesOf(["master", "group", "aux"]).filter((b) => !(o.sources || []).some((q) => q.bus === b.id));
    if (canBuild() && free.length) {
      const r = div("ac-frow", s);
      let pick = free[0].id;
      const sel = mk("select", div("", r), { label: T("asg.src_add_label", "Source"), options: free.map((b) => ({ value: b.id, label: b.label || b.id })), value: pick });
      sel.on("change", (v) => { pick = v; });
      const add = mk("toggle", div("", r), { label: "+ " + T("asg.src_add", "Source"), mode: "momentary", size: "small" });
      add.on("change", (on) => { if (on) editStructure((nd) => { const n = nd.buses.find((q) => q.id === o.id); (n.sources = n.sources || []).push({ bus: pick, level_db: 0, on: true }); }); });
    }
  }

  // ═══ VCA (0.4.37, docs/chantiers/CONSOLE_VCA.md) ════════════════════════════════════════════
  // Control groups: no signal. Columns on the LEFT of the Console view (level fader, mute, name) ; a
  // member shows an ivory chip ; touching the VCA's « VCA » button SPILLS it (only its members shown, per
  // browser). Assigning (strip / group / aux / VCA) is structure — Configuration, multi-select, the panel ;
  // Mute Safe lives in the strip's Configuration card, not on the surface (operator's decision).
  const SPILL = { id: null };
  const vcaList = () => DOC.vcas || [];
  const SP_VCA = { k: "level_db", min: -Infinity, max: 10, scale: "db", unit: "dB", def: 0, inf: true };
  // VCA MULTIPLES (18/10) : un élément (tranche, groupe, aux, VCA) peut appartenir à PLUSIEURS VCA — liste `vcas`.
  // Miroir de console_model.vca_parents : la liste, sinon l'ANCIEN champ unique `vca` (document d'avant).
  function vcaIdsOf(o) {
    let v = o && o.vcas;
    if (!Array.isArray(v)) v = o && typeof o.vca === "string" && o.vca ? [o.vca] : [];
    const out = []; v.forEach((x) => { if (typeof x === "string" && x && out.indexOf(x) < 0) out.push(x); });
    return out;
  }
  // miroir de console_model.vca_closure : les VCA et TOUS leurs ancêtres, chacun UNE fois, en largeur (même ordre)
  function vcaClosure(vids) {
    const vm = {}; vcaList().forEach((v) => { vm[v.id] = v; });
    const out = [], todo = (typeof vids === "string" ? [vids] : (vids || [])).slice();
    while (todo.length) { const vid = todo.shift(); if (out.indexOf(vid) >= 0 || !vm[vid]) continue; out.push(vid); vcaIdsOf(vm[vid]).forEach((x) => todo.push(x)); }
    return out;
  }
  // miroir de console_model.vca_effect : [somme en dB de l'ensemble ou null (−∞), coupé si l'UN l'est]
  function vcaEffect(vids) {
    const vm = {}; vcaList().forEach((v) => { vm[v.id] = v; });
    let tot = 0, muted = false;
    vcaClosure(vids).forEach((vid) => { const v = vm[vid];
      if ((v.level_db || 0) <= -120) tot = null; else if (tot !== null) tot += v.level_db || 0;
      muted = muted || !!v.mute; });
    return [tot, muted];
  }
  const vcaName = (vid) => { const v = vcaList().find((x) => x.id === vid); return v ? (v.short || v.label || v.id) : vid; };
  const vcaFull = (vid) => { const v = vcaList().find((x) => x.id === vid); return v ? (v.label || v.id) : vid; };
  function vcaMembers(vid) {              // direct and indirect members (strips and buses)
    const kids = new Set([vid]); let grew = true;
    while (grew) { grew = false; vcaList().forEach((v) => { if (!kids.has(v.id) && vcaIdsOf(v).some((x) => kids.has(x))) { kids.add(v.id); grew = true; } }); }
    return itemsOf().filter((it) => vcaIdsOf(it.o).some((x) => kids.has(x)));
  }
  // may this element go into a VCA? strips, groups and aux buses carrying a fader (console_model: vca_member_kind / no_fader)
  const vcaCanMember = (it) => !!it && (it.t === "strip" || ["group", "aux"].indexOf(it.o.kind) >= 0) && (it.o.chain || []).some((e) => e.kind === "fader");
  // pure: put `o` into VCA `vid` (on) or take it out; false if nothing changes. The former `vca` field goes away.
  function vcaSetOn(o, vid, on) {
    const l = vcaIdsOf(o), has = l.indexOf(vid) >= 0;
    delete o.vca;
    if (!!on === has) { o.vcas = l; return false; }
    o.vcas = on ? l.concat([vid]) : l.filter((x) => x !== vid);
    return true;
  }
  const vcaLive = (it) => ((it.t === "vca" ? DOC.vcas : it.t === "strip" ? DOC.strips : DOC.buses) || []).find((x) => x.id === it.o.id) || it.o;
  const vcaCollOf = (it) => (it.t === "vca" ? "vcas" : it.t === "strip" ? "strips" : "buses");
  // ONE structure change, labelled for the operator (« Entrée 1 → VCA Plateau », « Entrée 1 ✕ VCA Plateau »)
  function vcaToggle(it, vid, on) {
    const who = it.o.short || it.o.label || it.o.id;
    build(who + (on ? " → " : " ✕ ") + vcaFull(vid), (nd) => {
      const n = (nd[vcaCollOf(it)] || []).find((x) => x.id === it.o.id); if (!n) return false;
      return vcaSetOn(n, vid, on) ? undefined : false;
    });
  }
  // several elements at once (multi-select): every one INTO `vid` — or out of it if they all already are ; null: none
  function assignVca(ids, vid) {
    const items = ids.map((id) => findItem(id)).filter(Boolean);
    const all = vid && items.length && items.every((it) => vcaIdsOf(vcaLive(it)).indexOf(vid) >= 0);
    const label = (vid ? (all ? "✕ " : "→ ") + vcaFull(vid) : "→ " + T("vca.none_short", "aucun VCA")) + " · " + fmt(T("vca.n_elems", "{n} élément(s)"), { n: items.length });
    build(label, (nd) => { let n = 0;
      ids.forEach((id) => { const o = (nd.strips || []).find((x) => x.id === id) || (nd.buses || []).find((x) => x.id === id); if (!o) return;
        if (!vid) { const had = vcaIdsOf(o).length; delete o.vca; o.vcas = []; if (had) n++; }
        else if (vcaSetOn(o, vid, !all)) n++; });
      return n ? undefined : false; });
  }
  // the CHECKBOXES of an element's VCAs (row pop-over, fiche, Configuration cards): one 44 px target per VCA, then « none ».
  // Re-read from the LIVE document at every paint (the object of the render goes stale after the first change).
  function vcaChecks(host, it, opts) {
    const o = opts || {};
    const g = div("ac-asg-grid ac-vca-checks", host);
    const can = () => !PUBLIC && canBuild();
    vcaList().forEach((v) => {
      if (it.t === "vca" && (v.id === it.o.id || vcaClosure([v.id]).indexOf(it.o.id) >= 0)) return;   // no cycle offered
      const b = document.createElement("button");
      b.type = "button"; b.setAttribute("role", "checkbox"); b.dataset.vca = v.id;
      const paint = () => { const on = vcaIdsOf(vcaLive(it)).indexOf(v.id) >= 0;
        b.className = "ac-asg-btn ac-vca-check" + (on ? " on" : "");
        b.setAttribute("aria-checked", on ? "true" : "false");
        b.textContent = (on ? "☑ " : "☐ ") + (v.label || v.id);
        b.disabled = !can(); };
      paint(); SYNC.push(paint);
      b.addEventListener("click", () => { if (!can()) return; vcaToggle(it, v.id, vcaIdsOf(vcaLive(it)).indexOf(v.id) < 0); if (o.after) o.after(); });
      g.appendChild(b);
    });
    // pas de bouton « aucun » (2026-10-18, l'exploitant : une case cochée se décoche d'un toucher, il ne servait à rien)
    if (!can()) div("ac-scn-note", host, esc(T("vca.admin_only", "Affecter à un VCA demande le droit de configurer la console.")));
    return g;
  }
  // pastilles: the element's VCAs by short name (the row cell and the name cell); « M » when one of them cuts it
  function vcaPills(host, it) {
    const box = div("ac-vca-pills", host);
    const paint = () => {
      const o = vcaLive(it), l = vcaIdsOf(o);
      const pills = l.map((vid) => { const [, mu] = vcaEffect([vid]); return [mu && !o.mute_safe, vcaName(vid)]; });
      const sig = JSON.stringify(pills);                 // unchanged since the last paint: nothing rebuilt (each sync did)
      if (box._acSig === sig) return;
      box._acSig = sig;
      box.innerHTML = "";
      pills.forEach(([muted, name]) => div("ac-vca-pill" + (muted ? " muted" : ""), box, esc(name)));
      if (!l.length) div("ac-vca-pill ac-vca-pill--none", box, "—");
    };
    paint(); SYNC.push(paint);
    return box;
  }
  // ROW « VCA » (overview / standard): the pills, a touch opens the checkboxes (console.build ; else read only)
  function vcaCell(c, it) {
    if (!vcaList().length || !vcaCanMember(it)) return;
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-vcacell";
    b.setAttribute("aria-label", fmt(T("vca.open", "VCA de {n}"), { n: it.o.label || it.o.id }));
    b.disabled = PUBLIC || !canBuild();
    vcaPills(b, it);
    b.addEventListener("click", () => vcaPop(b, it));
    c.appendChild(b);
  }
  function vcaPop(anchor, it) {
    closePop();
    POP = div("ac-pop ctl-dense ac-vca-pop", document.body);
    div("ac-pop-t", POP, esc((it.o.label || it.o.id) + " · " + T("vca.pop", "VCA")));
    vcaChecks(POP, it);
    const r = anchor.getBoundingClientRect(), w = Math.min(440, window.innerWidth - 32);
    POP.style.width = w + "px";
    POP.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.left)) + "px";
    POP.style.top = Math.min(window.innerHeight - 40, r.bottom + 6) + "px";
    document.addEventListener("pointerdown", popAway, true);
    POP.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closePop(); });
  }
  // FICHE, section VCA: the checkboxes, then for each VCA of the element its level and its mute, READ ONLY
  function ficheVca(s, it) {
    vcaChecks(s, it);
    const box = div("ac-vca-read", s);
    const paint = () => {
      const o = vcaLive(it), l = vcaIdsOf(o);
      box.innerHTML = "";
      l.forEach((vid) => { const v = vcaList().find((x) => x.id === vid); if (!v) return;
        const r = div("ac-frow ac-vca-line", box);
        div("ac-vca-line-n", r, esc(v.label || v.id));
        div("ac-vca-line-l", r, esc((v.level_db || 0) <= -120 ? "−∞" : ((v.level_db > 0 ? "+" : "") + (v.level_db || 0).toFixed(1) + " dB")));
        div("ac-vca-line-m" + (v.mute ? " on" : ""), r, esc(v.mute ? T("vca.muted", "Coupé") : T("vca.open_state", "Ouvert"))); });
      if (l.length) { const [tot, mu] = vcaEffect(l);
        div("ac-out-sub ac-vca-total", box, esc(fmt(T("vca.total", "Total des VCA (ancêtres compris) : {v}"), { v: tot === null ? "−∞" : (tot > 0 ? "+" : "") + tot.toFixed(1) + " dB" })
          + (mu ? " · " + (o.mute_safe ? T("vca.mute_safe", "Mute Safe") : T("vca.muted", "Coupé")) : ""))); }
    };
    paint(); SYNC.push(paint);
  }
  function vcaChip(host, o) {
    const l = vcaIdsOf(o);
    if (!l.length) return;
    const ch = div("ac-vca-chip", host);
    const paint = () => { const [tot, muted] = vcaEffect(l); const cut = muted && !o.mute_safe;
      textIf(ch, l.map(vcaName).join(" · ") + (cut ? " · M" : ""));
      ch.classList.toggle("muted", cut);
      propIf(ch, "title", fmt(T("vca.member_of", "Membre des VCA : {v}"), { v: l.map(vcaFull).join(", ") }) + (tot === null ? " · −∞" : " · " + (tot > 0 ? "+" : "") + tot.toFixed(1) + " dB")
        + (o.mute_safe ? " · " + T("vca.mute_safe", "Mute Safe") : "")); };
    paint(); SYNC.push(paint);
  }
  // the VCA columns of the Console view, before the strips; their cells follow the layout's rows
  function vcaColumns(grid, rows, only) {   // `only`: one VCA id (arrangement page), else all of them
    vcaList().forEach((v, k) => {
      if (only && v.id !== only) return;
      const dis = !canOperate(v.id);
      const col = div("ac-st ac-st--vca" + (SPILL.id === v.id ? " sel" : "") + (dis ? " ac-st--dim" : ""), grid);
      CURDIS = dis;
      rows.forEach((r) => {
        const c = div("ac-cell" + (CELL_CLS[r.k] ? " " + CELL_CLS[r.k] : ""), col);
        if (r.k === "name") { div("ac-st-label ac-vca-name", c, esc(v.label || v.id)); div("ac-st-sub", c, "VCA"); }
        else if (r.k === "mute") bindFlag(div("", c), "vcas." + v.id + ".mute", { label: FIXED_LABEL("mute").toUpperCase(), tone: "danger", size: "small" }, null);
        else if (r.k === "pfl") vcaPfl(div("", c), v);
        else if (r.k === "fader") { const fh = div("ac-fm-fader ac-vca-fader", div("ac-fm", c));
          bindParam("fader", fh, { min: -Infinity, max: 10, scale: "db", unit: "dB", default: 0, label: "", ticks: [10, 0, -10, -30, -Infinity] }, "vcas." + v.id + ".level_db", SP_VCA); }
        else if (r.k === "num") {
          const b = document.createElement("button");
          b.type = "button"; b.className = "ac-st-num ac-vca-num" + (SPILL.id === v.id ? " sel" : "");
          b.textContent = "VCA " + (k + 1);
          b.setAttribute("aria-pressed", SPILL.id === v.id ? "true" : "false");
          b.setAttribute("aria-label", fmt(T("vca.spill", "Déployer le VCA {v} (seuls ses membres)"), { v: v.label || v.id }));
          b.addEventListener("click", () => { SPILL.id = SPILL.id === v.id ? null : v.id; render(); });
          c.appendChild(b);
        }
      });
      CURDIS = false;
    });
  }
  // Mark on a member's fader: where its level REALLY is with its VCA(s) (fader + VCA, capped, −∞ absorbing)
  function vcaMark(fi, path, o) {
    const body = fi && fi.el && fi.el.querySelector(".ctl-fader__body"); if (!body || !fi.scale) return;
    const m = document.createElement("span"); m.className = "ac-vca-mark"; m.setAttribute("aria-hidden", "true"); body.appendChild(m);
    const paint = () => {
      const g = fromWire(getAt(DOC, path), SP_FADER), [tot] = vcaEffect(vcaIdsOf(o));
      const eff = tot === null || g === -Infinity ? -Infinity : Math.min(10, g + tot);
      propIf(m, "hidden", tot === 0 || !vcaIdsOf(o).length);
      cssIf(m, "--ctl-tp", fi.scale.toPos(Math.max(fi.scale.min, eff)).toFixed(5));
      propIf(m, "title", fmt(T("vca.effective", "Niveau réel avec les VCA : {v}"), { v: eff === -Infinity ? "−∞" : eff.toFixed(1) + " dB" }));
    };
    paint(); SYNC.push(paint);
  }
  // PFL of a VCA = PFL of all its members in the chosen monitoring (on if they all are)
  function vcaPfl(host, v) {
    const lb = listenBus(); if (!lb) return;
    const mem = () => vcaMembers(v.id).filter((it) => it.t === "strip" || ["group", "master", "aux", "matrix"].indexOf(it.o.kind) >= 0);
    const allOn = () => { const m = mem(); return m.length > 0 && m.every((it) => !!getAt(DOC, soloPath(lb, it.o.id))); };
    // a plain button: the wanted state is decided at the touch (all on → all off, else all on)
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-vca-pfl"; b.textContent = "PFL"; b.disabled = PUBLIC || CURDIS;
    const paint = () => { const on = allOn(); b.classList.toggle("on", on); b.setAttribute("aria-pressed", on ? "true" : "false"); };
    b.addEventListener("click", () => { const want = !allOn();
      if (want) soloClearExcept(lb, new Set(mem().map((it) => it.o.id)));
      mem().forEach((it) => { if (!canOperate(it.o.id)) return; const pth = soloPath(lb, it.o.id); setAt(DOC, pth, want); sendSet(pth, want); });
      paint(); syncAll(); });
    host.appendChild(b); paint(); SYNC.push(paint);
  }
  function addVca(nd) {
    const taken = idsOf(nd);
    const label = seriesLabels("VCA {n}", 1, nd.vcas || [])[0];
    (nd.vcas = nd.vcas || []).push({ id: freshId("v", taken), label, short: "", level_db: 0, mute: false, vcas: [] });
  }
  function removeVca(vid) {
    editStructure((nd) => {
      const v = (nd.vcas || []).find((x) => x.id === vid); if (!v) return false;
      (nd.strips || []).concat(nd.buses || []).forEach((o) => { if (vcaIdsOf(o).indexOf(vid) >= 0) vcaSetOn(o, vid, false); });   // members back, visibly
      (nd.vcas || []).forEach((x) => { const l = vcaIdsOf(x); if (l.indexOf(vid) < 0) return;                                  // children climb to its parents
        delete x.vca; x.vcas = l.filter((q) => q !== vid).concat(vcaIdsOf(v).filter((q) => l.indexOf(q) < 0 && q !== x.id)); });
      nd.vcas = nd.vcas.filter((x) => x.id !== vid);
      if (SPILL.id === vid) SPILL.id = null;
    });
  }
  // Configuration → buses page: the VCA cards
  function renderVcaCards(box) {
    const nav = div("ac-cfg-nav", box);
    div("ac-cfg-navlab k-vca-t", nav, esc("VCA · " + vcaList().length));
    const cards = div("ac-cards ac-cards--bus", box);
    vcaList().forEach((v) => {
      const c = div("ac-card ac-card--bus ac-card--vca", cards);
      const h = div("ac-card-head", c);
      div("ac-cfg-kind", h, "VCA"); div("ac-zid", h, esc(v.id));
      const main = div("ac-card-main", div("ac-card-body", c));
      cfgText(main, v.label, T("cfg.name", "Nom"), (val) => editStructure((nd) => { const x = nd.vcas.find((q) => q.id === v.id); x.label = val; }));
      const sr = div("ac-card-short", main);
      div("ac-sec", sr, esc(T("cfg.short", "Court")));
      cfgText(sr, v.short, T("cfg.short_aria", "Nom court"), (val) => editStructure((nd) => { const x = nd.vcas.find((q) => q.id === v.id); x.short = val; }),
        { empty: true, placeholder: shortOf(Object.assign({}, v, { short: "" })), max: 12, cls: "ac-cfg-short" });
      if (vcaList().length > 1) { div("ac-sec", main, esc(T("vca.parent", "Dans le VCA"))); vcaChecks(main, { t: "vca", o: v }); }
      div("ac-out-sub", main, esc(fmt(T("vca.n_members", "{n} membre(s)"), { n: vcaMembers(v.id).length })));
      const f = div("ac-card-foot", c);
      cfgBtn(f, "✕", () => removeVca(v.id), "danger", T("cfg.remove", "Supprimer"));
    });
    const plus = document.createElement("button");
    plus.type = "button"; plus.className = "ac-card ac-card--add"; plus.disabled = PUBLIC || !canBuild();
    plus.textContent = "+ VCA";
    plus.addEventListener("click", () => editStructure((nd) => { addVca(nd); }));
    cards.appendChild(plus);
  }

  // ═══ Automatic mic mixing (2026-10-16) ═══════════════════════════════════════════════════════
  // A group of mic strips whose gain is shared according to who speaks, constant total gain (engine.py,
  // _automix_* ; tools/audio_plan.c, dsp_automix). Group cards on the buses page of Configuration (live
  // settings, macros: on, range, attack, release, threshold) ; membership (structure) and weight (live) in
  // the strip card ; a discreet witness under the strip name = the current automatic attenuation (/state).
  const amList = () => DOC.automix_groups || [];
  // mirror of modules.json fields automix_group.* / automix_weight (the library is not served to the page)
  const SP_AM = [
    { k: "range_db", min: 3, max: 40, step: 0.5, unit: "dB", def: 15 },
    { k: "attack_ms", min: 1, max: 200, step: 1, unit: "ms", def: 10, gate: true },
    { k: "release_ms", min: 20, max: 3000, step: 10, unit: "ms", def: 300, gate: true },
    { k: "threshold_dbfs", min: -90, max: -20, step: 1, unit: "dBFS", def: -55, gate: true }];
  const SP_AMB = { k: "ambient_db", min: 0, max: 20, step: 0.5, unit: "dB", def: 6 };
  const SP_AMW = { k: "automix_weight", min: -12, max: 12, step: 0.5, unit: "dB", def: 0 };
  const amName = (gid) => { const g = amList().find((x) => x.id === gid); return g ? (g.label || g.id) : gid; };
  const amOpts = () => [{ value: "", label: T("vca.none", "— aucun") }].concat(amList().map((g) => ({ value: g.id, label: g.label || g.id })));
  function amChip(host, o) {
    if (!o.automix) return;
    const ch = div("ac-am-chip", host);
    const paint = () => {
      const g = amList().find((x) => x.id === o.automix);
      const m = ((STATE && STATE.meters && STATE.meters.strips) || {})[o.id];
      const db = m && typeof m.automix_db === "number" ? m.automix_db : null, off = !g || !g.on;
      const att = off || db === null ? null : Math.round(-db);
      textIf(ch, T("automix.short", "AUTO") + (att ? " \u2212" + att : ""));
      ch.classList.toggle("off", off);
      cssIf(ch, "--am-depth", att ? Math.min(1, att / Math.max(3, g.range_db || 15)).toFixed(2) : "0");
      propIf(ch, "title", fmt(T("automix.chip", "Mixage automatique {g} : {v}"), { g: amName(o.automix),
        v: off ? T("automix.off", "arrêté") : db === null ? "—" : db.toFixed(1) + " dB" }));
    };
    paint(); TEXTS.push(paint); SYNC.push(paint);
  }
  // AUTOMIX GAIN BAR (0.4.141, asked by the operator): next to the strip's VU meter, in its OWN colour (--k-amg, not a
  // meter colour), the gain the automatic mixing is giving that mic right now — full = 0 dB (its whole share), empty =
  // the attenuation floor (−range of the group). Override = full, automix mute = empty. Fed by the /state meters
  // (strips.<id>.automix_db, already published for every member): no extra request.
  function amGainOf(o, m) {
    const s = (DOC.strips || []).find((x) => x.id === o.id) || o, g = amList().find((x) => x.id === s.automix);
    const db = m && typeof m.automix_db === "number" ? m.automix_db : null, range = Math.max(3, (g && g.range_db) || 15);
    const role = s.automix_mode || "auto", off = !g || !g.on;
    const frac = off || role === "override" ? 1 : role === "mute" ? 0 : db === null ? 1 : Math.max(0, Math.min(1, 1 + db / range));
    return { frac, db, off, role, range };
  }
  function amGainBar(host, o) {
    if (!o.automix) return null;
    const bar = div("ac-amg", host), f = div("ac-amg-f", bar);
    bar.setAttribute("role", "meter"); bar.setAttribute("aria-valuemax", "0");
    const paint = (st) => {
      const v = amGainOf(o, (((st || STATE) && (st || STATE).meters && (st || STATE).meters.strips) || {})[o.id]);
      f.style.height = (v.frac * 100).toFixed(1) + "%";
      bar.classList.toggle("off", v.off); bar.classList.toggle("ov", v.role === "override" && !v.off); bar.classList.toggle("mu", v.role === "mute" && !v.off);
      bar.setAttribute("aria-valuemin", String(-v.range));
      const txt = v.off ? T("automix.off", "arrêté") : v.role === "override" ? T("automix.role_override", "Plein")
        : v.role === "mute" ? T("automix.role_mute", "Coupé") : v.db === null ? "—" : v.db.toFixed(1) + " dB";
      if (v.db !== null) bar.setAttribute("aria-valuenow", v.db.toFixed(1));
      bar.title = T("automix.gain_bar", "Gain du mixage automatique") + " · " + amName(o.automix) + " : " + txt;
      bar.setAttribute("aria-label", bar.title);
    };
    paint(); GRAPHS.push(paint);
    return bar;
  }
  // the attributed gain as a HORIZONTAL bar + its value (row / block « Automix », automix tool): same reading as the bar
  // next to the VU meter (amGainOf), fed by /state through GRAPHS and by the document sync (role changed elsewhere)
  function amGainLine(host, o) {
    const bar = div("ac-amh", host), f = div("ac-amh-f", bar), val = div("ac-am-btn-v", host);
    bar.setAttribute("aria-hidden", "true");
    const paint = (st) => {
      const S = st || STATE, v = amGainOf(o, ((S && S.meters && S.meters.strips) || {})[o.id]);
      cssIf(f, "width", (v.frac * 100).toFixed(1) + "%");
      bar.classList.toggle("off", v.off);
      textIf(val, v.off ? T("automix.off", "arrêté") : v.role === "override" ? "0.0 dB" : v.role === "mute" ? "\u2212\u221e"
        : v.db === null ? "—" : v.db.toFixed(1) + " dB");
    };
    paint(); GRAPHS.push(paint); SYNC.push(() => paint());
    return val;
  }
  // MODULE « AUTOMIX » (0.4.145, asked by the operator: « voir sur la tranche directement quel automix est choisi, et le
  // régler, notamment la pondération »): row `automix` of the Console view, block `am` of the Classic view. One button
  // carries the group and the role (a touch opens the automix tool: group — console.build, as the fiche —, weight, role),
  // the attributed gain as a bar under them; the WEIGHT as a knob (live /set, zones, journalled and in param_tree like
  // every setting). Strips only, and only when the console has automix groups. All in --k-amg.
  const AM_ROLE = () => ({ auto: T("automix.role_auto", "Auto"), override: T("automix.role_override", "Plein"), mute: T("automix.role_mute", "Coupé") });
  function amCell(c, it) {
    if (it.t !== "strip" || !amList().length) return null;
    const o = it.o, live = () => (DOC.strips || []).find((x) => x.id === o.id) || o;
    const box = div("ac-amcell", c), member = !!live().automix;
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-am-btn" + (member ? "" : " ac-am-btn--none"); b.dataset.id = o.id;
    b.disabled = PUBLIC;
    const t = div("ac-am-btn-t", b), g = div("ac-am-btn-g", t), r = div("ac-am-btn-r", t);
    const val = member ? amGainLine(b, o) : null;
    const paint = () => {
      const s = live(), role = s.automix_mode || "auto";
      textIf(g, s.automix ? amName(s.automix) : T("automix.short", "AUTO") + " —");
      propIf(r, "hidden", !s.automix || role === "auto");
      textIf(r, AM_ROLE()[role] || role);
      propIf(r, "className", "ac-am-btn-r" + (role === "mute" ? " ac-am-btn-r--mute" : ""));
      attrIf(b, "aria-label", fmt(T("automix.cell", "Mixage automatique de {n} : {g}"), { n: o.label || o.id,
        g: s.automix ? amName(s.automix) + " · " + T("automix.role", "Rôle") + " " + (AM_ROLE()[role] || role) + (val ? " · " + val.textContent : "")
          : T("automix.no_group", "aucun groupe") }) + " · " + T("tool.open", "ouvrir les réglages"));
      propIf(b, "title", b.getAttribute("aria-label"));
    };
    paint(); SYNC.push(paint);
    b.addEventListener("click", () => { if (!PUBLIC) toolOpen(b, it, "automix"); });
    box.appendChild(b);
    if (member) bindParam("knob", div("", box), knobOpts(SP_AMW, { label: T("automix.weight", "Poids") }), "strips." + o.id + ".automix_weight", SP_AMW);
    return box;
  }
  function addAutomix(nd) {
    const taken = idsOf(nd);
    const label = seriesLabels(T("automix.series", "Automix {n}"), 1, nd.automix_groups || [])[0];
    (nd.automix_groups = nd.automix_groups || []).push({ id: freshId("a", taken), label });
  }
  function removeAutomix(gid) {
    editStructure((nd) => {
      if (!(nd.automix_groups || []).some((x) => x.id === gid)) return false;
      (nd.strips || []).forEach((st) => { if (st.automix === gid) { st.automix = null; delete st.automix_weight; delete st.automix_mode; } });
      nd.automix_groups = nd.automix_groups.filter((x) => x.id !== gid);
    });
  }
  // Configuration → buses page: the automatic mixing cards (after the VCA cards)
  function renderAutomixCards(box) {
    const nav = div("ac-cfg-nav", box);
    div("ac-cfg-navlab k-am-t", nav, esc(T("automix.title", "Mixage automatique") + " · " + amList().length));
    const cards = div("ac-cards ac-cards--bus", box);
    amList().forEach((g) => {
      const c = div("ac-card ac-card--bus ac-card--am", cards);
      const h = div("ac-card-head", c);
      div("ac-cfg-kind", h, esc(T("automix.kind", "Automix"))); div("ac-zid", h, esc(g.id));
      const main = div("ac-card-main", div("ac-card-body", c));
      cfgText(main, g.label, T("cfg.name", "Nom"), (val) => editStructure((nd) => { nd.automix_groups.find((q) => q.id === g.id).label = val; }));
      const base = "automix_groups." + g.id;
      bindParam("toggle", div("", main), { label: T("automix.on", "En service"), size: "small", tone: "ok" }, base + ".on", { k: "on", type: "bool" });
      bindParam("buttons", div("", main), { label: T("automix.mode", "Loi"), options: [
        { value: "share", label: T("automix.mode_share", "Partage pur") }, { value: "gate", label: T("automix.mode_gate", "À seuil") }] },
        base + ".mode", { k: "mode", type: "enum" });
      const sw = div("ac-am-knobs", main);
      bindParam("toggle", div("", sw), { label: T("automix.hold", "Maintien du dernier micro"), size: "small", led: true }, base + ".hold", { k: "hold", type: "bool" });
      const amb = div("ac-am-amb", sw);
      bindParam("toggle", div("", amb), { label: T("automix.ambient", "Protection d'ambiance"), size: "small", led: true }, base + ".ambient", { k: "ambient", type: "bool" });
      bindParam("knob", div("", amb), knobOpts(SP_AMB, { label: T("automix.ambient_db", "Référence") }), base + ".ambient_db", SP_AMB);
      const kn = div("ac-am-knobs", main);
      SP_AM.forEach((sp) => { const k = div("", kn); bindParam("knob", k, knobOpts(sp, { label: T("automix." + sp.k, sp.k) }), base + "." + sp.k, sp);
        if (sp.gate) k.dataset.amGate = "1"; });
      const law = () => { const gg = amList().find((x) => x.id === g.id) || g, share = (gg.mode || "share") === "share";
        kn.querySelectorAll("[data-am-gate]").forEach((k) => { k.hidden = share; });
        amb.hidden = !share; };
      law(); SYNC.push(law);
      const mem = (DOC.strips || []).filter((st) => st.automix === g.id);
      div("ac-out-sub", main, esc(fmt(T("vca.n_members", "{n} membre(s)"), { n: mem.length })
        + (mem.length ? " · " + mem.map((st) => st.short || st.label || st.id).join(", ") : "")));
      div("ac-cfg-hint", main, esc(T("automix.hint2", "Partage pur : chaque micro reçoit sa part du gain total en proportion de sa part du niveau total, en continu, sans seuil ; gain total constant (le bruit de fond ne monte pas avec le nombre de micros ouverts). À seuil : la loi d'origine. Plage = atténuation maximale. Membres, poids et rôle : fiche de chaque tranche.")));
      const f = div("ac-card-foot", c);
      cfgBtn(f, "✕", () => removeAutomix(g.id), "danger", T("cfg.remove", "Supprimer"));
    });
    const plus = document.createElement("button");
    plus.type = "button"; plus.className = "ac-card ac-card--add"; plus.disabled = PUBLIC || !canBuild();
    plus.textContent = "+ " + T("automix.kind", "Automix");
    plus.addEventListener("click", () => editStructure((nd) => { addAutomix(nd); }));
    cards.appendChild(plus);
  }

  // ═══ Synoptic (0.4.34, mockup J) ═════════════════════════════════════════════════════════════
  // Strips | groups · aux · mix-minus | masters · matrices, cables coloured by the KIND of their
  // destination. Selecting a node keeps only ITS cables (where a strip goes / what reaches a bus, groups
  // included); « Seulement ce qui y va » also hides the nodes those cables do not touch. A cable is drawn
  // with the finger (drag from a node's port to a destination) or by touch-touch (port, then
  // destination): strip → group/master = assignment, strip → aux = send at −∞, group → master = route,
  // bus → matrix = source. Creating needs the right to configure; switching an existing one off is live.
  const SYN = { sel: null, only: false, arm: null, q: "", f: new Set(), hide: new Set(), zoom: 1 };
  try { const z = parseFloat(localStorage.getItem("ac.syn.zoom")); if (z >= 0.3 && z <= 2) SYN.zoom = z; } catch (e) { /* private window */ }
  const SYN_KINDS = [["group", "syn.k_group", "Groupes"], ["aux", "syn.k_aux", "Aux"], ["mixminus", "syn.k_nm", "N-1"], ["master", "syn.k_master", "Masters"], ["matrix", "syn.k_matrix", "Matrices"]];
  const synNorm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  // Filtres du synoptique (2026-10-17 : 120 voies et 30 bus deviennent illisibles sans eux). `keep` : ce qui reste
  // affiché ; `hits` : ce qui répond à la recherche — on garde aussi ce qui y est RELIÉ, sinon les câbles n'auraient
  // plus de sens.
  function synFilter(E) {
    const all = (DOC.strips || []).map((o) => ({ o, strip: true })).concat((DOC.buses || []).map((o) => ({ o, strip: false })));
    const nb = {};
    E.forEach((e) => { (nb[e.from] = nb[e.from] || new Set()).add(e.to); (nb[e.to] = nb[e.to] || new Set()).add(e.from); });
    const M = (STATE && STATE.meters) || {};
    const muted = (o) => { const m = elOf(o, "mute"); return !!(m && (m.params || {}).on); };
    const pass = (x) => {
      const o = x.o;
      if (!x.strip && SYN.hide.has(o.kind)) return false;
      if (SYN.f.has("orphan") && (!x.strip || (nb[o.id] && nb[o.id].size))) return false;
      if (SYN.f.has("muted") && !muted(o)) return false;
      if (SYN.f.has("signal")) { const g = (M[x.strip ? "strips" : "buses"] || {})[o.id]; if (!g || !(g.peak_db > -60)) return false; }
      return true;
    };
    let keep = new Set(all.filter(pass).map((x) => x.o.id)), hits = null;
    const q = synNorm(SYN.q).trim();
    if (q) {
      hits = new Set(all.filter((x) => keep.has(x.o.id) && synNorm([x.o.label, x.o.id, x.o.short, x.o.input && x.o.input.flow,
        x.strip ? "" : busKindLabel(x.o.kind)].filter(Boolean).join(" ")).indexOf(q) >= 0).map((x) => x.o.id));
      const k2 = new Set(hits);
      hits.forEach((id) => (nb[id] || new Set()).forEach((n) => { if (keep.has(n)) k2.add(n); }));
      keep = k2;
    }
    return { keep, hits, n: all.length };
  }
  function synSetZoom(z, live) {
    SYN.zoom = Math.max(0.3, Math.min(2, Math.round(z * 100) / 100));
    if (!live) try { localStorage.setItem("ac.syn.zoom", String(SYN.zoom)); } catch (e) { /* private window */ }
    if (SYN.apply) SYN.apply();
  }
  const SYN_ROW = 60, SYN_PAD = 40;
  let SYN_W = 200, SYN_X = [0, 300, 600];
  // columns sized to the room actually there (iPad: the side panel takes ~19rem)
  function synFit(side) {
    const avail = Math.max(380, (ELV && ELV.clientWidth || 1100) - (side ? 330 : 0) - 70);   // scroll box padding + border + scrollbar
    const gap = Math.max(44, Math.round(avail * 0.12));
    SYN_W = Math.max(104, Math.min(220, Math.floor((avail - 2 * gap - 20) / 3)));
    SYN_X = [0, SYN_W + gap, 2 * (SYN_W + gap)];
  }
  function synEdges() {
    const E = [], bk = {}; (DOC.buses || []).forEach((b) => { bk[b.id] = b; });
    (DOC.strips || []).forEach((st) => {
      (st.sends || []).forEach((x) => {
        const b = bk[x.bus]; if (!b) return;
        if (x.on === false && ASSIGN_KINDS.indexOf(b.kind) >= 0) return;          // an assignment switched off: no cable
        if (x.mirror) return;                                                       // mirrors: drawn as « follows »
        E.push({ from: st.id, to: b.id, kind: b.kind, send: x, strip: st });
      });
      if (st.mixminus_out && bk[st.mixminus_out.bus]) E.push({ from: st.mixminus_out.bus, to: st.id, kind: "mixminus", ret: true });
    });
    (DOC.buses || []).forEach((b) => {
      if (b.kind === "group") (b.route_to || []).forEach((m) => { if (bk[m]) E.push({ from: b.id, to: m, kind: "master", route: true }); });
      if (b.kind === "matrix") (b.sources || []).forEach((q) => { if (bk[q.bus] && q.on !== false) E.push({ from: q.bus, to: b.id, kind: "matrix", source: q }); });
      if (b.kind === "mixminus" && b.follow && bk[b.follow]) E.push({ from: b.follow, to: b.id, kind: "mixminus", follow: true });
    });
    return E;
  }
  // edges relevant to the selection: a strip -> its cables; a bus -> what reaches it (through groups too) and what it feeds
  function synKeep(E) {
    const sel = SYN.sel; if (!sel) return E;
    const into = (id) => E.filter((e) => e.to === id);
    const keep = new Set();
    E.forEach((e, i) => { if (e.from === sel || e.to === sel) keep.add(i); });
    into(sel).forEach((e) => { if ((DOC.buses || []).some((b) => b.id === e.from && b.kind === "group")) into(e.from).forEach((g) => keep.add(E.indexOf(g))); });
    return E.filter((e, i) => keep.has(i));
  }
  function synCol(b) { return b.kind === "master" || b.kind === "matrix" ? 2 : 1; }
  // ═══ Synoptic: FREE layout, zones, display choices (operator's decisions of 2026-10-18) ═══════════════════════
  // « Automatique » (columns, computed, as before) or « Libre » (each element placed by hand on a magnetic fine grid,
  // titled zones, multiple selection, lasso). Stored by the ORCHESTRATOR (app/console_synoptic.py), NEVER in the
  // audio document — moving a box is not a structure change: ONE common layout (written with console.build) and ONE
  // personal layout per operator, each operator choosing which one they look at (as for the arrangements). The
  // display choices (« Afficher ») are kept in the layout too, and apply to both modes. An operator without the right
  // who edits the common layout gets a personal copy first (never a refusal after the gesture).
  const SYN_GRID = 10, SYN_FREE_W = 200, SYN_FREE_GAP = 120, SYN_GAP = 16, SYN_LINE = 15, SYN_BASE_H = 44, SYN_HOLD_MS = 400;
  const SYN_COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "violet", "pink", "gray"];
  const SYNL = { loaded: false, busy: false, shared: null, mine: null, use: "shared", mode: "auto", canShare: false,
    pick: new Set(), snap: true, lasso: false, confirm: false, gesture: false, pendingRender: false, saving: {}, again: {}, saveT: {} };
  try { SYNL.snap = localStorage.getItem("ac.syn.snap") !== "0"; } catch (e) { /* private window */ }
  const synEmpty = () => ({ rev: 0, pos: {}, zones: [], show: null });
  const synSnap = (v, on) => (on ? Math.round(v / SYN_GRID) * SYN_GRID : Math.round(v));
  const synHit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const synColOf = (o, isStrip) => (isStrip ? 0 : (o.kind === "master" || o.kind === "matrix") ? 2 : 1);
  const synNodeH = (extra) => SYN_BASE_H + SYN_LINE * Math.max(0, extra || 0);
  // Placement of what has no position yet, in console order: in ITS column, under the lowest element already placed in
  // that column (same x), pushed down past anything it would overlap. From nothing at all this IS the automatic layout.
  // items [{id, col, h}] ; pos {id: {x, y}} (kept as is) ; o {w, colX: [3], pad, gap} → a new {id: {x, y}}.
  function synPlace(items, pos, o) {
    const out = {}, placed = [];
    Object.keys(pos || {}).forEach((k) => { out[k] = { x: pos[k].x, y: pos[k].y }; });
    items.forEach((it) => { if (out[it.id]) placed.push({ col: it.col, r: { x: out[it.id].x, y: out[it.id].y, w: o.w, h: it.h } }); });
    items.forEach((it) => {
      if (out[it.id]) return;
      const low = placed.filter((p) => p.col === it.col).reduce((a, p) => (!a || p.r.y + p.r.h > a.r.y + a.r.h ? p : a), null);
      const r = low ? { x: low.r.x, y: low.r.y + low.r.h + o.gap, w: o.w, h: it.h } : { x: o.colX[it.col], y: o.pad, w: o.w, h: it.h };
      for (let n = 0; n < 10000; n++) {
        const hits = placed.filter((p) => synHit(r, p.r));
        if (!hits.length) break;
        r.y = Math.max.apply(null, hits.map((p) => p.r.y + p.r.h)) + o.gap;
      }
      out[it.id] = { x: r.x, y: r.y };
      placed.push({ col: it.col, r });
    });
    return out;
  }
  // Lasso: corners a, b (canvas) → ids of the rectangles it touches
  function synLasso(a, b, rects) {
    const L = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
    return Object.keys(rects).filter((id) => synHit(L, rects[id]));
  }
  // What a zone holds: the elements whose CENTRE is inside it, and the zones entirely inside it
  function synZoneMembers(z, rects, zones) {
    const inside = (x, y) => x >= z.x && x <= z.x + z.w && y >= z.y && y <= z.y + z.h;
    return { nodes: Object.keys(rects).filter((id) => { const r = rects[id]; return inside(r.x + r.w / 2, r.y + r.h / 2); }),
      zones: (zones || []).filter((q) => q.id !== z.id && q.x >= z.x && q.y >= z.y && q.x + q.w <= z.x + z.w && q.y + q.h <= z.y + z.h).map((q) => q.id) };
  }
  // A zone moves with what it holds (members taken once, at the start of the gesture) → {pos, zones, mem}, new objects
  function synMoveZone(z, dx, dy, pos, rects, zones, mem) {
    mem = mem || synZoneMembers(z, rects, zones);
    const np = Object.assign({}, pos);
    mem.nodes.forEach((id) => { if (np[id]) np[id] = { x: np[id].x + dx, y: np[id].y + dy }; });
    const nz = zones.map((q) => (q.id === z.id || mem.zones.indexOf(q.id) >= 0 ? Object.assign({}, q, { x: q.x + dx, y: q.y + dy }) : q));
    return { pos: np, zones: nz, mem };
  }
  // Delta of a gesture: the ANCHOR (what the pointer holds) lands on the grid when the magnet is on; the others follow
  // at the same distance; nothing goes left of / above the origin of the canvas.
  function synDelta(anchor, dx, dy, snap, boxes) {
    let ddx = synSnap(anchor.x + dx, snap) - anchor.x, ddy = synSnap(anchor.y + dy, snap) - anchor.y;
    (boxes || []).forEach((b) => { ddx = Math.max(ddx, -b.x); ddy = Math.max(ddy, -b.y); });
    return [ddx, ddy];
  }
  // ── what an element shows (« Afficher ») ──
  const synCur = () => (SYNL.use === "mine" ? SYNL.mine : SYNL.shared);
  const synShow = () => { const l = synCur(); return new Set(l && Array.isArray(l.show) && l.show.length ? l.show : ["long"]); };
  const synFree = () => !PUBLIC && SYNL.mode === "free";
  const synSum = (g) => (g && typeof g === "object" ? Math.max.apply(null, [0].concat(Object.values(g).filter((n) => typeof n === "number"))) : 0);
  // own latency (its chain), cumulated up to it (what reaches it + its chain), and the total of its output — samples
  function synLatOf(L, o, isStrip) {
    if (!L || L.error || !o) return null;
    const own = ((L.elements || {})[o.id] || []).reduce((a, e) => a + (e.samples || 0), 0);
    const cum = synSum(((isStrip ? L.strip_in : L.bus_in) || {})[o.id]) + own;
    const ot = (L.outputs || {})[o.id];
    return { own, cum, out: ot ? synSum(ot.latency) : null };
  }
  // latency at the TAP of a cable: a send leaves at its `after` point (input arrival + the chain up to it, included)
  function synTapLat(L, e) {
    if (!L || L.error) return null;
    if (e.send && e.strip) {
      const els = {}; ((L.elements || {})[e.strip.id] || []).forEach((x) => { els[x.id] = x.samples || 0; });
      let n = synSum((L.strip_in || {})[e.strip.id]);
      if (e.send.after !== "input") for (const el of e.strip.chain || []) { n += els[el.id] || 0; if (el.id === e.send.after) break; }
      return n;
    }
    const st = (DOC.strips || []).find((x) => x.id === e.from), b = st ? null : (DOC.buses || []).find((x) => x.id === e.from);
    const v = synLatOf(L, st || b, !!st);
    return v ? v.cum : null;
  }
  const synMs = (n, fs) => (n == null ? "—" : (n * 1000 / (fs || 48000)).toFixed(1) + " ms");
  // The flow carrying an element's name on the Labels page: a strip's active input, an EXPOSED bus's output
  function synFlowOf(o, isStrip) {
    if (!isStrip) return o.expose && STATE && STATE.hostname ? STATE.hostname + "_" + o.id : null;
    const inp = o.input_active === "b" ? o.input_b : o.input;
    if (!inp || inp.kind === "generator" || inp.kind === "bus") return null;
    if (inp.flow) return inp.flow;
    const p = inp.src ? (DOC.inputs || []).find((i) => i.id === inp.src) : null;
    return p ? p.flow || null : null;
  }
  // Where a strip's signal comes from: the input port (or flow) and its producer, the title it plays if it says one
  function synSourceOf(o) {
    const inp = o && (o.input_active === "b" ? o.input_b : o.input);
    if (!inp) return { where: T("syn.src_none", "aucune source") };
    if (inp.kind === "generator") return { where: T("syn.src_gen", "Générateur") };
    if (inp.kind === "bus") { const b = (DOC.buses || []).find((x) => x.id === inp.bus); return { where: "← " + (b ? b.label || b.id : inp.bus) }; }
    const pid = srcPortOf(o), port = pid ? (DOC.inputs || []).find((i) => i.id === pid) : null;
    const flow = (port && port.flow) || inp.flow || "";
    const pr = ((PATCH.flows || {})[flow] || {}).producer || "";
    const e = pid && SRC.data ? SRC.data[pid] : null;
    return { where: [port ? port.label || port.id : flow || "—", pr].filter(Boolean).join(" · "), flow, title: (e && e.title) || "" };
  }
  // The label levels the site offers (Labels page, beyond hostname and MXL)
  const synLevels = () => (LBL.names || []).map((n, i) => ({ n: i, name: n || fmt(T("cfg.ll_n", "Niveau {n}"), { n: i }) })).filter((x) => x.n >= 2);
  const SYNI = { by: null, byAt: 0, byBusy: false };
  function synLabelOf(o, isStrip, n) {
    const f = synFlowOf(o, isStrip), row = f && SYNI.by ? SYNI.by[f] : null;
    return row && Array.isArray(row.labels) ? row.labels[n] || "" : "";
  }
  // Lines of an element, under its kind tag: [{c, t, k?}] — the FIRST is its name. Each further line adds SYN_LINE px:
  // both layouts account for it (everything ticked stays readable, the elements grow).
  function synLines(o, isStrip, show, cx) {
    const out = [], long = o.label || o.id, short = shortOf(o);
    const wantLong = show.has("long") || !show.has("short");
    out.push({ c: "name", t: wantLong ? (cx.narrow && !show.has("short") ? short || long : long) : short });
    if (wantLong && show.has("short")) out.push({ c: "short", t: short });
    cx.levels.forEach((lv) => { if (show.has("lvl:" + lv.n)) out.push({ c: "lvl", k: lv.name, t: cx.label(o, isStrip, lv.n) || "—" }); });
    if (show.has("source") && isStrip) { const s = cx.source(o) || {}; out.push({ c: "src", t: s.where || "—" }); out.push({ c: "src2", t: s.title || s.flow || "", id: o.id }); }
    if (show.has("lat_own") || show.has("lat_cum")) {
      const v = cx.lat(o, isStrip), p = [];
      if (show.has("lat_own")) p.push("+" + synMs(v ? v.own : null, cx.fs));
      if (show.has("lat_cum")) { p.push("Σ " + synMs(v ? v.cum : null, cx.fs)); if (v && v.out != null) p.push("⇥ " + synMs(v.out, cx.fs)); }
      out.push({ c: "lat", t: p.join(" · ") });
    }
    return out;
  }
  // ── storage (app/routes/console_zones_api.py: /synoptic, /synoptic/choice, /synoptic/copy) ──
  const synIn = (l) => (l && typeof l === "object" ? {
    rev: l.rev || 0, zones: Array.isArray(l.zones) ? l.zones.map((z) => Object.assign({}, z)) : [], show: Array.isArray(l.show) ? l.show.slice() : null,
    pos: Object.fromEntries(Object.entries(l.pos || {}).filter(([, v]) => Array.isArray(v) && v.length === 2).map(([k, v]) => [k, { x: v[0], y: v[1] }])) } : null);
  const synKnown = (id) => (DOC.strips || []).some((x) => x.id === id) || (DOC.buses || []).some((x) => x.id === id);
  const synOut = (l) => ({ rev: l.rev || 0, zones: l.zones || [], show: l.show,
    pos: Object.fromEntries(Object.entries(l.pos || {}).filter(([k]) => synKnown(k)).map(([k, v]) => [k, [Math.round(v.x), Math.round(v.y)]])) });
  async function synLoad() {
    const u = orch("/synoptic");
    if (!u) { SYNL.loaded = true; return; }
    if (SYNL.busy) return;
    SYNL.busy = true;
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (r.ok) { const j = await r.json(); SYNL.shared = synIn(j.shared); SYNL.mine = synIn(j.mine); SYNL.use = j.use === "mine" ? "mine" : "shared";
        SYNL.mode = j.mode === "free" ? "free" : "auto"; SYNL.canShare = !!j.can_share; }
    } catch (e) { /* the automatic layout stays */ }
    SYNL.busy = false; SYNL.loaded = true;
    if (alive && VIEW === "synoptic") render();
  }
  function synSave(which, now) { clearTimeout(SYNL.saveT[which]); SYNL.saveT[which] = setTimeout(() => synPut(which), now ? 0 : 400); }
  async function synPut(which) {
    const u = orch("/synoptic");
    if (!u) return;
    if (SYNL.saving[which]) { SYNL.again[which] = true; return; }
    SYNL.saving[which] = true;
    const lay = SYNL[which];
    try {
      const r = await fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ which, layout: lay ? synOut(lay) : null }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { if (SYNL[which] && j.layout) SYNL[which].rev = j.layout.rev; }
      else if (r.status === 409) {
        toastErr(T("syn.err.synoptic_conflict", "La disposition a été modifiée ailleurs : elle est rechargée."));
        SYNL.saving[which] = false; SYNL.again[which] = false; await synLoad(); return;
      } else toastErr(T("syn.err." + (j.error_code || "save"), T("syn.err.save", "Disposition non enregistrée")));
    } catch (e) { toastErr(T("syn.err.save", "Disposition non enregistrée")); }
    SYNL.saving[which] = false;
    if (SYNL.again[which]) { SYNL.again[which] = false; synPut(which); }
  }
  // Every change goes through here: the layout looked at, or — an operator without console.build editing the COMMON
  // one — a personal copy of it, which they then look at.
  // Editable: my own; the common one with console.build; the common one without it ONLY while I have no layout of my
  // own (it becomes mine) — an existing personal layout is never overwritten by a copy.
  const synCanEdit = () => !PUBLIC && (SYNL.use === "mine" || SYNL.canShare || !SYNL.mine);
  function synEdit(fn) {
    if (!synCanEdit()) { toastErr(T("syn.read_only", "Disposition commune en lecture seule : passez sur « Ma disposition » pour la modifier.")); return false; }
    let which = SYNL.use;
    if (which === "shared" && !SYNL.canShare) {
      SYNL.mine = Object.assign(synIn(SYNL.shared ? synOut(SYNL.shared) : synEmpty()), { rev: SYNL.mine ? SYNL.mine.rev : 0 });
      which = "mine"; synChoice({ use: "mine" }, true);
      toastOk(T("syn.forked", "Votre disposition personnelle a été créée à partir de la commune."));
    }
    const lay = SYNL[which] || (SYNL[which] = synEmpty());
    fn(lay);
    synSave(which);
    return true;
  }
  function synChoice(v, quiet) {
    Object.assign(SYNL, v);
    if (v.mode) SYNL.pick.clear();
    const u = orch("/synoptic/choice");
    if (u) fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) })
      .then((r) => { if (!r.ok) toastErr(T("syn.err.choice", "Choix non retenu par le serveur")); }).catch(() => toastErr(T("syn.err.choice", "Choix non retenu par le serveur")));
    if (!quiet) render();
  }
  async function synCopy(from) {
    const u = orch("/synoptic/copy");
    if (!u) return;
    try {
      const r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { toastErr(T("syn.err." + (j.error_code || "copy"), T("syn.err.copy", "Copie refusée"))); return; }
      toastOk(from === "mine" ? T("syn.published", "Votre disposition est désormais la disposition commune.") : T("syn.copied", "La disposition commune a été copiée dans la vôtre."));
    } catch (e) { toastErr(T("syn.err.copy", "Copie refusée")); return; }
    await synLoad();
  }
  // data the display choices need: latencies (GET /latency), label levels (Labels page), the flows' producers
  function synNeed(show) {
    const has = (p) => [...show].some((k) => k.indexOf(p) === 0);
    const redraw = () => { if (alive && VIEW === "synoptic" && SYN.draw && !SYNL.gesture) SYN.draw(); };
    if (has("lat_") && (!LATV.data || Date.now() - LATV.at > 10000) && !LATV.busy) {
      LATV.busy = true;
      getJSON("/latency").then((r) => { LATV.data = r; }).catch(() => { LATV.data = LATV.data || { error: true }; })
        .finally(() => { LATV.busy = false; LATV.at = Date.now(); redraw(); });
    }
    if (has("lvl:")) loadLabelNames();
    if (has("lvl:") && !SYNI.byBusy && (!SYNI.by || Date.now() - SYNI.byAt > 30000) && !BASE) {
      SYNI.byBusy = true;
      fetch("/api/labels/by_shm", { cache: "no-store" }).then((r) => (r.ok ? r.json() : {})).then((j) => { SYNI.by = j || {}; })
        .catch(() => { SYNI.by = SYNI.by || {}; }).finally(() => { SYNI.byBusy = false; SYNI.byAt = Date.now(); redraw(); });
    }
    if (show.has("source") && (!PATCH.flows || Date.now() - PATCH.flowsAt > 30000)) fetchFlowInfo();
  }
  // the title a source is playing changes every second: repainted in place (no redraw)
  function synSrcPaint() {
    if (VIEW !== "synoptic" || !ELV) return;
    ELV.querySelectorAll(".ac-syn-l--src2[data-id]").forEach((x) => { const o = (DOC.strips || []).find((s) => s.id === x.dataset.id); if (!o) return;
      const s = synSourceOf(o); x.textContent = s.title || s.flow || ""; });
  }
  function synPopAt(anchor, w0) {
    const r = anchor.getBoundingClientRect(), w = Math.min(w0, window.innerWidth - 32);
    POP.style.width = w + "px";
    POP.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.left)) + "px";
    POP.style.top = Math.min(window.innerHeight - 40, r.bottom + 6) + "px";
    document.addEventListener("pointerdown", popAway, true);
    POP.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closePop(); });
  }
  // « Afficher » menu: check boxes, kept with the layout looked at (common or personal)
  function synShowPop(anchor) {
    closePop();
    loadLabelNames();
    POP = div("ac-pop ctl-dense ac-syn-showpop", document.body);
    div("ac-pop-t", POP, esc(T("syn.show", "Afficher")));
    const cur = synShow();
    const opts = [["long", T("syn.show_long", "Nom long")], ["short", T("syn.show_short", "Nom court")]]
      .concat(synLevels().map((lv) => ["lvl:" + lv.n, fmt(T("syn.show_level", "Libellé · {n}"), { n: lv.name })]))
      .concat([["source", T("syn.show_source", "Source des tranches (prise, producteur, titre)")], ["lat_own", T("syn.show_lat_own", "Latence propre (traitements)")],
        ["lat_cum", T("syn.show_lat_cum", "Latence cumulée jusqu'à l'élément, total des sorties")], ["lat_wire", T("syn.show_lat_wire", "Latence au prélèvement des câbles")]]);
    if (!LBL.names && !BASE) div("ac-zones-note", POP, esc(T("syn.show_levels_wait", "Niveaux de libellés : chargement…")));
    const g = div("ac-syn-showlist", POP);
    const boxes = [];
    opts.forEach(([k, lab]) => {
      const b = document.createElement("button");
      b.type = "button"; b.setAttribute("role", "checkbox"); b.dataset.k = k; b.textContent = lab;
      b.addEventListener("click", () => {
        if (cur.has(k)) cur.delete(k); else cur.add(k);
        if (!cur.has("long") && !cur.has("short")) cur.add(k === "long" ? "short" : "long");      // always a name
        boxes.forEach(synShowPaint(cur));
        synEdit((l) => { l.show = [...cur]; });
        if (SYN.draw) SYN.draw();
      });
      boxes.push(b); g.appendChild(b);
    });
    boxes.forEach(synShowPaint(cur));
    div("ac-zones-note", POP, esc(SYNL.use === "shared" ? (SYNL.canShare ? T("syn.show_note_shared", "Gardé avec la disposition commune.") : T("syn.show_note_fork", "Gardé avec votre disposition personnelle (créée au premier changement)."))
      : T("syn.show_note_mine", "Gardé avec votre disposition personnelle.")));
    synPopAt(anchor, 380);
  }
  const synShowPaint = (cur) => (b) => { const on = cur.has(b.dataset.k); b.className = "ac-asg-btn ac-syn-showck" + (on ? " on" : ""); b.setAttribute("aria-checked", on ? "true" : "false"); };
  function synColorPop(anchor, z) {
    closePop();
    POP = div("ac-pop ctl-dense ac-syn-colpop", document.body);
    div("ac-pop-t", POP, esc(T("syn.zone_color", "Couleur de la zone")));
    const g = div("ac-syn-swatches", POP);
    [null].concat(SYN_COLORS).forEach((c) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ac-syn-sw";
      if (c) b.dataset.color = c;
      b.setAttribute("aria-label", c ? T("tm.color." + c, c) : T("tm.color.none", "aucune")); b.title = b.getAttribute("aria-label");
      b.setAttribute("aria-pressed", (z.color || null) === c ? "true" : "false");
      b.addEventListener("click", () => { synEdit((l) => { const q = (l.zones || []).find((x) => x.id === z.id); if (q) q.color = c; }); closePop(); render(); });
      g.appendChild(b);
    });
    synPopAt(anchor, 300);
  }
  // Bar of the layout: mode, which layout, display choices; in free mode magnet, lasso, zone, sharing, reset
  function synLayoutBar(host) {
    if (PUBLIC) return;
    if (!SYNL.loaded && !SYNL.busy) synLoad();
    const lb = div("ac-syn-lbar", host);
    const seg = div("ac-syn-seg", lb); seg.setAttribute("role", "radiogroup"); seg.setAttribute("aria-label", T("syn.mode", "Disposition"));
    [["auto", T("syn.mode_auto", "Automatique")], ["free", T("syn.mode_free", "Libre")]].forEach(([k, lab]) => {
      const b = document.createElement("button"); b.type = "button"; b.className = "ac-syn-chip"; b.setAttribute("role", "radio"); b.dataset.mode = k;
      b.textContent = lab; b.setAttribute("aria-checked", SYNL.mode === k ? "true" : "false"); b.setAttribute("aria-pressed", SYNL.mode === k ? "true" : "false");
      b.addEventListener("click", () => { if (SYNL.mode !== k) synChoice({ mode: k }); });
      seg.appendChild(b);
    });
    const sel = document.createElement("select");
    sel.className = "ac-zinput ac-syn-use"; sel.setAttribute("aria-label", T("syn.use", "Disposition affichée"));
    [["shared", T("syn.use_shared", "Disposition commune")], ["mine", SYNL.mine ? T("syn.use_mine", "Ma disposition") : T("syn.use_mine_new", "Ma disposition (copie de la commune)")]].forEach(([v, lab]) => {
      const op = document.createElement("option"); op.value = v; op.textContent = lab; if (SYNL.use === v) op.selected = true; sel.appendChild(op); });
    sel.addEventListener("change", () => { if (sel.value === "mine" && !SYNL.mine) synCopy("shared"); else synChoice({ use: sel.value }); });
    lb.appendChild(sel);
    const btn = (cls, txt, aria, fn, pressed) => { const b = document.createElement("button"); b.type = "button"; b.className = cls; b.textContent = txt;
      if (aria) { b.setAttribute("aria-label", aria); b.title = aria; } if (pressed != null) b.setAttribute("aria-pressed", pressed ? "true" : "false");
      b.addEventListener("click", (ev) => fn(b, ev)); lb.appendChild(b); return b; };
    btn("ac-syn-chip ac-syn-showbtn", T("syn.show", "Afficher") + " ▾", null, (b) => synShowPop(b));
    if (!synFree()) return;
    div("ac-syn-sep", lb);
    if (!synCanEdit()) { div("ac-syn-ro", lb, esc(T("syn.read_only", "Disposition commune en lecture seule : passez sur « Ma disposition » pour la modifier."))); return; }
    btn("ac-syn-chip", T("syn.snap", "Magnétisme"), T("syn.snap_hint", "Magnétisme sur la grille (Alt pendant le geste : désactivé)"), (b) => {
      SYNL.snap = !SYNL.snap; b.setAttribute("aria-pressed", SYNL.snap ? "true" : "false");
      try { localStorage.setItem("ac.syn.snap", SYNL.snap ? "1" : "0"); } catch (e) { /* private window */ } }, SYNL.snap);
    btn("ac-syn-chip", T("syn.lasso", "Lasso"), T("syn.lasso_hint", "Glisser sur le fond sélectionne (sinon : Maj + glisser, ou appui long au doigt)"), (b) => {
      SYNL.lasso = !SYNL.lasso; b.setAttribute("aria-pressed", SYNL.lasso ? "true" : "false"); }, SYNL.lasso);
    btn("ac-syn-chip", "+ " + T("syn.zone", "Zone"), T("syn.zone_add", "Ajouter une zone titrée"), () => synAddZone());
    if (SYNL.pick.size) btn("ac-syn-chip", fmt(T("syn.picked", "{n} sélectionné(s) · désélectionner"), { n: SYNL.pick.size }), null, () => { SYNL.pick.clear(); render(); });
    div("ac-top-sp", lb);
    if (SYNL.use === "mine" && SYNL.mine && SYNL.canShare) btn("ac-syn-chip", T("syn.publish", "En faire la disposition commune"), null, () => synCopy("mine"));
    if (SYNL.use === "shared" && SYNL.shared) btn("ac-syn-chip", T("syn.copy_mine", "Copier dans ma disposition"), null, () => synCopy("shared"));
    btn("ac-syn-chip", T("syn.reset", "Revenir à la disposition automatique"), null, () => { SYNL.confirm = true; render(); });
    if (SYNL.confirm) {
      const c = div("ac-syn-confirm", host); c.setAttribute("role", "alertdialog");
      div("ac-syn-confirm-t", c, esc(SYNL.use === "shared" && SYNL.canShare ? T("syn.reset_q_shared", "Toutes les positions et les zones de la disposition COMMUNE seront effacées, pour tous les opérateurs qui l'utilisent. Les éléments reprennent leur colonne.")
        : T("syn.reset_q", "Toutes les positions et les zones de votre disposition seront effacées. Les éléments reprennent leur colonne.")));
      const go = document.createElement("button"); go.type = "button"; go.className = "ac-syn-chip ac-syn-danger"; go.textContent = T("syn.reset_go", "Revenir à l'automatique");
      go.addEventListener("click", () => { SYNL.confirm = false; SYNL.pick.clear(); synEdit((l) => { l.pos = {}; l.zones = []; }); render(); });
      const no = document.createElement("button"); no.type = "button"; no.className = "ac-syn-chip"; no.textContent = T("cancel", "Annuler");
      no.addEventListener("click", () => { SYNL.confirm = false; render(); });
      c.appendChild(go); c.appendChild(no);
    }
  }
  function synAddZone() {
    const v = SYN.view ? SYN.view() : { x: 20, y: 40 };
    const id = "z" + Math.random().toString(36).slice(2, 9);
    synEdit((l) => { l.zones = (l.zones || []).concat([{ id, title: T("syn.zone_new", "Zone"), x: synSnap(v.x + 20, true), y: synSnap(v.y + 20, true), w: 360, h: 220, color: null }]); });
    render();
  }
  function renderSynoptic() {
    const wrap = div("ac-syn", ELV);
    const bar = div("ac-syn-bar", wrap);
    const selNode = SYN.sel && ((DOC.strips || []).concat(DOC.buses || []).find((x) => x.id === SYN.sel));
    if (!selNode) SYN.sel = null;
    div("ac-syn-hint", bar, esc(SYN.sel ? fmt(T("syn.sel", "{n} sélectionné : seuls ses câbles sont affichés"), { n: selNode.label || selNode.id })
      : synFree() ? T("syn.hint_free", "Glissez un élément pour le placer (au doigt : appui long) ; Maj + clic ou appui long sans bouger l'ajoute à la sélection")
        : T("syn.hint", "Touchez une tranche ou un bus pour ne voir que ses câbles ; tirez depuis une pastille pour créer un routage")));
    if (SYN.sel) {
      const o = mk("toggle", div("", bar), { label: T("syn.only", "Seulement ce qui y va"), size: "small", value: SYN.only });
      o.on("change", (v) => { SYN.only = !!v; render(); });
      const a = mk("toggle", div("", bar), { label: T("syn.all", "Tout réafficher"), mode: "momentary", size: "small" });
      a.on("change", (on) => { if (on) { SYN.sel = null; SYN.only = false; render(); } });
    }
    synLayoutBar(wrap);
    SRC.after = [synSrcPaint];                        // its « source » lines follow the titles playing
    // recherche, filtres rapides, zoom : la barre reste en place pendant la frappe (clavier de l'iPad ouvert) ; seul
    // le schéma est redessiné
    const fb = div("ac-syn-fbar", wrap);
    const q = document.createElement("input");
    q.type = "search"; q.className = "ac-syn-q"; q.value = SYN.q; q.placeholder = T("syn.search", "Rechercher une tranche, un bus, un flux…");
    q.setAttribute("aria-label", T("syn.search", "Rechercher une tranche, un bus, un flux…"));
    let qt = null;
    q.addEventListener("input", () => { clearTimeout(qt); qt = setTimeout(() => { SYN.q = q.value; draw(); }, 120); });
    fb.appendChild(q);
    const chip = (label, on, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-syn-chip";
      b.textContent = label; b.setAttribute("aria-pressed", on ? "true" : "false");
      b.addEventListener("click", () => { fn(); b.setAttribute("aria-pressed", b.getAttribute("aria-pressed") === "true" ? "false" : "true"); draw(); });
      fb.appendChild(b); return b; };
    const flt = (k, label) => chip(label, SYN.f.has(k), () => { if (SYN.f.has(k)) SYN.f.delete(k); else SYN.f.add(k); });
    flt("orphan", T("syn.f_orphan", "Non routées"));
    flt("muted", T("syn.f_muted", "Coupées"));
    flt("signal", T("syn.f_signal", "Avec signal"));
    div("ac-syn-sep", fb);
    const present = new Set((DOC.buses || []).map((b) => b.kind));
    SYN_KINDS.filter(([k]) => present.has(k)).forEach(([k, key, def]) => chip(T(key, def), !SYN.hide.has(k), () => { if (SYN.hide.has(k)) SYN.hide.delete(k); else SYN.hide.add(k); }));
    const cnt = div("ac-syn-count", fb);
    div("ac-top-sp", fb);
    const zm = div("ac-syn-zoom", fb);
    const zb = (txt, aria, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-ib"; b.textContent = txt;
      b.setAttribute("aria-label", aria); b.title = aria; b.addEventListener("click", fn); zm.appendChild(b); return b; };
    zb("−", T("syn.zoom_out", "Dézoomer"), () => synSetZoom(SYN.zoom - 0.1));
    const zl = zb("100 %", T("syn.zoom_reset", "Taille réelle"), () => synSetZoom(1));
    zl.classList.add("ac-syn-zl");
    zb("+", T("syn.zoom_in", "Zoomer"), () => synSetZoom(SYN.zoom + 0.1));
    zb("⤢", T("syn.zoom_fit", "Ajuster à l'écran"), () => { if (SYN.fit) { synSetZoom(SYN.fit()); if (SYN.home) SYN.home(); } });
    const row = div("ac-syn-row", wrap);
    const host = div("ac-syn-host", row);
    synListenBox(div("ac-syn-lbox", row));
    // vu-mètres des nœuds : UNE entrée GRAPHS pour la vue, qui parcourt la liste du DERNIER dessin (la recherche
    // redessine le schéma sans repasser par les registres du rendu : sinon les anciens nœuds s'accumuleraient)
    SYN.vu = [];
    GRAPHS.push((st) => {
      const M = st.meters || {};
      SYN.vu.forEach((v) => {
        const g = (M[v.strip ? "strips" : "buses"] || {})[v.id];
        const pk = g ? (g.peak_db_ch || [g.peak_db]) : [];
        v.bars.forEach((b, i) => {
          const db = pk[Math.min(i, pk.length - 1)];
          const x = typeof db === "number" && isFinite(db) ? Math.max(0, Math.min(1, (db + 60) / 60)) : 0;
          b.style.height = (x * 100).toFixed(1) + "%";
          b.className = "ac-syn-vu-b" + (db > -3 ? " err" : db > -12 ? " warn" : "");
        });
        if (v.am) v.am.style.height = (amGainOf(v.o, g).frac * 100).toFixed(1) + "%";
      });
    });
    const draw = () => {
    host.innerHTML = "";
    SYN.vu = []; SYN.lst = [];
    const free = synFree(), show = synShow();
    synNeed(show);
    synFit(!!(selNode && !(DOC.strips || []).some((x) => x.id === SYN.sel)));
    if (free) SYN_W = SYN_FREE_W;
    const W = SYN_W;
    const E = synEdges(), F = synFilter(E), shown = synKeep(E).filter((e) => F.keep.has(e.from) && F.keep.has(e.to));
    const touched = new Set(); shown.forEach((e) => { touched.add(e.from); touched.add(e.to); });
    if (SYN.sel) touched.add(SYN.sel);
    const vis = (id) => (!SYN.only || !SYN.sel || touched.has(id)) && F.keep.has(id);
    const SHOWN_KINDS = ["group", "aux", "mixminus", "master", "matrix"];        // les bus que le synoptique dessine
    const allStrips = DOC.strips || [], allBuses = (DOC.buses || []).filter((b) => SHOWN_KINDS.indexOf(b.kind) >= 0);
    const strips = allStrips.filter((x) => vis(x.id));
    const mid = allBuses.filter((b) => ["group", "aux", "mixminus"].indexOf(b.kind) >= 0 && vis(b.id));
    const right = allBuses.filter((b) => ["master", "matrix"].indexOf(b.kind) >= 0 && vis(b.id));
    // what each element shows (« Afficher ») → its lines and its height; both layouts use these heights
    const cx = { levels: synLevels(), label: synLabelOf, source: synSourceOf, lat: (o, s) => synLatOf(LATV.data, o, s),
      fs: (LATV.data && LATV.data.fs) || 48000, narrow: !free && W < 170 };
    const LN = {}, HH = {};
    allStrips.concat(allBuses).forEach((o) => { const s = allStrips.indexOf(o) >= 0; LN[o.id] = synLines(o, s, show, cx); HH[o.id] = synNodeH(LN[o.id].length - 1); });
    const item = (o, s) => ({ id: o.id, col: synColOf(o, s), h: HH[o.id] });
    let pos;
    const lay = synCur();
    if (free) {
      // every element has a place, shown or not (a filter must not move anything); the new ones get theirs now
      const all = allStrips.map((o) => item(o, true)).concat(allBuses.map((o) => item(o, false)));
      const stored = {}; Object.keys((lay && lay.pos) || {}).forEach((k) => { if (HH[k]) stored[k] = lay.pos[k]; });
      pos = synPlace(all, stored, { w: W, colX: [0, W + SYN_FREE_GAP, 2 * (W + SYN_FREE_GAP)], pad: SYN_PAD, gap: SYN_GAP });
      const fresh = all.filter((it) => !stored[it.id]).length;
      if (fresh && lay && Object.keys(stored).length && synCanEdit() && (SYNL.use === "mine" || SYNL.canShare)) {
        lay.pos = Object.assign({}, lay.pos, pos); synSave(SYNL.use);       // the new ones keep the place they were given
      }
    } else pos = synPlace(strips.map((o) => item(o, true)).concat(mid.map((o) => item(o, false)), right.map((o) => item(o, false))), {},
      { w: W, colX: SYN_X, pad: SYN_PAD, gap: SYN_GAP });
    const visIds = strips.concat(mid, right).map((o) => o.id);
    const zones = free && lay ? (lay.zones || []).map((z) => Object.assign({}, z)) : [];
    let maxX = 0, maxY = 0;
    visIds.forEach((id) => { maxX = Math.max(maxX, pos[id].x + W); maxY = Math.max(maxY, pos[id].y + HH[id]); });
    zones.forEach((z) => { maxX = Math.max(maxX, z.x + z.w); maxY = Math.max(maxY, z.y + z.h); });
    if (!free) maxX = Math.max(maxX, SYN_X[2] + W);
    const body = div("ac-syn-body", host);
    const sc = div("ac-syn-scroll" + (free ? " ac-syn-free" : ""), body);
    const sizer = div("ac-syn-sizer", sc);
    const cv = div("ac-syn-canvas" + (free && SYNL.snap ? " ac-syn-grid" : ""), sizer);
    let CW = Math.max(maxX + 20, 300) + (free ? 400 : 0), CH = Math.max(maxY + 10, 120) + (free ? 300 : 0);
    const size = () => { cv.style.width = CW + "px"; cv.style.height = CH + "px"; };
    size();
    // zoom : le canevas est mis à l'échelle, son conteneur garde les dimensions zoomées (le défilement suit)
    SYN.apply = () => { const z = SYN.zoom; cv.style.transform = "scale(" + z + ")"; sizer.style.width = Math.ceil(CW * z) + "px"; sizer.style.height = Math.ceil(CH * z) + "px";
      zl.textContent = Math.round(z * 100) + " %"; };
    SYN.fit = () => Math.min(1, Math.max(0.3, Math.min((sc.clientWidth - 20) / Math.max(1, maxX + 20), (sc.clientHeight - 20) / Math.max(1, maxY + 10))));
    SYN.home = () => { sc.scrollLeft = 0; sc.scrollTop = 0; };
    SYN.view = () => ({ x: sc.scrollLeft / SYN.zoom, y: sc.scrollTop / SYN.zoom });
    SYN.apply();
    synPinch(sc);
    const ns = strips.length, nb2 = mid.length + right.length, NS0 = allStrips.length, NB0 = allBuses.length;
    cnt.textContent = fmt(T("syn.count", "{s} / {S} tranches · {b} / {B} bus"), { s: ns, S: NS0, b: nb2, B: NB0 });
    if (!free) ["syn.c_strips", "syn.c_mid", "syn.c_right"].forEach((k, i) => { const h = div("ac-syn-ch", cv, esc(T(k, ["TRANCHES", "GROUPES · AUX · N-1", "MASTERS · MATRICES"][i])));
      h.style.left = SYN_X[i] + "px"; });
    // zones (free mode): under the cables and the elements
    const zoneEl = {};
    zones.forEach((z) => { zoneEl[z.id] = synZoneEl(cv, z); });
    // cables
    const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "ac-syn-svg"); svg.setAttribute("width", cv.style.width); svg.setAttribute("height", cv.style.height); svg.setAttribute("aria-hidden", "true");
    // left → right: S-curve ; right → left: mirrored ; overlapping columns: a loop on the right. → control points
    const ptsOf = (a, b) => {
      const y1 = a.y + 22, y2 = b.y + 22;
      if (b.x >= a.x + W) { const x1 = a.x + W, x2 = b.x, m = (x1 + x2) / 2; return [x1, y1, m, y1, m, y2, x2, y2]; }
      if (b.x + W <= a.x) { const x1 = a.x, x2 = b.x + W, m = (x1 + x2) / 2; return [x1, y1, m, y1, m, y2, x2, y2]; }
      const x = Math.max(a.x, b.x) + W, k = x + 40 + Math.min(60, Math.abs(y2 - y1) / 4);
      return [a.x + W, y1, k, y1, k, y2, b.x + W, y2]; };
    const dOf = (p) => "M" + p[0] + " " + p[1] + " C" + p[2] + " " + p[3] + " " + p[4] + " " + p[5] + " " + p[6] + " " + p[7];
    const wires = [], wireLat = show.has("lat_wire") && (shown.length <= 40 || !!SYN.sel);
    shown.forEach((e) => {
      const a = pos[e.from], b = pos[e.to]; if (!a || !b || visIds.indexOf(e.from) < 0 || visIds.indexOf(e.to) < 0) return;
      const p = document.createElementNS(NS, "path");
      p.setAttribute("class", "ac-syn-wire " + KIND_CLS[e.kind] + (e.ret || e.follow ? " ac-syn-wire--dash" : ""));
      svg.appendChild(p);
      let t = null;
      if (wireLat) {
        const n = synTapLat(LATV.data, e);
        if (n != null) { t = document.createElementNS(NS, "text"); t.setAttribute("class", "ac-syn-wlat"); t.setAttribute("text-anchor", "middle"); t.textContent = synMs(n, cx.fs); svg.appendChild(t); }
      }
      wires.push({ p, t, e });
    });
    const wiresPaint = () => wires.forEach((w) => {
      const a = pos[w.e.from], b = pos[w.e.to], pt = w.e.ret ? ptsOf(b, a) : ptsOf(a, b);
      w.p.setAttribute("d", dOf(pt));
      if (w.t) { w.t.setAttribute("x", ((pt[0] + 3 * pt[2] + 3 * pt[4] + pt[6]) / 8).toFixed(1)); w.t.setAttribute("y", ((pt[1] + 3 * pt[3] + 3 * pt[5] + pt[7]) / 8 - 4).toFixed(1)); }
    });
    wiresPaint();
    const ghost = document.createElementNS(NS, "path"); ghost.setAttribute("class", "ac-syn-wire ac-syn-wire--ghost"); ghost.style.display = "none"; svg.appendChild(ghost);
    cv.appendChild(svg);
    // nodes
    const targetsOf = (id) => {
      const st = (DOC.strips || []).find((x) => x.id === id);
      if (st) return (DOC.buses || []).filter((b) => ["group", "master", "aux"].indexOf(b.kind) >= 0).map((b) => b.id);
      const b = (DOC.buses || []).find((x) => x.id === id) || {};
      if (b.kind === "group") return (DOC.buses || []).filter((q) => q.kind === "master").map((q) => q.id);
      if (["master", "group", "aux"].indexOf(b.kind) >= 0) return (DOC.buses || []).filter((q) => q.kind === "matrix").map((q) => q.id);
      return [];
    };
    const armed = SYN.arm ? new Set(targetsOf(SYN.arm)) : null;
    const nodeEl = {};
    const node = (o, isStrip) => {
      const p = pos[o.id]; if (!p) return;
      const n = document.createElement("div");
      n.className = "ac-syn-node" + (isStrip ? "" : " " + KIND_CLS[o.kind]) + (SYN.sel === o.id ? " sel" : "") + (SYN.sel && !touched.has(o.id) ? " dim" : "")
        + (F.hits && F.hits.has(o.id) ? " hit" : "") + (free && SYNL.pick.has(o.id) ? " picked" : "") + (free ? " free" : "")
        + (armed && armed.has(o.id) ? " target" : "") + (SYN.arm === o.id ? " armed" : "");
      n.style.left = p.x + "px"; n.style.top = p.y + "px"; n.style.width = W + "px"; n.style.height = HH[o.id] + "px"; n.dataset.id = o.id;
      const b = document.createElement("button"); b.type = "button"; b.className = "ac-syn-main";
      const ln = LN[o.id];
      b.innerHTML = (isStrip ? "" : '<span class="ac-syn-kind">' + esc(busKindLabel(o.kind).toUpperCase()) + "</span>") + '<span class="ac-syn-name">' + esc(ln[0].t) + "</span>"
        + ln.slice(1).map((l) => '<span class="ac-syn-l ac-syn-l--' + l.c + '"' + (l.id ? ' data-id="' + esc(l.id) + '"' : "") + ">"
          + (l.k ? '<span class="ac-syn-lk">' + esc(l.k) + "</span> " : "") + esc(l.t) + "</span>").join("");
      b.title = ln.map((l) => (l.k ? l.k + " : " : "") + l.t).filter(Boolean).join("\n") || o.label || o.id;
      b.addEventListener("click", (ev) => {
        if (n.dataset.nc) { delete n.dataset.nc; return; }                              // end of a move or of a long press
        if (free && ev.shiftKey) { synPickToggle(o.id, n); return; }
        if (SYN.arm) { synConnect(SYN.arm, o.id); SYN.arm = null; render(); return; }
        SYN.sel = SYN.sel === o.id ? null : o.id; if (!SYN.sel) SYN.only = false; render();
      });
      n.appendChild(b);
      synListenBtn(n, o, isStrip);
      const vu = div("ac-syn-vu", n);                   // un trait VERTICAL par canal, à gauche du nœud (la droite porte la pastille)
      vu.setAttribute("aria-hidden", "true");
      const bars = Array.from({ length: (o.width || 1) >= 2 ? 2 : 1 }, () => div("ac-syn-vu-b", div("ac-syn-vu-t", vu)));
      const am = isStrip && o.automix ? div("ac-syn-vu-b ac-syn-amg", div("ac-syn-vu-t ac-syn-vu-t--am", vu)) : null;   // gain automix
      SYN.vu.push({ id: o.id, strip: isStrip, bars, am, o });
      if (targetsOf(o.id).length && canBuild()) {
        const port = document.createElement("button"); port.type = "button"; port.className = "ac-syn-port";
        port.setAttribute("aria-label", fmt(T("syn.port", "Tirer un câble depuis {n}"), { n: o.label || o.id }));
        synDrag(port, o.id, p, ghost, cv);
        n.appendChild(port);
      }
      cv.appendChild(n);
      nodeEl[o.id] = n;
    };
    strips.forEach((x) => node(x, true)); mid.forEach((x) => node(x, false)); right.forEach((x) => node(x, false));
    if (free && synCanEdit()) synFreeGestures({ sc, cv, pos, W, HH, nodeEl, zoneEl, zones, visIds, wiresPaint, lay,
      grow: (x, y) => { if (x + 400 > CW || y + 300 > CH) { CW = Math.max(CW, x + 400); CH = Math.max(CH, y + 300); size(); SYN.apply(); svg.setAttribute("width", CW); svg.setAttribute("height", CH); } } });
    else synPanOnly(sc, cv);
    if (SYN.arm) div("ac-syn-arm", bar, esc(T("syn.arm", "Touchez la destination (ou la même pastille pour annuler)")));
    if (selNode && !(DOC.strips || []).some((x) => x.id === SYN.sel)) synPanel(div("ac-syn-side", body), selNode, E);
    if (!strips.length && !mid.length && !right.length) div("ac-empty", host, esc(T("syn.none", "Rien ne correspond à la recherche ou aux filtres.")));
    };
    SYN.draw = draw;
    draw();
  }
  function synPickToggle(id, n) {
    if (SYNL.pick.has(id)) SYNL.pick.delete(id); else SYNL.pick.add(id);
    if (n) n.classList.toggle("picked", SYNL.pick.has(id));
  }
  // A titled zone: frame (the body lets the background gestures through), title bar = handle, colour, rename, delete,
  // corner = resize. Its colour is one of the --ident-* tokens (data-color, as the strips).
  function synZoneEl(cv, z) {
    const el = div("ac-syn-zone", cv);
    if (z.color) el.dataset.color = z.color;
    el.dataset.zone = z.id;
    const put = (q) => { el.style.left = q.x + "px"; el.style.top = q.y + "px"; el.style.width = q.w + "px"; el.style.height = q.h + "px"; };
    put(z); el.put = put;
    const h = div("ac-syn-zone-h", el);
    const t = div("ac-syn-zone-t", h, esc(z.title || T("syn.zone_new", "Zone")));
    if (synCanEdit()) {
      const ib = (txt, aria, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-syn-zone-b"; b.textContent = txt;
        b.setAttribute("aria-label", aria); b.title = aria; b.addEventListener("click", (ev) => { ev.stopPropagation(); fn(b); }); h.appendChild(b); return b; };
      const rename = () => {
        const inp = document.createElement("input"); inp.className = "ac-syn-zone-in"; inp.value = z.title || ""; inp.maxLength = 40;
        inp.setAttribute("aria-label", T("syn.zone_title", "Titre de la zone"));
        t.innerHTML = ""; t.appendChild(inp); inp.focus(); inp.select();
        let done = false;
        const ok = (keep) => { if (done) return; done = true; const v = inp.value.trim().slice(0, 40);
          if (keep && v !== (z.title || "")) synEdit((l) => { const q = (l.zones || []).find((x) => x.id === z.id); if (q) q.title = v; });
          render(); };
        inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") ok(true); else if (ev.key === "Escape") ok(false); });
        inp.addEventListener("blur", () => ok(true));
      };
      t.addEventListener("dblclick", rename);
      ib("✎", T("syn.zone_rename", "Renommer la zone"), rename);
      ib("●", T("syn.zone_color", "Couleur de la zone"), (b) => synColorPop(b, z)).classList.add("ac-syn-zone-dot");
      ib("✕", T("syn.zone_delete", "Supprimer la zone (son contenu reste)"), () => { synEdit((l) => { l.zones = (l.zones || []).filter((x) => x.id !== z.id); }); render(); });
      const rz = document.createElement("button"); rz.type = "button"; rz.className = "ac-syn-zone-rz";
      rz.setAttribute("aria-label", T("syn.zone_resize", "Redimensionner la zone")); el.appendChild(rz);
    }
    return el;
  }
  // Canvas point under a pointer (the canvas is scaled by the zoom)
  function synAt(cv, ev) { const r = cv.getBoundingClientRect(); return { x: (ev.clientX - r.left) / SYN.zoom, y: (ev.clientY - r.top) / SYN.zoom }; }
  // Zoom around a point of the screen (wheel, keys): the point under the pointer stays under it
  function synZoomAt(sc, cv, z, ev) {
    const p = synAt(cv, ev), r = sc.getBoundingClientRect();
    synSetZoom(z, true);
    sc.scrollLeft = p.x * SYN.zoom - (ev.clientX - r.left);
    sc.scrollTop = p.y * SYN.zoom - (ev.clientY - r.top);
    clearTimeout(SYN.zt); SYN.zt = setTimeout(() => synSetZoom(SYN.zoom), 300);
  }
  const synIsBg = (ev, sc, cv) => ev.target === sc || ev.target === cv || (ev.target.parentNode === sc) || (ev.target.classList && ev.target.classList.contains("ac-syn-zone"));
  // Automatic mode (and a read-only layout): glide the background with the mouse to move the view; Ctrl + wheel (a
  // trackpad's pinch) zooms. The finger scrolls natively.
  function synPanOnly(sc, cv) {
    let pan = null;
    sc.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType !== "mouse" || ev.button !== 0 || !synIsBg(ev, sc, cv)) return;
      pan = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, l: sc.scrollLeft, t: sc.scrollTop };
    });
    sc.addEventListener("pointermove", (ev) => { if (!pan || ev.pointerId !== pan.id) return; sc.scrollLeft = pan.l - (ev.clientX - pan.x); sc.scrollTop = pan.t - (ev.clientY - pan.y); });
    const end = () => { pan = null; };
    sc.addEventListener("pointerup", end); sc.addEventListener("pointercancel", end);
    sc.addEventListener("wheel", (ev) => { if (!ev.ctrlKey) return; ev.preventDefault(); synZoomAt(sc, cv, SYN.zoom * Math.exp(-ev.deltaY / 300), ev); }, { passive: false });
  }
  // FREE mode gestures (pointer events: mouse and finger alike, no HTML5 drag — iPad):
  //   element: mouse = press and move; finger = LONG PRESS then move (a quick swipe moves the view); a long press
  //            without moving, or Shift + click, adds it to / removes it from the selection; a selected element moves
  //            the whole selection;
  //   zone:    its title bar moves it WITH what it holds (long press at the finger); its corner resizes it;
  //   background: glide = move the view; Shift + glide, the Lasso button, or a long press at the finger = lasso;
  //            a click on it clears the selection; wheel / pinch = zoom.
  //   Magnet on a fine grid (SYN_GRID) unless the Magnet button is off or Alt is held during the gesture.
  //   Arrow keys on a focused element nudge it (or the selection) by one grid step (Shift: five).
  function synFreeGestures(g) {
    const { sc, cv, pos, W, HH, nodeEl, zoneEl, zones } = g;
    sc.style.touchAction = "none";
    const touches = new Set();
    let G = null;
    const rectsOf = (ids) => { const r = {}; ids.forEach((id) => { if (pos[id]) r[id] = { x: pos[id].x, y: pos[id].y, w: W, h: HH[id] }; }); return r; };
    const placeNode = (id) => { const n = nodeEl[id]; if (n) { n.style.left = pos[id].x + "px"; n.style.top = pos[id].y + "px"; } };
    const snapOn = (ev) => SYNL.snap && !ev.altKey;
    const begin = () => { SYNL.gesture = true; };
    const finish = () => {
      SYNL.gesture = false;
      if (SYNL.pendingRender) { SYNL.pendingRender = false; setTimeout(render, 0); }
    };
    const commitPos = () => synEdit((l) => { const p = {}; Object.keys(pos).forEach((k) => { p[k] = { x: pos[k].x, y: pos[k].y }; }); l.pos = p; });
    const commitZones = () => synEdit((l) => { l.pos = {}; Object.keys(pos).forEach((k) => { l.pos[k] = { x: pos[k].x, y: pos[k].y }; });
      l.zones = zones.map((z) => ({ id: z.id, title: z.title, x: z.x, y: z.y, w: z.w, h: z.h, color: z.color || null })); });
    const hold = (fn) => setTimeout(fn, SYN_HOLD_MS);
    const cancelHold = () => { if (G && G.t) { clearTimeout(G.t); G.t = null; } };
    sc.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "touch") { touches.add(ev.pointerId); if (touches.size > 1 && G) abort(); }
    }, true);
    const untouch = (ev) => { touches.delete(ev.pointerId); };
    sc.addEventListener("pointerup", untouch, true); sc.addEventListener("pointercancel", untouch, true);
    function abort() {
      cancelHold();
      if (G && G.started && G.orig) { Object.keys(G.orig).forEach((id) => { pos[id].x = G.orig[id].x; pos[id].y = G.orig[id].y; placeNode(id); }); g.wiresPaint(); }
      if (G && G.zorig) { G.zorig.forEach((q) => { const z = zones.find((x) => x.id === q.id); Object.assign(z, q); if (zoneEl[z.id]) zoneEl[z.id].put(z); }); }
      if (G && G.box) G.box.remove();
      if (G && G.n) G.n.classList.remove("lift");
      G = null; finish();
    }
    // ── elements ──
    Object.keys(nodeEl).forEach((id) => {
      const n = nodeEl[id];
      n.addEventListener("pointerdown", (ev) => {
        if (ev.target.closest(".ac-syn-port, .ac-syn-lst") || (ev.pointerType === "mouse" && ev.button !== 0) || touches.size > 1) return;
        G = { k: "node", id, n, pid: ev.pointerId, sx: ev.clientX, sy: ev.clientY, touch: ev.pointerType === "touch", armed: ev.pointerType !== "touch", started: false };
        if (G.touch) { const g0 = G; G.t = hold(() => { if (G === g0 && !G.started) { G.armed = true; G.long = true; n.classList.add("lift"); } }); }
      });
      n.addEventListener("pointermove", (ev) => {
        if (!G || G.k !== "node" || G.id !== id || ev.pointerId !== G.pid) return;
        const dx = ev.clientX - G.sx, dy = ev.clientY - G.sy, d = Math.hypot(dx, dy);
        if (!G.started) {
          if (G.touch && !G.armed) { if (d > 8) { cancelHold(); G = { k: "pan", pid: ev.pointerId, x: G.sx, y: G.sy, l: sc.scrollLeft, t: sc.scrollTop, moved: true }; } return; }
          if (d < (G.touch ? 6 : 3)) return;
          const ids = SYNL.pick.has(id) ? [...SYNL.pick].filter((x) => pos[x] && nodeEl[x]) : [id];
          G.ids = ids; G.orig = {}; ids.forEach((x) => { G.orig[x] = { x: pos[x].x, y: pos[x].y }; });
          G.started = true; begin(); n.classList.add("lift");
          try { n.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic */ }
        }
        ev.preventDefault();
        const [ddx, ddy] = synDelta(G.orig[id], dx / SYN.zoom, dy / SYN.zoom, snapOn(ev), G.ids.map((x) => G.orig[x]));
        G.ids.forEach((x) => { pos[x].x = G.orig[x].x + ddx; pos[x].y = G.orig[x].y + ddy; placeNode(x); });
        g.grow(pos[id].x + W, pos[id].y + HH[id]);
        g.wiresPaint();
      });
      const up = (ev) => {
        if (!G || G.k !== "node" || G.id !== id || ev.pointerId !== G.pid) return;
        cancelHold(); n.classList.remove("lift");
        const g0 = G; G = null;
        if (g0.started) { n.dataset.nc = "1"; setTimeout(() => { delete n.dataset.nc; }, 400); commitPos(); finish(); return; }
        if (g0.long) { n.dataset.nc = "1"; setTimeout(() => { delete n.dataset.nc; }, 400); synPickToggle(id, n); }
      };
      n.addEventListener("pointerup", up);
      n.addEventListener("pointercancel", (ev) => { if (G && G.k === "node" && G.id === id) abort(); });
      // keyboard: arrows nudge (the selection when this element is in it)
      const main = n.querySelector(".ac-syn-main");
      if (main) main.addEventListener("keydown", (ev) => {
        const k = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key];
        if (!k) return;
        ev.preventDefault();
        const ids = SYNL.pick.has(id) ? [...SYNL.pick].filter((x) => pos[x]) : [id], st = SYN_GRID * (ev.shiftKey ? 5 : 1);
        const [ddx, ddy] = synDelta(pos[id], k[0] * st, k[1] * st, false, ids.map((x) => pos[x]));
        ids.forEach((x) => { pos[x].x += ddx; pos[x].y += ddy; placeNode(x); });
        g.wiresPaint(); commitPos();
      });
    });
    // ── zones ──
    Object.keys(zoneEl).forEach((zid) => {
      const el = zoneEl[zid], z = zones.find((q) => q.id === zid), head = el.querySelector(".ac-syn-zone-h"), rz = el.querySelector(".ac-syn-zone-rz");
      const startMove = (ev, mode) => {
        const g0 = { k: mode, zid, el, pid: ev.pointerId, sx: ev.clientX, sy: ev.clientY, touch: ev.pointerType === "touch", started: false,
          armed: mode === "resize" || ev.pointerType !== "touch" };
        G = g0;
        if (mode === "resize") try { rz.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic */ }
        if (!g0.armed) g0.t = hold(() => { if (G === g0) { g0.armed = true; el.classList.add("lift"); } });
      };
      const move = (ev) => {
        if (!G || G.zid !== zid || ev.pointerId !== G.pid) return;
        const dx = ev.clientX - G.sx, dy = ev.clientY - G.sy;
        if (!G.started) {
          if (!G.armed) { if (Math.hypot(dx, dy) > 8) { cancelHold(); G = { k: "pan", pid: ev.pointerId, x: G.sx, y: G.sy, l: sc.scrollLeft, t: sc.scrollTop, moved: true }; } return; }
          if (Math.hypot(dx, dy) < 3) return;
          G.started = true; begin();
          if (G.k === "zone") try { head.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic */ }
          G.zorig = zones.map((q) => Object.assign({}, q));
          G.porig = {}; Object.keys(pos).forEach((k) => { G.porig[k] = { x: pos[k].x, y: pos[k].y }; });
          G.orig = G.porig;
          if (G.k === "zone") G.mem = synZoneMembers(z, rectsOf(g.visIds), zones);
        }
        ev.preventDefault();
        const z0 = G.zorig.find((q) => q.id === zid);
        if (G.k === "resize") {
          z.w = Math.max(120, synSnap(z0.x + z0.w + dx / SYN.zoom, snapOn(ev)) - z0.x);
          z.h = Math.max(60, synSnap(z0.y + z0.h + dy / SYN.zoom, snapOn(ev)) - z0.y);
          el.put(z); g.grow(z.x + z.w, z.y + z.h); return;
        }
        const boxes = [z0].concat(G.mem.nodes.map((x) => G.porig[x])).concat(G.zorig.filter((q) => G.mem.zones.indexOf(q.id) >= 0));
        const [ddx, ddy] = synDelta(z0, dx / SYN.zoom, dy / SYN.zoom, snapOn(ev), boxes);
        const res = synMoveZone(z0, ddx, ddy, G.porig, null, G.zorig, G.mem);
        G.mem.nodes.forEach((x) => { pos[x].x = res.pos[x].x; pos[x].y = res.pos[x].y; placeNode(x); });
        res.zones.forEach((q) => { const live = zones.find((x) => x.id === q.id); if (live.x !== q.x || live.y !== q.y) { live.x = q.x; live.y = q.y; if (zoneEl[q.id]) zoneEl[q.id].put(live); } });
        g.grow(z.x + z.w, z.y + z.h);
        g.wiresPaint();
      };
      const up = (ev) => {
        if (!G || G.zid !== zid || ev.pointerId !== G.pid) return;
        cancelHold(); el.classList.remove("lift");
        const g0 = G; G = null;
        if (g0.started) { commitZones(); finish(); }
      };
      if (head) {
        head.addEventListener("pointerdown", (ev) => { if (ev.target.closest("button, input") || (ev.pointerType === "mouse" && ev.button !== 0) || touches.size > 1) return; startMove(ev, "zone"); });
        head.addEventListener("pointermove", move); head.addEventListener("pointerup", up); head.addEventListener("pointercancel", () => abort());
      }
      if (rz) {
        rz.addEventListener("pointerdown", (ev) => { ev.preventDefault(); startMove(ev, "resize"); });
        rz.addEventListener("pointermove", move); rz.addEventListener("pointerup", up); rz.addEventListener("pointercancel", () => abort());
      }
    });
    // ── background: view, lasso, clearing the selection ──
    sc.addEventListener("pointerdown", (ev) => {
      if (G || !synIsBg(ev, sc, cv) || (ev.pointerType === "mouse" && ev.button !== 0) || touches.size > 1) return;
      const lasso = SYNL.lasso || ev.shiftKey;
      G = { k: lasso ? "lasso" : (ev.pointerType === "touch" ? "bgtouch" : "pan"), pid: ev.pointerId, x: ev.clientX, y: ev.clientY, l: sc.scrollLeft, t: sc.scrollTop,
        a: synAt(cv, ev), add: ev.shiftKey, moved: false };
      try { sc.setPointerCapture(ev.pointerId); } catch (e) { /* synthetic */ }
      if (G.k === "bgtouch") { const g0 = G; G.t = hold(() => { if (G === g0 && !g0.moved) { g0.k = "lasso"; g0.add = true; } }); }
    });
    sc.addEventListener("pointermove", (ev) => {
      if (!G || ev.pointerId !== G.pid || ["pan", "bgtouch", "lasso"].indexOf(G.k) < 0) return;
      const dx = ev.clientX - G.x, dy = ev.clientY - G.y;
      if (Math.hypot(dx, dy) > 4) G.moved = true;
      if (G.k === "bgtouch" && G.moved) { cancelHold(); G.k = "pan"; }
      if (G.k === "pan") { sc.scrollLeft = G.l - dx; sc.scrollTop = G.t - dy; return; }
      if (G.k === "lasso" && G.moved) {
        if (!G.box) { G.box = div("ac-syn-lasso", cv); begin(); }
        const b = synAt(cv, ev);
        G.b = b;
        G.box.style.left = Math.min(G.a.x, b.x) + "px"; G.box.style.top = Math.min(G.a.y, b.y) + "px";
        G.box.style.width = Math.abs(G.a.x - b.x) + "px"; G.box.style.height = Math.abs(G.a.y - b.y) + "px";
      }
    });
    const bgUp = (ev) => {
      if (!G || ev.pointerId !== G.pid || ["pan", "bgtouch", "lasso"].indexOf(G.k) < 0) return;
      cancelHold();
      const g0 = G; G = null;
      if (g0.k === "lasso" && g0.box) {
        g0.box.remove();
        const ids = synLasso(g0.a, g0.b || g0.a, rectsOf(g.visIds));
        if (!g0.add) SYNL.pick.clear();
        ids.forEach((id) => SYNL.pick.add(id));
        Object.keys(nodeEl).forEach((id) => nodeEl[id].classList.toggle("picked", SYNL.pick.has(id)));
        finish(); render(); return;
      }
      if (!g0.moved && SYNL.pick.size && g0.k !== "lasso") { SYNL.pick.clear(); render(); }
    };
    sc.addEventListener("pointerup", bgUp);
    sc.addEventListener("pointercancel", (ev) => { if (G && ev.pointerId === G.pid && ["pan", "bgtouch", "lasso"].indexOf(G.k) >= 0) abort(); });
    sc.addEventListener("wheel", (ev) => { ev.preventDefault(); synZoomAt(sc, cv, SYN.zoom * Math.exp(-ev.deltaY / 300), ev); }, { passive: false });
    sc.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && SYNL.pick.size) { SYNL.pick.clear(); render(); } });
  }
  // Écoute depuis le synoptique (2026-10-17) : un bouton par tranche et par bus, PFL ou AFL selon le mode du monitoring
  // de l'opérateur (« auto » : PFL sur les tranches, AFL sur les bus). L'état est relu du document à chaque relève.
  function synTap(lb, isStrip) {
    const m = (lb && lb.mode) || "auto";
    return m === "auto" ? (isStrip ? "PFL" : "AFL") : m.toUpperCase();
  }
  function synListenBtn(n, o, isStrip) {
    const lb = listenBus();
    if (!lb || PUBLIC || (!isStrip && PFL_KINDS.indexOf(o.kind) < 0)) return;
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-syn-lst";
    const path = soloPath(lb, o.id), tap = synTap(lb, isStrip);
    b.textContent = tap;
    const paint = () => { const on = !!getAt(DOC, path); b.setAttribute("aria-pressed", on ? "true" : "false");
      b.setAttribute("aria-label", tap + " · " + (o.label || o.id) + (on ? " · " + T("state.on", "actif") : "")); };
    paint();
    b.addEventListener("click", (ev) => { ev.stopPropagation(); const on = !getAt(DOC, path); soloApply(lb, o.id, on); SYN.lst.forEach((f) => f()); if (SYN.lboxPaint) SYN.lboxPaint(); });
    SYN.lst.push(paint);
    n.appendChild(b);
  }
  // Encart d'écoute, à droite du schéma : visible dès qu'une tranche ou un bus est écouté. Ce qu'on écoute, un
  // vu-mètre complet du monitoring et l'historique de son niveau (crête, ~8 s). Construit une fois par rendu (hors
  // de la zone que la recherche redessine) ; mis à jour à chaque relève.
  function synListenBox(box) {
    const lb = listenBus();
    SYN.lboxPaint = null;
    if (!lb || PUBLIC) { box.hidden = true; return; }
    const head = div("ac-syn-lbox-h", box);
    div("ac-syn-lbox-t", head, esc(T("syn.listening", "Écoute")) + " · " + esc(lb.label || lb.id));
    const clr = document.createElement("button");
    clr.type = "button"; clr.className = "ac-fiche-btn"; clr.textContent = T("syn.clear", "Effacer");
    clr.addEventListener("click", () => {
      const l = listenState(); if (!l) return;
      (l.pfl_strips || []).concat(l.pfl_buses || []).forEach((i) => { setAt(DOC, soloPath(lb, i), false); sendSet(soloPath(lb, i), false); });
      SYN.lst.forEach((f) => f()); paint();
    });
    head.appendChild(clr);
    const who = div("ac-syn-lbox-who", box);
    const mt = mk("meter", div("ac-syn-lbox-m", box), { channels: (lb.width || 2) >= 2 ? 2 : 1, floor: -60, ceil: 0, warnAt: -12, errAt: -3,
      readout: true, holdMs: 1500, orientation: "horizontal", label: T("meter", "Niveau") });
    METERS.push({ inst: mt, kind: "bus", id: lb.id });
    div("ac-fsec-k", box, esc(T("syn.history", "Historique (crête, 8 s)")));
    const hist = div("ac-syn-lbox-hist", box);
    const paint = () => {
      const l = listenState(), ids = l ? (l.pfl_strips || []).concat(l.pfl_buses || []) : [];
      const on = ids.length > 0 || (lb.solo && Object.keys(lb.solo).some((k) => lb.solo[k]));
      box.hidden = !on;
      const name = (id) => { const x = (DOC.strips || []).find((q) => q.id === id), y = x || (DOC.buses || []).find((q) => q.id === id);
        return (y ? (y.label || y.id) : id) + " · " + synTap(lb, !!x); };
      who.textContent = ids.map(name).join(", ");
    };
    SYN.lboxPaint = paint;
    GRAPHS.push((st) => {
      paint();
      SYN.lst.forEach((f) => f());
      if (box.hidden) return;
      const h = HISTC.d[lb.id];                         // historique gardé par la console (survit au rechargement)
      hist.innerHTML = histSvg(h ? h.pk.slice(-HIST_N) : [], h ? h.rm.slice(-HIST_N) : [], HIST_N);
    });
    paint();
  }
  // Pincement à deux doigts sur le synoptique : zoom autour du geste (iPad = référence). Un doigt fait défiler.
  function synPinch(sc) {
    const pts = new Map(); let d0 = 0, z0 = 1;
    sc.style.touchAction = "pan-x pan-y";
    const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    sc.addEventListener("pointerdown", (e) => { if (e.pointerType !== "touch") return; pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2) { d0 = dist(); z0 = SYN.zoom; } });
    sc.addEventListener("pointermove", (e) => { if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2 && d0 > 20) { e.preventDefault(); synSetZoom(z0 * dist() / d0, true); } });
    const up = (e) => { if (!pts.delete(e.pointerId)) return; if (pts.size < 2 && d0) { d0 = 0; synSetZoom(SYN.zoom); } };
    sc.addEventListener("pointerup", up); sc.addEventListener("pointercancel", up);
  }
  // pointer drag from a port: finger and mouse alike (no HTML5 drag: iPad)
  function synDrag(port, from, p, ghost, cv) {
    let drag = null;
    port.addEventListener("pointerdown", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      drag = { id: ev.pointerId, moved: false }; port.setPointerCapture(ev.pointerId);
    });
    port.addEventListener("pointermove", (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const r = cv.getBoundingClientRect(), x = (ev.clientX - r.left) / SYN.zoom, y = (ev.clientY - r.top) / SYN.zoom;   // canevas zoomé
      drag.moved = true;
      const x1 = p.x + SYN_W, y1 = p.y + 22, m = (x1 + x) / 2;
      ghost.setAttribute("d", "M" + x1 + " " + y1 + " C" + m + " " + y1 + " " + m + " " + y + " " + x + " " + y); ghost.style.display = "";
    });
    const end = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const moved = drag.moved; drag = null; ghost.style.display = "none";
      if (!moved) { SYN.arm = SYN.arm === from ? null : from; render(); return; }          // a tap: touch-touch mode
      const el = document.elementFromPoint(ev.clientX, ev.clientY), n = el && el.closest(".ac-syn-node");
      if (n && n.dataset.id !== from) synConnect(from, n.dataset.id);
    };
    port.addEventListener("pointerup", end); port.addEventListener("pointercancel", (ev) => { drag = null; ghost.style.display = "none"; });
  }
  function synConnect(from, to) {
    const st = (DOC.strips || []).find((x) => x.id === from), src = (DOC.buses || []).find((x) => x.id === from), dst = (DOC.buses || []).find((x) => x.id === to);
    if (!dst) return;
    if (st) {
      const it = { t: "strip", o: st };
      if (dst.kind === "aux") { if (!sendTo(st, dst.id)) consAddSend(it, dst); return; }
      if (ASSIGN_KINDS.indexOf(dst.kind) >= 0) { const t = assignTargets(it).find((q) => q.bus.id === dst.id); if (t && !t.on) assignSet(it, t, true); }
      return;
    }
    if (!src) return;
    const it = { t: "bus", o: src };
    if (src.kind === "group" && dst.kind === "master") { const t = assignTargets(it).find((q) => q.bus.id === dst.id); if (t && !t.on) assignSet(it, t, true); return; }
    if (dst.kind === "matrix" && ["master", "group", "aux"].indexOf(src.kind) >= 0) {
      const mt = assignTargets({ t: "bus", o: dst }).find((q) => q.bus.id === src.id);
      if (mt && !mt.on) assignSet({ t: "bus", o: dst }, mt, true);
    }
  }
  // what reaches the selected bus (× = switch off / remove) and what it feeds
  function synPanel(host, b, E) {
    div("ac-syn-side-t " + KIND_CLS[b.kind], host, esc(fmt(T("syn.into", "CE QUI ARRIVE DANS {n}"), { n: (b.label || b.id).toUpperCase() })));
    const ins = E.filter((e) => e.to === b.id && !e.ret);
    if (!ins.length) div("ac-empty", host, esc(T("syn.nothing", "Rien n'y arrive.")));
    ins.forEach((e) => {
      const fromN = (DOC.strips || []).concat(DOC.buses || []).find((x) => x.id === e.from) || { id: e.from };
      const r = div("ac-syn-row", host);
      div("ac-syn-dot " + KIND_CLS[e.kind], r);
      div("ac-syn-rn", r, esc(fromN.label || fromN.id) + '<span class="ac-out-sub">' + esc(e.follow ? T("syn.follows", "suivi") : e.route ? T("syn.via_group", "groupe")
        : e.source ? T("syn.source", "source") : (e.send && isAssign(e.send)) ? T("syn.assigned", "affectée") : T("syn.send", "départ")) + "</span>");
      const canOff = (e.send && isAssign(e.send)) || e.source || (e.route && canBuild());
      if (canOff && !e.follow) {
        const x = mk("toggle", div("", r), { label: "×", mode: "momentary", size: "small" });
        x.el.setAttribute("aria-label", T("syn.remove", "Retirer"));
        x.on("change", (on) => { if (!on) return;
          if (e.send) { const pth = "strips." + e.from + ".sends." + e.send.id + ".on"; setAt(DOC, pth, false); sendSet(pth, false); render(); }
          else if (e.source) { const pth = "buses." + b.id + ".sources." + e.from + ".on"; setAt(DOC, pth, false); sendSet(pth, false); render(); }
          else if (e.route) editStructure((nd) => { const g = nd.buses.find((q) => q.id === e.from); g.route_to = (g.route_to || []).filter((q) => q !== b.id); });
        });
      }
    });
    const outs = E.filter((e) => e.from === b.id);
    if (outs.length) {
      div("ac-syn-side-t", host, esc(fmt(T("syn.feeds", "{n} ALIMENTE"), { n: (b.label || b.id).toUpperCase() })));
      const r = div("ac-syn-feeds", host);
      outs.forEach((e) => { const t = (DOC.strips || []).concat(DOC.buses || []).find((x) => x.id === e.to) || { id: e.to };
        div("ac-syn-feed " + KIND_CLS[e.kind], r, esc((e.ret ? T("syn.return_of", "retour de ") : "") + (t.label || t.id))); });
    }
  }

  // ═══ Key / sidechain (0.4.43) ════════════════════════════════════════════════════════════════
  // What the detector of a compressor / gate listens to: itself, another strip or a bus (taken at the end
  // of its chain), or an input port patched in Configuration → Patch. Structure (console.build).
  function keyTargets(o) {
    return (DOC.strips || []).filter((x) => x.id !== o.id).map((x) => ({ value: "s:" + x.id, label: x.label || x.id }))
      .concat((DOC.buses || []).filter((b) => b.id !== o.id && ["group", "master", "aux", "matrix"].indexOf(b.kind) >= 0)
        .map((b) => ({ value: "s:" + b.id, label: (b.label || b.id) + " · " + busKindLabel(b.kind) })));
  }
  function keySelector(host, it, m) {
    const o = it.o, k = m.key || { kind: "self" };
    const cur = k.kind === "signal" ? "s:" + k.src : k.kind === "flow" ? "flow" : "self";
    const row = div("ac-frow", host);
    const sel = mk("select", div("", row), { label: T("key.label", "Key"), value: cur, options: (m.type === "duck" ? [] : [{ value: "self", label: T("key.self", "Propre") }])
      .concat(keyTargets(o)).concat([{ value: "flow", label: T("key.flow", "Prise (grille de patch)") }]) });
    if (!canBuild()) sel.setDisabled(true);
    sel.on("change", (v) => { if (!v || v === cur) return;
      editStructure((nd) => { const n = (nd.strips || []).concat(nd.buses || []).find((x) => x.id === o.id); const e = n && (n.chain || []).find((x) => x.id === m.id);
        if (!e) return false;
        e.key = v === "self" ? { kind: "self" } : v === "flow" ? { kind: "flow", src: "", flow: "", channels: [0] } : { kind: "signal", src: v.slice(2) }; }); });
    if (k.kind === "flow") {
      const port = (DOC.inputs || []).find((x) => x.id === k.src);
      div("ac-out-sub", row, esc(port ? (port.label || port.flow || port.id) + " · " + chText(k.channels || [0]) : T("key.unpatched", "à patcher : Configuration → Patch")));
    }
  }
  function duckerMenu(anchor, it) {
    const o = it.o;
    popMenu(anchor, (o.label || o.id) + " · " + T("ducker.when", "baisser quand… parle"), (DOC.strips || []).filter((x) => x.id !== o.id).map((x) => ({
      label: x.label || x.id, fn: () => build(T("ducker.title", "Ducker") + " " + (o.short || o.label || o.id) + " ← " + (x.short || x.label || x.id), (nd) => {
        const n = nd.strips.find((q) => q.id === o.id); if (!n) return false;
        const c = n.chain = n.chain || [], fi = c.findIndex((e) => e.kind === "mute" || e.kind === "fader");
        const params = {};             // vrai ducker (0.4.70) : profondeur fixe ; coupe-bas du key à 120 Hz (la voix)
        MODS.duck.params.forEach((sp) => { params[sp.k] = sp.def; });
        params.key_hpf = 120;
        c.splice(fi >= 0 ? fi : c.length, 0, { id: rid("m"), kind: "module", type: "duck", key: { kind: "signal", src: x.id }, params });
      }) })));
  }

  // ═══ Construction mode (0.4.33, mockup H) ══════════════════════════════════════════════════
  // A MODE for those who may build (console.build): « + » wherever something can be added — a send
  // to an aux, a module, a direct out, a mix-minus, a strip, a bus, an aux row. Each « + » applies AT
  // ONCE by default (measured 2026-10-16: a rebuild is not audible); « Regrouper les changements »
  // queues them for one Apply instead.
  const CONS = { on: false, batch: false, pending: [] };
  function build(label, fn) {
    if (!canBuild()) { toastErr(T("asg.need_build", "Créer une affectation demande le droit de configurer la console")); return; }
    if (CONS.batch) { CONS.pending.push({ label, fn }); render(); return; }
    editStructure(fn, label);
  }
  function consApply() {
    const todo = CONS.pending.slice();
    if (!todo.length) return;
    CONS.pending = [];
    editStructure((nd) => { let any = false; todo.forEach((p) => { if (p.fn(nd) !== false) any = true; }); return any ? undefined : false; },
      todo.map((p) => p.label).filter(Boolean).join(", "));
  }
  const findIn = (nd, id) => (nd.strips || []).concat(nd.buses || []).find((x) => x.id === id);
  function consBar(bar) {
    if (!canBuild()) return;
    labIconBtn(bar, "build", T("cons.mode_t", "Construction"), () => { CONS.on = !CONS.on; if (!CONS.on) { CONS.pending = []; CONS.batch = false; } closePop(); render(); }, CONS.on);
    if (!CONS.on) return;
    const bt = mk("toggle", div("", bar), { label: T("cons.batch", "Regrouper les changements"), size: "small", value: CONS.batch });
    bt.on("change", (v) => { CONS.batch = !!v; if (!CONS.batch && CONS.pending.length) consApply(); render(); });
  }
  function consPending(host) {
    if (!CONS.on || !CONS.batch || !CONS.pending.length) return;
    const p = div("ac-cons-pend", host);
    div("ac-cons-pend-n", p, esc(fmt(T("cons.pending", "{n} changement(s) en attente"), { n: CONS.pending.length })));
    div("ac-cons-pend-l", p, esc(CONS.pending.map((x) => x.label).join(" · ")));
    const c = mk("toggle", div("", p), { label: T("cancel", "Annuler"), mode: "momentary", size: "small" });
    c.on("change", (on) => { if (on) { CONS.pending = []; render(); } });
    const a = mk("toggle", div("", p), { label: T("cons.apply", "Appliquer"), mode: "momentary", size: "small", tone: "ok" });
    a.on("change", (on) => { if (on) consApply(); });
  }
  // a « + » button in a cell
  function plusBtn(host, label, kindCls, fn) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-plus" + (kindCls ? " " + kindCls : "");
    b.textContent = "+" + (label ? " " + label : "");
    b.setAttribute("aria-label", label || "+");
    b.disabled = PUBLIC || CURDIS;
    b.addEventListener("click", (ev) => fn(ev, b));
    host.appendChild(b);
    return b;
  }
  // ─── Third-party plugins: installed catalogue (listed by the sandboxed host), picker, new element ────────
  let CATALOG = null;
  function pluginName(uri) {
    const c = CATALOG && CATALOG.find((x) => x.uri === uri);
    if (c && c.name) return c.name;
    const tail = String(uri || "").replace(/[#/]+$/, "").split(/[/#:]/).pop();
    return tail || T("mod.plugin", "Plugin");
  }
  async function loadCatalog(refresh) {
    try {
      const r = await getJSON("/plugins/catalog" + (refresh ? "?refresh=1" : ""));
      if (r && Array.isArray(r.plugins)) CATALOG = r.plugins;
      return r;
    } catch (e) { return { plugins: [], error: "unreachable" }; }
  }
  const newPluginEl = (p) => ({ id: rid("m"), kind: "module", type: "plugin",
    params: { uri: p.uri, values: {}, state: "", latency_samples: 0, bypass: false } });
  // FAMILIES (2026-10-17, « sinon on ne s'y retrouve pas ») : the catalogue gives each plugin a `category` (one table:
  // src/lv2_categories.json, evaluated in src/plugin_catalog.py); the picker shows them as chips with counts and
  // groups the list under titles. The last family chosen is kept per browser.
  const PLUG_CATS = ["dynamics", "eq", "reverb", "delay", "modulation", "saturation", "spatial", "channel_strip", "meter", "utility", "generator"];
  const PLUG_CAT_FB = { all: "Toutes", dynamics: "Dynamique", eq: "EQ et filtres", reverb: "Réverbe", delay: "Délai", modulation: "Modulation",
    saturation: "Saturation", spatial: "Spatial", channel_strip: "Channel strip", meter: "Mesure", utility: "Utilitaires", generator: "Générateurs" };
  const plugCatLabel = (c) => T("plug.cat." + c, PLUG_CAT_FB[c] || c);
  const PLUG_CAT_KEY = "ac.plugcat";
  // FORMAT (2026-10-18, « dans la liste, on peut distinguer qui est en quoi ? »): a BADGE on each line, one sober tone per
  // format (ac-plug-fmt--lv2 / --vst3 / --clap, control.css), and a filter by format beside the families when the
  // library holds more than one. The format's name only, never a logo. An entry without `format` is an LV2 one.
  const PLUG_FORMATS = { lv2: "LV2", clap: "CLAP", vst3: "VST3" };
  const PLUG_FMT_ORDER = ["lv2", "vst3", "clap"];
  const plugFmtId = (x) => { const f = String((x && x.format) || "lv2").toLowerCase(); return PLUG_FORMATS[f] ? f : "other"; };
  const plugFormat = (x) => PLUG_FORMATS[(x && x.format) || "lv2"] || String(x.format || "").toUpperCase();
  const plugFmtBadge = (x) => '<span class="ac-plug-fmt ac-plug-fmt--' + plugFmtId(x) + '">' + esc(plugFormat(x)) + "</span>";
  const PLUG_FMT_KEY = "ac.plugfmt";
  const plugFmtGet = () => { try { return localStorage.getItem(PLUG_FMT_KEY) || "all"; } catch (e) { return "all"; } };
  const plugFmtSet = (f) => { try { localStorage.setItem(PLUG_FMT_KEY, f); } catch (e) { /* private window */ } };
  const plugCatGet = () => { try { return localStorage.getItem(PLUG_CAT_KEY) || "all"; } catch (e) { return "all"; } };
  const plugCatSet = (c) => { try { localStorage.setItem(PLUG_CAT_KEY, c); } catch (e) { /* private window */ } };
  // Usable plugins matching the search, counted per family and grouped in the families' order (pure: tested).
  // fmtSel ("all" by default): one format only. fmtCounts = per format, over the search alone (the format chips).
  function pluginGroups(catalog, cat, filter, fmtSel) {
    const f = String(filter || "").trim().toLowerCase();
    const order = PLUG_CATS.slice();
    const found = (catalog || []).filter((x) => x.usable && (!f || ((x.name || "") + " " + (x.uri || "") + " " + (x.vendor || "") + " "
      + plugFormat(x)).toLowerCase().indexOf(f) >= 0));
    const fmtCounts = { all: found.length };
    found.forEach((x) => { const k = plugFmtId(x); fmtCounts[k] = (fmtCounts[k] || 0) + 1; });
    const items = !fmtSel || fmtSel === "all" ? found : found.filter((x) => plugFmtId(x) === fmtSel);
    const counts = { all: items.length };
    items.forEach((x) => { const c = order.indexOf(x.category) >= 0 ? x.category : "utility"; counts[c] = (counts[c] || 0) + 1; });
    const groups = order.filter((c) => counts[c] && (cat === "all" || cat === c)).map((c) => ({ cat: c,
      items: items.filter((x) => (order.indexOf(x.category) >= 0 ? x.category : "utility") === c)
        .sort((a, b) => String(a.name || a.uri).localeCompare(String(b.name || b.uri))) }));
    return { counts, groups, order, fmtCounts };
  }
  // Searchable list of the INSTALLED plugins usable as an insert (audio in and out, features we provide, libraries present).
  function pluginPicker(anchor, title, onPick) {
    // the anchor may live in the pop-over closed just below (« Remplacer… » in a tool): read its place FIRST, or the
    // picker lands in the top-left corner (2026-10-18)
    const r = anchor.getBoundingClientRect();
    closePop();
    POP = div("ac-pop ctl-dense ac-plugpick", document.body);
    const hd = div("ac-plug-head", POP);
    div("ac-pop-t", hd, esc(title));
    const rf = document.createElement("button"); rf.type = "button"; rf.className = "ac-fiche-btn ac-plug-refresh";
    rf.textContent = "↻"; rf.title = T("plug.refresh", "Relire les plugins installés"); rf.setAttribute("aria-label", rf.title);
    hd.appendChild(rf);
    const cats = div("ac-plug-cats", POP);
    cats.setAttribute("role", "tablist");
    const fmts = div("ac-plug-fmts", POP);
    fmts.setAttribute("role", "tablist");
    fmts.setAttribute("aria-label", T("plug.formats", "Formats"));
    const q = document.createElement("input");
    q.type = "search"; q.className = "ac-zinput ac-plug-q"; q.placeholder = T("plug.search", "Rechercher un plugin");
    q.setAttribute("aria-label", q.placeholder);
    POP.appendChild(q);
    const msg = div("ac-out-sub", POP, esc(T("plug.loading", "Lecture des plugins installés…")));
    const list = div("ac-plug-list", POP);
    let cat = plugCatGet(), fsel = plugFmtGet();
    const paint = () => {
      // a format, then a family, remembered but absent from this node's library: everything rather than an empty list
      if (fsel !== "all" && CATALOG && !pluginGroups(CATALOG, "all", "").fmtCounts[fsel]) fsel = "all";
      if (cat !== "all" && CATALOG && !pluginGroups(CATALOG, cat, "", fsel).counts[cat]) cat = "all";
      const g = pluginGroups(CATALOG, cat, q.value, fsel);
      // FORMAT chips: only when the library holds more than one format (one format = nothing to choose)
      fmts.innerHTML = "";
      const present = PLUG_FMT_ORDER.concat(["other"]).filter((k) => CATALOG && pluginGroups(CATALOG, "all", "").fmtCounts[k]);
      fmts.hidden = present.length < 2;
      if (!fmts.hidden) ["all"].concat(present).forEach((k) => {
        const b = document.createElement("button"); b.type = "button";
        b.className = "ac-plug-cat ac-plug-fchip" + (k === fsel ? " on" : "");
        b.dataset.fmt = k;
        b.setAttribute("role", "tab"); b.setAttribute("aria-selected", k === fsel ? "true" : "false");
        const lab = k === "all" ? esc(T("plug.fmt_all", "Tous formats")) : plugFmtBadge({ format: k === "other" ? "?" : k });
        b.innerHTML = '<span class="ac-plug-cat-l">' + lab + '</span><span class="ac-plug-cat-n">' + esc(String(g.fmtCounts[k] || 0)) + "</span>";
        b.addEventListener("click", () => { fsel = k; plugFmtSet(k); paint(); });
        fmts.appendChild(b);
      });
      cats.innerHTML = "";
      ["all"].concat(g.order).forEach((c) => {
        if (c !== "all" && !g.counts[c] && c !== cat) return;          // empty families stay out of the way
        const b = document.createElement("button"); b.type = "button";
        b.className = "ac-plug-cat" + (c === cat ? " on" : "");
        b.dataset.cat = c;
        b.setAttribute("role", "tab"); b.setAttribute("aria-selected", c === cat ? "true" : "false");
        b.innerHTML = '<span class="ac-plug-cat-l">' + esc(plugCatLabel(c)) + '</span><span class="ac-plug-cat-n">' + esc(String(g.counts[c] || 0)) + "</span>";
        b.addEventListener("click", () => { cat = c; plugCatSet(c); paint(); });
        cats.appendChild(b);
      });
      list.innerHTML = "";
      let shown = 0;
      g.groups.forEach((grp) => {
        const h = div("ac-plug-grp", list, esc(plugCatLabel(grp.cat)) + ' <span class="ac-plug-grp-n">' + esc(String(grp.items.length)) + "</span>");
        h.dataset.cat = grp.cat;
        grp.items.slice(0, 400 - shown).forEach((x) => {
          const b = document.createElement("button"); b.type = "button"; b.className = "ac-plug-item";
          b.dataset.cat = grp.cat;
          b.innerHTML = '<span class="ac-plug-name">' + esc(x.name || x.uri) + '</span><span class="ac-plug-io">'
            + esc((x.audio_in === 1 ? T("mono", "mono") : x.audio_in + " → " + x.audio_out) + " · " + fmt(T("plug.n_ctl", "{n} réglage(s)"), { n: x.controls }))
            + "</span>" + plugFmtBadge(x);
          b.title = x.uri;
          b.addEventListener("click", () => { closePop(); onPick(x); });
          list.appendChild(b);
          shown++;
        });
      });
      if (CATALOG) msg.textContent = shown ? "" : (CATALOG.some((x) => x.usable)
        ? T("plug.no_match", "Aucun plugin ne correspond.")
        : T("plug.none", "Aucun plugin installé. La bibliothèque se gère dans Réglages → Plugins audio."));
    };
    q.addEventListener("input", paint);
    const w = Math.min(520, window.innerWidth - 32);
    POP.style.width = w + "px";
    POP.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.left)) + "px";
    POP.style.top = Math.min(window.innerHeight - 120, r.bottom + 6) + "px";
    document.addEventListener("pointerdown", popAway, true);
    // CACHE (2026-10-18) : a list already read paints AT ONCE, no wait; the console keeps its own until the library
    // changes, so a fresh read is cheap. ↻ forces the console to read the installed plugins again.
    const fetchList = (refresh) => loadCatalog(refresh).then((res) => {
      if (!POP || !POP.contains(list)) return;                 // picker closed meanwhile
      if (res && res.error && !(res.plugins || []).length) msg.textContent = T("plug.err." + res.error, T("plug.err", "Catalogue indisponible ({e})")).replace("{e}", res.error);
      rf.disabled = false;
      paint();
    });
    if (CATALOG) paint();
    fetchList(false);
    rf.addEventListener("click", () => { rf.disabled = true; msg.textContent = T("plug.loading", "Lecture des plugins installés…"); fetchList(true); });
    if (!COARSE()) setTimeout(() => q.focus(), 0);   // touch: no keyboard thrown in the operator's face
  }

  // a small menu under an anchor (same pop-over as the assignments)
  function popMenu(anchor, title, items) {
    closePop();
    POP = div("ac-pop ctl-dense", document.body);
    div("ac-pop-t", POP, esc(title));
    const g = div("ac-asg-grid", POP);
    items.forEach((it) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-asg-btn" + (it.cls ? " " + it.cls + " on" : "");
      b.textContent = it.label; b.addEventListener("click", () => { closePop(); it.fn(); }); g.appendChild(b); });
    const r = anchor.getBoundingClientRect(), w = Math.min(440, window.innerWidth - 32);
    POP.style.width = w + "px";
    POP.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.left)) + "px";
    POP.style.top = Math.min(window.innerHeight - 60, r.bottom + 6) + "px";
    document.addEventListener("pointerdown", popAway, true);
  }
  const MOD_TYPES = ["filter", "eq4", "comp", "gate", "limiter", "limiter_tp", "gain", "delay"];
  function consAddModule(anchor, it) {
    const o = it.o;
    popMenu(anchor, (o.label || o.id) + " · " + T("cons.add_mod", "Ajouter un traitement"), MOD_TYPES.filter((t) => MODS[t]).map((t) => ({ label: MOD_LABEL(t), fn: () =>
      build(MOD_LABEL(t) + " → " + (o.short || o.label || o.id), (nd) => {
        const n = findIn(nd, o.id); if (!n) return false;
        const spec = MODS[t], params = {};
        if (spec.bands) spec.bands.forEach((b) => { params[b] = {}; spec.params.forEach((sp) => { params[b][sp.k] = sp.def; }); });
        else spec.params.forEach((sp) => { params[sp.k] = sp.def; });
        const c = n.chain = n.chain || [], fi = c.findIndex((e) => e.kind === "mute" || e.kind === "fader");   // before mute / fader: pre-fader processing
        c.splice(fi >= 0 ? fi : c.length, 0, { id: rid("m"), kind: "module", type: t, params });
      }) })).concat([{ label: T("mod.plugin_add", "Plugin…"), fn: () =>
      pluginPicker(anchor, (o.label || o.id) + " · " + T("mod.plugin_add", "Plugin…"), (pl) =>
        build(pluginName(pl.uri) + " → " + (o.short || o.label || o.id), (nd) => {
          const n = findIn(nd, o.id); if (!n) return false;
          const c = n.chain = n.chain || [], fi = c.findIndex((e) => e.kind === "mute" || e.kind === "fader");
          c.splice(fi >= 0 ? fi : c.length, 0, newPluginEl(pl));
        })) }]));
  }
  function consAddSend(it, bus) {
    const o = it.o;
    build(T("cons.send", "Départ") + " " + (o.short || o.label || o.id) + " → " + (bus.label || bus.id), (nd) => {
      const n = findIn(nd, o.id); if (!n || (n.sends || []).some((x) => x.bus === bus.id)) return false;
      const c = n.chain || [];
      (n.sends = n.sends || []).push({ id: rid("x"), bus: bus.id, after: c.length ? c[c.length - 1].id : "input", level_db: -120, on: true });
    });
  }
  function consAddDirect(it) {
    const o = it.o;
    build("Direct Out → " + (o.short || o.label || o.id), (nd) => { const n = findIn(nd, o.id); if (!n) return false;
      const c = n.chain || [];
      (n.direct_outs = n.direct_outs || []).push({ id: rid("d"), label: "", after: c.length ? c[c.length - 1].id : "input", chain: [], compensation: "aligned" }); });
  }
  function consAddNm(it) {
    const o = it.o;
    build("N-1 → " + (o.short || o.label || o.id), (nd) => { const n = findIn(nd, o.id), m1 = (nd.buses || []).find((b) => b.kind === "master");
      if (!n || n.mixminus_out || !m1) return false;
      const bid = freshId("b", idsOf(nd));
      nd.buses.push({ id: bid, kind: "mixminus", label: "N-1 " + (o.short || o.label || o.id), short: "", width: m1.width || 2, follow: m1.id });
      n.mixminus_out = { bus: bid, chain: [], compensation: "minimal", talk: false }; });
  }
  function consAddBus(anchor) {
    popMenu(anchor, T("cons.add_bus", "Ajouter un bus"), ["group", "master", "aux", "matrix"].map((k) => ({ label: busKindLabel(k), cls: KIND_CLS[k],
      fn: () => (CONS.batch ? build(busKindLabel(k), (nd) => { addBusTo(nd, k, 2); }) : addBus(k, 2)) })));
  }
  // addStrips() on a given draft (batch mode): one muted mono strip assigned to the first master
  function addStripTo(nd) {
    const taken = idsOf(nd), master = (nd.buses || []).find((b) => b.kind === "master");
    const label = seriesLabels(T("cfg.strip_tpl", "Entrée {n}"), 1, nd.strips)[0];
    const st = { id: freshId("s", taken), label, short: "", width: 1, input: { kind: "flow", flow: "", channels: [0] },
      chain: fixedChain(taken, ["trim", "mute", "fader", "pan"], true), sends: [], direct_outs: [], mixminus_out: null };
    if (master) st.sends.push({ id: freshId("x", taken), bus: master.id, after: mixTap(st), level_db: 0 });
    nd.strips.push(st);
  }
  // addBus() on a given draft (batch mode): same rules
  function addBusTo(nd, kind, w) {
    const taken = idsOf(nd), masters = nd.buses.filter((b) => b.kind === "master");
    const label = seriesLabels(busKindLabel(kind).toUpperCase() + " {n}", 1, nd.buses)[0];
    const b = { id: freshId("b", taken), kind, label, short: "", width: w, chain: fixedChain(taken, ["mute", "fader"], false), output: true, expose: false };
    if (kind === "group") b.route_to = masters.slice(0, 1).map((m) => m.id);
    if (kind === "matrix") b.sources = [];
    let at = -1; nd.buses.forEach((x, k) => { if (x.kind === kind) at = k; });
    nd.buses.splice(at < 0 ? nd.buses.length : at + 1, 0, b);
  }

  // ═══ Detached panel (0.4.31) ══════════════════════════════════════════════════════════════
  // The strip panel in a window of its own (2nd screen), served by the orchestrator (/plugin-window,
  // ui.windows). Both windows talk over a BroadcastChannel per console: the main one tells which strip
  // is selected, the detached one follows it unless LOCKED, and says when it attaches back or closes.
  const FW = { ch: null, detached: false, locked: false, ref: null, sent: undefined, watch: null };
  function fwPost(m) { try { if (FW.ch) FW.ch.postMessage(m); } catch (e) { /* channel gone */ } }
  function fwOpen() {
    if (FW.ch || typeof BroadcastChannel === "undefined" || PUBLIC) return;
    FW.ch = new BroadcastChannel("ac-fiche-" + VMID);
    FW.ch.onmessage = (ev) => {
      const m = ev.data || {};
      if (WIN) {
        if (m.t === "sel" && !FW.locked && m.id && m.id !== CUR) { CUR = m.id; render(); }
        else if (m.t === "attach_req") window.close();
        else if (m.t === "hello") fwPost({ t: "ready" });      // a main window (re)opened: it learns we are here
        return;
      }
      if (m.t === "ready") { FW.detached = true; FW.sent = undefined; fwSendSel(true); render(); }
      else if (m.t === "attach" || m.t === "closed") { FW.detached = false; DOCK_OPEN = true; render(); }
      else if (m.t === "sel" && m.id && m.id !== CUR) { CUR = m.id; render(); }     // ◀ ▶ in the detached panel
    };
    if (!WIN) fwPost({ t: "hello" });                         // a detached panel already open answers « ready »
    if (WIN) {
      fwPost({ t: "ready" });
      window.addEventListener("pagehide", () => fwPost({ t: "closed" }));
    }
  }
  function fwClose() { try { if (FW.ch) FW.ch.close(); } catch (e) { /* ignored */ } FW.ch = null; clearInterval(FW.watch); FW.watch = null; }
  function fwSendSel(force) { if (FW.ch && (force || FW.sent !== CUR)) { FW.sent = CUR; fwPost({ t: "sel", id: CUR }); } }
  async function openFicheWindow() {
    const url = "/plugin-window/" + VMID + "?view=fiche";
    const w = window.open(url, "ac-fiche-" + VMID, "popup,width=1180,height=820");
    if (!w) { toastErr(T("fw.blocked", "Fenêtre bloquée par le navigateur : autorisez les fenêtres de cette page")); return; }
    FW.ref = w; FW.detached = true; render();
    clearInterval(FW.watch);       // closed without saying so (crash, killed tab): the panel comes back
    FW.watch = setInterval(() => { if (FW.ref && FW.ref.closed) { clearInterval(FW.watch); FW.watch = null; FW.ref = null; if (FW.detached) { FW.detached = false; DOCK_OPEN = true; render(); } } }, 1000);
    // 2nd screen: Window Management API (Chrome, Edge) — best effort, never on iPad
    try {
      if ("getScreenDetails" in window) {
        const sd = await window.getScreenDetails();
        const other = sd.screens.find((x) => x !== sd.currentScreen);
        if (other && !w.closed) { w.moveTo(other.availLeft, other.availTop); w.resizeTo(other.availWidth, other.availHeight); }
      }
    } catch (e) { /* permission refused: the window stays where the browser put it */ }
  }
  function renderFicheWin() {
    const host = div("ac-fwin", ELV);
    if (!CUR || !findItem(CUR)) {
      const it0 = itemsOf()[0];
      if (it0) CUR = it0.o.id;
    }
    if (!CUR) { div("ac-empty", host, esc(T("fw.empty", "Sélectionnez une tranche dans la console."))); return; }
    renderFiche(host);
  }

  // ═══ Multi-select (0.4.30) ═════════════════════════════════════════════════════════════════
  // A MODE: while on, touching a strip's number adds it to / removes it from the selection instead of
  // opening its panel; the action bar acts on every selected strip the user may operate. Named
  // selections are stored by the orchestrator like the layouts (mine | shared with console.build).
  const MULTI = { on: false, sel: [], mine: [], shared: [], canShare: false, naming: false };
  async function loadSelections() {
    const u = orch("/selections");
    if (!u) return;
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (r.ok) { const j = await r.json(); MULTI.mine = j.mine || []; MULTI.shared = j.shared || []; MULTI.canShare = !!j.can_share; }
    } catch (e) { /* named selections unavailable: the mode still works */ }
  }
  async function saveSelections(which, list) {
    const u = orch("/selections");
    if (!u) return false;
    const r = await fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ which, selections: list }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toastErr(T("multi.err." + (j.error_code || "save"), T("multi.err.save", "Sélection non enregistrée"))); return false; }
    MULTI[which] = j.selections || [];
    return true;
  }
  function setMulti(on) { MULTI.on = on; MULTI.naming = false; if (!on) MULTI.sel = []; render(); }
  function toggleMember(id) {
    const i = MULTI.sel.indexOf(id);
    if (i >= 0) MULTI.sel.splice(i, 1); else MULTI.sel.push(id);
    render();
  }
  // targets = selected items that still exist and that this user may operate
  function multiTargets() {
    const all = itemsOf();
    return MULTI.sel.map((id) => all.find((x) => x.o.id === id)).filter((x) => x && canOperate(x.o.id));
  }
  function multiBar(bar) {
    labIconBtn(bar, "multi", T("multi.mode_t", "Sélection multiple"), () => setMulti(!MULTI.on), MULTI.on, T("multi.mode_short", "Multi-sélection"));
    if (!MULTI.on) return;
    const saved = MULTI.mine.map((x) => ({ x, which: "mine" })).concat(MULTI.shared.map((x) => ({ x, which: "shared" })));
    if (saved.length) div("ac-multi-k", bar, esc(T("multi.saved", "Sélections")));
    saved.forEach(({ x, which }) => {
      const w = div("ac-multi-chip" + (which === "shared" ? " ac-multi-chip--shared" : ""), bar);
      const b = document.createElement("button");
      b.type = "button"; b.className = "ac-multi-pick"; b.textContent = x.name;
      b.title = which === "shared" ? T("multi.shared", "Partagée par la console") : T("multi.mine", "Personnelle");
      b.addEventListener("click", () => { const ids = itemsOf().map((i) => i.o.id); MULTI.sel = x.members.filter((m) => ids.indexOf(m) >= 0); render(); });
      w.appendChild(b);
      if (which === "mine" || MULTI.canShare) {
        const del = document.createElement("button");
        del.type = "button"; del.className = "ac-multi-del"; del.textContent = "×";
        del.setAttribute("aria-label", fmt(T("multi.delete", "Supprimer la sélection {n}"), { n: x.name }));
        del.addEventListener("click", async () => { if (await saveSelections(which, MULTI[which].filter((y) => y.id !== x.id))) render(); });
        w.appendChild(del);
      }
    });
    if (MULTI.sel.length && orch("/selections")) {
      if (!MULTI.naming) {
        const sv = mk("toggle", div("", bar), { label: "+ " + T("multi.save", "Enregistrer"), mode: "momentary", size: "small" });
        sv.on("change", (on) => { if (on) { MULTI.naming = true; render(); } });
      } else {
        const f = div("ac-multi-name", bar);
        const inp = document.createElement("input");
        inp.type = "text"; inp.maxLength = 60; inp.className = "ac-zinput"; inp.placeholder = T("multi.name", "Nom de la sélection");
        inp.setAttribute("aria-label", T("multi.name", "Nom de la sélection"));
        f.appendChild(inp);
        const go = async (which) => {
          const name = inp.value.trim();
          if (!name) { inp.focus(); return; }
          const sel = { id: rid("sel"), name, members: MULTI.sel.slice() };
          if (await saveSelections(which, MULTI[which].concat([sel]))) { MULTI.naming = false; render(); }
        };
        const a = mk("toggle", div("", f), { label: T("multi.save_mine", "Pour moi"), mode: "momentary", size: "small" });
        a.on("change", (on) => { if (on) go("mine"); });
        if (MULTI.canShare) {
          const b2 = mk("toggle", div("", f), { label: T("multi.save_shared", "Pour la console"), mode: "momentary", size: "small" });
          b2.on("change", (on) => { if (on) go("shared"); });
        }
        const c = mk("toggle", div("", f), { label: T("cancel", "Annuler"), mode: "momentary", size: "small" });
        c.on("change", (on) => { if (on) { MULTI.naming = false; render(); } });
        requestAnimationFrame(() => inp.focus());
      }
    }
  }
  // One action applied to every target; `fn(it, base, o)` returns true when it did something.
  function multiDo(fn) {
    const ts = multiTargets();
    let n = 0;
    ts.forEach((it) => { if (fn(it, baseOf(it), it.o)) n++; });
    const skipped = MULTI.sel.length - ts.length;
    if (skipped > 0) toastErr(fmt(T("multi.skipped", "{n} sans droit d'exploitation : ignorée(s)"), { n: skipped }));
    syncAll();
    return n;
  }
  const clampDb = (v, sp) => Math.max(WIRE_FLOOR, Math.min(sp.max, Math.round(v * 10) / 10));
  function multiPanel(host) {
    const ts = multiTargets(), p = div("ac-multi ctl-dense", host);
    const head = div("ac-multi-head", p);
    div("ac-multi-n", head, esc(fmt(T("multi.count", "{n} sélectionnée(s)"), { n: MULTI.sel.length })));
    div("ac-multi-names", head, esc(ts.map((x) => x.o.short || x.o.label || x.o.id).join(" · ")));
    if (!MULTI.sel.length) { div("ac-multi-hint", p, esc(T("multi.hint", "Touchez les numéros des tranches à ajouter à la sélection."))); return; }
    const clr = mk("toggle", div("ac-multi-clr", head), { label: T("multi.clear", "Tout désélectionner"), mode: "momentary", size: "small" });
    clr.on("change", (on) => { if (on) { MULTI.sel = []; render(); } });
    const groups = div("ac-multi-groups", p);
    const group = (title) => { const g = div("ac-multi-g", groups); div("ac-multi-gt", g, esc(title)); return div("ac-multi-gb", g); };
    const btn = (host2, label, tone, fn) => { const b = mk("toggle", div("", host2), { label, mode: "momentary", tone }); b.on("change", (on) => { if (on) fn(); }); };
    const mute = (on) => multiDo((it, base, o) => {
      const m = elOf(o, "mute"); if (!m) return false;
      setAt(DOC, base + ".chain." + m.id + ".params.on", on); mutePending[o.id] = Date.now();
      post("/mute", { id: o.id, on }).then((r) => { if (writeRefused(r)) fetchDoc(true); else if (!r.ok) { toastErr(T("err.mute", "Mute refusé")); fetchDoc(true); } });
      return true;
    });
    let g = group(T("multi.g.cut", "COUPURE"));
    btn(g, FIXED_LABEL("mute").toUpperCase(), "danger", () => mute(true));
    btn(g, T("multi.unmute", "Rétablir"), null, () => mute(false));
    const lb = listenBus();
    if (lb) {
      g = group(T("multi.g.listen", "ÉCOUTE"));
      const pfl = (on) => { if (on) soloClearExcept(lb, new Set(MULTI.sel)); return pflDo(on); };
      const pflDo = (on) => multiDo((it, base, o) => { if (it.t !== "strip" && ["group", "master", "aux", "matrix"].indexOf(o.kind) < 0) return false;
        const pth = soloPath(lb, o.id); setAt(DOC, pth, on); sendSet(pth, on); return true; });
      btn(g, "PFL", "warn", () => pfl(true));
      btn(g, T("multi.unpfl", "Retirer PFL"), null, () => pfl(false));
    }
    if (ts.some((x) => x.t === "strip")) {
      g = group(T("multi.g.input", "ENTRÉE"));
      const ab = (v) => multiDo((it, base) => { if (it.t !== "strip") return false; setAt(DOC, base + ".input_active", v); sendSet(base + ".input_active", v); return true; });
      btn(g, T("multi.all_a", "Toutes sur A"), "ok", () => ab("a"));
      btn(g, T("multi.all_b", "Toutes sur B"), null, () => ab("b"));
    }
    if (ts.some((x) => x.o.gen)) {
      g = group(T("multi.g.ident", "IDENTIFIER"));
      const gen = (sig) => multiDo((it, base, o) => {
        if (!o.gen) return false;
        if (sig) { setAt(DOC, base + ".gen.sig", sig); sendSet(base + ".gen.sig", sig); if (sig === "voice") identPush(o.id, true); }
        setAt(DOC, base + ".gen.on", !!sig); sendSet(base + ".gen.on", !!sig);
        return true;
      });
      btn(g, T("multi.gen_tone", "GÉN 1 kHz"), "warn", () => gen("tone"));
      if (TTS_OK !== false) btn(g, T("multi.gen_voice", "Voix"), null, () => gen("voice"));
      btn(g, T("multi.gen_off", "Couper"), null, () => gen(null));
    }
    if (vcaList().length && canBuild()) {
      g = group(T("vca.assign", "AFFECTER À UN VCA"));
      const ids = ts.filter(vcaCanMember).map((x) => x.o.id);
      vcaList().forEach((v) => btn(g, v.short || v.label || v.id, null, () => assignVca(ids, v.id)));   // tous dedans, ou tous dehors s'ils y sont
      btn(g, T("vca.none", "— aucun"), null, () => assignVca(ids, null));
    }
    g = group(T("multi.g.level", "NIVEAU · RELATIF"));
    const lvl = (d) => multiDo((it, base, o) => {
      const f = elOf(o, "fader"); if (!f) return false;
      const pth = base + ".chain." + f.id + ".params.gain_db", cur = getAt(DOC, pth);
      if (typeof cur !== "number" || cur <= WIRE_FLOOR) return false;     // −∞ stays −∞: a relative move never opens a closed fader
      const v = clampDb(cur + d, SP_FADER); setAt(DOC, pth, v); sendSet(pth, v); return true;
    });
    [-3, -1, 1, 3].forEach((d) => btn(g, (d > 0 ? "+" : "−") + Math.abs(d) + " dB", null, () => lvl(d)));
    (DOC.buses || []).filter((b) => b.kind === "aux").forEach((b) => {
      if (!ts.some((x) => (x.o.sends || []).some((q) => q.bus === b.id))) return;
      g = group(fmt(T("multi.g.send", "DÉPART {b} · RELATIF"), { b: (b.label || b.id).toUpperCase() }));
      const snd = (d) => multiDo((it, base, o) => {
        const x = (o.sends || []).find((q) => q.bus === b.id); if (!x) return false;
        const pth = base + ".sends." + x.id + ".level_db", cur = getAt(DOC, pth);
        if (typeof cur !== "number" || cur <= WIRE_FLOOR) return false;
        const v = clampDb(cur + d, SP_SEND); setAt(DOC, pth, v); sendSet(pth, v); return true;
      });
      [-3, 3].forEach((d) => btn(g, (d > 0 ? "+" : "−") + Math.abs(d) + " dB", null, () => snd(d)));
    });
  }

  // ═══ BYPASS WITHOUT OPENING (2026-10-18) ═══ « un raccourci pour bypasser un plugin directement, sans avoir besoin de
  // l'ouvrir… Maj+Clic… aussi sur un EQ, ou autre » (operator). Every processing element of a strip — module (EQ,
  // filter, dynamics, delay, plugin… : params.bypass) or external insert (params.on) — wherever it is drawn (Console
  // view chips / curves / histories / plugin buttons, Classic view heads / curve / insert rows, Ordre du signal blocks,
  // fiche chips): SHIFT + CLICK toggles it through the same live /set as its own switch (journalled like it), instead
  // of opening, selecting or switching anything else; a plain click is unchanged. Shift is free on these elements:
  // multi-selection uses it elsewhere (Configuration minis, synoptic, arrangements — no processing chip there) and the
  // knobs keep it for their fine mode (a knob's push already bypasses). TOUCH (no Shift): where a touch OPENS a tool,
  // a LONG PRESS — or a right click — offers « Bypass / Rétablir » and « Ouvrir les réglages » (the GÉN idiom); where
  // a touch already toggles (Classic view heads, fiche chips) nothing else is needed; in Ordre du signal a long press
  // picks the block up (drag), so there the tap selects and the panel's IN switch is one touch away.
  // A bypassed element carries `ac-byp` (+ data-byp « BYP ») in every view; control.css draws it.
  const bypPath = (base, e) => base + ".chain." + e.id + ".params." + (e.kind === "insert" ? "on" : "bypass");
  function isBypassed(base, e) { const v = getAt(DOC, bypPath(base, e)); return e.kind === "insert" ? v === false : !!v; }
  const isProc = (e) => !!e && (e.kind === "insert" || e.kind === "module");
  const procName = (o, e) => e.kind === "module" && e.type === "plugin" ? (pluginName((e.params || {}).uri) || "PLUG")
    : e.kind === "insert" ? insName(o, e) : MOD_LABEL(e.type);
  function toggleBypass(it, e) {
    if (PUBLIC || !it || !isProc(e)) return false;
    const o = it.o, name = procName(o, e) + " · " + (o.short || o.label || o.id);
    if (!canOperate(o.id)) { toastErr(fmt(T("byp.denied", "Hors de vos zones : {name} reste tel quel"), { name })); return false; }
    const base = baseOf(it), p = bypPath(base, e), was = isBypassed(base, e), v = e.kind === "insert" ? was : !was;
    setAt(DOC, p, v); syncAll();               // painted before the write is pending (a pending path is not re-synced)
    sendSet(p, v);
    TOAST(fmt(was ? T("byp.restored", "{name} : rétabli") : T("byp.bypassed", "{name} : bypassé"), { name }), "success");
    return true;
  }
  // `e`: the element, or a function returning it (Classic view: the instance 1 · 2 picked). `open`: what a plain
  // touch opens there (null = a touch already toggles, or a long press is taken by a drag) — it gets the touch menu.
  function bypassable(el, it, e, open) {
    if (!el || !it || !e) return el;
    const E = typeof e === "function" ? e : () => e;
    el.classList.add("ac-bypg");
    const paint = () => { const x = E(), on = isProc(x) && isBypassed(baseOf(it), x);
      el.classList.toggle("ac-byp", on);
      if (on) el.dataset.byp = T("byp.mark", "BYP"); else delete el.dataset.byp; };
    paint(); SYNC.push(paint);
    if (PUBLIC) return el;
    let lp = null, x0 = 0, y0 = 0;
    // capture: before the element's own click (open a tool, select a block, flip a switch)
    el.addEventListener("click", (ev) => {
      if (lp === "fired") { ev.preventDefault(); ev.stopImmediatePropagation(); lp = null; return; }
      if (!ev.shiftKey) return;
      ev.preventDefault(); ev.stopImmediatePropagation();
      toggleBypass(it, E());
    }, true);
    if (!open) return el;
    const menu = () => { const x = E(); if (!isProc(x)) return;
      popMenu(el, procName(it.o, x) + " · " + (it.o.short || it.o.label || it.o.id), [
        { label: isBypassed(baseOf(it), x) ? T("byp.menu_restore", "Rétablir") : T("byp.menu_bypass", "Bypass"), fn: () => toggleBypass(it, E()) },
        { label: T("byp.menu_open", "Ouvrir les réglages"), fn: open }]); };
    const stop = () => { if (lp && lp !== "fired") clearTimeout(lp); if (lp !== "fired") lp = null; };
    el.addEventListener("contextmenu", (ev) => { ev.preventDefault(); menu(); });
    el.addEventListener("pointerdown", (ev) => {
      if (lp === "fired") lp = null;
      if (ev.pointerType === "mouse") return;
      x0 = ev.clientX; y0 = ev.clientY; stop();
      lp = setTimeout(() => { lp = "fired"; menu(); }, BYP_HOLD_MS);
    });
    el.addEventListener("pointermove", (ev) => { if (lp && lp !== "fired" && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 10) stop(); });
    ["pointerup", "pointercancel", "pointerleave"].forEach((t) => el.addEventListener(t, stop));
    return el;
  }
  const BYP_HOLD_MS = 550;                     // same hold as GÉN's menu
  // ═══ END BYPASS WITHOUT OPENING

  // ─── One row's cell for one strip / bus ──────────────────────────────────────────────────────
  const modOf =(o, type) => (o.chain || []).find((e) => e.kind === "module" && e.type === type);
  const GR_FIELD = { comp: "comp_db", gate: "gate_db", duck: "duck_db", limiter: "lim_db", limiter_tp: "lim_db" };   // TP : sa réduction par module (modules[id]) ; lim_db = le plus fort des deux limiteurs
  const CHIP = { eq4: "EQ", comp: "COMP", gate: "GATE", duck: "DUCK", limiter: "LIM", limiter_tp: "LIM TP", filter: "HPF", plugin: "PLUG" };
  // Puce d'un module. DANS UNE TRANCHE (`fromStrip`) en mode popup : un toucher ouvre l'outil dans un popup (l'état
  // marche / arrêt se règle dedans). Dans un panneau (fiche, popup) : l'interrupteur marche / arrêt du module.
  // the FORMAT of an inserted plugin, from its URI (the host's own rule, plugin.rs:format_of): « PLUG · VST3 » on its chip
  const plugFmtOfUri = (uri) => { const u = String(uri || ""); return u.indexOf("urn:bobistudio:test:") === 0 ? ""
    : u.indexOf("clap:") === 0 ? "CLAP" : u.indexOf("vst3:") === 0 ? "VST3" : u ? "LV2" : ""; };
  function chipOf(host, it, base, m, section, fromStrip) {
    const pf = m.type === "plugin" ? plugFmtOfUri((m.params || {}).uri) : "";
    const bp = base + ".chain." + m.id + ".params.bypass", label = T("chip." + m.type, CHIP[m.type]) + (pf ? " · " + pf : "");
    if (fromStrip && toolMode() === "popup" && !WIN) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ctl-push ctl-push--led ctl-push--small ctl-push--ok ac-chipbtn";   // l'habillage du catalogue : l'état se lit sur aria-pressed
      const sp = document.createElement("span"); sp.textContent = label; b.appendChild(sp);
      const paint = () => { const off = !!getAt(DOC, bp);
        attrIf(b, "aria-pressed", off ? "false" : "true");
        attrIf(b, "aria-label", label + " · " + (off ? T("state.off", "inactif") : T("state.on", "actif")) + " · " + T("tool.open", "ouvrir les réglages")); };
      paint(); SYNC.push(paint);
      bypassable(b, it, m, () => toolOpen(b, it, section, m));
      b.addEventListener("click", () => toolOpen(b, it, section, m));
      div("", host).appendChild(b);
      return;
    }
    const cw = bypassable(div("", host), it, m, null);
    const ch = bindParam("toggle", cw, { label, size: "small", tone: "ok" }, bp, SP_IN);
    if (!TOOL.building) ch.on("change", () => { CUR = it.o.id; DOCK_OPEN = true; FICHE.jump = section; setTimeout(render, 150); });
  }

  // ═══ Mode popup (2026-10-17) ══════════════════════════════════════════════════════════════════
  // Toucher un outil dans une tranche (puce EQ / COMP / GATE…, mini-courbe) ouvre CET outil dans un popup ancré, avec
  // ses vrais réglages — les mêmes fonctions que la fiche (ficheEq, ficheDyn, fichePlugin) : un seul code pour les
  // commandes. « Fiche complète » bascule sur le panneau latéral. Choix par navigateur (localStorage), popup par
  // défaut ; la fenêtre décrochée (WIN) reste en fiche. Le popup est reconstruit après un rendu (ses commandes
  // vivent dans les registres du rendu).
  const TOOL = { cur: null, rect: null, building: false };
  function toolMode() { try { return localStorage.getItem("ac.touch_mode") === "fiche" ? "fiche" : "popup"; } catch (e) { return "popup"; } }
  function setToolMode(v) { try { localStorage.setItem("ac.touch_mode", v); } catch (e) { /* private window */ } closePop(); render(); }
  function toolOpen(anchor, it, sec, m) {
    if (toolMode() !== "popup" || WIN) { CUR = it.o.id; DOCK_OPEN = true; FICHE.jump = sec; render(); return; }
    TOOL.cur = { id: it.o.id, t: it.t, sec, mid: m && m.id };
    TOOL.rect = anchor.getBoundingClientRect();
    toolBuild();
  }
  function toolTitle(sec, o, m) {
    if (sec === "eq" || sec === "flt") return toolLabel(sec);
    if (sec === "plug") return pluginName(((m || {}).params || {}).uri);
    if (sec === "sends") return T("fiche.aux", "Aux");
    if (sec === "outs") return T("fiche.outs", "Sorties");
    if (sec === "hist") return T("hist.title", "Historique du niveau");
    if (sec === "automix") return T("automix.title", "Mixage automatique");
    return m ? MOD_LABEL(m.type) : "";
  }
  function toolBuild() {
    closePop(true);
    const c = TOOL.cur, it = c && findItem(c.id);
    if (!it) { TOOL.cur = null; return; }
    const o = it.o, base = baseOf(it), m = c.mid ? (o.chain || []).find((e) => e.id === c.mid) : null;
    if (c.mid && !m) { TOOL.cur = null; return; }               // le module a disparu (structure changée)
    // filtre / EQ 4 bandes : l'outil touché, et lui seul (deux outils distincts, 2026-10-17) ; aucun → pas de popup vide
    const tsec = c.sec === "eq" || c.sec === "flt" ? toolSections(o).find((t) => t.k === c.sec && (!c.mid || t.m.id === c.mid)) : null;
    if ((c.sec === "eq" || c.sec === "flt") && !tsec) { TOOL.cur = null; return; }
    POP = div("ac-pop ac-toolpop ctl-dense", document.body);
    POP.setAttribute("role", "dialog");
    const ttl = (o.label || o.id) + " · " + toolTitle(c.sec, o, m);
    POP.setAttribute("aria-label", ttl);
    const head = div("ac-toolpop-h", POP);
    div("ac-pop-t", head, esc(ttl));
    div("ac-top-sp", head);
    const full = document.createElement("button");
    full.type = "button"; full.className = "ac-fiche-btn ac-fiche-btn--wide"; full.textContent = T("tool.full", "Fiche complète");
    full.addEventListener("click", () => { const sec = c.sec; closePop(); CUR = o.id; DOCK_OPEN = true; FICHE.jump = sec; render(); });
    head.appendChild(full);
    const x = document.createElement("button");
    x.type = "button"; x.className = "ac-fiche-btn"; x.textContent = "✕"; x.setAttribute("aria-label", T("close", "Fermer"));
    x.addEventListener("click", () => closePop());
    head.appendChild(x);
    const body = div("ac-toolpop-b", POP);
    TOOL.building = true; CURDIS = !canOperate(o.id);
    try {
      if (tsec && tsec.k === "flt") ficheFilter(body, it, base, tsec.m);
      else if (tsec) ficheEq(body, it, base, tsec.m);
      else if (c.sec === "plug" && m) fichePlugin(body, it, base, m);
      else if (c.sec === "outs") ficheOutputs(body, it, base);
      else if (c.sec === "hist") histPanel(body, o.id);
      else if (c.sec === "automix") { ficheAutomix(body, it); if (o.automix) amGainLine(div("ac-frow ac-frow--wrap ac-amcell", body), o); }
      else if (c.sec === "sends") {
        const r = div("ac-frow ac-frow--wrap", body);
        (o.sends || []).filter((q) => !isAssign(q) && !q.mirror).forEach((q) => bindSend(div("", r), base, q, busLabel(q.bus)));
        auxMissing(body, it);
      } else if (m) ficheDyn(body, it, base, m);
    } finally { TOOL.building = false; CURDIS = false; }
    // placement : à droite de l'outil touché, sinon à gauche, sinon dessous ; toujours dans l'écran
    const vw = window.innerWidth, vh = window.innerHeight, w = Math.min(560, vw - 32), r = TOOL.rect || { left: 16, right: 16, top: 80, bottom: 80 };
    POP.style.width = w + "px";
    let left = r.right + 10;
    if (left + w > vw - 16) left = r.left - w - 10;
    if (left < 16) left = Math.max(16, Math.min(vw - w - 16, r.left));
    POP.style.left = left + "px";
    POP.style.maxHeight = (vh - 32) + "px";
    const h = POP.offsetHeight;
    POP.style.top = Math.max(16, Math.min(vh - h - 16, r.top - 20)) + "px";
    document.addEventListener("pointerdown", popAway, true);
    document.addEventListener("keydown", popEsc);
    syncAll();
  }
  // Gain reduction of ONE module (engine ≥ 0.4.28), else the strip's per-type field (older engine).
  function grOfMeter(g, field, mod) {
    const md = mod && g.modules && g.modules[mod];
    const ch = md ? md.gr_db_ch : g[field.replace("_db", "_db_ch")], tot = md ? md.gr_db : g[field];
    return Math.abs(Array.isArray(ch) && ch.length ? Math.max.apply(null, ch.map(Math.abs)) : (tot || 0));
  }
  function grOf(host, it, m) {
    const g = mk("grmeter", div("", host), { orientation: "horizontal", max: 20, readout: false, ticks: [] });
    METERS.push({ inst: g, kind: it.t, id: it.o.id, field: GR_FIELD[m.type], gr: true, mod: m.id });
  }
  // Historique de réduction de gain d'UN module, en miniature (vue d'ensemble) ; un toucher ouvre l'outil.
  function histOf(host, it, m) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-mini-hist";
    b.setAttribute("aria-label", MOD_LABEL(m.type) + " · " + T("fiche.gr", "Réduction de gain") + " · " + T("tool.open", "ouvrir les réglages"));
    bypassable(b, it, m, () => toolOpen(b, it, "dyn", m));
    b.addEventListener("click", () => toolOpen(b, it, "dyn", m));
    host.appendChild(b);
    const field = GR_FIELD[m.type];
    GRAPHS.push((st) => {
      const mt = ((st.meters || {})[it.t === "bus" ? "buses" : "strips"] || {})[it.o.id];
      const a = grHistory(it.o.id, m.id, mt ? grOfMeter(mt, field, m.id) : 0, st), n = a.length;
      const pts = a.map((v, i) => (i * 200 / (HIST_N - 1)).toFixed(1) + " " + (Math.min(20, v) * 2.5).toFixed(1));
      b.innerHTML = '<svg viewBox="0 0 200 50" preserveAspectRatio="none" aria-hidden="true"><path class="ac-gr-hist" d="M0 0 L' + pts.join(" L") + " L" + ((n - 1) * 200 / (HIST_N - 1)).toFixed(1) + ' 0 Z"/></svg>';
    });
  }
  // Départs aux en barres : UNE ligne par bus aux de la console, dans le même ordre pour toutes les tranches (on voit
  // d'un coup d'œil qui va dans quel aux) ; ligne vide = pas de départ. Un toucher ouvre les rotatifs (popup).
  function auxBars(host, it, base) {
    const o = it.o, auxes = (DOC.buses || []).filter((b) => b.kind === "aux");
    if (!auxes.length) return;
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "ac-auxbars";
    btn.setAttribute("aria-label", T("fiche.aux", "Aux") + " · " + T("tool.open", "ouvrir les réglages"));
    btn.addEventListener("click", () => toolOpen(btn, it, "sends"));
    host.appendChild(btn);
    const rows = auxes.map((bus) => {
      const r = div("ac-auxbar", btn);
      div("ac-auxbar-k", r, esc(bus.short || bus.label || bus.id));
      const tr = div("ac-auxbar-t", r), fill = div("ac-auxbar-f", tr);
      return { bus, r, tr, fill };
    });
    const paint = () => rows.forEach(({ bus, r, fill }) => {
      const x = (o.sends || []).find((q) => q.bus === bus.id && !isAssign(q) && !q.mirror), cur = x && getAt(DOC, base + ".sends." + x.id);
      r.classList.toggle("ac-auxbar--none", !cur);
      r.classList.toggle("ac-auxbar--off", !!cur && cur.on === false);
      const v = cur ? fromWire(cur.level_db, SP_SEND) : -Infinity;
      fill.style.width = (isFinite(v) ? Math.max(0, Math.min(1, (v + 60) / 70)) * 100 : 0).toFixed(1) + "%";
    });
    paint(); SYNC.push(paint);
  }
  // Inserts et plugins d'une tranche, dans l'ordre de la chaîne : un plugin s'ouvre en popup, un insert se coupe ou
  // se rétablit d'un toucher (son retour et sa latence relèvent de l'Ordre du signal).
  function insPlugCell(host, it, base) {
    const o = it.o;
    (o.chain || []).forEach((e) => {
      if (e.kind === "module" && e.type === "plugin") {
        const b = document.createElement("button");
        b.type = "button"; b.className = "ctl-push ctl-push--led ctl-push--small ctl-push--ok ac-chipbtn ac-chipbtn--plug";
        const nm = pluginName((e.params || {}).uri) || CHIP.plugin || "PLUG";
        const pf = plugFmtOfUri((e.params || {}).uri);
        const sp = document.createElement("span"); sp.textContent = nm; b.appendChild(sp); b.title = nm + (pf ? " · " + pf : "");
        const bp = base + ".chain." + e.id + ".params.bypass";
        const paint = () => { const off = !!getAt(DOC, bp); attrIf(b, "aria-pressed", off ? "false" : "true");
          attrIf(b, "aria-label", nm + " · " + (off ? T("state.off", "inactif") : T("state.on", "actif")) + " · " + T("tool.open", "ouvrir les réglages")); };
        paint(); SYNC.push(paint);
        bypassable(b, it, e, () => toolOpen(b, it, "plug", e));
        b.addEventListener("click", () => toolOpen(b, it, "plug", e));
        div("", host).appendChild(b);
      } else if (e.kind === "insert") {
        bindParam("toggle", bypassable(div("", host), it, e, null), { label: insName(o, e), size: "small", tone: "ok" }, base + ".chain." + e.id + ".params.on", { k: "on", type: "bool" });
      }
    });
    // ajouter un plugin d'ici (2026-10-17) : la rangée montrait les plugins sans permettre d'en poser un ; il s'insère avant
    // le mute / le fader (traitement pré-fader), comme « + traitement » du mode construction
    if (!PUBLIC && canBuild() && !CURDIS) {
      // emplacement « + » comme dans une station audio : le même bouton en pointillés que le mode construction
      const add = plusBtn(host, T("mod.plugin_short", "Plugin"), "ac-ins-add", (ev, bt) => pluginPicker(bt, (o.label || o.id) + " · " + T("mod.plugin_add", "Plugin…"), (pl) =>
        build(pluginName(pl.uri) + " → " + (o.short || o.label || o.id), (nd) => {
          const n = findIn(nd, o.id); if (!n) return false;
          const c = n.chain = n.chain || [], fi = c.findIndex((x) => x.kind === "mute" || x.kind === "fader");
          c.splice(fi >= 0 ? fi : c.length, 0, newPluginEl(pl));
        })));
      add.title = T("mod.plugin_add", "Plugin…");
      // INSERT externe à côté du plugin (2026-10-18, « on peut ajouter des plugins, mais plus des inserts ») : envoi /
      // retour par flux, même place par défaut (avant le mute / le fader), le retour se branche ensuite dans la fiche
      // seulement en mode CONSTRUCTION (2026-10-18) : un insert externe se pose rarement, il n'a pas à encombrer chaque
      // tranche en exploitation ; « + Plugin » reste toujours là
      if (CONS.on) {
      const ai = plusBtn(host, T("mod.insert_short", "Insert"), "ac-ins-add", () =>
        build(T("mod.insert_short", "Insert") + " → " + (o.short || o.label || o.id), (nd) => {
          const n = findIn(nd, o.id); if (!n) return false;
          const c = n.chain = n.chain || [], fi = c.findIndex((x) => x.kind === "mute" || x.kind === "fader");
          const e = { id: freshId("e", idsOf(nd)), kind: "insert", label: "", params: { on: true, ext_latency_ms: 0 },
            return: { kind: "flow", src: "", flow: "", channels: [] } };
          c.splice(fi >= 0 ? fi : c.length, 0, e);
          e.return.channels = widthBefore(n, e.id) === 2 ? [0, 1] : [0];
        }));
      ai.title = T("mod.insert_add", "Insert externe (envoi / retour)");
      }
    }
  }
  // Spec + path of an element bound to a module parameter ("b3.gain", "comp.threshold", "hpf.freq").
  function elParam(o, base, el) {
    const [a, p] = el.split(".");
    if (/^b[1-4]$/.test(a)) {
      const m = modOf(o, "eq4"); if (!m) return null;
      const sp = MODS.eq4.params.find((x) => x.k === p);
      return sp && { m, sp, path: base + ".chain." + m.id + ".params." + a + "." + p, short: "B" + a.slice(1) + (p === "gain" ? "" : " " + T("lay.s." + p, p)) };
    }
    const m = modOf(o, MODKEY[a]); if (!m) return null;
    const sp = (MODS[m.type].params || []).find((x) => x.k === p);
    return sp && { m, sp, path: base + ".chain." + m.id + ".params." + p, short: T("lay.s." + p, specLabel(sp)) };
  }
  function itemCell(host, it, base, row) {
    const o = it.o, items = row.items || (ROW_KINDS[row.k] || {}).def || [];
    items.forEach((x) => {
      const el = x.el;
      if (el === "on") { const m = modOf(o, "eq4"); if (m) chipOf(host, it, base, m, "eq", true); return; }
      if (el === "curve") { const m = modOf(o, "eq4"); if (m) miniCurve(host, it, m, "eq"); return; }   // the EQ alone (2026-10-17)
      const [a, p] = el.split(".");
      if (el === "hpf.curve") { const f = modOf(o, "filter"); if (f) miniCurve(host, it, f, "flt"); return; }
      // the filter's frequency in ITS row: the knob as before, its push = bypass, no label (the row says « Filtre »)
      if (el === "hpf.freq" && row.k === "hpf" && x.form !== "value") { const f = modOf(o, "filter"); if (f) bindModuleKnob(div("", host), base, f, MODS.filter.params[1], ""); return; }
      if (p === "on") { const m = modOf(o, MODKEY[a]); if (m) chipOf(host, it, base, m, a === "hpf" ? "flt" : "dyn", true); return; }
      if (p === "gr") { const m = modOf(o, MODKEY[a]); if (m) grOf(host, it, m); return; }
      if (p === "hist") { const m = modOf(o, MODKEY[a]); if (m) histOf(host, it, m); return; }
      const q = elParam(o, base, el);
      if (!q) return;
      if (q.sp.type === "enum") { cycleParam(host, q.path, q.sp); return; }
      if (x.form === "value") bindParam("hfader", div("ac-cm-val", host), Object.assign(knobOpts(q.sp), { label: q.short }), q.path, q.sp);
      else bindParam("knob", div("", host), knobOpts(q.sp, { label: q.short }), q.path, q.sp);
    });
  }
  // An enum in a strip column (the filter's slope): ONE button that steps to the next option — four
  // buttons do not fit a narrow column, and a list is no thumb target.
  function cycleParam(host, path, sp) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-cm-cycle"; b.disabled = PUBLIC || CURDIS;
    const show = () => { const v = String(getAt(DOC, path) ?? sp.def);
      b.textContent = v + (sp.unit ? " " + sp.unit : "");
      b.setAttribute("aria-label", specLabel(sp) + " " + b.textContent); };
    b.addEventListener("click", () => {
      if (b.disabled) return;
      const opts = sp.options, i = opts.indexOf(String(getAt(DOC, path) ?? sp.def));
      const v = opts[(i + 1) % opts.length];
      setAt(DOC, path, v); sendSet(path, v); show();
    });
    host.appendChild(b); show();
    SYNC.push(() => { if (!writing(path)) show(); });
  }
  // Mini response curve of ONE tool of a strip (the 4-band EQ, or the filter): a picture, a touch opens THAT tool.
  function miniCurve(host, it, m, sec) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-mini-curve"; b.setAttribute("aria-label", toolLabel(sec) + " · " + T("tool.open", "ouvrir les réglages"));
    bypassable(b, it, m, () => toolOpen(b, it, sec, m));
    b.addEventListener("click", () => toolOpen(b, it, sec, m));
    host.appendChild(b);
    const base = baseOf(it), draw = () => {
      const cur = getAt(DOC, base + ".chain." + m.id);
      b.innerHTML = sec === "flt" ? eqSvg(null, cur, 64, 22, { mini: true }) : eqSvg(cur, null, 64, 22, { mini: true });
    };
    draw(); SYNC.push(draw);
  }

  // ─── Exact response of the engine's filters (RBJ cookbook, same formulas as dsp.py) ────────
  const FS_UI = 48000;
  function rbj(type, fc, g, q) {
    const w = 2 * Math.PI * fc / FS_UI, c = Math.cos(w), s = Math.sin(w), A = Math.pow(10, g / 40), al = s / (2 * q);
    if (type === "hpf") return [(1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al];
    if (type === "lpf") return [(1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al];
    if (type === "peak") return [1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A];
    const t = 2 * Math.sqrt(A) * al;
    if (type === "lowshelf") return [A * ((A + 1) - (A - 1) * c + t), 2 * A * ((A - 1) - (A + 1) * c), A * ((A + 1) - (A - 1) * c - t),
      (A + 1) + (A - 1) * c + t, -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - t];
    return [A * ((A + 1) + (A - 1) * c + t), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - t),
      (A + 1) - (A - 1) * c + t, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - t];
  }
  // Slope of the HPF / LPF → sections of a Butterworth cascade (same table as dsp.SLOPE_SECTIONS):
  // null = 1st-order section; no adjustable Q at any slope.
  const SLOPE_SECTIONS = { "6": [null], "12": [0.7071067811865476], "18": [null, 1.0], "24": [0.5411961001461970, 1.3065629648763766] };
  function firstOrder(mode, fc) {
    const k = Math.tan(Math.PI * fc / FS_UI);
    return mode === "lpf" ? [k, k, 0, 1 + k, k - 1, 0] : [1, -1, 0, 1 + k, k - 1, 0];
  }
  function slopeFilter(p) {
    const mode = p.mode === "lpf" ? "lpf" : "hpf";
    return (SLOPE_SECTIONS[String(p.slope || "12")] || SLOPE_SECTIONS["12"])
      .map((sq) => sq === null ? firstOrder(mode, p.freq) : rbj(mode, p.freq, 0, sq));
  }
  // `co`: one section's 6 coefficients, or a list of sections (cascade: dB add up)
  function magDb(co, f) {
    if (Array.isArray(co[0])) return co.reduce((a, x) => a + magDb(x, f), 0);
    const w = 2 * Math.PI * f / FS_UI, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    const nr = co[0] + co[1] * c1 + co[2] * c2, ni = -(co[1] * s1 + co[2] * s2);
    const dr = co[3] + co[4] * c1 + co[5] * c2, di = -(co[4] * s1 + co[5] * s2);
    return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  // Filters of a strip, as drawn: [{id, coef, on}] — a bypassed module or a disabled band draws flat.
  function eqFilters(m, f) {
    const out = [];
    if (f && f.params) out.push({ id: "hpf", on: !f.params.bypass, coef: slopeFilter(f.params) });
    if (m && m.params) BANDS.forEach((b) => { const p = m.params[b] || {};
      out.push({ id: b, on: !m.params.bypass && !!p.enabled, coef: rbj(p.type || "peak", p.freq || 1000, p.gain || 0, p.q || 1) }); });
    return out;
  }
  const FMIN = 20, FMAX = 20000, GMAX = 18;
  const fx = (f, W) => W * Math.log(f / FMIN) / Math.log(FMAX / FMIN);
  const xf = (x, W) => FMIN * Math.pow(FMAX / FMIN, x / W);
  const gy = (g, H) => H / 2 - g / GMAX * (H / 2 - 4);
  const yg = (y, H) => (H / 2 - y) / (H / 2 - 4) * GMAX;
  // frequency / gain grid of a response curve (the console's EQ and filter, a plugin's EQ view)
  function eqGrid(W, H, mini) {
    let grid = "";
    if (!mini) {
      [100, 1000, 10000].forEach((fr) => { grid += '<line class="ac-g-major" x1="' + fx(fr, W) + '" y1="0" x2="' + fx(fr, W) + '" y2="' + H + '"/>'
        + '<text class="ac-g-txt" x="' + (fx(fr, W) + 3) + '" y="' + (H - 4) + '">' + (fr >= 1000 ? fr / 1000 + " k" : fr) + "</text>"; });
      [50, 200, 500, 2000, 5000].forEach((fr) => { grid += '<line class="ac-g-minor" x1="' + fx(fr, W) + '" y1="0" x2="' + fx(fr, W) + '" y2="' + H + '"/>'; });
      [12, 6, -6, -12].forEach((g) => { grid += '<line class="ac-g-minor" x1="0" y1="' + gy(g, H) + '" x2="' + W + '" y2="' + gy(g, H) + '"/>'
        + '<text class="ac-g-txt" x="3" y="' + (gy(g, H) - 2) + '">' + (g > 0 ? "+" : "") + g + "</text>"; });
    }
    return grid + '<line class="ac-g-zero" x1="0" y1="' + gy(0, H) + '" x2="' + W + '" y2="' + gy(0, H) + '"/>';
  }
  function eqSvg(m, f, W, H, opt) {
    const fl = eqFilters(m, f).filter((x) => x.on), pts = [];
    const N = opt.mini ? 48 : 160;
    for (let i = 0; i <= N; i++) {
      const fr = FMIN * Math.pow(FMAX / FMIN, i / N);
      let g = 0; fl.forEach((x) => { g += magDb(x.coef, fr); });
      pts.push(fx(fr, W).toFixed(1) + " " + gy(Math.max(-GMAX, Math.min(GMAX, g)), H).toFixed(1));
    }
    const path = "M" + pts.join(" L");
    // A DISABLED band keeps showing its own response, greyed and dashed (2026-10-17): switching a band off
    // must not hide what it was set to — switching it back on gives exactly that.
    let ghosts = "";
    if (!opt.mini) eqFilters(m, f).filter((x) => !x.on).forEach((x) => {
      const gp = [];
      for (let i = 0; i <= N; i++) { const fr = FMIN * Math.pow(FMAX / FMIN, i / N);
        gp.push(fx(fr, W).toFixed(1) + " " + gy(Math.max(-GMAX, Math.min(GMAX, magDb(x.coef, fr))), H).toFixed(1)); }
      ghosts += '<path class="ac-eq-ghost" d="M' + gp.join(" L") + '"/>';
    });
    return '<svg viewBox="0 0 ' + W + " " + H + '" class="ac-eq-svg" aria-hidden="true">' + eqGrid(W, H, opt.mini)
      + ghosts + '<path class="ac-eq-fill" d="' + path + " L" + W + " " + gy(0, H) + " L0 " + gy(0, H) + ' Z"/><path class="ac-eq-line" d="' + path + '"/>'
      + (opt.handles || "") + "</svg>";
  }
  // Static transfer curve of a dynamics module (input dB → output dB), the engine's own law.
  function dynOut(type, p, x) {
    if (type === "comp") {
      const t = p.threshold, k = p.knee_db || 0, sl = 1 / (p.ratio || 1) - 1, over = x - t;
      let red = 0;
      if (2 * over <= -k) red = 0; else if (k > 0 && 2 * Math.abs(over) < k) { const u = over + k / 2; red = -sl * u * u / (2 * k); } else red = -sl * over;
      return x - red + (p.makeup_db || 0);
    }
    if (type === "gate") return x > p.threshold ? x : x - (p.range_db || 0);
    if (type === "duck") return x > p.threshold ? x - (p.range_db || 0) : x;   // axe horizontal = niveau du KEY, pas de l'entrée
    if (type === "limiter" || type === "limiter_tp") return Math.min(x, p.ceiling_db);
    return x;
  }
  function dynSvg(type, p, S) {
    return lawSvg((x) => dynOut(type, p, x), type === "limiter" || type === "limiter_tp" ? p.ceiling_db : p.threshold, S, type === "duck");
  }
  // transfer curve of a law fn (input dB -> output dB) over −60…0 dB, threshold marked (dynamics modules, plugin views)
  function lawSvg(fn, thr, S, key) {
    const dx = (d) => (d + 60) / 60 * S, dy = (d) => S - (d + 60) / 60 * S, pts = [];
    for (let i = 0; i <= 120; i++) { const x = -60 + i / 2, y = fn(x); pts.push(dx(x).toFixed(1) + " " + dy(Math.max(-60, Math.min(0, isFinite(y) ? y : -60))).toFixed(1)); }
    let g = "";
    [-48, -36, -24, -12].forEach((d) => { g += '<line class="ac-g-minor" x1="' + dx(d) + '" y1="0" x2="' + dx(d) + '" y2="' + S + '"/><line class="ac-g-minor" x1="0" y1="' + dy(d) + '" x2="' + S + '" y2="' + dy(d) + '"/>'; });
    return '<svg viewBox="0 0 ' + S + " " + S + '" class="ac-dyn-svg" aria-hidden="true">' + g
      + '<line class="ac-g-diag" x1="0" y1="' + S + '" x2="' + S + '" y2="0"/><line class="ac-g-thr" x1="' + dx(thr) + '" y1="0" x2="' + dx(thr) + '" y2="' + S + '"/>'
      + '<path class="ac-eq-line" d="M' + pts.join(" L") + '"/>'
      + '<text class="ac-g-txt" x="3" y="10">' + esc(T("fiche.out", "sortie")) + '</text><text class="ac-g-txt" x="' + (S - 3) + '" y="' + (S - 4) + '" text-anchor="end">' + esc(key ? T("fiche.key_in", "key") : T("fiche.in", "entrée")) + "</text></svg>";
  }

  // ─── Strip panel (« fiche ») : the side panel of the Console view ────────────────────────────
  const FICHE = { jump: null, band: {}, hist: {}, w: null, tap: 0 };
  // ─── Width of the side fiche (2026-10-17): dragged by a grip on its left edge (finger and mouse: pointer
  // events, a 44 px target), from the default width up to ~60 % of the Console view; remembered per browser;
  // a double click / double tap on the grip goes back to the default. The detached window follows its own width.
  const FICHE_W_KEY = "ac.fiche_w";
  try { const v = parseFloat(localStorage.getItem(FICHE_W_KEY)); if (v > 0) FICHE.w = v; } catch (e) { /* private window */ }
  function ficheMinW() {
    try { return 25 * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16); } catch (e) { return 400; }   // 25rem: the CSS default
  }
  function setFicheW(side, w, save) {
    FICHE.w = w;
    if (w) side.style.setProperty("--ac-fiche-w", w + "px"); else side.style.removeProperty("--ac-fiche-w");
    if (!save) return;
    try { if (w) localStorage.setItem(FICHE_W_KEY, String(w)); else localStorage.removeItem(FICHE_W_KEY); } catch (e) { /* private window */ }
  }
  function ficheSide(wrap) {
    const side = div("ac-cw-side", wrap);
    if (FICHE.w) setFicheW(side, ficheWidth(FICHE.w, wrap.clientWidth, ficheMinW()), false);
    const grip = document.createElement("div");
    grip.className = "ac-cw-grip"; grip.tabIndex = 0;
    grip.setAttribute("role", "separator"); grip.setAttribute("aria-orientation", "vertical");
    grip.setAttribute("aria-label", T("fiche.resize", "Largeur de la fiche : glisser ; double-toucher pour revenir à la largeur par défaut"));
    grip.title = grip.getAttribute("aria-label");
    side.appendChild(grip);
    const reset = () => setFicheW(side, null, true);
    let drag = null;
    grip.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      try { grip.setPointerCapture(ev.pointerId); } catch (e) { /* pointer already gone */ }
      drag = { id: ev.pointerId, x0: ev.clientX, w0: side.getBoundingClientRect().width, moved: false };
      grip.classList.add("ac-cw-grip--drag");
    });
    grip.addEventListener("pointermove", (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const dx = drag.x0 - ev.clientX;                       // to the LEFT = wider
      if (Math.abs(dx) > 3) drag.moved = true;
      if (drag.moved) setFicheW(side, ficheWidth(drag.w0 + dx, wrap.clientWidth, ficheMinW()), false);
    });
    const end = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const moved = drag.moved; drag = null;
      grip.classList.remove("ac-cw-grip--drag");
      if (moved) { setFicheW(side, FICHE.w, true); FICHE.tap = 0; return; }
      const now = Date.now();                                // a double tap (iPad: no reliable dblclick)
      if (ev.type === "pointerup" && now - FICHE.tap < 350) { FICHE.tap = 0; reset(); } else FICHE.tap = now;
    };
    grip.addEventListener("pointerup", end); grip.addEventListener("pointercancel", end);
    grip.addEventListener("dblclick", reset);
    grip.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight" && ev.key !== "Home") return;
      ev.preventDefault();
      if (ev.key === "Home") { reset(); return; }
      const w0 = side.getBoundingClientRect().width;
      setFicheW(side, ficheWidth(w0 + (ev.key === "ArrowLeft" ? 32 : -32), wrap.clientWidth, ficheMinW()), true);
    });
    renderFiche(side);
  }
  const HIST_N = 80;                       // gain-reduction history: last 80 polls (~8 s at 10 Hz)
  // Un point par RELÈVE d'état (`st`), quel que soit le nombre de vues qui l'affichent (fiche, tranche, popup) :
  // appelé deux fois pour la même relève, l'historique avançait deux fois trop vite.
  function grHistory(id, field, v, st) {
    const k = id + "/" + field, a = FICHE.hist[k] || (FICHE.hist[k] = []);
    if (st && a.st === st) return a;
    a.st = st; a.push(v); if (a.length > HIST_N) a.shift();
    return a;
  }
  function renderFiche(host) {
    const list = itemsOf(), it = findItem(CUR);
    if (!it) return;
    const o = it.o, base = baseOf(it), idx = list.findIndex((x) => x.o.id === o.id);
    CURDIS = !canOperate(o.id);
    const f = div("ac-fiche ctl-dense", host);
    const head = div("ac-fiche-head", f);
    div("ac-sec", head, esc(T("fiche", "Fiche")));
    const nav = div("ac-fiche-nav", head);
    const navBtn = (txt, aria, fn, cls) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-fiche-btn" + (cls ? " " + cls : "");
      b.textContent = txt; b.setAttribute("aria-label", aria); b.addEventListener("click", fn); nav.appendChild(b); return b; };
    navBtn("◀", T("fiche.prev", "Tranche précédente"), () => { if (idx > 0) pickItem(list[idx - 1].o.id); }).disabled = idx <= 0;
    navBtn("▶", T("fiche.next", "Tranche suivante"), () => { if (idx < list.length - 1) pickItem(list[idx + 1].o.id); }).disabled = idx >= list.length - 1;
    if (WIN) {
      const lk = navBtn(FW.locked ? "🔒 " + T("fw.locked", "Verrouillée") : T("fw.follow", "Suit la sélection"),
        T("fw.lock_aria", "Suivre la sélection de la console, ou rester sur cette tranche"), () => { FW.locked = !FW.locked; render(); }, "ac-fiche-btn--wide");
      lk.setAttribute("aria-pressed", FW.locked ? "true" : "false");
      navBtn(T("fw.attach", "Rattacher") + " ↙", T("fw.attach_aria", "Remettre la fiche dans la console"), () => { fwPost({ t: "attach" }); window.close(); }, "ac-fiche-btn--wide");
    } else {
      navBtn(T("fiche.chain", "Ordre du signal") + " ▸", T("open_chain", "Ouvrir l'ordre du signal"), () => setView("chain", o.id), "ac-fiche-btn--wide");
      if (!PUBLIC) navBtn(T("fw.detach", "Décrocher") + " ↗", T("fw.detach_aria", "Ouvrir la fiche dans une autre fenêtre (2e écran)"), openFicheWindow, "ac-fiche-btn--wide");
      // « ✕ Fermer », written out: the former « ⟩ » read as one more navigation arrow next to ◀ ▶ (2026-10-17).
      // Touching a strip's number opens the fiche again.
      navBtn("✕ " + T("close", "Fermer"), T("fiche.fold", "Replier la fiche"), () => { DOCK_OPEN = false; render(); }, "ac-fiche-btn--wide");
    }
    const title = div("ac-fiche-title", f);
    title.innerHTML = '<span class="ac-fiche-name">' + esc((it.t === "strip" ? (idx + 1) + " · " : "") + (o.label || o.id)) + "</span>"
      + '<span class="ac-fiche-sub">' + esc(it.t === "strip" ? ((o.width === 2 ? T("stereo", "stéréo") : T("mono", "mono"))) : busKindLabel(o.kind)) + "</span>";
    const hs = div("ac-fiche-hist", f);                 // historique de niveau (60 s), gardé par la console
    div("ac-fsec-k", hs, esc(T("hist.title60", "Niveau · 60 s (crête, rms)")));
    histCell(hs, o.id, (b) => toolOpen(b, it, "hist"));
    const tools = toolSections(o);                       // filter and 4-band EQ: two tools, two sections
    const dyns = (o.chain || []).filter((e) => e.kind === "module" && GR_FIELD[e.type]);
    const plugs = (o.chain || []).filter((e) => e.kind === "module" && e.type === "plugin");
    const secs = [];
    if (it.t === "strip" && o.input) secs.push(["in", T("fiche.tab.in", "ENTRÉE")]);
    // LECTEUR (2026-10-18, l'exploitant) : le fader start de la tranche (fsRow, le MÊME que la carte, qui le garde aussi)
    // et l'état de ce qui la joue (srcCell, peint par srcPaint comme la rangée Lecteur)
    const hasPlayer = it.t === "strip" && !PUBLIC && !!orch("");
    if (hasPlayer) secs.push(["player", T("fiche.tab.player", "LECTEUR")]);
    if (tools.some((x) => x.k === "flt")) secs.push(["flt", T("fiche.tab.flt", "FILTRE")]);
    if (tools.some((x) => x.k === "eq")) secs.push(["eq", T("fiche.tab.eq", "EQ")]);
    const hasAm = it.t === "strip" && amList().length > 0;   // automatic mixing: with the dynamics (gain that follows level)
    if (dyns.length || hasAm) secs.push(["dyn", T("fiche.tab.dyn", "DYN")]);
    if (plugs.length) secs.push(["plug", T("fiche.tab.plug", "PLUGINS")]);
    const hasAsg = assignTargets(it).length > 0 || o.kind === "matrix";   // une matrice garde son onglet SOURCES (niveaux)
    // AUX avant AFFECT. (2026-10-18) : l'ordre de la tranche (départs aux, puis affectations), et « Aux » plutôt que
    // « Départs » — c'est ce que l'exploitant y gère
    const plainSends = (o.sends || []).filter((x) => !isAssign(x) && !x.mirror);   // assignments: own section ; mirrors: driven
    const hasAux = plainSends.length > 0 || auxMissingList(it).length > 0;
    if (hasAux) secs.push(["sends", T("fiche.tab.aux", "AUX")]);
    const hasVca = vcaList().length > 0 && vcaCanMember(it);              // VCA (18/10) : après AUX, avant AFFECT.
    if (hasVca) secs.push(["vca", T("fiche.tab.vca", "VCA")]);
    if (hasAsg) secs.push(["assign", o.kind === "matrix" ? T("fiche.tab.sources", "SOURCES") : T("fiche.tab.assign", "AFFECT.")]);
    if (it.t === "strip") secs.push(["outs", T("fiche.tab.outs", "SORTIES")]);
    const hasAfv = ficheHasAfv(it);                          // SUIT LA VIDÉO (2026-10-18, moved from the card)
    if (hasAfv) secs.push(["afv", T("fiche.tab.afv", "AFV")]);
    const tabs = div("ac-fiche-tabs", f), body = div("ac-fiche-body", f), anchors = {};
    secs.forEach(([k, txt]) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-fiche-tab"; b.textContent = txt;
      b.addEventListener("click", () => { if (anchors[k]) anchors[k].scrollIntoView({ block: "start", behavior: "smooth" }); }); tabs.appendChild(b); });
    const section = (k, title) => { const s = div("ac-fsec", body); anchors[k] = anchors[k] || s; div("ac-fsec-title", s, esc(title)); return s; };

    if (it.t === "strip" && o.input) {
      const s = section("in", T("fiche.in_sec", "Entrée"));
      const r = div("ac-frow", s);
      bindParam("buttons", div("", r), { label: "", value: "a", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }, base + ".input_active", { k: "input_active", type: "enum" });
      ficheInputMode(s, it);                                 // stereo input mode (stereo strips)
      const SP_IN_GAIN = { k: "gain_db", min: -40, max: 40, step: 0.1, unit: "dB", def: 0 };
      const g = div("ac-frow", s);
      bindParam("knob", div("", g), knobOpts(SP_IN_GAIN, { label: T("fiche.trim_a", "Trim A") }), base + ".input.gain_db", SP_IN_GAIN).el.title = srcText(o.input);
      if (o.input_b) bindParam("knob", div("", g), knobOpts(SP_IN_GAIN, { label: T("fiche.trim_b", "Trim B") }), base + ".input_b.gain_db", SP_IN_GAIN).el.title = srcText(o.input_b);
      const tr = elOf(o, "trim");
      if (tr) { bindParam("knob", div("", g), knobOpts(SP_TRIM, { label: T("fiche.trim_strip", "Trim tranche") }), base + ".chain." + tr.id + ".params.gain_db", SP_TRIM); trimInvert(g, base, tr); }
      // pas de mémoire d'outil pour le trim (2026-10-18, l'exploitant : un trim se sauvegarde dans une scène ou un show, pas seul)
      if (o.gen) { const gs = div("ac-fsub", s); genControls(gs, base); }
    }
    if (hasPlayer) { const ps = section("player", T("fiche.player", "Lecteur")); srcCell(div("ac-fiche-src", ps), o); fsRow(ps, o); }
    tools.forEach((x) => { const sec = section(x.k, toolLabel(x.k) + (x.n ? " " + x.n : ""));
      if (x.k === "flt") ficheFilter(sec, it, base, x.m); else ficheEq(sec, it, base, x.m); });
    dyns.forEach((m) => { const same = dyns.filter((x) => x.type === m.type);
      ficheDyn(section("dyn", MOD_LABEL(m.type) + (same.length > 1 ? " " + (same.indexOf(m) + 1) : "")), it, base, m); });
    if (hasAm) { const ams = section("dyn", T("automix.title", "Mixage automatique")); ams.classList.add("ac-fsec--am"); anchors.automix = ams;
      ficheAutomix(ams, it); if (o.automix) amGainLine(div("ac-frow ac-frow--wrap ac-amcell", ams), o); }
    plugs.forEach((m) => fichePlugin(section("plug", pluginName((m.params || {}).uri)), it, base, m));
    if (it.t === "strip" && canBuild() && (DOC.strips || []).length > 1) {
      const ds = section("dyn", T("ducker.title", "Ducker"));
      div("ac-out-sub", ds, esc(T("ducker.hint", "Baisser cette tranche d'une profondeur fixe quand une autre parle (le key est l'autre tranche).")));
      plusBtn(div("ac-frow", ds), T("ducker.add", "Ducker…"), "", (ev, b) => duckerMenu(b, it));
    }
    if (hasAux) {
      const s = section("sends", T("fiche.aux", "Aux"));
      const r = div("ac-frow ac-frow--wrap", s);
      plainSends.forEach((x) => bindSend(div("", r), base, x, busLabel(x.bus)));
      auxMissing(s, it);
    }
    if (hasVca) ficheVca(section("vca", T("fiche.vca", "VCA")), it);
    if (hasAsg && o.kind !== "matrix") assignControls(section("assign", T("fiche.assign", "Affectations")), it);
    if (o.kind === "matrix") ficheSources(section("assign", T("fiche.sources", "Sources")), it, base);
    if (it.t === "strip") ficheOutputs(section("outs", T("fiche.outs", "Sorties")), it, base);
    if (hasAfv) ficheAfv(section("afv", T("afv.title", "Audio suit la vidéo")), it);
    insertsOf(body, o, base);
    const foot = div("ac-fiche-foot", f);
    const mute = elOf(o, "mute");
    if (mute) {
      const mp = base + ".chain." + mute.id + ".params.on";
      const m = mk("toggle", div("", foot), { label: FIXED_LABEL("mute").toUpperCase(), tone: "danger", value: !!getAt(DOC, mp) });
      m.on("change", (on) => { if (PUBLIC) return; setAt(DOC, mp, on); mutePending[o.id] = Date.now();
        post("/mute", { id: o.id, on }).then((r) => { if (writeRefused(r)) fetchDoc(true); else if (!r.ok) { toastErr(T("err.mute", "Mute refusé")); fetchDoc(true); } }); });
      SYNC.push(() => { if (Date.now() - (mutePending[o.id] || 0) < 800) return; const v = getAt(DOC, mp); if (v !== undefined) m.set(!!v); });
    }
    ficheMuteSafe(foot, it);                                 // MUTE SAFE next to the mute (2026-10-18, moved from the card)
    const lb = listenBus();
    if (lb && (it.t === "strip" || ["group", "master", "aux", "matrix"].indexOf(o.kind) >= 0)) bindSolo(div("", foot), lb, o.id, { label: synTap(lb, it.t === "strip"), tone: "warn" });
    if (o.mixminus_out) bindMomentary(div("", foot), base + ".mixminus_out.talk", { label: T("talkback", "ORDRE"), tone: "warn", needsTalk: true });
    if (FICHE.jump && anchors[FICHE.jump]) { const a = anchors[FICHE.jump]; requestAnimationFrame(() => { body.scrollTop = a.offsetTop - body.offsetTop; }); }
    FICHE.jump = null;
    CURDIS = false;
  }
  // Inserts: on / off only here (the return and its latency are structure: Ordre du signal).
  function insertsOf(body, o, base) {
    const ins = insList(o);
    if (!ins.length) return;
    const s = div("ac-fsec", body);
    div("ac-fsec-title", s, esc(T("fiche.inserts", "Inserts")));
    const r = div("ac-frow ac-frow--wrap", s);
    const it = findItem(o.id);
    ins.forEach((e) => bindParam("toggle", it ? bypassable(div("", r), it, e, null) : div("", r), { label: insName(o, e), size: "small", tone: "ok" }, base + ".chain." + e.id + ".params.on", { k: "on", type: "bool" }));
  }
  // ═══ FICHE: TOOL SECTIONS + WIDTH (pure — tests/verif_console_fiche.py evaluates this block) ═════════════
  // Filter (HPF / LPF) and 4-band EQ are TWO tools (operator's decision, 2026-10-17: « soit séparés, soit regroupés ;
  // séparés, c'est deux réglages différents »): one section each, its own chip, its own curve, its own
  // memories / copy / paste. Chain order; `n` numbers a tool only when the strip carries two of the same kind.
  function toolSections(o) {
    const mods = (o.chain || []).filter((e) => e.kind === "module" && (e.type === "filter" || e.type === "eq4"));
    return mods.map((m) => {
      const same = mods.filter((x) => x.type === m.type);
      return { k: m.type === "filter" ? "flt" : "eq", m, n: same.length > 1 ? same.indexOf(m) + 1 : 0 };
    });
  }
  // Width of the side fiche (dragged by its left edge): never under the default width, never over ~60 % of the
  // Console view. null = the default (nothing stored).
  const FICHE_W_MAX = 0.6;
  function ficheWidth(w, viewW, minW) {
    if (!(w > 0) || !(minW > 0)) return null;
    const max = Math.max(minW, Math.floor((viewW || 0) * FICHE_W_MAX));
    return Math.round(Math.max(minW, Math.min(max, w)));
  }
  // ═══ END FICHE PURE ═══
  const toolLabel = (k) => (k === "flt" ? T("fiche.filter", "Filtre") : T("fiche.eq4", "EQ 4 bandes"));

  // A curve takes the width it is given (a wide fiche, the detached window) and stays 150 px high: its viewBox
  // follows the box, so the scale and the text do not grow with it. The observers of boxes gone are dropped.
  const CURVE_RO = [];
  function fitCurve(box, redraw) {
    const st = { W: 360 };
    for (let i = CURVE_RO.length - 1; i >= 0; i--) if (!CURVE_RO[i].box.isConnected) { CURVE_RO[i].ro.disconnect(); CURVE_RO.splice(i, 1); }
    if (typeof ResizeObserver !== "function") return st;
    const ro = new ResizeObserver(() => {
      if (!box.isConnected) return;
      const W = Math.max(240, Math.min(1600, Math.round(box.clientWidth) || 360));
      if (Math.abs(W - st.W) >= 4) { st.W = W; redraw(); }
    });
    ro.observe(box); CURVE_RO.push({ box, ro });
    return st;
  }
  // 4-band EQ: the curve with one handle per band (drag: frequency ↔, gain ↕; pinch: Q), band tabs, type
  // buttons and the knobs of the band in hand. The handle writes the same paths as the knobs. The filter is
  // NOT drawn here: it is another tool, with its own section (2026-10-17).
  function ficheEq(s, it, base, m) {
    const o = it.o, bk = o.id + ":" + m.id;
    const r0 = div("ac-frow", s);
    chipOf(r0, it, base, m, "eq");
    tmBar(s, it, base, m);                                   // TOOL MEMORIES / CLIPBOARD
    const H = 150;
    const box = div("ac-eq-box", s);
    const bands = BANDS;
    let sel = FICHE.band[bk] && bands.indexOf(FICHE.band[bk]) >= 0 ? FICHE.band[bk] : "b1";
    const handles = (W) => {
      const mm = getAt(DOC, base + ".chain." + m.id);
      const fl = eqFilters(mm, null), tot = (fr) => fl.filter((x) => x.on).reduce((a, x) => a + magDb(x.coef, fr), 0);
      let h = "";
      bands.forEach((b) => {
        const p = ((mm || {}).params || {})[b] || {};
        const on = !!p.enabled && !((mm || {}).params || {}).bypass;
        const own = fl.find((x) => x.id === b);
        const fr = p.freq || 1000, y = gy(Math.max(-GMAX, Math.min(GMAX, on ? tot(fr) : (own ? magDb(own.coef, fr) : 0))), H);   // off: on its grey curve
        h += '<g class="ac-eq-h' + (b === sel ? " sel" : "") + (on ? "" : " off") + '" data-b="' + b + '"><circle cx="' + fx(fr, W).toFixed(1) + '" cy="' + y.toFixed(1)
          + '" r="' + (b === sel ? 11 : 9) + '"/><text x="' + fx(fr, W).toFixed(1) + '" y="' + (y + 3.5).toFixed(1) + '">' + b.slice(1) + "</text></g>";
      });
      return { h, mm };
    };
    const draw = () => { const q = handles(fit.W); box.innerHTML = eqSvg(q.mm, null, fit.W, H, { handles: q.h }); };
    const fit = fitCurve(box, draw);
    draw(); SYNC.push(draw);
    // drag a handle: pointer events (finger and mouse alike), coalesced through sendSet
    if (!PUBLIC && !CURDIS) {
      let drag = null, pinch = null;
      // PINCH (iPad, 2026-10-17): two fingers anywhere on the curve set the Q of the selected band — spread =
      // wider band (lower Q), squeeze = narrower, like the curve under the fingers. Bounds of the Q setting.
      const pts = new Map(), SPQ = MODS.eq4.params.find((x) => x.k === "q");
      const dist = () => { const [a, c] = [...pts.values()]; return Math.hypot(a.x - c.x, a.y - c.y); };
      box.addEventListener("pointerdown", (ev) => {
        pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (pts.size === 2) {
          const qp = base + ".chain." + m.id + ".params." + sel + ".q", q0 = getAt(DOC, qp);
          if (typeof q0 === "number") {
            ev.preventDefault(); drag = null;
            pinch = { qp, q0, d0: Math.max(10, dist()) };
            try { box.setPointerCapture(ev.pointerId); } catch (e) { /* pointer already gone */ }
            box.classList.add("ctl-dragging");
            return;
          }
        }
        const g = ev.target.closest(".ac-eq-h"); if (!g) return;
        const b = g.dataset.b; ev.preventDefault();
        if (b !== sel) { sel = b; FICHE.band[bk] = b; paintBand(); }
        drag = { b, id: ev.pointerId }; box.setPointerCapture(ev.pointerId); box.classList.add("ctl-dragging");
      });
      box.addEventListener("pointermove", (ev) => {
        if (pts.has(ev.pointerId)) pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (pinch && pts.size === 2) {
          const q = Math.round(Math.max(SPQ.min, Math.min(SPQ.max, pinch.q0 * pinch.d0 / Math.max(10, dist()))) * 100) / 100;
          if (q !== getAt(DOC, pinch.qp)) { setAt(DOC, pinch.qp, q); sendSet(pinch.qp, q); syncAll(); }
          return;
        }
        if (!drag || ev.pointerId !== drag.id) return;
        const W = fit.W, svg = box.querySelector("svg"), rc = svg.getBoundingClientRect();
        const x = Math.max(0, Math.min(W, (ev.clientX - rc.left) / rc.width * W)), y = Math.max(0, Math.min(H, (ev.clientY - rc.top) / rc.height * H));
        const fr = Math.round(Math.max(20, Math.min(20000, xf(x, W))));
        const pb = base + ".chain." + m.id + ".params." + drag.b, gain = Math.round(Math.max(-GMAX, Math.min(GMAX, yg(y, H))) * 10) / 10;
        setAt(DOC, pb + ".freq", fr); sendSet(pb + ".freq", fr);
        const t = getAt(DOC, pb + ".type");
        if (t !== undefined) { setAt(DOC, pb + ".gain", gain); sendSet(pb + ".gain", gain); }
        if (!getAt(DOC, pb + ".enabled")) { setAt(DOC, pb + ".enabled", true); sendSet(pb + ".enabled", true); }
        syncAll();
      });
      const end = (ev) => {
        pts.delete(ev.pointerId);
        if (pinch && pts.size < 2) { pinch = null; box.classList.remove("ctl-dragging"); }
        if (drag && ev.pointerId === drag.id) { drag = null; box.classList.remove("ctl-dragging"); }
      };
      box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end);
    }
    const tabs = div("ac-eq-tabs", s), ctl = div("ac-fsub", s);
    const paintBand = () => {
      tabs.innerHTML = "";
      bands.forEach((b) => {
        const t = document.createElement("button"); t.type = "button"; t.className = "ac-eq-tab" + (b === sel ? " sel" : "");
        t.textContent = b.slice(1);
        t.setAttribute("aria-pressed", b === sel ? "true" : "false");
        t.addEventListener("click", () => { sel = b; FICHE.band[bk] = b; paintBand(); draw(); });
        tabs.appendChild(t);
      });
      // the band's own controls are rebuilt: their instances leave the registry with the old nodes
      ctl.innerHTML = "";
      const pb = base + ".chain." + m.id + ".params." + sel + ".";
      const r1 = div("ac-frow", ctl);
      const by = (k) => MODS.eq4.params.find((x) => x.k === k);
      paramControl(div("", r1), pb + "enabled", by("enabled"));
      bindParam("buttons", div("", r1), { label: "", options: by("type").options.map((v) => ({ value: v, label: T("opt." + v, v) })) }, pb + "type", by("type"));
      const r2 = div("ac-frow", ctl);
      ["freq", "gain", "q"].forEach((k) => paramControl(div("", r2), pb + k, by(k), k === "gain" ? { zero: 0 } : null));
      syncAll();
    };
    paintBand();
  }
  // Filter (HPF / LPF): its own response — and nothing else — with ONE handle at its cut-off (−3 dB), dragged
  // along the frequency axis; then its controls: mode, frequency, slope (bypass = its chip).
  // The EQ is not drawn under it: grey dashed already means « disabled » on these curves (a band off, a
  // bypassed filter); a second meaning on the same line would be read wrong.
  function ficheFilter(s, it, base, f) {
    const path = base + ".chain." + f.id;
    const r0 = div("ac-frow", s);
    chipOf(r0, it, base, f, "flt");
    tmBar(s, it, base, f);                                   // TOOL MEMORIES / CLIPBOARD
    const H = 150;
    const box = div("ac-eq-box", s);
    const draw = () => {
      const ff = getAt(DOC, path); if (!ff) return;
      const p = ff.params || {}, W = fit.W, x = fx(Math.max(FMIN, p.freq || 80), W).toFixed(1), y = gy(-3, H);
      const h = '<g class="ac-eq-h sel' + (p.bypass ? " off" : "") + '" data-b="f"><circle cx="' + x + '" cy="' + y.toFixed(1) + '" r="11"/><text x="' + x
        + '" y="' + (y + 3.5).toFixed(1) + '">' + (p.mode === "lpf" ? "L" : "H") + "</text></g>";
      box.innerHTML = eqSvg(null, ff, W, H, { handles: h });
    };
    const fit = fitCurve(box, draw);
    draw(); SYNC.push(draw);
    if (!PUBLIC && !CURDIS) {
      let drag = null;
      box.addEventListener("pointerdown", (ev) => {
        if (!ev.target.closest(".ac-eq-h")) return;
        ev.preventDefault(); drag = ev.pointerId; box.setPointerCapture(ev.pointerId); box.classList.add("ctl-dragging");
      });
      box.addEventListener("pointermove", (ev) => {
        if (drag !== ev.pointerId) return;
        const W = fit.W, rc = box.querySelector("svg").getBoundingClientRect();
        const x = Math.max(0, Math.min(W, (ev.clientX - rc.left) / rc.width * W));
        const fr = Math.round(Math.max(10, Math.min(20000, xf(x, W)))), pth = path + ".params.freq";
        setAt(DOC, pth, fr); sendSet(pth, fr); syncAll();
      });
      const end = (ev) => { if (drag === ev.pointerId) { drag = null; box.classList.remove("ctl-dragging"); } };
      box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end);
    }
    const r = div("ac-frow ac-frow--wrap", div("ac-fsub", s));
    MODS.filter.params.forEach((sp) => paramControl(div("", r), path + ".params." + sp.k, sp));
  }
  // ═══ PLUGIN UI PURE (2026-10-17) ═══════════════════════════════════════════════════════════════════════════
  // Interface of a THIRD-PARTY plugin: what each control port is, how it reads, which view shows it. Pure functions of
  // the description /plugins/params gives (the segment's flags + `meta`, what the host reads in its sandbox: scale
  // points, unit, group, designation, notOnGUI…) and of the values. The DOM side follows (pluginGeneric, pluginView).
  // tests/verif_console_plugin_ui.py runs this block in node. Native plugin UIs (X11 / GTK) cannot show in a browser.

  // ESSENTIALS — the settings an operator reaches for first; the rest goes under « Avancé », folded. ONE table, in
  // PRIORITY order, matched against the WORDS of a port's symbol and name (split on non-letters and camelCase, lower
  // case): a port is essential when one of its words is listed; when more than PUI_ESSENTIAL_MAX ports match, the
  // best-ranked (earliest word) are kept, then shown in the plugin's own order. Add a word HERE, nowhere else.
  const PUI_ESSENTIAL_WORDS = ["dry", "wet", "mix", "drywet", "blend", "threshold", "thresh", "ratio", "attack", "release",
    "makeup", "knee", "ceiling", "time", "decay", "predelay", "delay", "size", "room", "damping", "depth", "rate", "speed",
    "feedback", "drive", "amount", "frequency", "freq", "cutoff", "resonance", "q", "width", "gain", "level", "volume",
    "input", "output", "in", "out"];
  const PUI_ESSENTIAL_MAX = 12;
  const PUI_FLAT_MAX = 8;            // a plugin with this many settings or fewer: one open section, nothing folded

  // LV2 units (units: namespace) -> [symbol shown, kind]. A unit the plugin defines itself (a blank node) brings its own
  // symbol; LSP's linear gain ("G") is shown and set in dB.
  const PUI_UNITS = { "units:hz": ["Hz", "hz"], "units:khz": ["kHz", "khz"], "units:mhz": ["MHz", "mhz"], "units:db": ["dB", "db"],
    "units:ms": ["ms", "ms"], "units:s": ["s", "s"], "units:min": ["min", "min"], "units:pc": ["%", "pc"], "units:bpm": ["bpm", "bpm"],
    "units:cent": ["ct", "cent"], "units:semitone12TET": ["st", "st"], "units:oct": ["oct", "oct"], "units:coef": ["×", "coef"],
    "units:degree": ["°", "deg"], "units:frame": ["fr", "frame"], "units:m": ["m", "m"], "units:cm": ["cm", "cm"], "units:mm": ["mm", "mm"],
    "units:km": ["km", "km"], "units:bar": ["bar", "bar"], "units:beat": ["beat", "beat"], "units:midiNote": ["note", "note"] };
  const PUI_GAIN_FLOOR_DB = -60;     // a linear gain of 0 (or below -60 dB) shows as this floor

  const puiMeta = (p) => p.meta || {};
  const puiHas = (p, prop) => (puiMeta(p).props || []).indexOf(prop) >= 0;
  function puiUnit(p) {
    const m = puiMeta(p), u = PUI_UNITS[m.unit];
    if (u) return { sym: u[0], k: u[1] };
    const s = m.unit_symbol || "";
    if (s === "G") return { sym: "dB", k: "gain" };
    if (s === "dB") return { sym: "dB", k: "db" };
    if (s === "Hz") return { sym: "Hz", k: "hz" };
    if (s === "ms") return { sym: "ms", k: "ms" };
    if (s === "%") return { sym: "%", k: "pc" };
    return { sym: s, k: s ? "other" : "" };
  }
  // named values (scale points), sorted by value, deduplicated
  function puiPoints(p) {
    const out = [];
    (puiMeta(p).scale || []).forEach((x) => { if (typeof x[0] === "number" && !out.some((y) => y[0] === x[0])) out.push([x[0], String(x[1])]); });
    return out.sort((a, b) => a[0] - b[0]);
  }
  const PUI_HIDDEN_DESIG = ["lv2:freeWheeling", "lv2:latency", "lv2:control", "param:sampleRate"];
  // hidden | meter (output) | bypass candidate handled by puiModel | trigger | toggle | choice | int | gain | log | knob
  function puiKind(p) {
    const f = p.flags || 0, m = puiMeta(p);
    if (puiHas(p, "pprops:notOnGUI") || puiHas(p, "lv2:reportsLatency") || PUI_HIDDEN_DESIG.indexOf(m.designation) >= 0) return "hidden";
    if (p.output) return "meter";
    if (puiHas(p, "pprops:trigger")) return "trigger";
    if ((f & 2) || puiHas(p, "lv2:toggled")) return "toggle";
    const pts = puiPoints(p), isInt = (f & 4) || puiHas(p, "lv2:integer");
    if (pts.length >= 2 && ((f & 8) || puiHas(p, "lv2:enumeration"))) return "choice";
    // an INTEGER port whose every value is named (a mode, a type…) is a choice too
    if (pts.length >= 2 && isInt && pts.length >= Math.round(p.max - p.min) + 1) return "choice";
    if (isInt) return "int";
    if (puiUnit(p).k === "gain") return "gain";
    if ((f & 16) || puiHas(p, "pprops:logarithmic")) return "log";
    return "knob";
  }
  // decimals shown for a value, by unit and amplitude (never « 5.000000000000000000 »)
  function puiDecimals(p, kind, unit) {
    if (kind === "int" || kind === "choice" || kind === "toggle") return 0;
    const k = (unit || puiUnit(p)).k, span = Math.abs((p.max || 0) - (p.min || 0));
    if (k === "db" || k === "gain") return 1;
    if (k === "hz" || k === "khz") return span >= 100 ? 0 : 1;
    if (k === "pc") return span > 10 ? 0 : 1;
    if (k === "ms") return span > 200 ? 0 : (span > 20 ? 1 : 2);
    if (k === "s") return span >= 10 ? 1 : (span >= 1 ? 2 : 3);
    return span >= 100 ? 0 : (span >= 10 ? 1 : (span >= 1 ? 2 : 3));
  }
  const puiLinToDb = (v, lo) => (v > 0 ? Math.max(lo == null ? PUI_GAIN_FLOOR_DB : lo, 20 * Math.log10(v)) : (lo == null ? PUI_GAIN_FLOOR_DB : lo));
  const puiDbToLin = (db) => Math.pow(10, db / 20);
  function puiNearest(pts, v) {
    let best = 0;
    pts.forEach((x, i) => { if (Math.abs(x - v) < Math.abs(pts[best] - v)) best = i; });
    return best;
  }
  // a value as text: its named value when it has one, linear gains in dB, the precision of its unit
  function puiFmt(v, p) {
    if (typeof v !== "number" || !isFinite(v)) return "—";
    const kind = p.kind || puiKind(p), u = p.unit || puiUnit(p), pts = p.pts || puiPoints(p);
    if (kind === "toggle") return v > (p.min + p.max) / 2 ? "ON" : "OFF";
    const named = pts.find((x) => Math.abs(x[0] - v) < 1e-6 * Math.max(1, Math.abs(x[0])));
    if (named) return named[1];
    if (u.k === "gain") return v <= 0 || 20 * Math.log10(v) <= PUI_GAIN_FLOOR_DB ? "−∞ dB" : (20 * Math.log10(v)).toFixed(1).replace("-", "−") + " dB";
    let x = v, sym = u.sym, d = puiDecimals(p, kind, u);
    if (u.k === "hz" && Math.abs(v) >= 1000) { x = v / 1000; sym = "kHz"; d = Math.abs(x) >= 10 ? 1 : 2; }
    const s = x.toFixed(d).replace("-", "−");
    return sym ? s + (sym === "%" || sym === "°" || sym === "×" ? "" : " ") + sym : s;
  }
  function puiWords(s) {
    return String(s || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]{2,})([a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  }
  // rank of a port in the essentials table (lower = more essential), Infinity when not essential
  function puiEssentialRank(p) {
    let r = Infinity;
    puiWords(p.symbol).concat(puiWords(p.name)).forEach((w) => { const i = PUI_ESSENTIAL_WORDS.indexOf(w); if (i >= 0 && i < r) r = i; });
    return r;
  }
  // trailing number of a symbol (« freq1 », « f_0 », « gain_3 ») when it is a band / section index
  function puiNumber(sym) { const m = /^(.*?[A-Za-z])_?(\d{1,2})$/.exec(sym || ""); return m ? Number(m[2]) : null; }

  // The model of the generic interface: bypass port, sections (declared groups, numbered bands, essentials, advanced),
  // meters (output ports shown live). Sections keep the plugin's port order.
  function puiModel(r) {
    const all = (r.params || []).map((p) => Object.assign({}, p, { kind: puiKind(p), unit: puiUnit(p), pts: puiPoints(p) }));
    all.forEach((p) => { p.dec = puiDecimals(p, p.kind, p.unit); });
    // lv2:enabled = the plugin's own bypass, driven by the chip — never a setting of its own. Some plugins designate
    // TWO ports (x42 darc: « enable » and « hold ») : the one named enable / bypass wins, otherwise the first.
    const en = all.filter((p) => !p.output && p.kind === "toggle" && puiMeta(p).designation === "lv2:enabled");
    const bypass = en.find((p) => /^(enabled?|bypass|on|active)$/i.test(p.symbol)) || en[0] || null;
    const ctl = all.filter((p) => !p.output && p.kind !== "hidden" && p !== bypass);
    const meters = all.filter((p) => p.output && p.kind === "meter");
    const sections = [], groups = r.groups || {}, left = ctl.slice();
    const take = (pred) => { const out = []; for (let i = left.length - 1; i >= 0; i--) if (pred(left[i])) out.unshift(left.splice(i, 1)[0]); return out; };
    // 1. groups the plugin DECLARES (pg:group), labelled as it labels them
    const gk = [];
    ctl.forEach((p) => { const g = puiMeta(p).group; if (g && gk.indexOf(g) < 0) gk.push(g); });
    gk.forEach((g) => {
      const items = take((p) => puiMeta(p).group === g);
      const gi = groups[g] || {};
      if (items.length) sections.push({ key: "g:" + g, kind: "group", title: gi.label || gi.symbol || g.replace(/^.*[#/]/, ""), items });
    });
    // 2. numbered bands / sections (freq1 q1 gain1…, f_0 g_0…): at least two numbers with two settings each
    const byN = {};
    left.forEach((p) => { const n = puiNumber(p.symbol); if (n != null) (byN[n] = byN[n] || []).push(p); });
    const nums = Object.keys(byN).map(Number).filter((n) => byN[n].length >= 2).sort((a, b) => a - b);
    if (nums.length >= 2) nums.forEach((n) => {
      const items = take((p) => puiNumber(p.symbol) === n);
      const named = items.find((p) => p.kind === "toggle" && /\d$/.test(p.name || "") && puiWords(p.name).length === 2);   // « Section 1 »
      sections.push({ key: "n:" + n, kind: "band", n, title: named ? named.name : null, items });
    });
    // 3. essentials, then the rest
    const ranked = left.map((p) => ({ p, r: puiEssentialRank(p) })).filter((x) => x.r < Infinity)
      .sort((a, b) => a.r - b.r || a.p.index - b.p.index).slice(0, PUI_ESSENTIAL_MAX).map((x) => x.p);
    const ess = take((p) => ranked.indexOf(p) >= 0), adv = left.splice(0);
    if (!sections.length && ess.length + adv.length <= PUI_FLAT_MAX) {
      if (ess.length + adv.length) sections.push({ key: "all", kind: "all", title: null, items: ess.concat(adv) });
    } else {
      if (ess.length) sections.unshift({ key: "ess", kind: "essentials", title: null, items: ess });
      if (adv.length) sections.push({ key: "adv", kind: "advanced", title: null, items: adv });
    }
    // open by default: everything when flat; otherwise the essentials, or the first section when there are none
    const firstOpen = sections.find((s) => s.kind === "essentials" || s.kind === "all") || sections[0];
    sections.forEach((s) => { s.open = s === firstOpen || s.kind === "all"; });
    return { bypass, sections, meters, all };
  }

  // COST of a plugin on its core (fiche state): its qualified cost per block (p99.9) against the budget the console gives
  // it inside the block, and blocks that went through untreated lately. over = it cannot hold its budget; warn = close
  // to it (≥ PUI_COST_NEAR) or dry blocks in the last PUI_LATE_WINDOW_MS. Never « Prêt » in green for a plugin that is
  // too heavy (seen: an LSP chorus at 5182 µs for a 5 ms block, shown ready).
  const PUI_COST_NEAR = 0.75, PUI_LATE_WINDOW_MS = 10000;
  function puiCost(i, track, now) {
    if (!i || !i.ready) return null;
    const c = i.counts || {}, late = c.dry_late || 0, dry = late + (c.dry_busy || 0) + (c.dry_nan || 0) + (c.dry_nohost || 0);
    const q = i.qual_p999_us || 0, bud = i.budget_us || i.block_us || 0;
    if (track) {
      if (track.late != null && late > track.late) track.at = now;
      track.late = late;
    }
    const rising = !!(track && track.at && now - track.at < PUI_LATE_WINDOW_MS);
    const out = { us: Math.round(q), budget: Math.round(bud), block: Math.round(i.block_us || 0), dry, late, rising };
    if (bud > 0 && q >= bud) return Object.assign(out, { level: "over" });
    if ((bud > 0 && q >= PUI_COST_NEAR * bud) || rising) return Object.assign(out, { level: "warn" });
    return Object.assign(out, { level: "ok" });
  }

  // ─── Dedicated views: ONE table, URI -> view. kind eq | dyn | meter | spectrum; `model` picks the law. ──────────
  const PUI_VIEWS = (() => {
    const v = {}, add = (uris, view) => uris.forEach((u) => { v[u] = view; });
    const G = "http://gareus.org/oss/lv2/", L = "http://lsp-plug.in/plugins/lv2/", M = G + "meters#";
    add([G + "fil4#mono", G + "fil4#stereo"], { kind: "eq", model: "fil4" });
    add([L + "para_equalizer_x8_mono", L + "para_equalizer_x8_stereo"], { kind: "eq", model: "lspeq", bands: 8 });
    add([L + "para_equalizer_x16_mono", L + "para_equalizer_x16_stereo"], { kind: "eq", model: "lspeq", bands: 16 });
    add([G + "dpl#mono", G + "dpl#stereo"], { kind: "dyn", model: "dpl" });
    add([G + "darc#mono", G + "darc#stereo"], { kind: "dyn", model: "darc" });
    add([L + "compressor_mono", L + "compressor_stereo", L + "compressor_lr", L + "compressor_ms"], { kind: "dyn", model: "lspcomp" });
    add(["urn:zamaudio:ZamComp", "urn:zamaudio:ZamCompX2"], { kind: "dyn", model: "zamcomp" });
    // x42 meters (meters.lv2): the published level is read on the plugin's output control ports
    [["VU", "vu"], ["BBC", "bbc"], ["EBU", "ebu"], ["DIN", "din"], ["NOR", "nor"]].forEach(([n, t]) => {
      add([M + n + "mono"], { kind: "meter", type: t, ports: [["level1", ""]] });
      add([M + n + "stereo"], { kind: "meter", type: t, ports: [["levelL", "L"], ["levelR", "R"]] });
    });
    add([M + "BBCM6"], { kind: "meter", type: "bbc", ports: [["levelM6", "M"], ["levelS6", "S"]] });
    [12, 14, 20].forEach((k) => {
      add([M + "K" + k + "mono"], { kind: "meter", type: "k", k, ports: [["level1", "", "peak"]] });
      add([M + "K" + k + "stereo"], { kind: "meter", type: "k", k, ports: [["levelL", "L", "peakL"], ["levelR", "R", "peakR"]] });
    });
    add([M + "dBTPmono"], { kind: "meter", type: "dbtp", ports: [["level1", "", "peak"]] });
    add([M + "dBTPstereo"], { kind: "meter", type: "dbtp", ports: [["levelL", "L", "peakL"], ["levelR", "R", "peakR"]] });
    add([M + "COR"], { kind: "meter", type: "cor", ports: [["correlation", ""]] });
    add([M + "spectr30mono", M + "spectr30stereo"], { kind: "spectrum" });
    return v;
  })();

  // x42-eq (fil4): the plugin GUI's own response formulas (x42/fil4.lv2 gui/fil4.c: update_filter / update_iir /
  // get_*_response; resonance maps RESHP / RESLP of src/uris.h), at 48 kHz. Values by symbol; a section off is flat.
  const PUI_FS = 48000;
  function puiFil4Sections(v) {
    const out = [];
    for (let i = 1; i <= 4; i++) {
      const on = Number(v["sec" + i]) > 0.5;
      let fr = (v["freq" + i] || 1000) / PUI_FS; fr = Math.max(0.0002, Math.min(0.4998, fr));
      const g = on ? Math.pow(10, 0.05 * (v["gain" + i] || 0)) : 1, bw = v["q" + i] || 0.5;
      const b = 7 * bw * fr / Math.sqrt(g), s2 = (1 - b) / (1 + b), s1 = -Math.cos(2 * Math.PI * fr) * (1 + s2);
      out.push({ s1, s2, gdb: 0.5 * (g - 1) * (1 - s2) });
    }
    return out;
  }
  function puiFil4Shelf(hs, freq, bw, gain) {
    let fr = freq / PUI_FS, q = 0.2129 + bw / 2.25;
    fr = Math.max(0.0004, Math.min(0.47, fr)); q = Math.max(0.25, Math.min(2, q));
    const w0 = 2 * Math.PI * fr, c = Math.cos(w0), A = Math.pow(10, 0.025 * gain), As = Math.sqrt(A), a = Math.sin(w0) / 2 / q;
    let b0, b1, b2, a0, a1, a2;
    if (hs) {
      b0 = A * ((A + 1) + (A - 1) * c + 2 * As * a); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - 2 * As * a);
      a0 = (A + 1) - (A - 1) * c + 2 * As * a; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - 2 * As * a;
    } else {
      b0 = A * ((A + 1) - (A - 1) * c + 2 * As * a); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - 2 * As * a);
      a0 = (A + 1) + (A - 1) * c + 2 * As * a; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - 2 * As * a;
    }
    return { A: (b0 + b2) / a0, B: (b0 - b2) / a0, C: 1 + a2 / a0, D: 1 - a2 / a0, A1: a1 / a0, B1: b1 / a0 };
  }
  function puiFil4Mag(v, f) {
    const w = 2 * Math.PI * f / PUI_FS, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    let db = v.gain || 0;
    puiFil4Sections(v).forEach((s) => {
      let x = c2 + s.s1 * c1 + s.s2, y = s2 + s.s1 * s1;
      const t1 = Math.hypot(x, y);
      x += s.gdb * (c2 - 1); y += s.gdb * s2;
      db += 20 * Math.log10(Math.hypot(x, y) / t1);
    });
    const shelf = (on, hs, fq, bw, g) => {
      if (!on) return 0;
      const k = puiFil4Shelf(hs, fq, bw, g), A = k.A * c1 + k.B1, B = k.B * s1, C = k.C * c1 + k.A1, D = k.D * s1;
      return 20 * Math.log10(Math.sqrt((A * A + B * B) * (C * C + D * D)) / (C * C + D * D));
    };
    db += shelf(Number(v.LSsec) > 0.5, false, v.LSfreq || 80, v.LSq || 1, v.LSgain || 0);
    db += shelf(Number(v.HSsec) > 0.5, true, v.HSfreq || 8000, v.HSq || 1, v.HSgain || 0);
    if (Number(v.HighPass) > 0.5) {
      const fc = Math.max(5, Math.min(PUI_FS / 12, v.HPfreq || 20)), r = 0.7 + 0.78 * Math.tanh(1.82 * ((v.HPQ || 0) - 0.8));
      const q = r < 1.3 ? 3.01 * Math.sqrt(r / (r + 2)) : Math.sqrt(4 - 0.09 / (r - 1.09)), wr = fc / f;
      db += -10 * Math.log10(Math.pow(1 + wr * wr, 2) - Math.pow(q * wr, 2));
    }
    if (Number(v.LowPass) > 0.5) {
      const fc = Math.max(PUI_FS * 0.0002, Math.min(PUI_FS * 0.4998, v.LPfreq || 20000)), r = 3 * Math.pow(Math.max(0, v.LPQ || 0), 3.20772);
      const q = Math.sqrt(4 * r / (1 + r)), x = Math.sin(Math.PI * f / PUI_FS) / Math.sin(Math.PI * fc / PUI_FS);
      db += -10 * Math.log10(Math.pow(1 + x * x, 2) - Math.pow(q * x, 2));
    }
    return db;
  }
  // handles of the x42-eq curve: [id, freq symbol, gain symbol (null: a filter, dragged along the frequency axis), on symbol]
  const PUI_FIL4_HANDLES = [["HP", "HPfreq", null, "HighPass"], ["LS", "LSfreq", "LSgain", "LSsec"], ["1", "freq1", "gain1", "sec1"],
    ["2", "freq2", "gain2", "sec2"], ["3", "freq3", "gain3", "sec3"], ["4", "freq4", "gain4", "sec4"], ["HS", "HSfreq", "HSgain", "HSsec"],
    ["LP", "LPfreq", null, "LowPass"]];
  const PUI_FIL4_BANDS = { HP: ["HighPass", "HPfreq", "HPQ"], LS: ["LSsec", "LSfreq", "LSq", "LSgain"], 1: ["sec1", "freq1", "q1", "gain1"],
    2: ["sec2", "freq2", "q2", "gain2"], 3: ["sec3", "freq3", "q3", "gain3"], 4: ["sec4", "freq4", "q4", "gain4"],
    HS: ["HSsec", "HSfreq", "HSq", "HSgain"], LP: ["LowPass", "LPfreq", "LPQ"] };

  // LSP Parametric Equalizer: an APPROXIMATE curve (RBJ sections: bell / shelves / notch / band-pass, Butterworth
  // HP / LP cascaded ×slope). LSP's own filter modes (RLC, BWC, LRX, APO) differ in shape; the label says so.
  function puiRbjX(type, fc, g, q) {
    const w = 2 * Math.PI * Math.max(1, Math.min(PUI_FS * 0.49, fc)) / PUI_FS, c = Math.cos(w), al = Math.sin(w) / (2 * q);
    if (type === "notch") return [1, -2 * c, 1, 1 + al, -2 * c, 1 - al];
    if (type === "bpf") return [al, 0, -al, 1 + al, -2 * c, 1 - al];
    return rbj(type, Math.max(1, Math.min(PUI_FS * 0.49, fc)), g, q);
  }
  function puiLspEqFilters(v, n) {
    const out = [];
    for (let j = 0; j < n; j++) {
      const t = Math.round(v["ft_" + j] || 0);
      if (!t || Number(v["xm_" + j]) > 0.5) continue;           // off or muted
      const f = v["f_" + j] || 1000, g = puiLinToDb(v["g_" + j] == null ? 1 : v["g_" + j], -60), qq = v["q_" + j] > 0 ? v["q_" + j] : 0.7071;
      const sl = Math.round(v["s_" + j] || 0) + 1, wd = v["w_" + j] || 4, sec = [];
      if (t === 1) sec.push(rbj("peak", f, g, qq));
      else if (t === 2 || t === 4) for (let k = 0; k < sl; k++) sec.push(rbj(t === 2 ? "hpf" : "lpf", f, 0, 0.7071));
      else if (t === 3) sec.push(rbj("highshelf", f, g, qq));
      else if (t === 5) sec.push(rbj("lowshelf", f, g, qq));
      else if (t === 6) sec.push(puiRbjX("notch", f, 0, qq));
      else if (t === 7) sec.push(rbj("peak", f, g, Math.max(qq, 2)));
      else if (t === 9) sec.push(puiRbjX("bpf", f, 0, qq));
      else if (t === 10) { const k = Math.pow(2, wd / 2); for (let i = 0; i < sl; i++) { sec.push(rbj("hpf", f / k, 0, 0.7071)); sec.push(rbj("lpf", f * k, 0, 0.7071)); } }
      else if (t === 11) sec.push(puiRbjX("notch", f, 0, Math.max(0.1, Math.sqrt(Math.pow(2, wd)) / (Math.pow(2, wd) - 1))));
      if (sec.length) out.push({ j, coef: sec });                // 8 = allpass: flat in magnitude
    }
    return out;
  }
  const puiLspEqMag = (v, n, f) => puiLspEqFilters(v, n).reduce((a, x) => a + magDb(x.coef, f), 0);

  // Static TRANSFER law of a dynamics plugin (input dB -> output dB) from its own settings, and the threshold to mark.
  //  zamcomp, lspcomp: soft knee (the console's comp law); LSP gives linear thresholds / knee / makeup (G units);
  //  dpl: brick wall at the threshold after the input gain; darc: x42-darc's law (src/lv2.c: gain = (20·zr2)^(-ratio/2),
  //  zr2 = threshold power + signal power: auto make-up below the knee, ratio 0..1 = 1:1 .. limiter).
  function puiDynLaw(model, v) {
    const lin = (x) => puiLinToDb(x, -120);
    if (model === "zamcomp") {
      const p = { threshold: v.thr || 0, ratio: v.rat || 1, knee_db: v.kn || 0, makeup_db: v.mak || 0 };
      return { thr: p.threshold, fn: (x) => dynOut("comp", p, x) };
    }
    if (model === "lspcomp") {
      const kn = v.kn > 0 ? v.kn : 0.5, p = { threshold: lin(v.al == null ? 0.25 : v.al), ratio: v.cr || 1, knee_db: -40 * Math.log10(Math.min(1, kn)), makeup_db: lin(v.mk == null ? 1 : v.mk) };
      return { thr: p.threshold, fn: (x) => dynOut("comp", p, x), mode: Math.round(v.cm || 0) };
    }
    if (model === "dpl") {
      const g = v.gain || 0, t = v.threshold == null ? -1 : v.threshold;
      return { thr: t - g, fn: (x) => Math.min(x + g, t) };
    }
    if (model === "darc") {
      const g = v.inputgain || 0, t = v.threshold == null ? -30 : v.threshold, r = Math.max(0, Math.min(1, v.Ratio || 0));
      const gain = (y) => -r * (10 + 10 * Math.log10(Math.pow(10, t / 10) + Math.pow(10, y / 10)));
      return { thr: t - g, fn: (x) => x + g + gain(x + g), gain };
    }
    return null;
  }
  // Gain reduction NOW (dB, ≥ 0) from what the plugin publishes on its output ports, or null when it publishes none.
  function puiDynGr(model, v, out) {
    const has = (k) => typeof out[k] === "number" && isFinite(out[k]);
    if (model === "zamcomp") return has("gr") ? Math.max(0, out.gr) : null;
    if (model === "lspcomp") {
      const ks = ["rlm", "rlm_l", "rlm_r"].filter(has);
      return ks.length ? Math.max(...ks.map((k) => Math.max(0, -puiLinToDb(out[k], -120)))) : null;
    }
    if (model === "dpl") return has("level") ? Math.max(0, out.level) : null;   // peak over the threshold (src/lv2.cc)
    if (model === "darc") {                                                      // gain now vs the gain at rest
      if (!has("gain_min")) return null;
      const L = puiDynLaw("darc", v);
      return Math.max(0, L.gain(-120) - out.gain_min);
    }
    return null;
  }

  // x42 meters: needle DEFLECTION 0..1 from the published value — the plugin GUI's own law (x42/meters.lv2
  // gui/needle.c: meter_deflect). The published value already carries the calibration (ref → rlgain in
  // src/meters.cc), so the scale marks sit at fixed values: mark at x dB ↔ value 10^((x + off) / 20).
  function puiDeflect(type, v) {
    if (type === "vu") return 5.6234149 * v;
    if (type === "bbc" || type === "ebu") { v *= 3.17; return v < 0.1 ? v * 0.855 : 0.3 * Math.log(v) + 0.77633; }
    if (type === "din") { v = Math.sqrt(Math.sqrt(2.002353 * v)) - 0.1885; return v < 0 ? 0 : v; }
    if (type === "nor") return v < 1e-5 ? 0 : 0.4166666 * Math.log10(v) + 1.125;
    if (type === "cor") return 0.5 * (1 + v);
    return 0;
  }
  // scale marks [label, deflection]: BBC 1–7 (4 dB apart, « 4 » = alignment), EBU −12…+12 (« TEST » = 0),
  // DIN −50…+5, Nordic −36…+6 (« TEST » = 0), VU −20…+3, correlation −1…+1
  function puiScale(type) {
    const at = (x, off) => puiDeflect(type, Math.pow(10, (x + off) / 20));
    if (type === "bbc") return [1, 2, 3, 4, 5, 6, 7].map((k) => [String(k), at(4 * (k - 4), -18)]);
    if (type === "ebu") return [-12, -8, -4, 0, 4, 8, 12].map((x) => [x === 0 ? "TEST" : (x > 0 ? "+" : "") + x, at(x, -18)]);
    if (type === "din") return [-50, -40, -30, -20, -10, -5, 0, 5].map((x) => [(x > 0 ? "+" : "") + x, at(x, -6)]);
    if (type === "nor") return [-36, -30, -24, -18, -12, -6, 0, 6].map((x) => [x === 0 ? "TEST" : (x > 0 ? "+" : "") + x, at(x, -18)]);
    if (type === "vu") return [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3].map((x) => [(x > 0 ? "+" : "") + x, at(x, -18)]);
    if (type === "cor") return [-1, -0.5, 0, 0.5, 1].map((x) => [(x > 0 ? "+" : "") + x, puiDeflect("cor", x)]);
    return [];
  }
  // bar meters (K-meter, true peak): published value -> dBFS as the plugin GUI reads it (gui/kmeter.c: floor -90 dB);
  // no calibration there (src/meters.cc applies rlgain to the needles only). ≤ −500 = the plugin's UI handshake: no reading.
  const puiBarDb = (v) => (typeof v !== "number" || v <= -500 ? null : (v > 0.000031623 ? 20 * Math.log10(v) : -90));
  // x42 1/3-octave spectrum (meters.lv2 spectr30*): the plugin publishes each band in dB, sine-calibrated (a 1 kHz tone
  // at −20 dBFS reads −20 in its band, pink noise at −20 dBFS RMS about −33 per band: a band is ~15 dB under the whole).
  // Its own GUI (gui/dpm.c, log_meter) draws them on the IEC 60268-18 law, −70 dB at the floor, +6 dB at the top, after
  // adding its display gain (port UIgain, which the DSP never reads). Same law here: drawn on the port range linearly
  // (−100…+6), the bands of a real programme sat in the lower half and barely moved. Fraction 0…1.
  function puiIecDeflect(db) {
    if (typeof db !== "number" || !isFinite(db)) return 0;
    let d;
    if (db < -70) d = 0;
    else if (db < -60) d = (db + 70) * 0.25;
    else if (db < -50) d = (db + 60) * 0.5 + 2.5;
    else if (db < -40) d = (db + 50) * 0.75 + 7.5;
    else if (db < -30) d = (db + 40) * 1.5 + 15;
    else if (db < -20) d = (db + 30) * 2 + 30;
    else if (db < 6) d = (db + 20) * 2.5 + 50;
    else d = 115;
    return d / 115;
  }
  // band label from its SYMBOL (band25, band31, band1250 — the plugin's own names say « 2.5Hz » for 2.5 kHz)
  function puiBandLabel(sym) {
    const m = /^band(\d+)$/.exec(sym || "");
    if (!m) return sym || "";
    const f = Number(m[1]) === 31 ? 31.5 : Number(m[1]);
    return f >= 1000 ? String(f / 1000) + "k" : String(f);
  }
  // ═══ END PLUGIN UI PURE ═══
  // ═══ PLUGIN UI (DOM) ═══════════════════════════════════════════════════════════════════════════════════════
  // Generic interface of a third-party plugin (every plugin) and the dedicated views of a few (PUI_VIEWS). Values are
  // written where the old flat list wrote them (…params.values.<symbol>): tool memories, copy / paste and the macro
  // tree (param_tree_id, map_caps) see the same paths. Output ports (measures, gain reduction) are read live by the
  // open fiche only (/plugins/params?outputs=1, ≥ PUI_LIVE_MS apart, one request at a time): nothing in the audio thread.
  const PUI = { open: {}, gen: {}, cost: {} };   // folded sections (uri|key), « all parameters » chosen (insert id), cost track
  const PUI_LIVE_MS = 100;
  const puiSecTitle = (sec) => sec.title || (sec.kind === "essentials" ? T("pui.essentials", "Essentiels")
    : sec.kind === "advanced" ? T("pui.advanced", "Avancé") : sec.kind === "band" ? fmt(T("pui.band", "Bande {n}"), { n: sec.n })
    : T("pui.settings", "Réglages"));
  // the spec of one control port for bindParam (sp: wire conversion) and the control kind
  function puiSpec(p) {
    const sp = { k: p.symbol, min: p.min, max: p.max, def: p.default, unit: p.unit.sym };
    if (p.kind === "toggle" || p.kind === "trigger") return { kind: "toggle", sp: { k: p.symbol, type: "bool", num: true, min: p.min, max: p.max } };
    if (p.kind === "choice") return { kind: p.pts.length <= 5 ? "buttons" : "select", sp: { k: p.symbol, pts: p.pts.map((x) => x[0]) } };
    if (p.kind === "int") return { kind: "knob", sp: Object.assign(sp, { step: 1, precision: 0 }) };
    if (p.kind === "gain") {
      const lo = p.min > 0 ? Math.max(PUI_GAIN_FLOOR_DB, 20 * Math.log10(p.min)) : PUI_GAIN_FLOOR_DB;
      const hi = Math.max(lo + 1, p.max > 0 ? 20 * Math.log10(p.max) : 0);
      return { kind: "knob", sp: { k: p.symbol, min: lo, max: hi, def: puiLinToDb(p.default, lo), unit: "dB", step: 0.1, precision: 1, lin: { lo, min: p.min, max: p.max } } };
    }
    if (p.kind === "log") {
      const lo = p.min > 0 ? p.min : (p.max > 0 ? p.max / 1000 : 0.001);
      return { kind: "knob", sp: Object.assign(sp, { min: lo, scale: "log" }) };
    }
    return { kind: "knob", sp: Object.assign(sp, { step: Math.pow(10, -p.dec), precision: p.dec }) };
  }
  // one control for one port; `onSet` (optional) is told of every change made here (a curve redraws)
  function puiControl(host, vp, p, onSet) {
    const cell = div("ac-pui-cell" + (p.kind === "choice" && p.pts.length > 5 ? " ac-pui-cell--wide" : ""), host);
    const label = p.name || p.symbol, S = puiSpec(p);
    if (getAt(DOC, vp) === undefined) { const m = /^(.*)\.([^.]+)$/.exec(vp), vals = m && getAt(DOC, m[1]); if (vals) vals[m[2]] = p.default; }
    let inst;
    if (p.kind === "trigger") {
      inst = mk("toggle", cell, { label, mode: "momentary", size: "small" });
      inst.on("change", (on) => { sendSet(vp, on ? p.max : p.min); if (onSet) onSet(); });
    } else if (S.kind === "toggle") inst = bindParam("toggle", cell, { label, size: "small", led: true }, vp, S.sp);
    else if (S.kind !== "knob") inst = bindParam(S.kind, cell, { label, options: p.pts.map((x, i) => ({ value: i, label: x[1] })) }, vp, S.sp);
    else {
      const o = knobOpts(S.sp, { label });
      if (S.sp.precision != null) o.precision = S.sp.precision;
      inst = bindParam("knob", cell, o, vp, S.sp);
    }
    if (onSet && p.kind !== "trigger") inst.on("input", () => onSet());
    if (puiHas(p, "pprops:expensive")) { cell.classList.add("ac-pui-cell--exp"); cell.title = T("pui.expensive", "Réglage coûteux : le changer peut faire passer des blocs sans traitement"); }
    // a CONTINUOUS port with named values (x42-eq resonance « −3 dB flat »…): the knob, plus one touch per name
    if (p.kind !== "choice" && p.kind !== "toggle" && p.pts.length && !PUBLIC && !CURDIS) {
      const row = div("ac-pui-pts", cell);
      p.pts.forEach((x) => {
        const b = document.createElement("button"); b.type = "button"; b.className = "ac-pui-pt"; b.textContent = x[1];
        b.addEventListener("click", () => { sendSet(vp, x[0]); syncAll(); if (onSet) onSet(); });
        row.appendChild(b);
      });
    }
    return inst;
  }
  // The plugin's lv2:enabled port is not a setting: the chip bypasses the insert. The port is HELD at « on » — a plugin
  // left disabled inside (an old state, a preset) would pass dry while its chip says active.
  function puiHoldEnabled(vbase, model) {
    const b = model.bypass;
    if (!b || PUBLIC || CURDIS) return false;
    const v = getAt(DOC, vbase + b.symbol);
    if (typeof v === "number" && v > (b.min + b.max) / 2) return false;
    sendSet(vbase + b.symbol, b.max);
    return true;
  }
  // a foldable section, 44 px header; its state survives a render (per plugin URI and section)
  function puiSection(host, uri, key, title, open, count) {
    const k = uri + "|" + key, isOpen = PUI.open[k] != null ? PUI.open[k] : open;
    const sec = div("ac-pui-sec" + (isOpen ? " open" : ""), host);
    const h = document.createElement("button"); h.type = "button"; h.className = "ac-pui-sec-h";
    h.setAttribute("aria-expanded", isOpen ? "true" : "false");
    h.textContent = title + (count ? " · " + count : "");
    sec.appendChild(h);
    const body = div("ac-pui-grid", sec);
    body.hidden = !isOpen;
    h.addEventListener("click", () => { const o = body.hidden; body.hidden = !o; PUI.open[k] = o; sec.classList.toggle("open", o); h.setAttribute("aria-expanded", o ? "true" : "false"); });
    return body;
  }
  // GENERIC interface: sections (declared groups, bands, essentials, advanced), then the live measures
  function pluginGeneric(ctl, vbase, r, model, live) {
    puiHoldEnabled(vbase, model);
    const uri = r.uri || "";
    model.sections.forEach((sec) => {
      const body = puiSection(ctl, uri, sec.key, puiSecTitle(sec), sec.open, sec.kind === "advanced" ? sec.items.length : 0);
      sec.items.forEach((p) => puiControl(body, vbase + p.symbol, p));
    });
    if (model.meters.length) puiReadouts(puiSection(ctl, uri, "meters", T("pui.meters", "Mesures"), true, 0), model.meters, live);
    // nothing to set nor to read: a plugin whose measures go to ITS OWN interface only (atom ports — x42 EBU R128,
    // histograms, scopes) says so, otherwise its fiche looked dead
    if (!model.sections.length && !model.meters.length)
      div("ac-out-sub", ctl, esc(r.atom_out > 0 ? T("plug.gui_only", "Ce plugin n'a aucun réglage ni mesure lisible ici : il ne parle qu'à sa propre interface, visible seulement dans son interface native.")
        : T("plug.no_params", "Ce plugin n'a pas de réglage.")));
  }
  // output ports as read-outs (their unit, their precision), refreshed by the live read
  function puiReadouts(host, meters, live) {
    const cells = meters.map((p) => {
      const c = div("ac-pui-ro", host);
      div("ac-pui-ro-k", c, esc(p.name || p.symbol));
      return { p, v: div("ac-pui-ro-v", c, "—") };
    });
    live.push((out) => cells.forEach((c) => { const v = out[c.p.symbol]; if (typeof v === "number") c.v.textContent = puiFmt(v, c.p); }));
  }
  const puiVals = (vbase, model) => {
    const o = {};
    model.all.forEach((p) => { if (!p.output) { const v = getAt(DOC, vbase + p.symbol); o[p.symbol] = typeof v === "number" ? v : p.default; } });
    return o;
  };
  const puiBy = (model) => { const o = {}; model.all.forEach((p) => { o[p.symbol] = p; }); return o; };
  const puiClampTo = (p, v) => Math.max(Math.min(p.min, p.max), Math.min(Math.max(p.min, p.max), v));

  // ─── EQ view (x42-eq, LSP Parametric Equalizer): its response, one handle per band (drag: frequency ↔, gain ↕) ──
  function eqCurveSvg(magAt, W, H, handles) {
    const pts = [];
    for (let i = 0; i <= 160; i++) {
      const fr = FMIN * Math.pow(FMAX / FMIN, i / 160), g = magAt(fr);
      pts.push(fx(fr, W).toFixed(1) + " " + gy(Math.max(-GMAX, Math.min(GMAX, isFinite(g) ? g : -GMAX)), H).toFixed(1));
    }
    const path = "M" + pts.join(" L");
    return '<svg viewBox="0 0 ' + W + " " + H + '" class="ac-eq-svg" aria-hidden="true">' + eqGrid(W, H, false)
      + '<path class="ac-eq-fill" d="' + path + " L" + W + " " + gy(0, H) + " L0 " + gy(0, H) + ' Z"/><path class="ac-eq-line" d="' + path + '"/>'
      + (handles || "") + "</svg>";
  }
  function puiEqView(s, vbase, model, view) {
    const by = puiBy(model), fil4 = view.model === "fil4";
    const mag = (v, f) => (fil4 ? puiFil4Mag(v, f) : puiLspEqMag(v, view.bands, f));
    // handles: [id, freq symbol, gain symbol | null, on test]
    const hs = fil4 ? PUI_FIL4_HANDLES.filter((h) => by[h[1]]).map((h) => ({ id: h[0], f: h[1], g: h[2], on: (v) => Number(v[h[3]]) > 0.5, band: PUI_FIL4_BANDS[h[0]] }))
      : Array.from({ length: view.bands }, (_, j) => ({ id: String(j + 1), f: "f_" + j, g: "g_" + j, lin: true,
          on: (v) => Math.round(v["ft_" + j] || 0) > 0 && !(Number(v["xm_" + j]) > 0.5),
          band: ["ft_" + j, "f_" + j, "g_" + j, "q_" + j, "s_" + j, "xm_" + j, "fm_" + j] })).filter((h) => by[h.f]);
    const H = 150, box = div("ac-eq-box", s);
    let sel = 0;
    const draw = () => {
      const v = puiVals(vbase, model), W = fit.W;
      let h = "";
      hs.forEach((x, i) => {
        const fr = v[x.f] || 1000, on = x.on(v), y = gy(Math.max(-GMAX, Math.min(GMAX, on ? mag(v, fr) : 0)), H);
        h += '<g class="ac-eq-h' + (i === sel ? " sel" : "") + (on ? "" : " off") + '" data-i="' + i + '"><circle cx="' + fx(Math.max(FMIN, Math.min(FMAX, fr)), W).toFixed(1)
          + '" cy="' + y.toFixed(1) + '" r="' + (i === sel ? 13 : 11) + '"/><text x="' + fx(Math.max(FMIN, Math.min(FMAX, fr)), W).toFixed(1) + '" y="' + (y + 3.5).toFixed(1) + '">' + esc(x.id) + "</text></g>";
      });
      box.innerHTML = eqCurveSvg((f) => mag(v, f), W, H, h);
    };
    const fit = fitCurve(box, draw);
    draw(); SYNC.push(draw);
    if (!fil4) div("ac-out-sub", s, esc(T("pui.approx", "Courbe approchée : les modes de filtre propres au plugin (RLC, BWC, LRX…) ne sont pas reproduits.")));
    if (!PUBLIC && !CURDIS) {
      let drag = null;
      box.addEventListener("pointerdown", (ev) => {
        const g = ev.target.closest && ev.target.closest(".ac-eq-h"); if (!g) return;
        ev.preventDefault(); const i = Number(g.dataset.i);
        if (i !== sel) { sel = i; paintBand(); }
        drag = { i, id: ev.pointerId }; try { box.setPointerCapture(ev.pointerId); } catch (e) { /* gone */ } box.classList.add("ctl-dragging");
      });
      box.addEventListener("pointermove", (ev) => {
        if (!drag || ev.pointerId !== drag.id) return;
        const x = hs[drag.i], W = fit.W, rc = box.querySelector("svg").getBoundingClientRect();
        const px = Math.max(0, Math.min(W, (ev.clientX - rc.left) / rc.width * W)), py = Math.max(0, Math.min(H, (ev.clientY - rc.top) / rc.height * H));
        const fr = Math.round(puiClampTo(by[x.f], xf(px, W)));
        sendSet(vbase + x.f, fr);
        if (x.g && by[x.g]) {
          const db = Math.round(Math.max(-GMAX, Math.min(GMAX, yg(py, H))) * 10) / 10;
          sendSet(vbase + x.g, puiClampTo(by[x.g], x.lin ? puiDbToLin(db) : db));
        }
        syncAll(); draw();
      });
      const end = (ev) => { if (drag && ev.pointerId === drag.id) { drag = null; box.classList.remove("ctl-dragging"); } };
      box.addEventListener("pointerup", end); box.addEventListener("pointercancel", end);
    }
    const tabs = div("ac-eq-tabs", s), ctl = div("ac-pui-grid", s);
    const paintBand = () => {
      tabs.innerHTML = "";
      hs.forEach((x, i) => {
        const t = document.createElement("button"); t.type = "button"; t.className = "ac-eq-tab" + (i === sel ? " sel" : "");
        t.textContent = x.id; t.setAttribute("aria-pressed", i === sel ? "true" : "false");
        t.addEventListener("click", () => { sel = i; paintBand(); draw(); });
        tabs.appendChild(t);
      });
      ctl.innerHTML = "";
      (hs[sel] ? hs[sel].band : []).forEach((k) => { if (by[k] && by[k].kind !== "hidden") puiControl(ctl, vbase + k, by[k], draw); });
      if (fil4 && by.gain) puiControl(ctl, vbase + "gain", by.gain, draw);
      syncAll();
    };
    paintBand();
  }

  // ─── Dynamics view (x42 dpl / darc, LSP Compressor, ZamComp): transfer curve, gain reduction published by the plugin
  const PUI_DYN_MAIN = { zamcomp: ["thr", "rat", "kn", "att", "rel", "mak", "slew"], lspcomp: ["cm", "al", "cr", "kn", "at", "rt", "mk", "cdw"],
    dpl: ["gain", "threshold", "release", "truepeak"], darc: ["inputgain", "threshold", "Ratio", "attack", "release", "hold"] };
  function puiDynView(s, vbase, model, view, live) {
    const by = puiBy(model), row = div("ac-dyn-row", s), cv = div("ac-dyn-curve", row);
    const draw = () => { const L = puiDynLaw(view.model, puiVals(vbase, model)); if (L) cv.innerHTML = lawSvg(L.fn, L.thr, 150, false); };
    draw(); SYNC.push(draw);
    const side = div("ac-dyn-side", row);
    div("ac-fsec-k", side, esc(T("fiche.gr", "Réduction de gain")));
    const g = mk("grmeter", div("", side), { orientation: "horizontal", max: 20, readout: true, ticks: [0, 6, 12, 20], label: "" });
    const hist = div("ac-dyn-hist", side), note = div("ac-out-sub", side), a = [];
    note.hidden = true;
    live.push((out) => {
      const gr = puiDynGr(view.model, puiVals(vbase, model), out);
      if (gr == null) { note.hidden = false; note.textContent = T("pui.no_gr", "Le plugin ne publie pas sa réduction de gain : courbe seule."); return; }
      note.hidden = true; g.set(gr); a.push(gr); if (a.length > HIST_N) a.shift();
      const pts = a.map((v, i) => (i * 200 / (HIST_N - 1)).toFixed(1) + " " + (Math.min(20, v) * 2.5).toFixed(1));
      hist.innerHTML = '<svg viewBox="0 0 200 50" preserveAspectRatio="none" aria-hidden="true"><path class="ac-gr-hist" d="M0 0 L' + pts.join(" L") + " L" + ((a.length - 1) * 200 / (HIST_N - 1)).toFixed(1) + ' 0 Z"/></svg>';
    });
    if (view.model === "lspcomp") {
      const md = div("ac-out-sub", s), paint = () => { md.hidden = Math.round(puiVals(vbase, model).cm || 0) === 0; };
      md.textContent = T("pui.lsp_mode", "Courbe tracée pour le mode « Down » (compression vers le bas).");
      paint(); SYNC.push(paint);
    }
    const r = div("ac-pui-grid", s);
    (PUI_DYN_MAIN[view.model] || []).forEach((k) => { if (by[k] && by[k].kind !== "hidden") puiControl(r, vbase + k, by[k], draw); });
  }

  // ─── Meter views (x42 meters.lv2): needle on the standard's scale, or bars (K-meter, true peak), or 1/3-octave bands
  function puiNeedleSvg(type, label) {
    const W = 220, H = 128, cx = W / 2, cy = H - 10, R = 100, ang = (d) => (-50 + 100 * d) * Math.PI / 180;
    const pt = (d, r) => [(cx + r * Math.sin(ang(d))).toFixed(1), (cy - r * Math.cos(ang(d))).toFixed(1)];
    let g = "";
    const arc = (d0, d1, r, cls) => { const a = pt(d0, r), b = pt(d1, r); g += '<path class="' + cls + '" d="M' + a.join(" ") + " A" + r + " " + r + " 0 0 1 " + b.join(" ") + '"/>'; };
    arc(0, 1, R - 6, "ac-mtr-arc");
    if (type === "vu") arc(puiDeflect("vu", Math.pow(10, -18 / 20)), 1, R - 6, "ac-mtr-arc ac-mtr-arc--hot");
    puiScale(type).forEach(([t, d]) => {
      if (d < -0.01 || d > 1.01) return;
      const a = pt(d, R - 12), b = pt(d, R - 2), c = pt(d, R + 8);
      g += '<line class="ac-mtr-tick" x1="' + a[0] + '" y1="' + a[1] + '" x2="' + b[0] + '" y2="' + b[1] + '"/>'
        + '<text class="ac-mtr-lab" x="' + c[0] + '" y="' + c[1] + '">' + esc(t) + "</text>";
    });
    return '<svg viewBox="0 0 ' + W + " " + H + '" class="ac-mtr-svg" role="img" aria-label="' + esc(label) + '">' + g
      + '<line class="ac-mtr-needle" x1="' + cx + '" y1="' + cy + '" x2="' + cx + '" y2="' + (cy - R + 4) + '" transform="rotate(-50 ' + cx + " " + cy + ')"/>'
      + '<circle class="ac-mtr-pivot" cx="' + cx + '" cy="' + cy + '" r="5"/></svg>';
  }
  // reading in the scale's own unit, for the text under the needle
  function puiNeedleText(type, v) {
    if (type === "cor") return (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(2);
    if (!(v > 0)) return "—";
    const db = 20 * Math.log10(v);
    if (type === "bbc") return "PPM " + Math.max(0, 4 + (db + 18) / 4).toFixed(1);
    if (type === "din") return (db + 6).toFixed(1).replace("-", "−") + " dB";
    if (type === "vu") return (db + 18).toFixed(1).replace("-", "−") + " VU";
    return (db + 18).toFixed(1).replace("-", "−") + " dB";
  }
  function puiMeterView(s, vbase, model, view, live) {
    const wrap = div("ac-mtr-row", s), by = puiBy(model);
    const ports = view.ports.filter((x) => by[x[0]]);
    if (view.type === "k" || view.type === "dbtp") {
      // dBFS range shown: −40…0 for a K-meter (its scale reads dBFS + K), −60…0 for true peak
      const lo = view.type === "k" ? -40 : -60, K = view.k || 0;
      const ticks = view.type === "k" ? [-20, -10, -5, 0, 4, 8, 12, 14, 20].filter((t) => t - K >= lo && t - K <= 0) : [-60, -48, -36, -24, -18, -12, -6, -3, 0];
      const pos = (db) => Math.max(0, Math.min(1, (db - lo) / -lo)) * 100;
      const bars = ports.map((x) => {
        const c = div("ac-mtr-bar", wrap);
        div("ac-pui-ro-k", c, esc(x[1] || (view.type === "k" ? "K-" + K : "dBTP")));
        const tr = div("ac-mtr-track", c), fill = div("ac-mtr-fill", tr), pk = div("ac-mtr-peak", tr), val = div("ac-pui-ro-v", c, "—");
        const sc = div("ac-mtr-scale", c);
        ticks.forEach((t) => { const tk = div("ac-mtr-sct", sc, esc((view.type === "k" && t > 0 ? "+" : "") + t)); tk.style.left = pos(view.type === "k" ? t - K : t) + "%"; });
        return { x, fill, pk, val };
      });
      live.push((out) => bars.forEach((b) => {
        const db = puiBarDb(out[b.x[0]]);
        if (db == null) return;
        const lvl = view.type === "k" ? db + K : db;
        b.fill.style.width = pos(db) + "%";
        b.fill.classList.toggle("hot", view.type === "k" ? lvl > 4 : db > -1);
        b.fill.classList.toggle("warm", view.type === "k" && lvl > 0 && lvl <= 4);
        const pdb = b.x[2] ? puiBarDb(out[b.x[2]]) : null;
        if (pdb != null) b.pk.style.left = pos(pdb) + "%";
        b.val.textContent = db <= -90 ? "−∞" : (lvl >= 0 && view.type === "k" ? "+" : "") + lvl.toFixed(1).replace("-", "−") + (view.type === "k" ? "" : " dBTP");
      }));
      return;
    }
    const needles = ports.map((x) => {
      const c = div("ac-mtr-cell", wrap);
      c.innerHTML = puiNeedleSvg(view.type, x[1] || "");
      if (x[1]) div("ac-pui-ro-k", c, esc(x[1]));
      return { x, line: c.querySelector(".ac-mtr-needle"), val: div("ac-pui-ro-v", c, "—") };
    });
    live.push((out) => needles.forEach((n) => {
      const v = out[n.x[0]];
      if (typeof v !== "number" || v <= -500) return;
      const d = Math.max(-0.02, Math.min(1.04, puiDeflect(view.type, v)));
      if (n.line) n.line.setAttribute("transform", "rotate(" + (-50 + 100 * d).toFixed(2) + " 110 118)");
      n.val.textContent = puiNeedleText(view.type, v);
    }));
    if (by.ref && by.ref.kind !== "hidden") puiControl(div("ac-pui-grid", s), vbase + "ref", by.ref);   // « Reference Level 0dBu »
  }
  // graduations of the spectrum view (dB, the levels its own GUI rules)
  const PUI_SPEC_LINES = [0, -3, -9, -18, -30, -40, -50, -60];
  const puiSpecDb = (v) => (v <= -99.5 ? "−∞" : v.toFixed(1).replace("-", "−")) + " dB";
  // x42 1/3-octave spectrum: bars on the plugin GUI's law (puiIecDeflect) after its display gain, its peak-hold ports
  // (max*, ≤ −500 = the plugin's reset handshake), dB graduations, band frequencies, the read value of one band (touched,
  // or the loudest), the display gain and the peak reset its GUI offers
  function puiSpectrumView(s, vbase, model, live) {
    const by = puiBy(model);
    const bands = model.all.filter((p) => p.output && /^band\d+$/.test(p.symbol)).sort((a, b) => a.index - b.index);
    const gainOf = () => { const g = getAt(DOC, vbase + "UIgain"); return typeof g === "number" && isFinite(g) ? g : 0; };
    const box = div("ac-mtr-spec", s), grid = div("ac-mtr-spec-grid", box);
    const cols = bands.map((p) => {
      const c = div("ac-mtr-spec-c", box), pk = by["max" + p.symbol.slice(4)] || null;
      c.title = puiBandLabel(p.symbol) + " Hz";
      return { p, pk, c, f: div("ac-mtr-spec-f", c), m: pk && pk.output ? div("ac-mtr-spec-pk", c) : null, v: null, pv: null };
    });
    const axis = div("ac-mtr-spec-ax", s);
    cols.forEach((c, i) => div("ac-mtr-spec-axl", axis, i % 3 === 1 ? esc(puiBandLabel(c.p.symbol)) : ""));
    const ro = div("ac-mtr-spec-ro", s, "—");
    let sel = -1, gDrawn = null;
    const drawGrid = (g) => {
      grid.innerHTML = "";
      PUI_SPEC_LINES.forEach((db) => {
        const y = puiIecDeflect(db + g);
        if (y <= 0.015 || y > 1) return;
        const l = div("ac-mtr-spec-gl", grid, esc(String(db).replace("-", "−")));
        l.style.bottom = (y * 100).toFixed(1) + "%";
      });
      gDrawn = g;
    };
    const readout = () => {
      let i = sel;
      if (i < 0) { let best = -Infinity; cols.forEach((c, k) => { if (c.v != null && c.v > best) { best = c.v; i = k; } }); }
      const c = cols[i];
      if (!c || c.v == null) { ro.textContent = "—"; return; }
      ro.textContent = (sel < 0 ? T("pui.spec_loudest", "Bande la plus forte") + " · " : "") + puiBandLabel(c.p.symbol) + " Hz : "
        + puiSpecDb(c.v) + (c.pv != null ? " · " + T("pui.spec_peak", "crête") + " " + puiSpecDb(c.pv) : "");
    };
    // a touch picks the band under the finger (the columns are narrow: picked by position, not by target), again = back
    // to the loudest band
    box.addEventListener("pointerdown", (e) => {
      const r = box.getBoundingClientRect(), k = Math.floor(((e.clientX - r.left) / (r.width || 1)) * cols.length);
      sel = k === sel || k < 0 || k >= cols.length ? -1 : k;
      cols.forEach((c, j) => c.c.classList.toggle("sel", j === sel));
      readout();
    });
    live.push((out) => {
      const g = gainOf();
      if (g !== gDrawn) drawGrid(g);
      cols.forEach((c) => {
        const v = out[c.p.symbol];
        if (typeof v === "number" && v > -500) {
          c.v = v;
          c.f.style.height = (puiIecDeflect(v + g) * 100).toFixed(1) + "%";
          c.f.classList.toggle("warm", v > -9 && v <= -3);
          c.f.classList.toggle("hot", v > -3);
        }
        const pv = c.m ? out[c.pk.symbol] : undefined;
        if (typeof pv !== "number") return;
        if (pv <= -500) { c.pv = null; c.m.hidden = true; return; }   // peaks being reset
        c.pv = pv; c.m.hidden = false;
        c.m.style.bottom = (puiIecDeflect(pv + g) * 100).toFixed(1) + "%";
      });
      readout();
    });
    const row = div("ac-pui-grid", s);
    if (by.UIgain) puiControl(row, vbase + "UIgain", Object.assign({}, by.UIgain, { kind: "knob", name: T("pui.spec_gain", "Gain d'affichage"), unit: { sym: "dB", k: "db" }, pts: [] }));
    if (by.UIreset && !PUBLIC && !CURDIS) {
      // the plugin resets its peaks when this port changes to a value under 3 in magnitude: 1 and −1 in turn
      const b = document.createElement("button"); b.type = "button"; b.className = "ac-fiche-btn";
      b.textContent = T("pui.spec_reset", "Remettre les crêtes à zéro");
      b.addEventListener("click", () => { const cur = getAt(DOC, vbase + "UIreset"); sendSet(vbase + "UIreset", cur === 1 ? -1 : 1); });
      div("ac-frow", s).appendChild(b);
    }
    div("ac-out-sub", s, esc(T("pui.spec_hint", "Niveau de chaque tiers d'octave, étalonné sur un sinus : un bruit rose à −20 dBFS donne environ −33 dB par bande. La version stéréo mesure (G + D) / 2.")));
  }
  // dedicated view of a plugin (PUI_VIEWS), always with a way to the generic interface
  function pluginView(ctl, vbase, r, model, view, live) {
    puiHoldEnabled(vbase, model);
    if (view.kind === "eq") puiEqView(ctl, vbase, model, view);
    else if (view.kind === "dyn") puiDynView(ctl, vbase, model, view, live);
    else if (view.kind === "meter") puiMeterView(ctl, vbase, model, view, live);
    else if (view.kind === "spectrum") puiSpectrumView(ctl, vbase, model, live);
  }
  // ═══ NATIVE INTERFACE (plugin_gui, 2026-10-18) ═════════════════════════════════════════════════════════════
  // The plugin's OWN interface, shown by a plugin_gui container (a separate plugin: the display stack never enters
  // this console). The orchestrator says whether one is deployed and reachable, and which plugins it can show
  // (/api/containers/<console>/native-gui); opening, the picture and the gestures all go through it with the user's
  // session (plugins.operate). ONE native interface per console: the server closes the previous one; this page
  // warns first when the previous one is its own, and says it afterwards when it was someone else's.
  const NG = { avail: null, at: 0, loading: false, view: null, cur: null, ask: null };
  const NG_TTL_MS = 60000;
  const ngBase = () => "/api/containers/" + VMID + "/native-gui";
  function ngLoad() {
    if (PUBLIC || NG.loading || (NG.avail && Date.now() - NG.at < NG_TTL_MS)) return;
    NG.loading = true;
    fetch(ngBase(), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((j) => {
      NG.loading = false; NG.at = Date.now();
      const had = !!(NG.avail && NG.avail.available);
      NG.avail = j && j.available ? { available: true, can: !!j.can_open, uris: new Set(j.uris || []) } : { available: false };
      if (alive && had !== NG.avail.available) render();
    });
  }
  function ngAssets() {
    if (window.BobiNativeGui) return Promise.resolve(true);
    if (!document.getElementById("bobi-ngui-css")) {
      const l = document.createElement("link"); l.id = "bobi-ngui-css"; l.rel = "stylesheet";
      l.href = "/api/plugins/plugin_gui/ui/viewer_css"; document.head.appendChild(l);
    }
    return new Promise((ok) => {
      const s = document.createElement("script"); s.src = "/api/plugins/plugin_gui/ui/viewer_js";
      s.onload = () => ok(!!window.BobiNativeGui); s.onerror = () => ok(false); document.head.appendChild(s);
    });
  }
  async function ngOpen(m, path, name, uri) {
    NG.ask = null;
    if (!(await ngAssets())) { toastErr(T("ng.err.assets", "Interface native indisponible (afficheur introuvable)")); return; }
    const prev = NG.cur;
    if (NG.view) { try { NG.view.detach(); } catch (e) { /* gone */ } NG.view = null; }
    let res;
    try {
      const x = await fetch(ngBase() + "/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
      res = { ok: x.ok, status: x.status, body: await x.json().catch(() => ({})) };
    } catch (e) { res = { ok: false, status: 0, body: {} }; }
    if (!res.ok) {
      const code = (res.body && res.body.error) || "unreachable";
      toastErr(fmt(T("ng.err." + code, T("ng.err.generic", "Interface native refusée ({c})")), { c: code, n: (res.body && res.body.max_sessions) || "" }));
      NG.cur = null;
      return;
    }
    const b = res.body;
    NG.cur = { eid: m.id, name: b.name || name, sid: b.sid };
    if (b.replaced && !(prev && prev.eid === b.replaced.element))      // someone else's interface was closed
      TOAST(fmt(T("ng.replaced_other", "L'interface native de {name}, ouverte par {user}, a été fermée"),
        { name: b.replaced.name || b.replaced.uri || "?", user: b.replaced.user || "?" }), "warning");
    NG.view = window.BobiNativeGui.open({
      // uri: the panel size chosen for THIS plugin is remembered by the browser (plugin_gui 0.1.3)
      base: ngBase(), sid: b.sid, w: b.w, h: b.h, uri, title: NG.cur.name,
      onClosed: (info) => {
        if (NG.cur && NG.cur.sid === b.sid) NG.cur = null;
        NG.view = null;
        if (info && info.reason === "replaced")
          TOAST(fmt(T("ng.replaced_by", "Interface native fermée : {user} a ouvert {name} sur cette console"),
            { user: info.by || "?", name: info.name || info.uri || "?" }), "warning");
        if (alive) render();
      },
    });
    if (alive) render();
  }
  function ngClose() {
    if (NG.view) { try { NG.view.close(); } catch (e) { /* gone */ } }
    NG.view = null; NG.cur = null; NG.ask = null;
  }
  // the button of a plugin fiche: only when a plugin_gui container can show THIS plugin
  function ngButton(host, m, path, uri, name) {
    ngLoad();
    const a = NG.avail;
    if (PUBLIC || !a || !a.available || !a.uris.has(uri)) return;
    const row = div("ac-frow ac-frow--wrap ac-ng-row", host);
    const b = document.createElement("button"); b.type = "button"; b.className = "ac-fiche-btn ac-ng-btn";
    const mine = NG.cur && NG.cur.eid === m.id;
    b.textContent = mine ? T("ng.close", "Fermer l'interface native") : T("ng.open", "Interface native");
    b.title = T("ng.hint", "Ouvre l'interface du plugin lui-même dans un panneau. Une seule par console.");
    b.disabled = !a.can || CURDIS;
    row.appendChild(b);
    if (NG.ask && NG.ask.eid === m.id) {          // the warning replaces confirm(): what will be closed, then a choice
      const w = div("ac-ng-warn", row);
      w.textContent = fmt(T("ng.warn_replace", "Une seule interface native par console : ouvrir celle-ci fermera celle de {name}."), { name: NG.cur ? NG.cur.name : "?" });
      const go = document.createElement("button"); go.type = "button"; go.className = "ac-fiche-btn";
      go.textContent = T("ng.open_anyway", "Ouvrir quand même");
      go.addEventListener("click", () => ngOpen(m, path, name, uri));
      const no = document.createElement("button"); no.type = "button"; no.className = "ac-fiche-btn";
      no.textContent = T("ng.cancel", "Annuler");
      no.addEventListener("click", () => { NG.ask = null; render(); });
      w.appendChild(go); w.appendChild(no);
    }
    b.addEventListener("click", () => {
      if (mine) { ngClose(); render(); return; }
      if (NG.cur) { NG.ask = { eid: m.id }; render(); return; }
      ngOpen(m, path, name, uri);
    });
  }
  // ═══ END NATIVE INTERFACE ═══
  // ═══ END PLUGIN UI (DOM) ═══
  // Third-party plugin: state (ready, error, blocks that passed dry), the latency the plugin declares vs the one
  // the console compensates (Compensate = a structure change: the latency jump is confirmed), then ITS settings,
  // generated from the description the sandboxed host gives (bounds re-checked by the engine and the host).
  const PLUG_ERR = { sandbox: "Bac à sable incomplet : plugin refusé", lilv: "Chargeur LV2 absent de l'image",
    not_found: "Plugin non installé sur ce nœud", feature: "Le plugin exige une fonction que l'hôte ne fournit pas",
    instantiate: "Le plugin a refusé de démarrer", ports: "Entrées / sorties du plugin inutilisables", state: "État enregistré illisible",
    shm: "Échange avec l'hôte invalide", timeout: "Le plugin ne répond pas au chargement", exited: "Le plugin s'est arrêté",
    no_host: "Hôte de plugins indisponible", no_plugin: "Aucun plugin choisi" };
  // CODED REASONS (2026-10-18): the host's own refusals arrive as a code and its values (errcode / errparams, parsed by
  // src/plugin_host.py:coded_error) and are said HERE, in the operator's language — never the host's English sentence.
  // A plugin's own words (errmsg) are still shown as they are.
  const PLUG_ERRD = {
    too_many_controls: "{n} réglages : au-delà de ce que la console relaie ({max} au plus)",
    too_many_audio: "{in} entrées et {out} sorties audio : {max} au plus de chaque",
    no_audio_io: "{in} entrée(s) et {out} sortie(s) audio : il en faut au moins une de chaque" };
  function plugErrText(i) {
    const base = T("plug.err." + i.error, PLUG_ERR[i.error] || i.error);
    if (i.errcode) {                                  // an unknown code: the general reason alone, never the raw code
      const d = T("plug.errd." + i.errcode, PLUG_ERRD[i.errcode] || "");
      return d ? base + " — " + fmt(d, i.errparams || {}) : base;
    }
    return base + (i.errmsg ? " — " + i.errmsg : "");
  }
  // REPLACE / REMOVE (2026-10-18, « je ne trouve pas comment on change de plugin ») : from the plugin's own fiche, not only
  // from Configuration. Replace keeps the place in the chain and re-points the taps hanging after it (sends, direct outs,
  // meter) to the new element; the settings restart from the new plugin's defaults (they do not translate between
  // plugins). Remove asks a second touch in place (no confirm() in the viewer): removing live cuts the processing.
  function plugRepoint(o, from, to) {
    (o.sends || []).forEach((x) => { if (x.after === from) x.after = to; });
    (o.direct_outs || []).forEach((d) => { if (d.after === from) d.after = to; });
    if (o.meter_after === from) o.meter_after = to;
  }
  function plugSwapBar(head, it, m) {
    const o = it.o, who = o.short || o.label || o.id;
    const mk = (label, cls) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-fiche-btn" + (cls ? " " + cls : "");
      b.textContent = label; head.appendChild(b); return b; };
    const rep = mk(T("plug.replace", "Remplacer…"));
    rep.addEventListener("click", () => pluginPicker(rep, who + " · " + T("plug.replace_title", "Remplacer {n} par…").replace("{n}", pluginName((m.params || {}).uri)), (pl) => {
      const ne = newPluginEl(pl);
      build(pluginName((m.params || {}).uri) + " → " + pluginName(pl.uri) + " (" + who + ")", (nd) => {
        const n = findIn(nd, o.id); if (!n) return false;
        const c = n.chain || [], i = c.findIndex((x) => x.id === m.id); if (i < 0) return false;
        c.splice(i, 1, ne);
        plugRepoint(n, m.id, ne.id);
      });
      if (TOOL.cur && TOOL.cur.mid === m.id) TOOL.cur.mid = ne.id;   // the open tool follows the new plugin
    }));
    const rm = mk(T("plug.remove", "Retirer"), "ac-fiche-btn--danger");
    let armed = null;
    rm.addEventListener("click", () => {
      if (!armed) {
        rm.textContent = T("plug.remove_confirm", "Retirer : toucher encore");
        armed = setTimeout(() => { armed = null; rm.textContent = T("plug.remove", "Retirer"); }, 4000);
        return;
      }
      clearTimeout(armed); armed = null;
      build(T("plug.removed", "{p} retiré de {n}").replace("{p}", pluginName((m.params || {}).uri)).replace("{n}", who), (nd) => {
        const n = findIn(nd, o.id); if (!n) return false;
        const c = n.chain || [], i = c.findIndex((x) => x.id === m.id); if (i < 0) return false;
        plugRepoint(n, m.id, i > 0 ? c[i - 1].id : "input");
        c.splice(i, 1);
      });
    });
  }
  function fichePlugin(s, it, base, m) {
    const path = base + ".chain." + m.id;
    const head = div("ac-frow ac-frow--wrap", s);
    chipOf(head, it, base, m, "plug");
    if (!PUBLIC && canBuild() && !CURDIS) plugSwapBar(head, it, m);
    tmBar(s, it, base, m);                                   // TOOL MEMORIES / CLIPBOARD
    const st = div("ac-plug-state", s), fix = div("ac-plug-fix", s), lat = div("ac-plug-lat", s);
    fix.hidden = true;
    const fixT = div("ac-plug-fix-t", fix), fixB = div("ac-mon-row", fix);
    let fixKey = "";
    const comp = document.createElement("button"); comp.type = "button"; comp.className = "ac-fiche-btn"; comp.hidden = true;
    comp.textContent = T("plug.compensate", "Compenser");
    lat.appendChild(comp);
    let want = null;
    comp.addEventListener("click", () => { if (want == null || !canBuild()) return;
      editStructure((nd) => { const e = getAt(nd, path); if (!e) return false; e.params.latency_samples = want; }); });
    GRAPHS.push((stt) => {
      const i = ((stt.plugins || {})[m.id]) || {};
      // COST (2026-10-17): a plugin over (or near) its budget per block, or passing blocks dry lately, is NOT « ready »
      const cost = puiCost(i, PUI.cost[m.id] = PUI.cost[m.id] || {}, Date.now());
      st.className = "ac-plug-state" + (cost ? (cost.level === "over" ? " err" : cost.level === "warn" ? " warn" : " ok") : (i.error ? " err" : ""));
      st.textContent = !cost
        ? (i.error ? plugErrText(i)
                   : T("plug.loading_one", "Chargement du plugin…"))
        : cost.level === "over"
        ? fmt(T("plug.cost_over", "Trop lourd pour ce cœur : {us} µs par bloc pour un budget de {b} µs ; {d} bloc(s) passé(s) sans traitement"), { us: cost.us, b: cost.budget, d: cost.dry })
        : cost.level === "warn" && cost.rising
        ? fmt(T("plug.cost_late", "Des blocs passent sans traitement ({d}) : {us} µs par bloc pour un budget de {b} µs"), { us: cost.us, b: cost.budget, d: cost.dry })
        : cost.level === "warn"
        ? fmt(T("plug.cost_near", "Proche de la limite : {us} µs par bloc pour un budget de {b} µs ; {d} bloc(s) passé(s) sans traitement"), { us: cost.us, b: cost.budget, d: cost.dry })
        : fmt(T("plug.ready", "Prêt · {us} µs par bloc (qualification) · {d} bloc(s) passé(s) sec"), { us: cost.us, d: cost.dry });
      // HOW TO FIX IT (2026-11-25): the verdict alone left the operator with a red line and nothing to do
      const ded = !!(((STATE && STATE.plugin_cores) || {}).plugin_cpus || []).length, need = cost && cost.level !== "ok";
      const key = need ? (ded ? "ded" : "shared") : "";
      if (key !== fixKey) {
        fixKey = key; fix.hidden = !key; fixT.textContent = ""; fixB.innerHTML = "";
        if (key === "shared") {
          fixT.textContent = fmt(T("plug.fix_shared", "Pour lui donner plus de temps : un cœur dédié aux plugins porte le budget à {dedicated} par bloc (Réglages › Cœurs des plugins ; recrée la console, à faire hors antenne). Sinon : un bloc plus long (Réglages › Latences), ou un plugin plus léger."), coresBudgets());
          if (!PUBLIC) cfgBtn(fixB, T("plug.fix_cores", "Cœurs des plugins…"), () => coresDialog(coresRequested()));
        } else if (key === "ded") {
          fixT.textContent = T("plug.fix_dedicated", "Déjà sur un cœur dédié : le budget ne grandit plus qu'avec le bloc (Réglages › Latences, toutes les sorties prennent la différence). Sinon : un plugin plus léger.");
          if (!PUBLIC) cfgBtn(fixB, T("plug.fix_latency", "Latences…"), () => { CFGP.tab = "latency"; setView("settings"); });
        }
      }
      const L = i.latency_measured >= 0 ? i.latency_measured : i.latency_declared;
      want = i.latency_mismatch && !i.latency_too_long ? L : null;
      lat.firstChild && lat.firstChild.nodeType === 3 && lat.removeChild(lat.firstChild);
      // BLOCK ADAPTER (2026-10-18): said, with what it costs — the added latency is part of the plugin's own
      const rbTxt = i.reblock_latency > 0 ? fmt(T("plug.reblock", "Regroupé en blocs de {p} échantillons (ce plugin l'exige) : {n} échantillons de latence en plus, compris dans sa latence. "), { p: i.plugin_block, n: i.reblock_latency }) : "";
      lat.insertBefore(document.createTextNode((i.latency_too_long
        ? fmt(T("plug.lat_too_long", "Latence du plugin : {n} échantillons, au-delà de ce que la console compense ({max}). Ce plugin ne peut pas être calé : à éviter à l'antenne. "), { n: L, max: i.latency_max })
        : i.latency_mismatch
        ? fmt(T("plug.lat_mismatch", "Latence du plugin : {n} échantillons, la console en compense {c}. "), { n: L, c: i.latency_doc })
        : i.latency_unverified
        ? T("plug.lat_unverified", "Latence non vérifiée : le plugin n'a pas répondu à l'impulsion de contrôle et n'en déclare aucune. ")
        : (i.latency_doc ? fmt(T("plug.lat_ok", "Latence compensée : {n} échantillons. "), { n: i.latency_doc }) : "")) + rbTxt), comp);
      lat.classList.toggle("warn", !!(i.latency_mismatch || i.latency_too_long || i.latency_unverified));
      comp.hidden = want == null || !canBuild();
    });
    // ITS settings (PLUGIN UI, 2026-10-17): the dedicated view when the plugin has one (PUI_VIEWS), otherwise — or on
    // « Tous les paramètres » — the generic interface built from what the plugin declares about its ports
    const ctl = div("ac-plug-params", s), vbase = path + ".params.values.";
    let R = null;
    const build = () => {
      if (!R) return;
      ctl.innerHTML = "";
      const vals = getAt(DOC, path + ".params.values");
      if (vals) (R.params || []).forEach((x) => { if (!x.output && vals[x.symbol] === undefined) vals[x.symbol] = (R.values || {})[x.symbol]; });
      const model = puiModel(R), view = PUI_VIEWS[R.uri || (m.params || {}).uri], live = [];
      if (view) {
        const sw = document.createElement("button"); sw.type = "button"; sw.className = "ac-fiche-btn ac-pui-switch";
        sw.textContent = PUI.gen[m.id] ? T("pui.dedicated", "Vue dédiée") : T("pui.all_params", "Tous les paramètres");
        sw.addEventListener("click", () => { PUI.gen[m.id] = !PUI.gen[m.id]; build(); });
        div("ac-frow", ctl).appendChild(sw);
      }
      ngButton(ctl, m, path, R.uri || (m.params || {}).uri, pluginName(R.uri || (m.params || {}).uri));   // NATIVE INTERFACE
      if (view && !PUI.gen[m.id]) pluginView(div("", ctl), vbase, R, model, view, live);
      else pluginGeneric(div("", ctl), vbase, R, model, live);
      // live read of the output ports: only while this fiche is shown (GRAPHS is emptied by the next render)
      if (live.length) {
        const lv = { busy: false, t: 0 };
        GRAPHS.push(() => {
          const now = Date.now();
          if (lv.busy || now - lv.t < PUI_LIVE_MS || !ctl.isConnected) return;
          lv.busy = true; lv.t = now;
          getJSON("/plugins/params?id=" + encodeURIComponent(m.id) + "&outputs=1")
            .then((o) => { const out = o.out || {}; live.forEach((f) => f(out)); }).catch(() => { /* next poll */ })
            .then(() => { lv.busy = false; });
        });
      }
      syncAll();
    };
    const loadParams = (tries) => getJSON("/plugins/params?id=" + encodeURIComponent(m.id)).then((r) => {
      if (!r.ready && tries > 0) { setTimeout(() => loadParams(tries - 1), 1000); return; }
      R = r; build();
    }).catch(() => { if (tries > 0) setTimeout(() => loadParams(tries - 1), 1000); });
    loadParams(20);
    if (canBuild()) {
      const foot = div("ac-frow", s);
      const save = document.createElement("button"); save.type = "button"; save.className = "ac-fiche-btn";
      save.textContent = T("plug.save_state", "Enregistrer l'état du plugin");
      save.title = T("plug.save_state_hint", "Garde dans la console l'état interne du plugin (ce que ses réglages ne disent pas), restauré au prochain chargement.");
      save.addEventListener("click", async () => {
        const r = await post("/plugins/save_state", { id: m.id });
        if (!r.ok) {                                   // le motif vient du plugin (en anglais) : donné en détail
          const why = r.body && r.body.message;
          toastErr(T("plug.save_failed", "État du plugin indisponible") + (why ? " — " + why : ""));
          return;
        }
        editStructure((nd) => { const e = getAt(nd, path); if (!e) return false; e.params.state = r.body.state; });
      });
      foot.appendChild(save);
    }
  }
  // Dynamics module: transfer curve (the engine's law, live with the settings), gain reduction now
  // and its last seconds, the module's knobs.
  function ficheDyn(s, it, base, m) {
    const o = it.o, path = base + ".chain." + m.id;
    const r0 = div("ac-frow", s);
    chipOf(r0, it, base, m, "dyn");
    tmBar(s, it, base, m);                                   // TOOL MEMORIES / CLIPBOARD
    const row = div("ac-dyn-row", s);
    const cv = div("ac-dyn-curve", row);
    const draw = () => { const cur = getAt(DOC, path); if (cur) cv.innerHTML = dynSvg(m.type, cur.params || {}, 150); };
    draw(); SYNC.push(draw);
    const side = div("ac-dyn-side", row);
    div("ac-fsec-k", side, esc(m.type === "gate" || m.type === "duck" ? T("fiche.atten", "Atténuation") : T("fiche.gr", "Réduction de gain")));
    const g = mk("grmeter", div("", side), { orientation: "horizontal", max: 20, readout: true, ticks: [0, 6, 12, 20], label: "" });
    METERS.push({ inst: g, kind: it.t, id: o.id, field: GR_FIELD[m.type], gr: true, mod: m.id });
    const hist = div("ac-dyn-hist", side), field = GR_FIELD[m.type];
    GRAPHS.push((st) => {
      const mt = ((st.meters || {})[it.t === "bus" ? "buses" : "strips"] || {})[o.id];
      const a = grHistory(o.id, m.id, mt ? grOfMeter(mt, field, m.id) : 0, st), n = a.length;
      const pts = a.map((v, i) => (i * 200 / (HIST_N - 1)).toFixed(1) + " " + (Math.min(20, v) * 2.5).toFixed(1));
      hist.innerHTML = '<svg viewBox="0 0 200 50" preserveAspectRatio="none" aria-hidden="true"><path class="ac-gr-hist" d="M0 0 L' + pts.join(" L") + " L" + ((n - 1) * 200 / (HIST_N - 1)).toFixed(1) + ' 0 Z"/></svg>';
    });
    if (m.type === "comp" || m.type === "gate" || m.type === "duck") keySelector(s, it, m);
    const r = div("ac-frow ac-frow--wrap", s);
    if (m.type === "limiter_tp") limtpProfile(s, path);
    (MODS[m.type].params || []).forEach((sp) => {
      if (sp.stereo && (o.width || 1) !== 2) return;   // stereo link: only on a stereo strip / bus
      if (sp.structural && !sp.stereo && !sp.fiche) return;   // lookahead: structure (latency), set in Ordre du signal (limiter_tp: here too)
      paramControl(div("", r), path + ".params." + sp.k, sp);
    });
  }

  // True-peak limiter: two named lookahead profiles above the fine knob (product decision, 2026-11-02). Measured on the real kernel
  // (study 2026-11-07, independent ×32 detector): 0.5 ms keeps the ceiling (worst −0.05 dBTP) and saves 1 ms, at the
  // cost of a rougher attack (burst splatter −58 → −46 dB, THD+N at 100 Hz +6 dB). Below 0.5 ms the ceiling is lost.
  const LIMTP_PROFILES = [0.5, 1.5];
  function limtpProfile(host, path) {
    const sp = MODS.limiter_tp.params.find((x) => x.k === "lookahead_ms");
    const box = div("ac-frow ac-frow--wrap", host);
    bindParam("buttons", div("", box), { label: T("limtp.profile", "Anticipation"), options: [
      { value: LIMTP_PROFILES[0], label: T("limtp.fast", "Faible latence · 0,5 ms") },
      { value: LIMTP_PROFILES[1], label: T("limtp.clean", "Précis · 1,5 ms") }] }, path + ".params.lookahead_ms", sp);
    div("ac-cfg-hint", box, esc(T("limtp.profile_hint", "Faible latence : 1 ms de moins et le plafond reste tenu, mais l'attaque est moins propre — un léger grain sur les transitoires et les basses quand le limiteur travaille. Précis : attaque plus douce, 1 ms de plus.")));
  }

  // ─── Layout editor (overlay of the Console view) ─────────────────────────────────────────────
  function openLayoutEditor() {
    const cur = activeLayout();
    LAY.edit = { which: cur.builtin ? "mine" : (LAY.mine.indexOf(cur) >= 0 ? "mine" : "shared"), lay: clone(cur), row: 0, dirty: false };
    if (cur.builtin) { LAY.edit.lay.id = rid("l"); LAY.edit.lay.name = fmt(T("lay.copy_of", "{n} (copie)"), { n: layName(cur) }); delete LAY.edit.lay.builtin; LAY.edit.dirty = true; }
    render();
  }
  function renderLayoutEditor(host) {
    const E = LAY.edit, L = E.lay;
    const ov = div("ac-lay", host);
    const head = div("ac-lay-head", ov);
    div("ac-lay-title", head, esc(T("lay.title", "Vues des tranches (vue Console)")));
    const close = document.createElement("button"); close.type = "button"; close.className = "ac-fiche-btn"; close.textContent = "✕";
    close.setAttribute("aria-label", T("close", "Fermer")); close.addEventListener("click", () => { LAY.edit = null; render(); }); head.appendChild(close);
    const cols = div("ac-lay-cols", ov);
    // list of layouts
    const left = div("ac-lay-list", cols);
    const pick = (l, which) => { LAY.edit = { which, lay: clone(l), row: 0, dirty: false }; render(); };
    const group = (title, arr, which) => {
      if (!arr.length && which !== "mine") return;
      div("ac-sec", left, esc(title));
      arr.forEach((l) => {
        const b = document.createElement("button"); b.type = "button"; b.className = "ac-lay-item" + (l.id === L.id ? " sel" : "");
        b.innerHTML = '<span class="ac-lay-name">' + esc(layName(l)) + '</span><span class="ac-lay-desc">' + esc(fmt(T("lay.n_rows", "{n} rangées"), { n: l.rows.length })
          + (l.auto_max != null ? " · ≤ " + l.auto_max + " px" : "") + (l.auto_min != null ? " · ≥ " + l.auto_min + " px" : "")) + "</span>";
        b.addEventListener("click", () => { if (l.builtin) { const c = clone(l); c.id = rid("l"); c.name = fmt(T("lay.copy_of", "{n} (copie)"), { n: layName(l) }); delete c.builtin; LAY.edit = { which: "mine", lay: c, row: 0, dirty: true }; render(); } else pick(l, which); });
        left.appendChild(b);
      });
    };
    group(T("lay.mine", "Mes vues des tranches"), LAY.mine, "mine");
    group(T("lay.shared", "Partagées par la console"), LAY.shared, "shared");
    group(T("lay.builtin", "Fournies (copier pour modifier)"), BUILTIN_LAYOUTS, "builtin");
    const auto = mk("toggle", div("ac-lay-auto", left), { label: T("lay.auto", "Choisir selon la largeur de l'écran"), value: layChoice() === "auto" });
    auto.on("change", (v) => { try { localStorage.setItem(layKey(), v ? "auto" : activeLayout().id); } catch (e) { /* private window */ } });
    div("ac-lay-desc", left, esc(fmt(T("lay.this_screen", "cet écran : {w} px → « {n} »"), { w: window.innerWidth, n: layName(activeLayout()) })));
    // editor
    const mid = div("ac-lay-edit", cols);
    const top = div("ac-frow ac-frow--wrap", mid);
    const nm = document.createElement("input"); nm.type = "text"; nm.maxLength = 60; nm.className = "ac-zinput"; nm.value = L.name || "";
    nm.setAttribute("aria-label", T("lay.name", "Nom")); nm.placeholder = T("lay.name", "Nom");
    nm.addEventListener("input", () => { L.name = nm.value; E.dirty = true; });
    div("", top).appendChild(nm);
    const wd = mk("buttons", div("", top), { label: T("lay.width", "Largeur des tranches"), value: L.width || "normal", options: [
      { value: "narrow", label: T("lay.w.narrow", "Étroite") }, { value: "normal", label: T("lay.w.normal", "Normale") }, { value: "wide", label: T("lay.w.wide", "Large") }] });
    wd.on("change", (v) => { if (v) { L.width = v; E.dirty = true; } });
    const bound = (k, lab) => {
      const i = document.createElement("input"); i.type = "number"; i.min = 0; i.max = 10000; i.className = "ac-zinput ac-lay-num"; i.value = L[k] == null ? "" : L[k];
      i.setAttribute("aria-label", lab); i.placeholder = lab;
      i.addEventListener("change", () => { L[k] = i.value === "" ? null : Math.max(0, Math.min(10000, parseInt(i.value, 10) || 0)); E.dirty = true; });
      const w = div("ac-lay-bound", top); div("ac-lay-desc", w, esc(lab)); w.appendChild(i);
    };
    bound("auto_min", T("lay.auto_min", "Auto dès (px)"));
    bound("auto_max", T("lay.auto_max", "Auto jusqu'à (px)"));
    div("ac-sec", mid, esc(T("lay.rows", "Rangées affichées, de haut en bas")));
    const rows = div("ac-lay-rows", mid);
    L.rows.forEach((r, i) => {
      const line = div("ac-lay-row" + (i === E.row ? " sel" : "") + ((ROW_KINDS[r.k] || {}).fixed ? " fixed" : ""), rows);
      const sel = document.createElement("button"); sel.type = "button"; sel.className = "ac-lay-row-name";
      sel.textContent = ROW_LABEL(r.k) + (r.k === "send" ? " · " + busLabel(r.o) : "");
      sel.addEventListener("click", () => { E.row = i; render(); });
      line.appendChild(sel);
      div("ac-lay-desc", line, esc(rowSummary(r)));
      const btn = (txt, aria, fn, dis) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-fiche-btn"; b.textContent = txt;
        b.setAttribute("aria-label", aria); b.disabled = !!dis; b.addEventListener("click", fn); line.appendChild(b); };
      btn("▲", T("lay.up", "Monter"), () => { L.rows.splice(i - 1, 0, L.rows.splice(i, 1)[0]); E.row = i - 1; E.dirty = true; render(); }, i === 0);
      btn("▼", T("lay.down", "Descendre"), () => { L.rows.splice(i + 1, 0, L.rows.splice(i, 1)[0]); E.row = i + 1; E.dirty = true; render(); }, i === L.rows.length - 1);
      btn("−", T("lay.remove", "Retirer la rangée"), () => { L.rows.splice(i, 1); E.row = Math.min(E.row, L.rows.length - 1); E.dirty = true; render(); }, (ROW_KINDS[r.k] || {}).fixed);
    });
    div("ac-sec", mid, esc(T("lay.add", "À ajouter")));
    const add = div("ac-frow ac-frow--wrap", mid);
    const addRow = (r) => { L.rows.splice(Math.max(0, L.rows.length - 2), 0, r); E.row = L.rows.indexOf(r); E.dirty = true; render(); };
    Object.keys(ROW_KINDS).forEach((k) => {
      const K = ROW_KINDS[k];
      if (K.fixed || K.bus || L.rows.some((r) => r.k === k)) return;
      const b = document.createElement("button"); b.type = "button"; b.className = "ac-lay-add"; b.textContent = "+ " + ROW_LABEL(k);
      b.addEventListener("click", () => addRow(K.def ? { k, items: clone(K.def) } : { k })); add.appendChild(b);
    });
    (DOC.buses || []).filter((bu) => bu.kind !== "listen" && !L.rows.some((r) => r.k === "send" && r.o === bu.id)).forEach((bu) => {
      const b = document.createElement("button"); b.type = "button"; b.className = "ac-lay-add"; b.textContent = "+ " + ROW_LABEL("send") + " · " + (bu.label || bu.id);
      b.addEventListener("click", () => addRow({ k: "send", o: bu.id })); add.appendChild(b);
    });
    // contents of the selected row
    const right = div("ac-lay-content", cols);
    const R = L.rows[E.row];
    if (R && ROW_KINDS[R.k] && ROW_KINDS[R.k].items) {
      div("ac-sec", right, esc(T("lay.content", "Contenu de la rangée")) + " · " + esc(ROW_LABEL(R.k)));
      div("ac-lay-desc", right, esc(T("lay.content_hint", "Cocher ce que la tranche montre, choisir la forme. Le reste reste dans la fiche.")));
      if (!R.items) R.items = clone(ROW_KINDS[R.k].def || []);
      ROW_KINDS[R.k].items.forEach(([el, formed]) => {
        const has = R.items.find((x) => x.el === el);
        const line = div("ac-lay-el" + (has ? " on" : ""), right);
        const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = !!has; cb.id = "ac-lay-el-" + el.replace(/\W/g, "_");
        cb.addEventListener("change", () => {
          if (cb.checked) R.items.push(formed ? { el, form: "knob" } : { el });
          else R.items = R.items.filter((x) => x.el !== el);
          E.dirty = true; render();
        });
        const lab = document.createElement("label"); lab.htmlFor = cb.id; lab.textContent = elLabel(el);
        line.appendChild(cb); line.appendChild(lab);
        if (formed && has) {
          const fm = mk("buttons", div("", line), { label: "", value: has.form || "knob", options: [
            { value: "knob", label: T("lay.form.knob", "Rotatif") }, { value: "value", label: T("lay.form.value", "Valeur") }] });
          fm.on("change", (v) => { if (v) { has.form = v; E.dirty = true; } });
        }
      });
      if (R.items.length > (L.width === "wide" ? 6 : L.width === "narrow" ? 2 : 4))
        div("ac-lay-warn", right, esc(T("lay.too_many", "Beaucoup d'éléments pour cette largeur : la rangée sera haute.")));
    } else if (R) {
      div("ac-sec", right, esc(ROW_LABEL(R.k)));
      div("ac-lay-desc", right, esc(T("lay.no_content", "Cette rangée n'a pas d'éléments à choisir.")));
    }
    // actions
    const acts = div("ac-lay-acts", ov);
    const act = (txt, fn, tone) => { const b = mk("toggle", div("", acts), { label: txt, mode: "momentary", tone }); b.on("change", (on) => { if (on) fn(); }); };
    const canWrite = E.which === "mine" || LAY.canShare;
    if (canWrite) act(T("lay.save", "Enregistrer"), async () => {
      if (!(L.name || "").trim()) { toastErr(T("lay.err.no_name", "Donnez un nom à la vue des tranches")); return; }
      const list = clone(LAY[E.which]), i = list.findIndex((x) => x.id === L.id);
      if (i >= 0) list[i] = L; else list.push(L);
      if (await saveLayouts(E.which, list)) { E.dirty = false; setLayChoice(L.id); }
    }, "ok");
    if (E.which === "mine" && LAY.canShare) act(T("lay.share", "Partager à la console"), async () => {
      const c = clone(L); c.id = rid("l");
      if (await saveLayouts("shared", LAY.shared.concat([c]))) render();
    });
    if (E.which === "shared") act(T("lay.copy_mine", "Copier dans mes vues des tranches"), async () => {
      const c = clone(L); c.id = rid("l");
      if (await saveLayouts("mine", LAY.mine.concat([c]))) { LAY.edit = { which: "mine", lay: c, row: 0, dirty: false }; render(); }
    });
    if (canWrite && LAY[E.which].some((x) => x.id === L.id)) act(T("lay.delete", "Supprimer"), async () => {
      if (await saveLayouts(E.which, LAY[E.which].filter((x) => x.id !== L.id))) { if (layChoice() === L.id) setLayChoice("auto"); LAY.edit = null; render(); }
    }, "danger");
    act(T("lay.use", "Utiliser"), () => { if (LAY[E.which] && LAY[E.which].some((x) => x.id === L.id)) setLayChoice(L.id); LAY.edit = null; render(); });
  }
  function rowSummary(r) {
    if (r.k === "send") return busLabel(r.o);
    if (!ROW_KINDS[r.k] || !ROW_KINDS[r.k].items) return "";
    const it = r.items || ROW_KINDS[r.k].def || [];
    return it.map((x) => elLabel(x.el) + (x.form === "value" ? " (" + T("lay.form.value", "Valeur") + ")" : "")).join(" · ");
  }

  const mutePending = {};

  // ═══ View A — signal-order editor ═════════════════════════════════════════════════════════════
  function selectBlock(id) { SEL = { kind: "block", id }; if (VIEW === "chain") { render(); } }

  function renderChain(host) {
    const list = itemsOf();
    if (!list.length) { div("ac-empty", host, esc(T("empty", "La console est vide."))); return; }
    if (!CUR || !findItem(CUR)) CUR = list[0].o.id;
    const it = findItem(CUR), o = it.o, base = baseOf(it);
    CURDIS = !canOperate(o.id);

    const bar = div("ac-chbar", host);
    const pick = BC().create("select", div("ac-pick", bar), { label: T("edit_target", "Tranche / bus"),
      options: list.map((x) => ({ value: x.o.id, label: (x.t === "strip" ? "" : "▸ ") + (x.o.label || x.o.id) })), value: CUR });
    CTLS.push(pick);
    pick.on("change", (v) => { CUR = v; SEL = null; render(); });
    const lat = div("ac-chlat", bar);
    if (it.t === "strip") div("ac-chlat", bar, esc(T("align.label", "Calage") + " : " + alignName(o.align === "free" ? "free:" + o.id : o.align)));
    TEXTS.push(() => {
      const d0 = (o.direct_outs || [])[0];
      const L = STATE && STATE.latency, r = L && (L[o.id] || (d0 && L[o.id + "/" + d0.id]) || L[o.id + "/mixminus_out"]);
      lat.textContent = r ? compLabel(r.mode) + " · " + latText(r) : "";
    });

    // Module palette (drag onto a gap, or click to insert after the selection / at the end).
    if (!PUBLIC) {
      const pal = div("ac-pal", host);
      div("ac-sec", pal, esc(T("palette", "Modules à glisser")));
      const pb = BC().create("buttons", div("", pal), { multiple: true, options: MOD_ORDER.map((t) => ({ value: t, label: MOD_LABEL(t) })) });
      CTLS.push(pb);
      const btns = pal.querySelectorAll(".ctl-btnrow__row > button");
      btns.forEach((b, i) => {
        const type = MOD_ORDER[i];
        b.draggable = !COARSE();
        b.addEventListener("dragstart", (ev) => { ev.dataTransfer.setData("text/plain", "mod:" + type); ev.dataTransfer.effectAllowed = "copy"; dragKind("mod"); });
        if (COARSE()) pointerDraggable(b, "mod:" + type, MOD_LABEL(type));
        b.addEventListener("click", () => { pb.set([]); insertModule(type, null); });
      });
      plusBtn(div("ac-frow", pal), T("mod.plugin_add", "Plugin…"), "", (ev, b) =>
        pluginPicker(b, T("mod.plugin_add", "Plugin…"), (pl) => insertElement(newPluginEl(pl), null)));
      if (it.t === "strip") {
        const adds = (DOC.buses || []).filter((b) => ["master", "group", "aux", "mixminus"].includes(b.kind));
        if (adds.length) {
          const row = div("ac-addsend", pal);
          let sendTo = adds[0].id;
          const sel = BC().create("select", div("", row), { label: T("add_send_to", "Nouveau départ vers"),
            options: adds.map((b) => ({ value: b.id, label: b.label || b.id })), value: sendTo });
          CTLS.push(sel); sel.on("change", (v) => { sendTo = v; });
          const ab = BC().create("toggle", div("", row), { label: T("add_send", "Ajouter un départ"), mode: "momentary", size: "small" });
          CTLS.push(ab); ab.on("change", (on) => { if (on) addSend(sendTo); });
        }
        const ad = BC().create("toggle", div("ac-adddout", pal), { label: T("add_direct", "Ajouter une sortie directe"), mode: "momentary", size: "small" });
        CTLS.push(ad); ad.on("change", (on) => { if (on) addDirect(); });
        const ai = BC().create("toggle", div("ac-adddout", pal), { label: T("add_insert", "Ajouter un insert"), mode: "momentary", size: "small" });
        CTLS.push(ai); ai.on("change", (on) => { if (on) addInsert(); });
      }
    }

    // The signal row.
    const scroll = div("ac-sig-scroll", host);
    const row = div("ac-sig", scroll);
    // The strip VU-meter: a small flag planted on the signal line, in the gap right AFTER the block it
    // measures (gap 0 = the input), its pennant above the row — hollow = general setting, filled = by hand.
    const vuFlag = (host) => {
      const own = o.meter_after != null;
      const c = document.createElement("div");
      c.setAttribute("role", "button"); c.tabIndex = 0;
      c.className = "ac-vuflag ac-vuflag--up" + (own ? " ac-vuflag--own" : "") + (SEL && SEL.kind === "meter" ? " sel" : "");
      c.draggable = !PUBLIC && !COARSE();
      c.dataset.tap = "meter";
      const tip = T("vu.name", "Vu-mètre") + " · " + (own ? T("vu.own", "placé ici") : T("vu.general", "général"));
      c.title = tip; c.setAttribute("aria-label", tip);
      if (!PUBLIC && COARSE()) pointerDraggable(c, "vu:", T("vu.name", "Vu-mètre"));
      c.innerHTML = '<span class="ac-vuflag-flag"><span class="ac-vuflag-cloth"><svg viewBox="0 0 10 10" aria-hidden="true"><rect x="0" y="5" width="2" height="5"/>' +
        '<rect x="4" y="2" width="2" height="8"/><rect x="8" y="0" width="2" height="10"/></svg>' + esc(T("vu.short", "VU")) + "</span></span>";
      const pick = () => { SEL = { kind: "meter", id: o.id }; render(); };
      c.addEventListener("click", (ev) => { ev.stopPropagation(); pick(); });
      c.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pick(); } });
      c.addEventListener("dragstart", (ev) => { ev.dataTransfer.setData("text/plain", "vu:"); ev.dataTransfer.effectAllowed = "move"; });
      host.appendChild(c);
    };
    const gap = (idx) => {
      const g = div("ac-gap", row); g.dataset.idx = idx; g.dataset.gap = idx;
      if (it.t === "strip") {
        const ch = o.chain || [], before = idx === 0 ? "input" : (ch[idx - 1] || {}).id;
        if (before && meterTap(o) === before) { g.classList.add("ac-gap--vu"); vuFlag(g); }
      }
      g.addEventListener("dragover", (ev) => { if (PUBLIC) return; ev.preventDefault(); g.classList.add("over"); });
      g.addEventListener("dragleave", () => g.classList.remove("over"));
      g.addEventListener("drop", (ev) => { ev.preventDefault(); g.classList.remove("over"); onDropGap(ev, idx); });
      return g;
    };
    const tapsUnder = (host, after) => {
      const t = div("ac-taps", host);
      (o.sends || []).filter((x) => x.after === after).forEach((x) => {
        const c = document.createElement("div");
        c.setAttribute("role", "button"); c.tabIndex = 0; c.className = "ac-tapchip" + (SEL && SEL.kind === "tap" && SEL.id === x.id ? " sel" : "");
        const asg = isAssign(x) || !!x.mirror;      // an assignment stays at the end of the chain, a mirror follows: not movable
        c.draggable = !PUBLIC && !COARSE() && !asg;
        c.dataset.tap = x.id;
        if (!PUBLIC && COARSE() && !asg) pointerDraggable(c, "tap:" + x.id, busLabel(x.bus));
        c.innerHTML = '<span class="ac-tapchip-bus">' + esc(busLabel(x.bus)) + '</span><span class="ac-tapchip-lvl">' +
          esc(asg ? (x.on !== false ? T("assign.on", "affecté") : T("assign.off", "coupé")) : num(fromWire(x.level_db, SP_SEND), { unit: "dB", precision: 1 })) + "</span>";
        c.addEventListener("click", () => { SEL = { kind: "tap", id: x.id }; render(); });
        c.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); SEL = { kind: "tap", id: x.id }; render(); } });
        c.addEventListener("dragstart", (ev) => { ev.dataTransfer.setData("text/plain", "tap:" + x.id); ev.dataTransfer.effectAllowed = "move"; });
        t.appendChild(c);
      });
      (o.direct_outs || []).filter((d) => d.after === after).forEach((d) => {
        const c = document.createElement("div");
        c.setAttribute("role", "button"); c.tabIndex = 0;
        c.className = "ac-tapchip ac-tapchip--direct" + (SEL && SEL.kind === "dout" && SEL.id === d.id ? " sel" : "");
        c.draggable = !PUBLIC && !COARSE();
        c.dataset.tap = d.id;
        if (!PUBLIC && COARSE()) pointerDraggable(c, "dout:" + d.id, doutName(o, d));
        c.innerHTML = '<span class="ac-tapchip-bus">↳ ' + esc(doutName(o, d)) + '</span><span class="ac-tapchip-lvl">' +
          esc(compLabel(d.compensation)) + "</span>";
        const pick = () => { SEL = { kind: "dout", id: d.id }; render(); };
        c.addEventListener("click", pick);
        c.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pick(); } });
        c.addEventListener("dragstart", (ev) => { ev.dataTransfer.setData("text/plain", "dout:" + d.id); ev.dataTransfer.effectAllowed = "move"; });
        t.appendChild(c);
      });
    };
    const dropOnBlock = (node, after) => {
      node.dataset.drop = after;
      // un BLOC déplacé (ou un module de la palette) ne se lâche pas SUR un bloc mais ENTRE deux (2026-10-18 : le bloc survolé
      // s'allumait, on croyait pouvoir lâcher là) : on allume la fente la plus proche, et lâcher sur le bloc pose dans cette fente
      const nearGap = (ev) => { const r = node.getBoundingClientRect(), left = ev.clientX < r.left + r.width / 2;
        let g = left ? node.previousElementSibling : node.nextElementSibling;
        while (g && !g.classList.contains("ac-gap")) g = left ? g.previousElementSibling : g.nextElementSibling;
        return g; };
      const clearGaps = () => { (node.parentNode ? node.parentNode.querySelectorAll(".ac-gap.over") : []).forEach((x) => x.classList.remove("over")); };
      node.addEventListener("dragover", (ev) => { if (PUBLIC) return; ev.preventDefault();
        if (DRAGK === "blk" || DRAGK === "mod") { clearGaps(); const g = nearGap(ev); if (g) g.classList.add("over"); return; }
        node.classList.add("over"); });
      node.addEventListener("dragleave", () => { node.classList.remove("over"); clearGaps(); });
      node.addEventListener("drop", (ev) => {
        ev.preventDefault(); node.classList.remove("over");
        const d = ev.dataTransfer.getData("text/plain");
        if (d.startsWith("blk:") || d.startsWith("mod:")) { const g = nearGap(ev); clearGaps(); if (g) dropPayload(d, { gap: Number(g.dataset.gap) }); return; }
        if (d.startsWith("tap:")) moveTap(d.slice(4), after);
        else if (d.startsWith("dout:")) moveDirect(d.slice(5), after);
        else if (d.startsWith("vu:")) moveMeter(after);
      });
    };

    // Input. A strip: TWO input blocks (A main, B backup) and the generator, then a SWITCH that feeds the
    // chain — a touch on it switches A ↔ B live (20 ms crossfade) ; the generator, when on, takes over
    // (overlay). A bus: one block naming its kind.
    const inb = div("ac-col-blk" + (o.input ? " ac-col-in" : ""), row);
    let inBlock;
    if (o.input) {
      const srcBlock = (kind, title) => {
        const b = div("ac-blk ac-blk--input ac-blk--src" + (SEL && SEL.kind === kind && SEL.id === o.id ? " sel" : ""), inb);
        b.setAttribute("role", "button"); b.tabIndex = 0; b.title = title;
        const pick = () => { SEL = { kind, id: o.id }; render(); };
        b.addEventListener("click", pick);
        b.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pick(); } });
        return b;
      };
      const bA = srcBlock("in_a", T("in.a", "Entrée A")), bB = srcBlock("in_b", T("in.b", "Entrée B")), bG = srcBlock("gen", T("gen.title", "Générateur"));
      const sw = div("ac-switch", row);
      sw.setAttribute("role", "switch");
      sw.tabIndex = PUBLIC ? -1 : 0;
      const paint = (cur) => {
        const act = cur.input_active || "a", gen = !!(cur.gen && cur.gen.on);
        const gA = (cur.input || {}).gain_db, gB = (cur.input_b || {}).gain_db;
        const gl = (g) => (g ? " · " + num(g, { unit: "dB", precision: 1 }) : "");
        bA.innerHTML = '<span class="ac-blk-k">' + esc(T("in.a", "Entrée A")) + '</span><span class="ac-blk-n">' + esc(srcText(cur.input)) + "</span>" +
          '<span class="ac-blk-sum">' + esc(T("in.main", "principale") + gl(gA)) + "</span>";
        bB.innerHTML = '<span class="ac-blk-k">' + esc(T("in.b", "Entrée B")) + '</span><span class="ac-blk-n">' + esc(srcText(cur.input_b)) + "</span>" +
          '<span class="ac-blk-sum">' + esc(T("in.backup", "secours") + gl(gB)) + "</span>";
        bG.innerHTML = '<span class="ac-blk-k">' + esc(T("gen.title", "Générateur")) + '</span><span class="ac-blk-n">' +
          esc(cur.gen ? (cur.gen.sig === "pink" ? T("gen.pink", "Bruit rose") : T("gen.tone", "1 kHz")) : "—") + "</span>" +
          '<span class="ac-blk-sum">' + esc(cur.gen ? (gen ? T("gen.on_air", "en service") : T("gen.off", "coupé")) + " · " + num(cur.gen.level_dbfs, { unit: "dBFS", precision: 1 }) : "") + "</span>";
        bA.classList.toggle("ac-blk--live", !gen && act === "a"); bB.classList.toggle("ac-blk--live", !gen && act === "b");
        bG.classList.toggle("ac-blk--live", gen); bG.classList.toggle("ac-blk--off", !gen);
        // geometry in tenths of rem: blocks 4.2 rem high, 0.35 rem apart, the chain line 2.1 rem from the top
        const y = { a: 21, b: 66.5, g: 112 }, on = gen ? "g" : act;
        sw.innerHTML = '<svg viewBox="0 0 26 133" aria-hidden="true">' + ["a", "b", "g"].map((k) => k === on ? "" :
          '<line class="ac-sw-idle" x1="0" y1="' + y[k] + '" x2="7" y2="' + y[k] + '"/>').join("") +
          '<line class="ac-sw-on" x1="0" y1="' + y[on] + '" x2="7" y2="' + y[on] + '"/><line class="ac-sw-on" x1="7" y1="' + y[on] + '" x2="19" y2="21"/>' +
          '<line class="ac-sw-on" x1="19" y1="21" x2="26" y2="21"/><circle class="ac-sw-dot" cx="19" cy="21" r="2"/></svg>' +
          '<span class="ac-sw-lab">' + (gen ? esc(T("gen.short", "GÉN")) : act.toUpperCase()) + "</span>";
        const tip = gen ? fmt(T("in.sw_gen", "Le générateur a la main (le couper rend l'entrée {x})"), { x: act.toUpperCase() })
          : fmt(T("in.sw_tip", "Entrée {x} en service — toucher pour basculer"), { x: act.toUpperCase() });
        sw.title = tip; sw.setAttribute("aria-label", tip); sw.setAttribute("aria-checked", act === "b" ? "true" : "false");
      };
      let last = "";
      const refresh = () => { const cur = curOf(DOC); if (!cur || !cur.input) return;
        const k = JSON.stringify([cur.input_active, cur.gen, (cur.input || {}).gain_db, (cur.input_b || {}).gain_db]); if (k !== last) { last = k; paint(cur); } };
      refresh(); SYNC.push(refresh);
      const flip = () => { if (PUBLIC || CURDIS) return; const cur = curOf(DOC); const v = (cur.input_active || "a") === "a" ? "b" : "a";
        setAt(DOC, baseOf(it) + ".input_active", v); sendSet(baseOf(it) + ".input_active", v); last = ""; refresh(); };
      sw.addEventListener("click", flip);
      sw.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); flip(); } });
      inBlock = bA;
    } else {
      inBlock = div("ac-blk ac-blk--input", inb, '<span class="ac-blk-k">' + esc(T("input", "Entrée")) + '</span><span class="ac-blk-n">' +
        esc(busKindLabel(o.kind)) + "</span>");
    }
    dropOnBlock(inBlock, "input");
    tapsUnder(inb, "input");

    const chain = o.chain || [];
    chain.forEach((e, i) => {
      gap(i);
      const colb = div("ac-col-blk", row);
      const mod = e.kind === "module";
      const blk = document.createElement("div");
      blk.className = "ac-blk ac-blk--" + (mod ? "module" : "fixed") + (SEL && SEL.kind === "block" && SEL.id === e.id ? " sel" : "");
      blk.dataset.id = e.id; blk.tabIndex = 0; blk.draggable = !PUBLIC && !COARSE();
      if (!PUBLIC && COARSE()) pointerDraggable(blk, "blk:" + e.id, elName(o, e));
      const ins = e.kind === "insert";
      if (ins) blk.classList.add("ac-blk--insert");
      blk.innerHTML = '<span class="ac-blk-k">' + esc(mod ? T("module", "Module") : ins ? FIXED_LABEL("insert") : T("strip_el", "Tranche")) +
        '</span><span class="ac-blk-n">' + esc(elName(o, e)) + '</span><span class="ac-blk-v">' + esc(mod ? summary(e) : fixedText(e)) + "</span>";
      if (isProc(e)) bypassable(blk, it, e, null);   // Shift + click: bypass; no touch menu (a long press drags the block)
      blk.addEventListener("click", () => { SEL = { kind: "block", id: e.id }; render(); });
      blk.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); SEL = { kind: "block", id: e.id }; render(); }
        else if (ev.altKey && ev.key === "ArrowLeft") { ev.preventDefault(); moveBlock(e.id, -1); }
        else if (ev.altKey && ev.key === "ArrowRight") { ev.preventDefault(); moveBlock(e.id, +1); }
      });
      blk.addEventListener("dragstart", (ev) => { ev.dataTransfer.setData("text/plain", "blk:" + e.id); ev.dataTransfer.effectAllowed = "move"; dragKind("blk"); });
      dropOnBlock(blk, e.id);
      colb.appendChild(blk);
      tapsUnder(colb, e.id);
    });
    gap(chain.length);
    div("ac-blk ac-blk--end", div("ac-col-blk", row), '<span class="ac-blk-k">' + esc(T("end", "fin de chaîne")) + "</span>");

    renderPanel(it, host);
    CURDIS = false;
  }

  function renderPanel(it, host) {
    const o = it.o, base = baseOf(it);
    const panel = div("ac-panel", host);
    if (!SEL) { div("ac-panel-hint", panel, esc(T("panel_hint", "Sélectionnez un bloc ou un départ. Glissez pour réordonner (Alt+←/→ au clavier)."))); return; }
    const head = div("ac-panel-head", panel);
    const ctl = div("ac-panel-ctl", panel);
    const acts = div("ac-panel-acts", head);
    if (SEL.kind === "block") {
      const idx = (o.chain || []).findIndex((e) => e.id === SEL.id);
      const e = o.chain[idx];
      if (!e) { if (!selHeld()) SEL = null; return; }
      const mod = e.kind === "module";
      div("ac-panel-title", head, esc(elName(o, e)));
      if (!PUBLIC) {
        const mkBtn = (label, tone, fn, disabled) => {
          const b = BC().create("toggle", div("", acts), { label, mode: "momentary", size: "small", tone, disabled: !!disabled });
          CTLS.push(b); b.on("change", (on) => { if (on) fn(); });
        };
        mkBtn("◀ " + T("earlier", "Avancer"), undefined, () => moveBlock(e.id, -1), idx <= 0);
        mkBtn(T("later", "Reculer") + " ▶", undefined, () => moveBlock(e.id, +1), idx >= o.chain.length - 1);
        if (mod || e.kind === "insert") mkBtn(T("remove", "Retirer"), "danger", () => removeBlock(e.id));
      }
      const pb = base + ".chain." + e.id + ".params";
      if (mod) {
        bindParam("toggle", div("ac-pctl", ctl), { label: T("in", "IN"), size: "small", tone: "ok" }, pb + ".bypass", SP_IN);
        // NOT the place to tune a compressor or an EQ (operator's decision): only what is structure stays here
        const spec = MODS[e.type];
        const structural = spec ? spec.params.filter((sp) => sp.structural || e.type === "gain") : [];   // gain / polarity: no panel section, kept here
        structural.forEach((sp) => paramControl(div("ac-pctl", ctl), pb + "." + sp.k, sp, {}));
        if (structural.some((sp) => sp.structural)) div("ac-panel-note", ctl, esc(T("structural_note", "Ce réglage change une latence : il passe par une modification de structure (validation puis application).")));
      } else if (e.kind === "trim") { paramControl(div("ac-pctl", ctl), pb + ".gain_db", SP_TRIM, {}); paramControl(div("ac-pctl", ctl), pb + ".invert", SP_TRIM_INV, {}); }
      else if (e.kind === "pan") bindParam("knob", div("ac-pctl", ctl), knobOpts(SP_PAN, { label: FIXED_LABEL("pan"), zero: 0 }), pb + ".pos", SP_PAN);
      else if (e.kind === "fader") bindParam("fader", div("ac-pctl ac-pctl--wide", ctl), { orientation: "horizontal", min: -Infinity, max: 10, scale: "db", unit: "dB", default: 0, label: FIXED_LABEL("fader") }, pb + ".gain_db", SP_FADER);
      else if (e.kind === "mute") bindParam("toggle", div("ac-pctl", ctl), { label: FIXED_LABEL("mute").toUpperCase(), tone: "danger" }, pb + ".on", { k: "on", type: "bool" });
      else if (e.kind === "insert") insertPanel(ctl, o, e, pb);
    } else if (SEL.kind === "tap") {
      const x = (o.sends || []).find((s) => s.id === SEL.id);
      if (!x) { if (!selHeld()) SEL = null; return; }
      const asg = isAssign(x);
      div("ac-panel-title", head, esc((asg ? T("assign_to", "Affectation à") : T("send_to", "Départ vers")) + " " + busLabel(x.bus)));
      div("ac-panel-sub", head, esc(asg ? T("assign.end", "en fin de chaîne, sans niveau") : T("tap_after", "pris après") + " : " + tapLabel(o, x.after)));
      if (!PUBLIC) {
        const b = BC().create("toggle", div("", acts), { label: T("remove", "Retirer"), mode: "momentary", size: "small", tone: "danger" });
        CTLS.push(b); b.on("change", (on) => { if (on) removeSend(x.id); });
      }
      bindSend(div("ac-pctl", ctl), base, x, asg ? T("assign.state", "Affecté") : T("p.level_db", "Niveau"));
    } else if (SEL.kind === "dout") {
      const d = (o.direct_outs || []).find((x) => x.id === SEL.id);
      if (!d) { if (!selHeld()) SEL = null; return; }
      div("ac-panel-title", head, esc(doutName(o, d)));
      div("ac-panel-sub", head, esc(T("tap_after", "pris après") + " : " + tapLabel(o, d.after)));
      if (!PUBLIC) {
        const b = BC().create("toggle", div("", acts), { label: T("remove", "Retirer"), mode: "momentary", size: "small", tone: "danger" });
        CTLS.push(b); b.on("change", (on) => { if (on) removeDirect(d.id); });
      }
      div("ac-panel-note", ctl, esc(T("dout_note", "Glissez la sortie sous un autre bloc pour changer son point de prélèvement. Elle se patche dans un flux de sortie.")));
    } else if (SEL.kind === "meter") {
      div("ac-panel-title", head, esc(T("vu.name", "Vu-mètre")));
      div("ac-panel-sub", head, esc(T("vu.after", "mesure après") + " : " + tapLabel(o, meterTap(o))));
      if (o.meter_after != null && !PUBLIC) {
        const b = BC().create("toggle", div("", acts), { label: T("vu.follow", "Suivre le réglage général"), mode: "momentary", size: "small" });
        CTLS.push(b); b.on("change", (on) => { if (on) meterFollow(); });
      }
      stripMeterControl(div("ac-pctl", ctl), T("vu.general_all", "Réglage général (toutes les tranches)"));
      div("ac-panel-note", ctl, esc(o.meter_after == null
        ? T("vu.note_general", "Ce vu-mètre suit le réglage général. Glissez-le sur un autre bloc pour le placer à la main (il mesure juste après ce bloc).")
        : T("vu.note_own", "Placé à la main : le réglage général ne le déplace pas.")));
    } else if ((SEL.kind === "in_a" || SEL.kind === "in_b") && o.input) {
      const ab = SEL.kind === "in_a" ? "a" : "b", key = ab === "a" ? "input" : "input_b";
      div("ac-panel-title", head, esc(T("in." + ab, ab === "a" ? "Entrée A" : "Entrée B")));
      div("ac-panel-sub", head, esc(srcText(o[key])));
      if (!PUBLIC) {
        const b = BC().create("toggle", div("", acts), { label: fmt(T("in.use", "Mettre {x} en service"), { x: ab.toUpperCase() }), mode: "momentary", size: "small", tone: "ok" });
        CTLS.push(b); b.on("change", (on) => { if (on) { setAt(DOC, base + ".input_active", ab); sendSet(base + ".input_active", ab); } });
      }
      const SP_IN_GAIN = { k: "gain_db", min: -40, max: 40, step: 0.1, unit: "dB", def: 0 };
      bindParam("knob", div("ac-pctl", ctl), knobOpts(SP_IN_GAIN, { label: T("in.gain", "Gain") }), base + "." + key + ".gain_db", SP_IN_GAIN);
      div("ac-panel-note", ctl, esc(T("in.note2", "Chaque entrée a son gain. Le commutateur bascule en fondu de 20 ms, jamais tout seul. La source se patche dans Configuration → Patch.")));
    } else if (SEL.kind === "gen" && o.gen) {
      div("ac-panel-title", head, esc(T("gen.title", "Générateur")));
      genControls(ctl, base);
      div("ac-panel-note", ctl, esc(T("gen.note", "En service, il remplace l'entrée (A ou B) et traverse toute la chaîne ; le patch ne bouge pas.")));
    } else {
      div("ac-panel-title", head, esc(T("input", "Entrée")));
    }
  }
  // Insert: name, Actif / Inactif (live), return port + channels and external latency (structure).
  function insertPanel(ctl, o, e, pb) {
    const nm = div("ac-pctl", ctl);
    div("ac-sec", nm, esc(T("cfg.name", "Nom")));
    cfgText(nm, e.label, T("cfg.name", "Nom"), (v) => editInsert(e.id, (x) => { x.label = v; }),
      { empty: true, placeholder: insName(o, Object.assign({}, e, { label: "" })) });
    bindParam("toggle", div("ac-pctl", ctl), { label: T("ins.active", "Actif"), size: "small", tone: "ok" }, pb + ".on", { k: "on", type: "bool" });
    const r = e.return || {}, w = widthBefore(o, e.id);
    const rb = div("ac-pctl ac-ins-ret", ctl);
    const opts = [{ value: "", label: T("cfg.no_src", "— aucune") }]
      .concat((DOC.inputs || []).map((i) => ({ value: i.id, label: (i.label || i.flow || i.id) + (i.flow && i.label !== i.flow ? " · " + i.flow : "") })));
    const sel = mk("select", div("", rb), { label: T("ins.return", "Retour"), options: opts, value: r.src || "" });
    sel.on("change", (v) => editInsert(e.id, (x) => { if ((x.return || {}).src === v) return false;
      x.return = { kind: "flow", src: v, flow: "", channels: ((x.return || {}).channels || []).length === w ? x.return.channels : (w === 2 ? [0, 1] : [0]) }; }));
    if (r.src) {
      const nch = ((STATE && STATE.inputs && STATE.inputs[r.flow]) || {}).channels || 8;
      const chOpts = Array.from({ length: Math.max(nch, ...(r.channels || [0]).map((k) => k + 1)) }, (_, k) => ({ value: k, label: String(k + 1) }));
      (w === 2 ? [T("cfg.ch_l", "Canal G"), T("cfg.ch_r", "Canal D")] : [T("cfg.ch", "Canal")]).forEach((lab, k) => {
        const ch = mk("select", div("", rb), { label: lab, options: chOpts, value: (r.channels || [])[k] || 0 });
        ch.on("change", (v) => editInsert(e.id, (x) => { const a = (x.return.channels || []).slice(); if (a[k] === Number(v)) return false; a[k] = Number(v); x.return.channels = a; }));
      });
    }
    paramControl(div("ac-pctl", ctl), pb + ".ext_latency_ms", { k: "ext_latency_ms", min: 0, max: 1000, step: 0.1, unit: "ms", def: 0, structural: true },
      { label: T("ins.ext_latency", "Latence du traitement") });
    div("ac-panel-note", ctl, esc(T("ins_note", "L'envoi se patche dans un flux de sortie, le retour arrive par une prise. La console compense bloc + marge + la latence du traitement. Inactif ou sans retour : le signal passe tel quel, à la même latence.")));
  }
  function editInsert(id, fn) {
    editStructure((nd) => { const e = (curOf(nd).chain || []).find((x) => x.id === id); if (!e) return false; return fn(e); });
  }
  function addInsert() {
    editStructure((nd) => {
      const it = curOf(nd), c = it.chain || [];
      let at = SEL && SEL.kind === "block" ? c.findIndex((x) => x.id === SEL.id) + 1 : 0;
      if (at <= 0) { at = c.findIndex((x) => x.kind === "mute" || x.kind === "fader"); if (at < 0) at = c.length; }   // default: before mute/fader
      const e = { id: freshId("e", idsOf(nd)), kind: "insert", label: "", params: { on: true, ext_latency_ms: 0 },
        return: { kind: "flow", src: "", flow: "", channels: [] } };
      c.splice(at, 0, e);
      e.return.channels = widthBefore(it, e.id) === 2 ? [0, 1] : [0];
      it.chain = c;
      SEL = { kind: "block", id: e.id };
    });
  }
  function tapLabel(o, after) {
    if (after === "input") return T("input", "Entrée");
    const e = (o.chain || []).find((x) => x.id === after);
    return e ? elName(o, e) : after;
  }

  // ─── Structure edits (build a new document) ───────────────────────────────────────────────────
  const curOf = (nd) => { const it = (nd.strips || []).find((s) => s.id === CUR) || (nd.buses || []).find((b) => b.id === CUR); return it; };

  function moveBlock(id, delta) {
    editStructure((nd) => {
      const c = curOf(nd).chain, i = c.findIndex((e) => e.id === id), j = i + delta;
      if (i < 0 || j < 0 || j >= c.length) return false;
      c.splice(j, 0, c.splice(i, 1)[0]);
    });
  }
  function moveBlockTo(id, idx) {
    editStructure((nd) => {
      const c = curOf(nd).chain, i = c.findIndex((e) => e.id === id);
      if (i < 0) return false;
      const el = c.splice(i, 1)[0];
      c.splice(idx > i ? idx - 1 : idx, 0, el);
      if (JSON.stringify(c.map((e) => e.id)) === JSON.stringify(curOf(DOC).chain.map((e) => e.id))) return false;
    });
  }
  function insertElement(e, idx) {
    editStructure((nd) => {
      const c = curOf(nd).chain;
      let at = idx;
      if (at == null) { const s = SEL && SEL.kind === "block" ? c.findIndex((x) => x.id === SEL.id) : -1; at = s >= 0 ? s + 1 : c.length; }
      c.splice(at, 0, e);
      SEL = { kind: "block", id: e.id };
    });
  }
  function insertModule(type, idx) {
    const spec = MODS[type]; if (!spec) return;
    editStructure((nd) => {
      const c = curOf(nd).chain;
      const params = {};
      if (spec.bands) spec.bands.forEach((b) => { params[b] = {}; spec.params.forEach((sp) => { params[b][sp.k] = sp.def; }); });
      else spec.params.forEach((sp) => { params[sp.k] = sp.def; });
      const e = { id: rid("m"), kind: "module", type, params };
      let at = idx;
      if (at == null) { const s = SEL && SEL.kind === "block" ? c.findIndex((x) => x.id === SEL.id) : -1; at = s >= 0 ? s + 1 : c.length; }
      c.splice(at, 0, e);
      SEL = { kind: "block", id: e.id };
    });
  }
  function removeBlock(id) {
    editStructure((nd) => {
      const it = curOf(nd), c = it.chain, i = c.findIndex((e) => e.id === id);
      if (i < 0 || (c[i].kind !== "module" && c[i].kind !== "insert")) return false;
      const prev = i > 0 ? c[i - 1].id : "input";
      (it.sends || []).forEach((x) => { if (x.after === id) x.after = prev; });
      (it.direct_outs || []).forEach((d) => { if (d.after === id) d.after = prev; });
      if (it.meter_after === id) it.meter_after = prev;
      c.splice(i, 1);
      SEL = null;
    });
  }
  function moveTap(id, after) {
    editStructure((nd) => {
      const t = (curOf(nd).sends || []).find((s) => s.id === id), bk = t && ((nd.buses || []).find((b) => b.id === t.bus) || {}).kind;
      if (ASSIGN_KINDS.indexOf(bk) >= 0) return false;            // an assignment does not move
      const x = (curOf(nd).sends || []).find((s) => s.id === id);
      if (!x || x.after === after) return false;
      x.after = after;
    });
  }
  // Aux sans départ sur cette tranche (2026-10-17) : « un aux, c'est disponible partout » — on les MONTRE, avec un
  // bouton qui ajoute le départ (à −∞, en marche : on monte le niveau ensuite). Ajouter un départ est une application de
  // structure (plan recompilé, inaudible mesuré sur 64 tranches) ; si elle déplace une latence alignée, la console le
  // demande avant (askJumps), comme pour tout changement de structure.
  function auxMissingList(it) {
    if (!it || it.t !== "strip") return [];
    const has = new Set((it.o.sends || []).map((x) => x.bus));
    return (DOC.buses || []).filter((b) => b.kind === "aux" && !has.has(b.id));
  }
  function auxMissing(host, it) {
    const miss = auxMissingList(it);
    if (!miss.length || PUBLIC) return;
    const r = div("ac-frow ac-frow--wrap ac-aux-miss", host);
    div("ac-aux-miss-t", r, esc(T("send.add_aux_hint", "Ajouter un départ vers un Aux :")));
    miss.forEach((b) => {
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "ac-fiche-btn"; btn.textContent = "+ " + (b.label || b.id);
      btn.disabled = !canOperate(it.o.id);
      btn.addEventListener("click", () => addAuxSendTo(it.o.id, b.id));
      r.appendChild(btn);
    });
  }
  function addAuxSendTo(sid, bus) {
    editStructure((nd) => {
      const st = (nd.strips || []).find((x) => x.id === sid);
      if (!st || (st.sends || []).some((x) => x.bus === bus)) return false;
      const c = st.chain || [];
      // même point de prélèvement que les autres départs aux de la tranche, sinon après le fader (post-fader)
      const other = (st.sends || []).find((x) => !x.mirror && ((nd.buses || []).find((b) => b.id === x.bus) || {}).kind === "aux");
      const fader = c.find((e) => e.kind === "fader");
      const after = other ? other.after : (fader ? fader.id : (c.length ? c[c.length - 1].id : "input"));
      (st.sends = st.sends || []).push({ id: rid("x"), bus, after, level_db: toWire(-Infinity, SP_SEND), on: true });
    }, (() => { const st = DOC && findIn(DOC, sid), b = DOC && (DOC.buses || []).find((x) => x.id === bus);
      return fmt(T("send.added", "départ {s} → {b}"), { s: st ? (st.label || st.id) : sid, b: b ? (b.label || b.id) : bus }); })());
  }
  function addSend(bus) {
    editStructure((nd) => {
      const it = curOf(nd), c = it.chain || [], end = c.length ? c[c.length - 1].id : "input";
      const bk = ((nd.buses || []).find((b) => b.id === bus) || {}).kind;
      if (ASSIGN_KINDS.indexOf(bk) >= 0) {        // assignment: one per bus, at the end — an existing one is turned on
        const had = (it.sends || []).find((x) => x.bus === bus);
        if (had) { had.on = true; SEL = { kind: "tap", id: had.id }; return; }
        const y = { id: rid("x"), bus, after: end, level_db: 0 };
        (it.sends = it.sends || []).push(y);
        SEL = { kind: "tap", id: y.id };
        return;
      }
      const s = SEL && SEL.kind === "block" ? SEL.id : end;
      const x = { id: rid("x"), bus, after: s, level_db: 0 };
      (it.sends = it.sends || []).push(x);
      SEL = { kind: "tap", id: x.id };
    });
  }
  function removeSend(id) {
    editStructure((nd) => {
      const it = curOf(nd);
      it.sends = (it.sends || []).filter((x) => x.id !== id);
      SEL = null;
    });
  }
  // Direct outputs (0.4.12): as many as wanted, each at its tap point; created where the selection is.
  function addDirect() {
    editStructure((nd) => {
      const it = curOf(nd), c = it.chain || [];
      const after = SEL && SEL.kind === "block" ? SEL.id : (c.length ? c[c.length - 1].id : "input");
      const d = { id: freshId("d", idsOf(nd)), label: "", after, chain: [], compensation: "aligned" };
      (it.direct_outs = it.direct_outs || []).push(d);
      SEL = { kind: "dout", id: d.id };
    });
  }
  function moveDirect(id, after) {
    editStructure((nd) => {
      const d = (curOf(nd).direct_outs || []).find((x) => x.id === id);
      if (!d || d.after === after) return false;
      d.after = after;
    });
  }
  function removeDirect(id) {
    editStructure((nd) => {
      const it = curOf(nd);
      it.direct_outs = (it.direct_outs || []).filter((x) => x.id !== id);
      SEL = null;
    });
  }
  // Strip VU-meter (0.4.14): own placement (`meter_after`), else the general setting `strip_meter` —
  // mirror of console_model.strip_meter_tap. "pre" = before the first mute / fader, like the PFL.
  function preTap(c) { let prev = "input"; for (const e of c || []) { if (e.kind === "mute" || e.kind === "fader") return prev; prev = e.id; } return prev; }
  function meterTap(s) {
    if (s.meter_after != null) return s.meter_after;
    const c = s.chain || [];
    return DOC && DOC.strip_meter === "pre" ? preTap(c) : (c.length ? c[c.length - 1].id : "input");
  }
  function moveMeter(after) {
    editStructure((nd) => {
      const it = curOf(nd);
      if (it.meter_after === after || (it.meter_after == null && meterTap(it) === after)) return false;
      it.meter_after = after;
      SEL = { kind: "meter", id: it.id };
    });
  }
  function meterFollow() {
    editStructure((nd) => { const it = curOf(nd); if (it.meter_after == null) return false; it.meter_after = null; });
  }
  function meterFollowAll() {
    editStructure((nd) => { let n = 0; (nd.strips || []).forEach((s) => { if (s.meter_after != null) { s.meter_after = null; n++; } }); if (!n) return false; });
  }
  // The general setting: live (no structure change), also a macro action.
  function stripMeterControl(host, label) {
    return bindParam("buttons", host, { label, value: "post", options: [
      { value: "post", label: T("vu.post", "Fin de chaîne") }, { value: "pre", label: T("vu.pre", "Pré-fader") }] },
      PATHS.stripMeter, { k: "strip_meter", type: "enum" });
  }
  // genre de l'élément en cours de glisser (les données d'un dragover ne sont pas lisibles) ; la page le montre (fentes)
  let DRAGK = "";
  function dragKind(k) { DRAGK = k; if (ELV) ELV.classList.toggle("ac-dragk-blk", k === "blk" || k === "mod");
    const end = () => { DRAGK = ""; if (ELV) ELV.classList.remove("ac-dragk-blk"); document.removeEventListener("dragend", end, true); };
    document.addEventListener("dragend", end, true); }
  function onDropGap(ev, idx) { dropPayload(ev.dataTransfer.getData("text/plain"), { gap: idx }); }
  function dropPayload(d, where) {
    if (where.gap != null) {
      if (d.startsWith("blk:")) moveBlockTo(d.slice(4), where.gap);
      else if (d.startsWith("mod:")) insertModule(d.slice(4), where.gap);
      else if (d.startsWith("vu:")) { const ch = (curOf(DOC).chain || []); moveMeter(where.gap === 0 ? "input" : (ch[where.gap - 1] || {}).id || "input"); }
    } else if (where.after != null && d.startsWith("tap:")) moveTap(d.slice(4), where.after);
    else if (where.after != null && d.startsWith("dout:")) moveDirect(d.slice(5), where.after);
    else if (where.after != null && d.startsWith("vu:")) moveMeter(where.after);
  }

  // ★ HTML5 drag-and-drop does not work with a finger (measured on iPad, 2026-10-14: nothing moves).
  // On a touch-first screen the signal-order view drags with POINTER events: a long press picks up
  // the block (a finger), a 6 px move does (trackpad / mouse); releasing over a gap or a block drops
  // it exactly as the HTML5 path would. Page scrolling is blocked only while something is held.
  const COARSE = () => !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  let PD = null;
  const TAPLIKE = (payload) => payload.startsWith("tap:") || payload.startsWith("dout:") || payload.startsWith("vu:");   // dropped ON a block
  function pointerDraggable(el, payload, label) {
    el.classList.add("ac-pdrag");
    el.addEventListener("touchmove", (ev) => { if (PD) ev.preventDefault(); }, { passive: false });
    el.addEventListener("pointerdown", (ev) => {
      if (PUBLIC || ev.button !== 0 || PD) return;
      const x0 = ev.clientX, y0 = ev.clientY, touch = ev.pointerType !== "mouse";
      let timer = touch ? setTimeout(() => start(ev), 350) : null, moved = false;
      const start = (e) => {
        timer = null;
        PD = { payload, ghost: div("ac-ghost ctl-dragging", document.body, esc(label || "")), over: null, where: null };
        el.classList.add("ac-pdrag--lift");
        track(e);
      };
      const track = (e) => {
        PD.ghost.style.left = (e.clientX + 14) + "px"; PD.ghost.style.top = (e.clientY + 10) + "px";
        const hit = document.elementFromPoint(e.clientX, e.clientY);
        let t = hit && hit.closest && hit.closest(TAPLIKE(payload) ? "[data-drop]" : "[data-gap]");
        if (!t && !TAPLIKE(payload) && ELV) {        // gaps are thin: take the nearest one on the row
          let bd = 60;
          ELV.querySelectorAll("[data-gap]").forEach((g) => { const r = g.getBoundingClientRect(), d = Math.abs(e.clientX - (r.left + r.width / 2));
            if (e.clientY > r.top - 40 && e.clientY < r.bottom + 40 && d < bd) { bd = d; t = g; } });
        }
        if (PD.over && PD.over !== t) PD.over.classList.remove("over");
        PD.over = t || null;
        if (t) t.classList.add("over");
        PD.where = !t ? null : t.dataset.gap != null ? { gap: Number(t.dataset.gap) } : { after: t.dataset.drop };
      };
      const move = (e) => {
        if (!PD) {
          const d = Math.hypot(e.clientX - x0, e.clientY - y0);
          if (!touch && d > 6) start(e);
          else if (touch && d > 10 && timer) { clearTimeout(timer); timer = null; moved = true; }
          return;
        }
        e.preventDefault(); track(e);
      };
      const end = (cancel) => {
        window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cc);
        if (timer) clearTimeout(timer);
        void moved;
        if (!PD) return;
        const d = PD; PD = null;
        d.ghost.remove(); el.classList.remove("ac-pdrag--lift");
        if (d.over) d.over.classList.remove("over");
        // the click that follows a drag must not also select / insert
        const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        el.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => el.removeEventListener("click", swallow, { capture: true }), 400);
        if (!cancel && d.where) dropPayload(d.payload, d.where);
      };
      const up = () => end(false), cc = () => end(true);
      window.addEventListener("pointermove", move, { passive: false });
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cc);
    });
  }

  // Signals a console can put in an output flow (mirror of console_model.signals) and the patch kept
  // consistent with them: a removed bus / direct out, or a stereo signal turned mono, leaves no dangling
  // patch entry behind (the model would refuse the document).
  function signalsOf(nd) {
    const out = {}, buses = {};
    (nd.buses || []).forEach((b) => { buses[b.id] = b; if (b.kind !== "mixminus") out[b.id] = b.width || 1; });
    (nd.strips || []).forEach((s) => {
      (s.direct_outs || []).forEach((d) => { out[s.id + "/" + d.id] = s.width || 1; });
      (s.chain || []).forEach((e) => { if (e.kind === "insert") out[s.id + "/" + e.id] = widthBefore(s, e.id); });
      if (s.mixminus_out && buses[s.mixminus_out.bus]) out[s.id + "/mixminus_out"] = buses[s.mixminus_out.bus].width || 1;
    });
    return out;
  }
  function prunePatch(nd) {
    const sig = signalsOf(nd);
    (nd.outputs || []).forEach((o) => { o.patch = (o.patch || []).filter((x) => sig[x.src] != null && (x.c || 0) < sig[x.src]); });
    (nd.buses || []).forEach((b) => { if (b.expose && ["master", "listen"].indexOf(b.kind) < 0) b.expose = false; });
  }

  // validate -> (ask for latency jumps) -> apply, always with base_version.
  async function editStructure(mutator, what) {   // what : ce que fait la modification, en mots (« Insert → Entrée 1 »)
    if (PUBLIC || editBusy || !DOC) return;
    const nd = clone(DOC), savedSel = SEL;
    if (mutator(nd) === false) { SEL = savedSel; return; }
    prunePatch(nd);
    editBusy = true;
    try {
      const base_version = DOC.version;
      let v = await post("/structure/validate", { doc: nd, base_version });
      if (!v.ok) return await structureFailure(v, nd);
      const jumps = v.body.latency_jump || [];
      let accept = false;
      if (jumps.length) {
        if (!(await askJumps(jumps))) { return; }
        accept = true;
      }
      let a = await post("/structure/apply", { doc: nd, base_version, accept_latency_jump: accept });
      if (!a.ok && a.body.error === "latency_jump") {
        if (!(await askJumps(a.body.latency_jump || []))) return;
        a = await post("/structure/apply", { doc: nd, base_version, accept_latency_jump: true });
      }
      if (!a.ok) return await structureFailure(a, nd);
      selHoldUntil = Date.now() + 3000;
      showNotice("ok", [what ? fmt(T("applied_what", "Appliqué : {what}"), { what }) : T("applied_any", "Modification appliquée")]);
      await fetchDoc(true);
    } catch (e) {
      showNotice("error", [fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message })]);
    } finally { editBusy = false; render(); }
  }
  // A refused document, in the reader's language: the server gives a STABLE code, a path and the values
  // (`params`) ; the sentence is ours (keys verr.<code>, {0} {1}…), its subject named from the document
  // that was sent. The server's French `message` is only a last resort for a code without a key.
  function pathSubject(nd, path) {
    const m = /^(strips|buses|outputs|inputs|zones|align_groups)\.(\d+)/.exec(path || "");
    if (!m) return (path || "").startsWith("talkback") ? T("talkback", "Ordre") : "";
    const o = ((nd || DOC)[m[1]] || [])[Number(m[2])] || {};
    const name = o.label || o.id || m[2];
    if (m[1] === "strips") return T("patch.strip_n", "Tranche") + " " + (Number(m[2]) + 1) + " · " + name;
    if (m[1] === "buses") return busKindLabel(o.kind) + " " + name;
    return name;
  }
  function errText(e, nd) {
    const key = "plugin.audio_console.verr." + e.code, cat = window.I18N || {};
    const p = {}; (e.params || []).forEach((v, k) => { p[k] = v; });
    const txt = cat[key] ? fmt(cat[key], p) : (e.message || e.code);
    const sub = pathSubject(nd, e.path);
    return sub ? sub + " : " + txt : txt;
  }
  async function structureFailure(r, nd) {
    const b = r.body || {};
    if (r.status === 403) {
      showNotice("error", [fmt(T("err.build", "Droit « {p} » requis pour modifier la structure."), { p: b.missing_permission || "console.build" })]);
      return;
    }
    if (b.error === "stale_version" || r.status === 409 && b.applied_version != null && b.error !== "latency_jump") {
      const ch = (b.changed || []).map((c) => (c.label || c.id) + " (" + T("chg." + c.change, c.change) + ")");
      await fetchDoc(true);
      showNotice("warn", [fmt(T("stale", "La console a changé entre-temps (version {v}) : document rechargé, refaites votre modification."), { v: b.applied_version })].concat(ch));
      return;
    }
    const errs = (b.errors || []).map((e) => errText(e, nd));
    showNotice("error", [T("invalid", "Structure refusée :")].concat(errs.length ? errs : [b.error || ("HTTP " + r.status)]));
  }

  // ═══ View "config" — the SHAPE of the console ════════════════════════════════════════════════
  // Decided with the operator (2026-10-14): strips (count, order, long and short name, width,
  // source) and buses (kind, name, width, latency). Sends, direct / N-1 outputs, group routing and
  // matrix sources are OPERATION: they are not here. Every bus has an output (console_model).
  // Layout: every strip as a mini strip (meter + source state), in blocks of 8 or 16, pages of 64
  // beyond 64; the chosen block as large cards. Every gesture is a structure edit (editStructure:
  // validate -> apply, permission console.build); a removal says what goes with it, and asks first.
  const PAGE = 64;
  const CFG = { page: "strips", size: 8, block: 0, spage: 0, kind: null, show: "short", sel: new Set(), add: null, series: null, tray: [], tpl: null, tplOpen: false };
  const BUS_ORDER = ["master", "aux", "group", "matrix", "mixminus", "listen"];
  const COMP_KINDS = ["aux", "group", "listen"];             // buses that may run "minimal" (console_model)
  const DIRECT_KINDS = ["aux", "listen"];                    // buses that may run "direct" (console_model.DIRECT_KINDS)
  // The trade-off of the bus compensation, in one line, under its selector; for "direct", the dual-path warnings of
  // this bus (console_model.latency_plan, read from GET /latency — never recomputed here).
  function compHint(host, b) {
    const m = b.compensation || "aligned";
    div("ac-cfg-hint", host, esc(m === "direct"
      ? T("cfg.comp_hint_direct", "Direct : chaque source arrive avec la latence de son propre chemin (rien n'attend la plus lente). Risque : une même source qui atteint ce bus par deux chemins de latences différentes sonne en filtre en peigne.")
      : m === "minimal" ? T("cfg.comp_hint_minimal", "Minimal : pas de retard en sortie, mais les sources du bus attendent la plus lente d'entre elles.")
      : T("cfg.comp_hint_aligned", "Aligné : en phase avec le programme ; la sortie attend la latence de toute la console.")));
    if (m !== "direct" || b.kind === "listen") return;
    const ver = DOC && DOC.version, wkey = () => JSON.stringify((LATV.data && LATV.data.warnings) || []);
    if ((!LATV.data || LATV.ver !== ver) && !LATV.busy) {    // once per applied structure; repaint only if the warnings moved
      const before = wkey();
      LATV.busy = true; LATV.ver = ver;
      getJSON("/latency").then((r) => { LATV.data = r; }).catch(() => { LATV.data = LATV.data || { error: true }; })
        .finally(() => { LATV.busy = false; LATV.at = Date.now(); if (alive && VIEW === "settings" && wkey() !== before) render(); });
    }
    ((LATV.data && LATV.data.warnings) || []).filter((w) => w.code === "dual_path" && w.bus === b.id).forEach((w) => {
      const n = DOC && findIn(DOC, w.origin), fs = (LATV.data && LATV.data.fs) || 48000;
      div("ac-card-st ac-kt-wait", host, esc(fmt(T("cfg.comp_dual", "⚠ {s} arrive ici par deux chemins ({l}) : filtre en peigne"),
        { s: n ? (n.label || n.id) : w.origin, l: w.latencies.map((x) => num(x * 1000 / fs, { unit: "ms", precision: 1 })).join(" / ") })));
    });
  }
  function idsOf(nd) {
    const out = new Set();
    (function walk(o) {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === "object") { if (typeof o.id === "string") out.add(o.id); Object.values(o).forEach(walk); }
    })(nd);
    return out;
  }
  function freshId(p, taken) { let id; do id = rid(p); while (taken.has(id)); taken.add(id); return id; }
  // Names from a template: "{n}" numbered from 1, skipping names already taken.
  function seriesLabels(tpl, count, list) {
    const used = new Set(list.map((x) => x.label)), out = [];
    tpl = String(tpl || "").trim() || T("cfg.strip_base", "Entrée");
    if (tpl.indexOf("{n}") < 0) { if (count === 1 && !used.has(tpl)) return [tpl]; tpl += " {n}"; }
    for (let k = 1; out.length < count; k++) { const l = tpl.split("{n}").join(String(k)); if (!used.has(l)) { out.push(l); used.add(l); } }
    return out;
  }
  // Tap of the default send: the pan (post-fader, where the mix sends sit), else the end.
  const mixTap = (s) => { const c = s.chain || []; const p = c.find((e) => e.kind === "pan") || c[c.length - 1]; return p ? p.id : "input"; };
  const fixedChain = (taken, kinds, muted) => kinds.map((k) => ({ id: freshId("e", taken), kind: k, params: k === "mute" ? { on: !!muted } : {} }));
  // Short name: the one typed, else derived from the long one (shown dimmed: nobody chose it).
  function shortOf(o) {
    const own = (o.short || "").trim();
    if (own) return own;
    const l = String(o.label || o.id).trim(), m = l.match(/^(.*?)[\s_-]*(\d+)$/);
    if (l.length <= 7 || !m || !m[1]) return l.slice(0, 7).trim();
    return (m[1].slice(0, Math.max(2, 6 - m[2].length)).trim() + " " + m[2]).slice(0, 8);   // keeps the number: « Invit 3 »
  }
  const isMuted = (o) => { const m = elOf(o, "mute"); return !!(m && m.params && m.params.on); };

  // Source state of a strip: present / expected but absent / none / generator — and muted on top.
  function srcState(s) {
    const inp = ((s.input_active || "a") === "b" ? s.input_b : s.input) || {};      // the input actually heard
    if (inp.kind === "generator") return { k: "gen", txt: T("cfg.st_gen", "générateur") };
    if (inp.kind === "bus") return { k: "ok", txt: busInputText(DOC, inp) };          // return strip: computed in the console
    if (!inp.flow) return { k: "none", txt: T("cfg.st_none", "pas de source") };
    const fi = STATE && STATE.inputs && STATE.inputs[inp.flow];
    if (!fi || fi.state === "absent") return { k: "wait", txt: T("cfg.st_wait", "attendue, absente") };
    const ar = fi.arrival;                           // la source livre APRÈS le point de lecture de son groupe (2026-10-28)
    if (ar && ar.state === "late") return { k: "late", txt: fmt(T("cfg.st_late", "en retard : arrive à {lag} ms, lue à {rp} ms"),
      { lag: num(ar.lag_ms, { precision: 0 }), rp: num(ar.read_point_ms, { precision: 0 }) }) };
    return { k: "ok", txt: T("cfg.st_ok", "présente") };
  }
  // DÉLAI DE LECTURE du groupe de calage d'une tranche (échantillons ; console_model.group_read_delay) — 0 pour Libre
  function groupReadDelay(s, d) {
    d = d || DOC;
    if (!s || s.align === "free") return 0;
    const gs = alignGroups(d), g = gs.find((x) => x.id === s.align) || gs[0];
    return (g && g.mode !== "follow" && g.read_delay_samples) || 0;      // au fil de l'eau : délai automatique, pas réglé
  }
  // GROUPE « AU FIL DE L'EAU » (2026-11-07, console_model mode "follow") : les flux du groupe sont lus derrière leur tête
  // d'écriture, délai automatique tenu par le fil audio (STATE.inputs[flux].follow) — lecteurs, cartouchier, retours
  const groupFollows = (gid, d) => { const g = alignGroups(d).find((x) => x.id === gid); return !!g && g.mode === "follow"; };
  const stripFollows = (s) => !!s && s.align !== "free" && groupFollows(s.align || (alignGroups()[0] || {}).id);
  function followDelayMs(flows) {           // délai automatique EN SERVICE : le plus grand des flux donnés (null : inconnu)
    let best = null;
    flows.forEach((f) => { const fo = ((STATE && STATE.inputs && STATE.inputs[f]) || {}).follow; if (fo && (best === null || fo.delay_ms > best)) best = fo.delay_ms; });
    return best;
  }
  const stripFlows = (s) => ["input", "input_b"].map((k) => s[k]).filter((i) => i && i.kind !== "generator" && i.kind !== "bus" && i.flow).map((i) => i.flow);
  const smpMs = (n) => n * 1000 / ((STATE && STATE.structure && STATE.structure.sample_rate) || 48000);
  // Vue console : la tranche MONTRE le délai de lecture de son groupe (décision du 25/10 : jamais transparent), et dit
  // quand sa source arrive après le point de lecture (au lieu d'une tranche muette sans explication)
  function readDelayChip(host, s) {
    const ch = div("ac-vca-chip ac-rd-chip", host);
    const paint = () => {
      if (stripFollows(s)) {                  // au fil de l'eau : le délai du moment, jamais « en retard » à régler
        const fm = followDelayMs(stripFlows(s));
        ch.hidden = fm === null;
        if (ch.hidden) return;
        ch.textContent = "〰 " + num(fm, { precision: 0 }) + " ms";
        ch.classList.remove("ac-rd-chip--late");
        ch.title = fmt(T("follow.chip", "Au fil de l'eau ({g}) : lue derrière sa source, {d} ms en ce moment — réglé seul"), { g: alignName(s.align), d: num(fm, { precision: 0 }) });
        return;
      }
      const dl = groupReadDelay(s), st = srcState(s), late = st.k === "late";
      ch.hidden = !dl && !late;
      if (ch.hidden) return;
      ch.textContent = "⏱ " + num(smpMs(dl), { precision: 0 }) + " ms" + (late ? " !" : "");
      ch.classList.toggle("ac-rd-chip--late", late);
      ch.title = fmt(T("rd.chip", "Délai de lecture du groupe {g} : {d} ms"), { g: alignName(s.align), d: num(smpMs(dl), { precision: 0 }) })
        + (late ? " · " + st.txt + " · " + T("rd.chip_fix", "à régler dans Tranches et bus → Calage…") : "");
    };
    paint(); TEXTS.push(paint);
    if (PUBLIC) return;
    ch.setAttribute("role", "button"); ch.tabIndex = 0;            // le clic ouvre le panneau où le délai se règle
    const go = (ev) => { ev.stopPropagation(); CFG.page = "strips"; CFG.alignOpen = true; setView("config"); };
    ch.addEventListener("click", go);
    ch.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); go(ev); } });
  }
  function stateBar(host, fn) {
    const bar = div("ac-mini-bar", host);
    TEXTS.push(() => { const k = fn(); if (bar.dataset.k !== k) { bar.dataset.k = k; bar.className = "ac-mini-bar ac-k-" + k; } });
    return bar;
  }
  const stripKey = (s) => (isMuted(s) ? "mute" : srcState(s).k);
  function busKey(b) {
    if (b.kind === "group" && !(b.route_to || []).length) return "wait";
    if (b.kind === "matrix" && !(b.sources || []).length) return "wait";
    return "ok";
  }
  function meterInto(host, kind, o, len) {
    const h = div("ac-mini-vu", host);
    if (len) h.style.setProperty("--ctl-len", len);
    METERS.push({ inst: mk("meter", h, { channels: o.width === 2 ? 2 : 1, floor: -60, ceil: 0, warnAt: -12, errAt: -3,
      scale: false, readout: false, holdMs: 1500, label: (o.label || o.id) }), kind, id: o.id });
  }

  // ── structure edits ──
  function addStrips(n, w, tpl, afterId) {
    editStructure((nd) => {
      const taken = idsOf(nd), master = (nd.buses || []).find((b) => b.kind === "master");
      let at = afterId ? nd.strips.findIndex((s) => s.id === afterId) + 1 : nd.strips.length;
      if (at <= 0) at = nd.strips.length;
      const labels = seriesLabels(tpl, n, nd.strips), news = [];
      labels.forEach((label) => {
        // Arrives MUTED: a strip that appears on a master must not go on air before someone decides it.
        const s = { id: freshId("s", taken), label, short: "", width: w,
          input: { kind: "flow", flow: "", channels: w === 2 ? [0, 1] : [0] },
          chain: fixedChain(taken, ["trim", "mute", "fader", "pan"], true), sends: [], direct_outs: [], mixminus_out: null };
        // ... with a send to the first master, else it would stay silent once opened.
        if (master) s.sends.push({ id: freshId("x", taken), bus: master.id, after: mixTap(s), level_db: 0 });
        news.push(s);
      });
      nd.strips.splice(at, 0, ...news);
      CFG.goto = at;
    });
  }
  function addReturnStrip(busId) {
    editStructure((nd) => {
      const s = returnStripFor(nd, busId, idsOf(nd));
      if (!s) return false;
      nd.strips.push(s);
      CFG.goto = nd.strips.length - 1;
    });
  }
  function dupStrip(id) {
    editStructure((nd) => {
      const i = nd.strips.findIndex((s) => s.id === id);
      if (i < 0) return false;
      const taken = idsOf(nd), c = clone(nd.strips[i]), map = {};
      const reid = (chain) => (chain || []).forEach((e) => { const n = freshId(e.kind === "module" ? "m" : "e", taken); map[e.id] = n; e.id = n; });
      c.id = freshId("s", taken);
      reid(c.chain);
      (c.sends || []).forEach((x) => { x.id = freshId("x", taken); if (map[x.after]) x.after = map[x.after]; });
      (c.direct_outs || []).forEach((d) => { d.id = freshId("d", taken); if (map[d.after]) d.after = map[d.after]; reid(d.chain); });
      if (map[c.meter_after]) c.meter_after = map[c.meter_after];
      if (c.mixminus_out) { reid(c.mixminus_out.chain); c.mixminus_out.talk = false; }
      const m = elOf(c, "mute"); if (m) m.params = Object.assign({}, m.params, { on: true });   // arrives muted, like an added one
      c.pfl = false; c.short = "";
      c.label = seriesLabels(fmt(T("cfg.copy_of", "{l} (copie)"), { l: c.label || c.id }), 1, nd.strips)[0];
      nd.strips.splice(i + 1, 0, c);
    });
  }
  function addBus(kind, w) {
    editStructure((nd) => {
      const taken = idsOf(nd), masters = nd.buses.filter((b) => b.kind === "master");
      if (kind === "listen" && nd.buses.some((b) => b.kind === "listen")) return false;
      const label = seriesLabels(busKindLabel(kind).toUpperCase() + " {n}", 1, nd.buses)[0];
      const b = { id: freshId("b", taken), kind, label, short: "", width: kind === "mixminus" ? 1 : w };
      if (kind === "mixminus") b.chain = [];
      else if (kind === "listen") { b.chain = []; b.output = true; b.expose = true; b.compensation = "minimal"; if (masters[0]) b.fallback = masters[0].id; }
      else {
        b.chain = fixedChain(taken, ["mute", "fader"], false);
        b.output = true;
        b.expose = false;
        if (kind === "group") b.route_to = masters.slice(0, 1).map((m) => m.id);
        if (kind === "matrix") b.sources = [];
      }
      // after the last bus of the same kind, so the kinds stay together
      let at = -1; nd.buses.forEach((x, k) => { if (x.kind === kind) at = k; });
      nd.buses.splice(at < 0 ? nd.buses.length : at + 1, 0, b);
    });
  }
  function moveItem(coll, id, delta) {
    editStructure((nd) => {
      const a = nd[coll], i = a.findIndex((x) => x.id === id);
      if (i < 0) return false;
      let j = i + delta;
      if (coll === "buses") {      // buses move among their own kind only
        const same = a.map((x, k) => (x.kind === a[i].kind ? k : -1)).filter((k) => k >= 0), p = same.indexOf(i) + delta;
        if (p < 0 || p >= same.length) return false;
        j = same[p];
        const t = a[i]; a[i] = a[j]; a[j] = t;
        return;
      }
      if (j < 0 || j >= a.length) return false;
      a.splice(j, 0, a.splice(i, 1)[0]);
    });
  }
  // Moves a set of strips (kept in their order) before / after another strip.
  function moveStrips(ids, targetId, after) {
    editStructure((nd) => {
      const set = new Set(ids), moving = nd.strips.filter((s) => set.has(s.id)), rest = nd.strips.filter((s) => !set.has(s.id));
      let i = rest.findIndex((s) => s.id === targetId);
      if (i < 0 || !moving.length) return false;
      if (after) i++;
      const out = rest.slice(0, i).concat(moving, rest.slice(i));
      if (out.every((s, k) => s === nd.strips[k])) return false;
      nd.strips = out;
    });
  }
  const editItem = (coll, id, fn) => editStructure((nd) => { const o = nd[coll].find((x) => x.id === id); return o ? fn(o, nd) : false; });
  const editMany = (ids, fn) => editStructure((nd) => { let n = 0; nd.strips.forEach((s) => { if (ids.has(s.id) && fn(s, nd) !== false) n++; }); return n ? undefined : false; });
  function setWidth(x, v) {
    if (x.width === v) return false;
    x.width = v;
    if (v !== 2) x.input_mode = "normal";       // stereo input modes make no sense on a mono strip
    // ENTRÉE A, ENTRÉE B et retours d'insert AVANT le pan suivent la largeur (2026-10-18 : passer une tranche en stéréo était
    // refusé, « 1 canal(aux) pour une largeur 2 » — seule l'entrée A était élargie)
    const fit = (inp, w) => { if (!inp || (inp.kind || "flow") !== "flow") return; const ch = inp.channels || [0], c0 = ch[0] || 0;
      inp.channels = w === 2 ? [c0, ch[1] != null ? ch[1] : Math.min(c0 + 1, 7)] : [c0]; };
    fit(x.input, v); fit(x.input_b, v);
    (x.chain || []).some((e) => { if (e.kind === "pan") return true; if (e.kind === "insert") fit(e.return, v); return false; });
  }

  // What a removal takes with it — said BEFORE, in the notice bar.
  function removalImpact(nd, coll, id) {
    const out = [], zones = (nd.zones || []).filter((z) => (z.members || []).indexOf(id) >= 0);
    if (coll === "inputs") {
      const u = portUsers(nd, id);
      out.push(T("cfg.imp_port", "ce flux n'arrive plus à la console"));
      if (u.length) out.push(fmt(T("cfg.imp_port_users", "{n} entrée(s) perdent leur source : {l}"), { n: u.length, l: u.slice(0, 6).join(", ") + (u.length > 6 ? "…" : "") }));
      return out;
    }
    if (coll === "outputs") {
      const o = nd.outputs.find((x) => x.id === id);
      out.push(T("cfg.imp_flow", "ce flux disparaît : ce qui le reçoit perd sa source"));
      if ((o.patch || []).length) out.push(fmt(T("cfg.imp_flow_patch", "{n} canal(aux) patché(s) perdus"), { n: o.patch.length }));
      return out;
    }
    const sig0 = signalsOf(nd), lost = (sids) => (nd.outputs || []).reduce((n, o) => n + (o.patch || []).filter((x) => sids.indexOf(x.src) >= 0).length, 0);
    const mine = Object.keys(sig0).filter((k) => k === id || k.indexOf(id + "/") === 0);
    if (lost(mine)) out.push(fmt(T("cfg.imp_patch", "{n} canal(aux) de flux de sortie dépatché(s)"), { n: lost(mine) }));
    if (coll === "strips") {
      const s = nd.strips.find((x) => x.id === id);
      if (s.input.kind === "flow" && s.input.flow) out.push(fmt(T("cfg.imp_input", "son entrée ({f}) est débranchée"), { f: s.input.flow }));
      if ((s.direct_outs || []).length) out.push(fmt(T("cfg.imp_directs", "ses sorties directes ({n}) disparaissent du patch"), { n: s.direct_outs.length }));
      if (s.mixminus_out) out.push(T("cfg.imp_nm", "sa sortie N-1 disparaît : ce qui la reçoit perd sa source"));
    } else {
      const b = nd.buses.find((x) => x.id === id);
      const sends = nd.strips.filter((s) => (s.sends || []).some((x) => x.bus === id));
      if (sends.length) out.push(fmt(T("cfg.imp_sends", "{n} tranche(s) perdent leur départ vers ce bus"), { n: sends.length }));
      const nm = nd.strips.filter((s) => s.mixminus_out && s.mixminus_out.bus === id);
      if (nm.length) out.push(fmt(T("cfg.imp_nmouts", "{n} sortie(s) N-1 disparaissent : ce qui les reçoit perd sa source"), { n: nm.length }));
      const rs = nd.strips.filter((s) => ["input", "input_b"].some((k) => s[k] && s[k].kind === "bus" && s[k].bus === id));
      if (rs.length) out.push(fmt(T("cfg.imp_ret", "{n} tranche(s) de retour perdent leur source : {l}"), { n: rs.length, l: rs.map((s) => s.label || s.id).join(", ") }));
      const refs = nd.buses.filter((x) => (x.route_to || []).indexOf(id) >= 0 || (x.sources || []).some((s) => s.bus === id) || x.fallback === id);
      if (refs.length) out.push(fmt(T("cfg.imp_refs", "n'alimente plus : {l}"), { l: refs.map((x) => x.label || x.id).join(", ") }));
      if (b.output && b.kind !== "mixminus") out.push(T("cfg.imp_out", "son flux de sortie disparaît : ce qui le reçoit perd sa source"));
      if (b.kind === "listen") out.push(T("cfg.imp_listen", "plus d'écoute ni de PFL"));
    }
    if (zones.length) out.push(fmt(T("cfg.imp_zones", "retiré des zones : {l}"), { l: zones.map((z) => z.label || z.id).join(", ") }));
    return out;
  }
  function stripOut(nd, coll, id) {
    if (coll === "outputs") { nd.outputs = nd.outputs.filter((o) => o.id !== id); return; }
    if (coll === "inputs") {
      nd.inputs = nd.inputs.filter((x) => x.id !== id);
      const clear = (inp) => { if (inp && inp.src === id) { inp.src = ""; inp.flow = ""; } };
      (nd.strips || []).forEach((s) => { clear(s.input); clear(s.input_b); });
      if (nd.talkback) clear(nd.talkback.input);
      return;
    }
    if (coll === "strips") nd.strips = nd.strips.filter((s) => s.id !== id);
    else {
      const b = nd.buses.find((x) => x.id === id);
      nd.buses = nd.buses.filter((x) => x.id !== id);
      nd.strips.forEach((s) => {
        s.sends = (s.sends || []).filter((x) => x.bus !== id);
        if (s.mixminus_out && s.mixminus_out.bus === id) s.mixminus_out = null;
        ["input", "input_b"].forEach((k) => {      // a return strip of this bus: unwired (silence), not refused
          if (s[k] && s[k].kind === "bus" && s[k].bus === id)
            s[k] = { kind: "flow", src: "", flow: "", channels: s.width === 2 ? [0, 1] : [0], gain_db: s[k].gain_db || 0 };
        });
        if (b.kind === "listen") s.pfl = false;
      });
      nd.buses.forEach((x) => {
        if (x.route_to) x.route_to = x.route_to.filter((t) => t !== id);
        if (x.sources) x.sources = x.sources.filter((s) => s.bus !== id);
        if (x.fallback === id) x.fallback = "";
        if (b.kind === "listen" && "pfl" in x) x.pfl = false;
      });
    }
    (nd.zones || []).forEach((z) => { z.members = (z.members || []).filter((m) => m !== id); });
  }
  function askRemove(coll, ids) {
    const list = ids.map((id) => DOC[coll].find((x) => x.id === id)).filter(Boolean);
    if (!list.length) return;
    const lines = [list.length === 1 ? fmt(T("cfg.remove_q", "Supprimer « {l} » ?"), { l: list[0].label || list[0].id })
      : fmt(T("cfg.remove_many_q", "Supprimer {n} éléments ?"), { n: list.length })];
    list.forEach((o) => removalImpact(DOC, coll, o.id).forEach((l) => lines.push((list.length > 1 ? (o.label || o.id) + " : " : "") + l)));
    showNotice("warn", lines, [
      { label: T("cfg.remove", "Supprimer"), tone: "danger", fn: () => { hideNotice(); list.forEach((o) => CFG.sel.delete(o.id));
        editStructure((nd) => { list.forEach((o) => stripOut(nd, coll, o.id)); }); } },
      { label: T("cancel", "Annuler"), fn: () => hideNotice() }]);
  }

  // ── small builders ──
  function cfgText(host, value, label, onSet, o) {
    o = o || {};
    const inp = document.createElement("input");
    inp.type = "text"; inp.value = value || ""; inp.className = "ac-zinput ac-cfg-name" + (o.cls ? " " + o.cls : "");
    inp.setAttribute("aria-label", label);
    if (o.placeholder) inp.placeholder = o.placeholder;
    if (o.max) inp.maxLength = o.max;
    if (PUBLIC) inp.disabled = true;
    inp.addEventListener("change", () => { const v = inp.value.trim(); if ((v || o.empty) && v !== (value || "")) onSet(v); else inp.value = value || ""; });
    inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") inp.blur(); });
    host.appendChild(inp);
    return inp;
  }
  function cfgBtn(host, label, fn, tone, aria) {
    const b = mk("toggle", div("", host), { label, mode: "momentary", size: "small", tone });
    if (aria) { const bt = b.el.querySelector("button"); if (bt) { bt.setAttribute("aria-label", aria); bt.title = aria; } }
    b.on("change", (on) => { if (on) fn(); });
    return b;
  }
  const WIDTH_OPTS = () => [{ value: 1, label: T("cfg.mono", "Mono") }, { value: 2, label: T("cfg.stereo", "Stéréo") }];

  function renderConfig() {
    const box = div("ac-cfg", ELV);
    const head = div("ac-cfg-top", box);
    const io = VIEW === "io";                       // vue I/O : patch et flux ; vue Tranches et bus : la forme
    if (!PUBLIC && !io && areConfig(box, head)) return;   // ARRANGEMENT EDITOR: mode « Répartition »
    const opts = io ? [
      { value: "patch", label: T("cfg.patch", "Patch") },
      { value: "flows", label: T("cfg.flows", "Flux d'entrée / sortie") + " · " + ((DOC.inputs || []).length + (DOC.outputs || []).length) }] : [
      { value: "strips", label: T("cfg.strips", "Tranches") + " · " + DOC.strips.length },
      { value: "buses", label: T("cfg.buses", "Bus") + " · " + DOC.buses.length }];
    if (!opts.some((o) => o.value === CFG.page)) CFG.page = opts[0].value;
    const pg = BC().create("buttons", div("", head), { value: CFG.page, options: opts });
    CTLS.push(pg);
    pg.on("change", (v) => { if (v && v !== CFG.page) { CFG.page = v; render(); } });
    if (!PUBLIC && !io) renderLabelLinks(head);
    if (CFG.page === "buses") renderBusPage(box, head);
    else if (CFG.page === "flows") renderFlowsPage(box);
    else if (CFG.page === "patch") renderPatchPage(box);
    else renderStripPage(box, head);
  }

  // Linked labels: the long / short name of every output fills a level of the Labels page, and an
  // edit there renames the element (orchestrator, app/label_sync.py). The levels are the site's.
  const LBL = { names: null, busy: false };
  function loadLabelNames() {
    if (LBL.names || LBL.busy || BASE) return;
    LBL.busy = true;
    fetch("/api/labels/names", { cache: "no-store" }).then((r) => (r.ok ? r.json() : [])).then((n) => {
      LBL.names = Array.isArray(n) ? n : []; LBL.busy = false; if (VIEW === "config" || VIEW === "synoptic") render();
    }).catch(() => { LBL.names = []; LBL.busy = false; });
  }
  function renderLabelLinks(head) {
    loadLabelNames();
    if (!LBL.names) return;
    const ll = DOC.label_levels || {}, w = div("ac-cfg-links", head);
    const base = [{ value: "", label: T("cfg.ll_none", "aucun") }];
    for (let i = 2; i < LBL.names.length; i++) base.push({ value: String(i), label: LBL.names[i] || fmt(T("cfg.ll_n", "Niveau {n}"), { n: i }) });
    [["long", T("cfg.ll_long", "Nom long → page Libellés")], ["short", T("cfg.ll_short", "Nom court → page Libellés")]].forEach(([k, lab]) => {
      const cur = ll[k], opts = base.slice();
      if (cur && !opts.some((o) => o.value === String(cur))) opts.push({ value: String(cur), label: fmt(T("cfg.ll_n", "Niveau {n}"), { n: cur }) });
      const sel = mk("select", div("", w), { label: lab, options: opts, value: cur ? String(cur) : "" });
      sel.on("change", (v) => editStructure((nd) => {
        const x = Object.assign({ long: null, short: null }, nd.label_levels || {}), n = v ? Number(v) : null, other = k === "long" ? "short" : "long";
        if (x[k] === n) return false;
        x[k] = n;
        if (n && x[other] === n) x[other] = null;          // one level carries one name
        nd.label_levels = x;
      }));
    });
  }

  // ── templates: the starting point of a NEW console (mockup D, decided 2026-10-14) ──
  // A template sets the SHAPE only — strips and buses. Sends beyond the default one to the first
  // master, direct outputs and N-1 returns stay operation settings. Applying REPLACES the strips and
  // buses: what disappears is said first, like a removal.
  const TEMPLATES = () => [
    { key: "interview", name: T("tpl.interview", "Interview"), desc: T("tpl.interview_d", "Un animateur, deux invités, un duplex et son N-1."),
      strips: [[T("tpl.host", "Animateur"), 1], [T("tpl.guest", "Invité") + " 1", 1], [T("tpl.guest", "Invité") + " 2", 1], [T("tpl.duplex", "Duplex"), 1], [T("tpl.jingles", "Jingles"), 2]],
      buses: [["master", "PGM", 2], ["mixminus", "N-1 " + T("tpl.duplex", "Duplex"), 1], ["listen", T("tpl.listen", "Écoute"), 2]] },
    { key: "debate", name: T("tpl.debate", "Plateau débat"), desc: T("tpl.debate_d", "Un animateur, cinq invités, un retour plateau."),
      strips: [[T("tpl.host", "Animateur"), 1]].concat([1, 2, 3, 4, 5].map((k) => [T("tpl.guest", "Invité") + " " + k, 1]), [[T("tpl.jingles", "Jingles"), 2], [T("tpl.music", "Musique"), 2]]),
      buses: [["master", "PGM", 2], ["aux", T("tpl.stage_return", "Retour plateau"), 2], ["listen", T("tpl.listen", "Écoute"), 2]] },
    { key: "multiplex", name: T("tpl.multiplex", "Multiplex"), desc: T("tpl.multiplex_d", "Un animateur, quatre duplex, un N-1 par duplex."),
      strips: [[T("tpl.host", "Animateur"), 1]].concat([1, 2, 3, 4].map((k) => [T("tpl.duplex", "Duplex") + " " + k, 1]), [[T("tpl.jingles", "Jingles"), 2]]),
      buses: [["master", "PGM", 2]].concat([1, 2, 3, 4].map((k) => ["mixminus", "N-1 " + k, 1]), [["listen", T("tpl.listen", "Écoute"), 2]]) },
    { key: "empty", name: T("tpl.empty", "Vide"), desc: T("tpl.empty_d", "Un PGM et une écoute, rien d'autre."),
      strips: [], buses: [["master", "PGM", 2], ["listen", T("tpl.listen", "Écoute"), 2]] }];
  const tplSummary = (t) => {
    const m = t.strips.filter((x) => x[1] === 1).length, s = t.strips.length - m;
    return fmt(T("tpl.sum", "{m} mono · {s} stéréo · {b} bus"), { m, s, b: t.buses.length });
  };
  function buildFromTemplate(nd, t) {
    const taken = idsOf(nd);
    nd.buses = t.buses.map(([kind, label, w]) => {
      const b = { id: freshId("b", taken), kind, label, short: "", width: w };
      if (kind === "mixminus") b.chain = [];
      else if (kind === "listen") { b.chain = []; b.output = true; b.expose = true; b.compensation = "minimal"; }
      else { b.chain = fixedChain(taken, ["mute", "fader"], false); b.output = true; b.expose = kind === "master" && label === "PGM"; }
      return b;
    });
    // decided default (2026-10-15): PGM exposed, two empty output flows of 8, the monitoring flow (listen)
    nd.outputs = [1, 2].map((k) => ({ id: freshId("o", taken), label: T("cfg.out_n", "Sortie") + " " + k, short: "", channels: 8, patch: [] }));
    const master = nd.buses.find((b) => b.kind === "master"), lst = nd.buses.find((b) => b.kind === "listen");
    if (lst && master) lst.fallback = master.id;
    nd.strips = t.strips.map(([label, w]) => {
      const s = { id: freshId("s", taken), label, short: "", width: w, input: { kind: "flow", flow: "", channels: w === 2 ? [0, 1] : [0] },
        chain: fixedChain(taken, ["trim", "mute", "fader", "pan"], true), sends: [], direct_outs: [], mixminus_out: null };
      if (master) s.sends.push({ id: freshId("x", taken), bus: master.id, after: mixTap(s), level_db: 0 });
      return s;
    });
    const ids = new Set(nd.strips.map((s) => s.id).concat(nd.buses.map((b) => b.id)));
    (nd.zones || []).forEach((z) => { z.members = (z.members || []).filter((m) => ids.has(m)); });
    if (nd.talkback && nd.talkback.input && nd.talkback.input.kind === "flow") { /* talkback is kept as is */ }
  }
  function renderTemplates(box) {
    const p = div("ac-tpl", box);
    div("ac-addpanel-title", p, esc(T("tpl.title", "Partir d'un gabarit")));
    const grid = div("ac-tpl-grid", p);
    TEMPLATES().forEach((t) => {
      const c = document.createElement("button");
      c.type = "button"; c.className = "ac-tpl-card" + (CFG.tpl === t.key ? " sel" : ""); c.disabled = PUBLIC;
      c.setAttribute("aria-pressed", CFG.tpl === t.key ? "true" : "false");
      c.innerHTML = '<span class="ac-tpl-name">' + esc(t.name) + '</span><span class="ac-tpl-desc">' + esc(t.desc) +
        '</span><span class="ac-tpl-sum">' + esc(tplSummary(t)) + "</span>";
      c.addEventListener("click", () => { CFG.tpl = t.key; render(); });
      grid.appendChild(c);
    });
    const t = TEMPLATES().find((x) => x.key === CFG.tpl);
    if (t) {
      const ch = div("ac-tpl-change", p);
      div("ac-sec", ch, esc(T("tpl.changes", "Ce qui va changer")));
      div("", ch, esc(fmt(T("tpl.creates", "Crée : {sum}. Les tranches arrivent coupées, sans source, avec un départ vers le PGM."), { sum: tplSummary(t) })));
      const lost = [];
      if (DOC.strips.length) lost.push(fmt(T("tpl.lose_strips", "{n} tranche(s) actuelle(s) remplacée(s)"), { n: DOC.strips.length }));
      if (DOC.buses.length) lost.push(fmt(T("tpl.lose_buses", "{n} bus actuel(s) remplacé(s)"), { n: DOC.buses.length }));
      const outs = (DOC.outputs || []).length + DOC.buses.filter((b) => b.expose).length;   // the PUBLISHED flows
      if (outs) lost.push(fmt(T("tpl.lose_outs", "{n} flux de sortie disparaissent : ce qui les reçoit perd sa source"), { n: outs }));
      const wired = DOC.strips.filter((s) => s.input && s.input.flow).length;
      if (wired) lost.push(fmt(T("tpl.lose_wires", "{n} entrée(s) câblée(s) débranchée(s)"), { n: wired }));
      if (lost.length) div("ac-tpl-lost", ch, lost.map(esc).join("<br>"));
      const acts = div("ac-addpanel-acts", ch);
      cfgBtn(acts, T("cfg.apply", "Appliquer"), () => { const k = t; CFG.tpl = null; CFG.tplOpen = false; CFG.block = 0; CFG.spage = 0;
        editStructure((nd) => buildFromTemplate(nd, k)); }, lost.length ? "danger" : "ok");
      cfgBtn(acts, T("cancel", "Annuler"), () => { CFG.tpl = null; CFG.tplOpen = false; render(); });
    } else if (DOC.strips.length) {
      cfgBtn(div("ac-addpanel-acts", p), T("cancel", "Annuler"), () => { CFG.tplOpen = false; render(); });
    }
  }

  // ── strips page ──
  function renderStripPage(box, head) {
    const strips = DOC.strips;
    const ids = new Set(strips.map((s) => s.id));
    [...CFG.sel].forEach((id) => { if (!ids.has(id)) CFG.sel.delete(id); });
    const nSt = strips.filter((s) => s.width === 2).length, nWait = strips.filter((s) => srcState(s).k === "wait").length;
    const sum = div("ac-cfg-sum", head);
    sum.textContent = fmt(T("cfg.sum", "{m} mono, {s} stéréo"), { m: strips.length - nSt, s: nSt });
    if (nWait) div("ac-cfg-warn", sum, " · " + esc(fmt(T("cfg.sum_wait", "{n} source(s) attendue(s)"), { n: nWait })));
    if (alignClashes().length) div("ac-cfg-warn", sum, " · " + esc(T("align.clash_short", "même source dans deux groupes de calage (voir Calage…)")));
    const tools = div("ac-cfg-tools", head);
    const sh = mk("buttons", div("", tools), { label: T("cfg.show", "Afficher"), value: CFG.show, options: [
      { value: "short", label: T("cfg.show_short", "Nom court") }, { value: "long", label: T("cfg.show_long", "Nom long") }] });
    sh.on("change", (v) => { if (v && v !== CFG.show) { CFG.show = v; render(); } });
    const sz = mk("buttons", div("", tools), { label: T("cfg.block_size", "Blocs"), value: CFG.size, options: [8, 16].map((k) => ({ value: k, label: String(k) })) });
    sz.on("change", (v) => { v = Number(v); if (v && v !== CFG.size) { const first = CFG.block * CFG.size; CFG.size = v; CFG.block = Math.floor(first / v); render(); } });
    stripMeterControl(div("", tools), T("cfg.strip_meter", "Vu-mètres"));
    // règles du suivi vidéo : Réglages › Suivi vidéo (AFV) (2026-10-18), plus ici
    const nOwn = strips.filter((s) => s.meter_after != null).length;
    if (nOwn && !PUBLIC) cfgBtn(tools, fmt(T("cfg.meter_reset", "{n} placé(s) à la main : suivre le réglage"), { n: nOwn }), meterFollowAll);
    cfgBtn(tools, T("align.open", "Calage…"), () => { CFG.alignOpen = !CFG.alignOpen; render(); });
    if (!PUBLIC) cfgBtn(tools, T("tpl.open", "Gabarits…"), () => { CFG.tplOpen = !CFG.tplOpen; CFG.tpl = null; render(); });
    cfgBtn(tools, "+ " + T("cfg.strips", "Tranches"), () => { CFG.add = CFG.add || { n: 4, w: 1, tpl: T("cfg.strip_tpl", "Entrée {n}"), after: "" }; render(); }, "ok");

    // a strip added just before this render: show its block
    if (CFG.goto != null) { CFG.spage = Math.floor(CFG.goto / PAGE); CFG.block = Math.floor((CFG.goto % PAGE) / CFG.size); CFG.goto = null; }
    const npages = Math.max(1, Math.ceil(strips.length / PAGE));
    if (CFG.spage >= npages) CFG.spage = npages - 1;
    const p0 = CFG.spage * PAGE, pageStrips = strips.slice(p0, p0 + PAGE);
    const nblocks = Math.max(1, Math.ceil(pageStrips.length / CFG.size));
    if (CFG.block >= nblocks) CFG.block = nblocks - 1;

    const ov = div("ac-ov", box);
    // Page tabs and the tray share the FIRST row: with 64 strips on a tablet the blocks fill the
    // screen, and a tray below them would need a scroll while a strip is held.
    if (npages > 1 || (!PUBLIC && strips.length)) {
      const top = div("ac-ov-top", ov);
      if (npages > 1) renderStripPages(top, npages);
      if (!PUBLIC && strips.length) renderTray(top);
    }
    const blocks = div("ac-ov-blocks", ov);
    for (let b = 0; b < nblocks; b++) {
      const part = pageStrips.slice(b * CFG.size, (b + 1) * CFG.size);
      const bl = div("ac-ov-block" + (b === CFG.block ? " sel" : ""), blocks);
      const lab = document.createElement("button");
      lab.type = "button"; lab.className = "ac-ov-lab";
      lab.textContent = (p0 + b * CFG.size + 1) + "–" + (p0 + b * CFG.size + part.length);
      lab.setAttribute("aria-pressed", b === CFG.block ? "true" : "false");
      lab.addEventListener("click", () => { CFG.block = b; render(); });
      bl.appendChild(lab);
      const row = div("ac-ov-row", bl);
      part.forEach((s, k) => miniStrip(row, s, p0 + b * CFG.size + k, b));
    }
    if (!strips.length) div("ac-empty", ov, esc(T("empty", "La console est vide.")));
    div("ac-ov-legend", ov, esc(T("cfg.legend", "Une barre = mono, deux = stéréo · trait : vert source présente, orange attendue et absente, gris aucune source, rouge coupée · glisser une tranche pour la déplacer, Maj+clic pour en sélectionner plusieurs.")));

    if (!PUBLIC && (CFG.tplOpen || !strips.length)) renderTemplates(box);
    if (CFG.add) renderAddPanel(box);
    if (CFG.alignOpen) renderAlignPanel(box);
    renderSelectionBar(box);
    const part = pageStrips.slice(CFG.block * CFG.size, (CFG.block + 1) * CFG.size);
    if (part.length) {
      const nav = div("ac-cfg-nav", box);
      const first = p0 + CFG.block * CFG.size;
      const prev = cfgBtn(nav, "◀", () => { if (CFG.block > 0) CFG.block--; else if (CFG.spage > 0) { CFG.spage--; CFG.block = 999; } render(); }, null, T("cfg.prev_block", "Bloc précédent"));
      prev.setDisabled(first === 0);
      div("ac-cfg-navlab", nav, esc(fmt(T("cfg.block_title", "Tranches {a} à {b}"), { a: first + 1, b: first + part.length })));
      const next = cfgBtn(nav, "▶", () => { if (CFG.block < nblocks - 1) CFG.block++; else if (CFG.spage < npages - 1) { CFG.spage++; CFG.block = 0; } render(); }, null, T("cfg.next_block", "Bloc suivant"));
      next.setDisabled(first + part.length >= strips.length);
      const cards = div("ac-cards", box);
      part.forEach((s, k) => stripCard(cards, s, first + k));
      div("ac-cfg-hint", box, esc(T("cfg.cables_hint", "Les sources sont les flux d'entrée de la console (onglet Flux), branchés sur la page Câbles.")));
    }
  }
  function renderStripPages(host, npages) {
    const row = div("ac-ov-pages", host);
    for (let p = 0; p < npages; p++) {
      const a = p * PAGE, list = DOC.strips.slice(a, a + PAGE);
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "ac-ov-page" + (p === CFG.spage ? " sel" : "");
      btn.setAttribute("aria-pressed", p === CFG.spage ? "true" : "false");
      btn.dataset.page = String(p);
      const nw = list.filter((s) => srcState(s).k === "wait").length;
      btn.innerHTML = '<span class="ac-ov-page-lab">' + (a + 1) + " – " + (a + list.length) + "</span>" +
        (nw ? '<span class="ac-cfg-warn">' + esc(fmt(T("cfg.sum_wait", "{n} source(s) attendue(s)"), { n: nw })) + "</span>" : "");
      const ticks = div("ac-ov-ticks", btn);
      list.forEach((s) => stateBar(ticks, () => stripKey(s)).classList.add("ac-tick"));
      btn.addEventListener("click", () => { CFG.spage = p; CFG.block = 0; render(); });
      row.appendChild(btn);
    }
  }
  function miniStrip(host, s, idx, block) {
    const m = div("ac-mini" + (CFG.sel.has(s.id) ? " sel" : "") + (s.width === 2 ? " ac-mini--st" : "") + (CFG.tray.indexOf(s.id) >= 0 ? " ac-mini--intray" : ""), host);
    m.dataset.id = s.id;
    m.title = (idx + 1) + " · " + (s.label || s.id) + " · " + srcState(s).txt;
    div("ac-mini-n", m, String(idx + 1));
    meterInto(m, "strip", s);
    const nm = div("ac-mini-name" + (!s.short && CFG.show === "short" ? " ac-derived" : ""), m);
    nm.textContent = CFG.show === "long" ? (s.label || s.id) : shortOf(s);
    stateBar(m, () => stripKey(s));
    if (!PUBLIC) dragSource(m, s.id, block);
  }

  // ★ The TRAY (dépôt): strips picked up here travel from one page of 64 to another. Decided with the
  // operator: they STAY IN PLACE and keep working until they are dropped — nothing is « in the air »
  // if the tray is forgotten. Emptying it simply cancels. Dragging any tray strip moves them all.
  function renderTray(host) {
    const ids = new Set(DOC.strips.map((s) => s.id));
    CFG.tray = CFG.tray.filter((id) => ids.has(id));
    const t = div("ac-tray" + (CFG.tray.length ? "" : " ac-tray--empty"), host);
    const lab = div("ac-tray-lab", t);
    div("ac-sec", lab, esc(T("cfg.tray", "Dépôt") + (CFG.tray.length ? " · " + CFG.tray.length : "")));
    div("ac-cfg-hint", lab, esc(CFG.tray.length ? T("cfg.tray_full", "restent à leur place tant qu'on ne les a pas posées · glisser pour les poser")
      : T("cfg.tray_empty", "glisser des tranches ici pour les emporter vers une autre page")));
    const row = div("ac-ov-row", t);
    CFG.tray.forEach((id) => {
      const s = DOC.strips.find((x) => x.id === id), idx = DOC.strips.indexOf(s);
      const m = div("ac-mini ac-mini--tray" + (s.width === 2 ? " ac-mini--st" : ""), row);
      m.dataset.tray = id;
      m.title = (idx + 1) + " · " + (s.label || s.id);
      div("ac-mini-n", m, String(idx + 1));
      div("ac-mini-name", m).textContent = shortOf(s);
      dragSource(m, id, null, true);
    });
    if (CFG.tray.length) cfgBtn(t, T("cfg.tray_clear", "Vider"), () => { CFG.tray = []; render(); });
  }

  // ── drag in the overview (pointer events: mouse, pen, and touch after a long press) ──
  let DRAG = null;
  function dragSource(el, id, block, fromTray) {
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || DRAG) return;
      const x0 = ev.clientX, y0 = ev.clientY, touch = ev.pointerType === "touch";
      let timer = touch ? setTimeout(() => begin(ev), 350) : null, started = false, moved = false;
      const begin = (e) => { started = true; timer = null; dragStart(id, e, fromTray); };
      const move = (e) => {
        const d = Math.hypot(e.clientX - x0, e.clientY - y0);
        if (!started) { if (!touch && d > 6) begin(e); else if (touch && d > 10 && timer) { clearTimeout(timer); timer = null; moved = true; } return; }
        e.preventDefault(); dragMove(e);
      };
      const end = (e, cancel) => {
        window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cc);
        if (timer) clearTimeout(timer);
        if (started) dragEnd(cancel);
        else if (!cancel && !moved && !fromTray) miniClick(id, block, e);
      };
      const up = (e) => end(e, false), cc = (e) => end(e, true);
      window.addEventListener("pointermove", move, { passive: false });
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cc);
    });
  }
  function miniClick(id, block, e) {
    if (e.shiftKey || e.ctrlKey || e.metaKey) { if (CFG.sel.has(id)) CFG.sel.delete(id); else CFG.sel.add(id); }
    else CFG.block = block;
    render();
  }
  function dragStart(id, e, fromTray) {
    const ids = fromTray ? DOC.strips.filter((s) => CFG.tray.indexOf(s.id) >= 0).map((s) => s.id)
      : CFG.sel.has(id) ? DOC.strips.filter((s) => CFG.sel.has(s.id)).map((s) => s.id) : [id];
    const names = ids.map((x) => { const s = DOC.strips.find((y) => y.id === x); return s ? shortOf(s) : x; });
    const ghost = div("ac-ghost ctl-dragging", document.body);
    ghost.textContent = names.slice(0, 4).join(", ") + (names.length > 4 ? " … (" + names.length + ")" : "");
    ELV.querySelectorAll(".ac-mini").forEach((m) => { if (ids.indexOf(m.dataset.id) >= 0) m.classList.add("ac-mini--lift"); });
    const esc_ = (ev) => { if (ev.key === "Escape") { DRAG.cancelled = true; dragEnd(true); } };
    window.addEventListener("keydown", esc_);
    DRAG = { ids, ghost, target: null, esc: esc_, fromTray: !!fromTray };
    dragMove(e);
  }
  function dragMove(e) {
    if (!DRAG) return;
    DRAG.ghost.style.left = (e.clientX + 14) + "px"; DRAG.ghost.style.top = (e.clientY + 10) + "px";
    const hit = document.elementFromPoint(e.clientX, e.clientY), tray = hit && hit.closest && hit.closest(".ac-tray");
    ELV.querySelectorAll(".ac-tray.over").forEach((x) => { if (x !== tray) x.classList.remove("over"); });
    if (tray && !DRAG.fromTray) {
      ELV.querySelectorAll(".ac-drop-before, .ac-drop-after").forEach((m) => m.classList.remove("ac-drop-before", "ac-drop-after"));
      tray.classList.add("over"); DRAG.target = { tray: true };
      return;
    }
    let best = null, bd = Infinity;
    ELV.querySelectorAll(".ac-mini").forEach((m) => {
      if (DRAG.ids.indexOf(m.dataset.id) >= 0) return;
      const r = m.getBoundingClientRect();
      const dy = e.clientY < r.top ? r.top - e.clientY : e.clientY > r.bottom ? e.clientY - r.bottom : 0;
      const cx = r.left + r.width / 2, d = dy * 4 + Math.abs(e.clientX - cx);
      if (d < bd) { bd = d; best = { el: m, after: e.clientX > cx }; }
    });
    ELV.querySelectorAll(".ac-drop-before, .ac-drop-after").forEach((m) => m.classList.remove("ac-drop-before", "ac-drop-after"));
    DRAG.target = best && bd < 160 ? { id: best.el.dataset.id, after: best.after } : null;
    if (DRAG.target) best.el.classList.add(best.after ? "ac-drop-after" : "ac-drop-before");
  }
  function dragEnd(cancel) {
    if (!DRAG) return;
    const d = DRAG; DRAG = null;
    window.removeEventListener("keydown", d.esc);
    d.ghost.remove();
    if (cancel || d.cancelled || !d.target) { render(); return; }
    if (d.target.tray) { d.ids.forEach((x) => { if (CFG.tray.indexOf(x) < 0) CFG.tray.push(x); }); render(); return; }
    if (d.fromTray) CFG.tray = CFG.tray.filter((x) => d.ids.indexOf(x) < 0);
    moveStrips(d.ids, d.target.id, d.target.after);
  }

  function renderSelectionBar(box) {
    if (!CFG.sel.size) return;
    const bar = div("ac-selbar", box);
    const list = DOC.strips.filter((s) => CFG.sel.has(s.id));
    div("ac-selbar-txt", bar, esc(fmt(T("cfg.sel_n", "{n} tranche(s) sélectionnée(s)"), { n: list.length })));
    const acts = div("ac-selbar-acts", bar);
    cfgBtn(acts, T("cfg.mono", "Mono"), () => editMany(CFG.sel, (x) => setWidth(x, 1)));
    cfgBtn(acts, T("cfg.stereo", "Stéréo"), () => editMany(CFG.sel, (x) => setWidth(x, 2)));
    const sa = mk("select", div("", acts), { label: T("align.label", "Calage"), options: [{ value: "", label: "—" }].concat(alignOpts()), value: "" });
    sa.on("change", (v) => { if (v) editMany(CFG.sel, (x) => { if (x.align === v) return false; x.align = v; }); });
    if (vcaList().length) {
      // « Affecter à un VCA » (18/10) : un VCA de plus pour toutes, ou retiré de toutes ; « aucun » les vide
      const sv = mk("select", div("", acts), { label: T("vca.assign_cfg", "Affecter à un VCA"), options: [{ value: "*", label: "—" }, { value: "", label: T("vca.none", "— aucun") }]
        .concat(vcaList().map((v) => ({ value: "+" + v.id, label: "+ " + (v.label || v.id) })), vcaList().map((v) => ({ value: "-" + v.id, label: "− " + (v.label || v.id) }))), value: "*" });
      sv.on("change", (v) => { if (v === "*") return;
        const vid = v.slice(1), on = v.charAt(0) === "+";
        build((v ? (on ? "→ " : "✕ ") + vcaFull(vid) : "→ " + T("vca.none_short", "aucun VCA")) + " · " + fmt(T("vca.n_elems", "{n} élément(s)"), { n: CFG.sel.size }), (nd) => { let n = 0;
          nd.strips.forEach((x) => { if (!CFG.sel.has(x.id)) return;
            if (!v) { const had = vcaIdsOf(x).length; delete x.vca; x.vcas = []; if (had) n++; } else if (vcaSetOn(x, vid, on)) n++; });
          return n ? undefined : false; }); });
    }
    cfgBtn(acts, T("cfg.rename_series", "Renommer en série…"), () => { CFG.series = CFG.series || { tpl: T("cfg.strip_tpl", "Entrée {n}") }; render(); });
    cfgBtn(acts, T("cfg.remove", "Supprimer"), () => askRemove("strips", list.map((s) => s.id)), "danger");
    cfgBtn(acts, T("cfg.unselect", "Désélectionner"), () => { CFG.sel.clear(); CFG.series = null; render(); });
    if (CFG.series) {
      const f = div("ac-selbar-form", bar);
      div("ac-sec", f, esc(T("cfg.rename_tpl", "Modèle de nom ({n} = numéro)")));
      const inp = cfgText(f, CFG.series.tpl, T("cfg.rename_tpl", "Modèle de nom ({n} = numéro)"), (v) => { CFG.series.tpl = v; render(); });
      inp.addEventListener("input", () => { CFG.series.tpl = inp.value; });
      const others = DOC.strips.filter((s) => !CFG.sel.has(s.id));
      div("ac-cfg-hint", f, "→ " + esc(seriesLabels(CFG.series.tpl, list.length, others).slice(0, 4).join(", ") + (list.length > 4 ? " …" : "")));
      cfgBtn(f, T("cfg.apply", "Appliquer"), () => {
        const tpl = inp.value, names = seriesLabels(tpl, list.length, others), byId = {};
        list.forEach((s, k) => { byId[s.id] = names[k]; });
        CFG.series = null;
        editMany(CFG.sel, (x) => { if (x.label === byId[x.id]) return false; x.label = byId[x.id]; });
      }, "ok");
      cfgBtn(f, T("cancel", "Annuler"), () => { CFG.series = null; render(); });
    }
  }

  // ── alignment groups (calage) ── phase kept WITHIN a group, no delay added BETWEEN groups
  // (console_model.latency_plan). A strip is in a group or "free" (a group of its own).
  const alignGroups = (d) => ((d || DOC).align_groups || []);
  function alignName(key, d) {
    d = d || DOC;
    if (!key) return "";
    if (key === "free" || key.startsWith("free:")) {
      const s = key.startsWith("free:") ? (d.strips || []).find((x) => x.id === key.slice(5)) : null;
      return (s ? (s.label || s.id) + " · " : "") + T("align.free", "Libre");
    }
    const gs = alignGroups(d), k = gs.findIndex((g) => g.id === key);
    return k < 0 ? key : (gs[k].label || (k === 0 ? T("align.main", "Principal") : fmt(T("align.n", "Groupe {n}"), { n: k + 1 })));
  }
  const alignOpts = () => alignGroups().map((g) => ({ value: g.id, label: alignName(g.id) }))
    .concat([{ value: "free", label: T("align.free", "Libre") }]);
  // Same source in two groups: summed, the two copies are no longer phase-locked (comb filter).
  function alignClashes() {
    const by = {};
    (DOC.strips || []).forEach((s) => ["input", "input_b"].forEach((k) => {
      const i = s[k]; if (!i || i.kind !== "flow" || !(i.src || i.flow)) return;
      (i.channels || []).forEach((c) => { const key = (i.src || i.flow) + "#" + c; (by[key] = by[key] || []).push(s); });
    }));
    const out = [], seen = new Set();
    Object.values(by).forEach((list) => {
      const keys = new Set(list.map((s) => s.align === "free" ? "free:" + s.id : s.align));
      if (keys.size < 2) return;
      const names = list.map((s) => s.label || s.id).filter((x, i, a) => a.indexOf(x) === i).join(" · ");
      if (!seen.has(names)) { seen.add(names); out.push(names); }
    });
    return out;
  }
  // DÉLAI DE LECTURE d'un groupe (2026-10-28, décision : RÉGLÉ par l'opérateur, jamais automatique) : la console mesure
  // l'avance de chaque source sur son point de lecture (/state inputs.*.arrival) et PROPOSE la valeur — une source qui
  // livre en retard (capture SDI : l'audio arrive par paquets d'une image) n'est lue qu'une fois son groupe réglé.
  const READ_DELAY_MAX = 9600;
  function setReadDelay(gid, n) {
    n = Math.max(0, Math.min(READ_DELAY_MAX, Math.round(n)));
    return editStructure((nd) => {
      const x = alignGroups(nd).find((y) => y.id === gid);
      if (!x || (x.read_delay_samples || 0) === n) return false;
      if (n) x.read_delay_samples = n; else delete x.read_delay_samples;
    }, fmt(T("rd.what", "Délai de lecture {g} → {d} ms"), { g: alignName(gid), d: num(smpMs(n), { precision: 1 }) }));
  }
  // RÉGLER puis APPLIQUER (décision produit, 2026-11-02) : − / + et la saisie ne touchent qu'une valeur EN ATTENTE, par groupe ;
  // « Appliquer » l'envoie en une fois — et c'est là, UNE fois, que le saut de latence est annoncé et confirmé (askJumps),
  // plus à chaque pas. Elle survit aux re-rendus (relève /state, autre édition) tant qu'elle n'est ni
  // appliquée ni annulée.
  const RD_PENDING = {};                              // gid → délai visé, en échantillons
  const msSmp = (ms) => Math.round(ms * ((STATE && STATE.structure && STATE.structure.sample_rate) || 48000) / 1000);
  function alignMeasure(gid) {
    // les flux lus par les tranches du groupe : le pire relevé, et le délai qui le couvre
    const flows = new Set();
    (DOC.strips || []).forEach((s) => { if ((s.align || (alignGroups()[0] || {}).id) !== gid) return;
      ["input", "input_b"].forEach((k) => { const i = s[k]; if (i && i.kind !== "generator" && i.kind !== "bus" && i.flow) flows.add(i.flow); }); });
    let worst = null;
    flows.forEach((f) => {
      const ar = ((STATE && STATE.inputs && STATE.inputs[f]) || {}).arrival;
      if (!ar || ar.state === "unknown") return;
      if (!worst || ar.suggested_delay_ms > worst.suggested_delay_ms) worst = Object.assign({ flow: f }, ar);
    });
    return worst;
  }
  function alignModeRow(g, grp) {
    div("ac-sec", g, esc(T("follow.mode", "Lecture")));
    const v = div("ac-addpanel-val", g);
    const b = mk("buttons", div("", v), { value: grp.mode === "follow" ? "follow" : "aligned", options: [
      { value: "aligned", label: T("follow.aligned", "Calée") }, { value: "follow", label: T("follow.follow", "Au fil de l'eau") }] });
    if (PUBLIC) { const bt = b.el.querySelectorAll("button"); bt.forEach((x) => { x.disabled = true; }); }
    else b.on("change", (m) => {
      if (!m || m === (grp.mode === "follow" ? "follow" : "aligned")) return;
      editStructure((nd) => {
        const x = alignGroups(nd).find((y) => y.id === grp.id);
        if (!x) return false;
        if (m === "follow") x.mode = "follow"; else delete x.mode;
      }, fmt(T(m === "follow" ? "follow.what_on" : "follow.what_off", m === "follow" ? "{g} : lecture au fil de l'eau" : "{g} : lecture calée"), { g: alignName(grp.id) }));
    });
    div("ac-cfg-hint", v, esc(grp.mode === "follow"
      ? T("follow.hint_on", "Chaque source du groupe est lue dès qu'elle arrive, derrière sa propre écriture : délai automatique, jamais de lecture à sec, et elle ne retarde personne. Pour les lecteurs, le cartouchier, les retours — pas pour des micros qui doivent rester en phase.")
      : T("follow.hint_off", "Les sources du groupe sont lues ensemble, en phase, au délai réglé ci-dessous. Pour les micros d'un même plateau.")));
  }
  function alignFollowRow(g, grp) {
    div("ac-sec", g, esc(T("rd.title", "Délai de lecture")));
    const v = div("ac-addpanel-val", g), hint = div("ac-cfg-hint", v);
    const flows = () => {
      const fl = new Set();
      (DOC.strips || []).forEach((s) => { if ((s.align || (alignGroups()[0] || {}).id) === grp.id) stripFlows(s).forEach((f) => fl.add(f)); });
      return [...fl];
    };
    const paint = () => {
      const fl = flows(), fm = followDelayMs(fl);
      hint.textContent = !fl.length ? T("rd.no_measure", "Aucune mesure : pas de source lue dans ce groupe.")
        : fm === null ? T("follow.waiting", "Automatique : en attente des sources.")
          : fmt(T("follow.now", "Automatique : {d} ms en ce moment (le plus grand de ses sources)."), { d: num(fm, { precision: 0 }) });
    };
    paint(); TEXTS.push(paint);
  }
  function alignDelayRow(g, grp) {
    div("ac-sec", g, esc(T("rd.title", "Délai de lecture")));
    const v = div("ac-addpanel-val", g), cur = grp.read_delay_samples || 0, step = msSmp(1), gid = grp.id;
    let setPend = null;
    if (PUBLIC) {
      const rd = BC().create("readout", div("", v), { precision: 1, unit: "ms" }); CTLS.push(rd); rd.set(smpMs(cur));
    } else {
      const pend = () => (gid in RD_PENDING ? RD_PENDING[gid] : cur);
      const inp = document.createElement("input");
      let pa = null;
      const sync = () => {                            // champ et boutons Appliquer / Annuler, sans re-rendu (le champ garde le focus)
        if (document.activeElement !== inp) inp.value = String(Math.round(smpMs(pend()) * 10) / 10);
        pa.innerHTML = "";
        if (!(gid in RD_PENDING) || RD_PENDING[gid] === cur) return;
        cfgBtn(pa, fmt(T("rd.apply", "Appliquer {d} ms"), { d: num(smpMs(RD_PENDING[gid]), { precision: 1 }) }), () => {
          const n = RD_PENDING[gid]; delete RD_PENDING[gid]; setReadDelay(gid, n);
        }, "ok");
        cfgBtn(pa, T("cancel", "Annuler"), () => { delete RD_PENDING[gid]; sync(); });
      };
      setPend = (n) => { n = Math.max(0, Math.min(READ_DELAY_MAX, Math.round(n))); if (n === cur) delete RD_PENDING[gid]; else RD_PENDING[gid] = n; sync(); };
      cfgBtn(v, "−", () => setPend(pend() - step), null, T("cfg.less", "Moins"));
      inp.type = "number"; inp.min = "0"; inp.max = String(smpMs(READ_DELAY_MAX)); inp.step = "0.1"; inp.inputMode = "decimal";
      inp.className = "ac-zinput ac-rd-num";
      inp.setAttribute("aria-label", fmt(T("rd.input", "Délai de lecture de {g}, en ms"), { g: alignName(gid) }));
      inp.addEventListener("change", () => { const x = Number(String(inp.value).replace(",", ".")); if (Number.isFinite(x)) setPend(msSmp(x)); else sync(); });
      inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") inp.blur(); });
      v.appendChild(inp);
      div("ac-cfg-hint", v, "ms");
      cfgBtn(v, "+", () => setPend(pend() + step), null, T("cfg.more", "Plus"));
      pa = div("ac-addpanel-acts", v);
      sync();
    }
    const hint = div("ac-cfg-hint", v), act = div("", v);
    let shown = null;
    const paint = () => {
      const w = alignMeasure(grp.id), key = w ? [w.flow, w.state, w.suggested_delay_ms, Math.round(w.lag_ms), w.beyond_max].join("|") : "";
      if (key === shown) return;                     // le bouton n'est pas recréé sous le doigt à chaque relève
      shown = key;
      act.innerHTML = "";
      if (!w) { hint.className = "ac-cfg-hint"; hint.textContent = T("rd.no_measure", "Aucune mesure : pas de source lue dans ce groupe."); return; }
      const sug = msSmp(w.suggested_delay_ms), late = w.state === "late";
      hint.className = late ? "ac-cfg-warn" : "ac-cfg-hint";
      hint.textContent = fmt(T(late ? "rd.late" : "rd.measured", late
        ? "Source en retard : {flow} arrive jusqu'à {lag} ms après l'instant qu'elle porte, la console la lit à {rp} ms — elle reste muette tant que le délai ne la couvre pas."
        : "Mesuré : la source la plus tardive ({flow}) arrive jusqu'à {lag} ms après l'instant qu'elle porte."),
        { flow: w.flow, lag: num(w.lag_ms, { precision: 0 }), rp: num(w.read_point_ms, { precision: 0 }) })
        + (w.beyond_max ? " " + fmt(T("rd.beyond", "Il faudrait plus que le maximum ({m} ms)."), { m: num(smpMs(READ_DELAY_MAX), { precision: 0 }) }) : "");
      if (setPend && Math.abs(sug - cur) >= step)     // la mesure PROPOSE : elle remplit la valeur en attente, « Appliquer » l'envoie
        cfgBtn(act, fmt(T("rd.take", "Reprendre la mesure : {d} ms"), { d: num(w.suggested_delay_ms, { precision: 0 }) }), () => setPend(sug), late ? "warn" : null);
    };
    paint(); TEXTS.push(paint);
  }
  function renderAlignPanel(box, inSettings) {     // aussi dans Réglages → Latences (sans « Fermer »), 2026-10-28
    const p = div("ac-addpanel", box);
    div("ac-addpanel-title", p, esc(T("align.title", "Groupes de calage")));
    div("ac-cfg-hint", p, esc(T("align.note", "La console garde la phase DANS un groupe (les micros d'un même plateau) et n'ajoute aucun retard ENTRE groupes : une source indépendante ne paie pas l'insert d'un micro du plateau. Libre = un groupe à elle seule.")));
    const g = div("ac-addpanel-grid", p), gs = alignGroups();
    gs.forEach((grp, k) => {
      const n = DOC.strips.filter((s) => s.align === grp.id).length;
      div("ac-sec", g, esc(fmt(T("align.count", "{n} tranche(s)"), { n })));
      const v = div("ac-addpanel-val", g);
      cfgText(v, grp.label, T("cfg.name", "Nom"), (val) => editStructure((nd) => { const x = alignGroups(nd).find((y) => y.id === grp.id); if (!x || x.label === val) return false; x.label = val; }),
        { empty: true, placeholder: alignName(grp.id) });
      alignModeRow(g, grp);
      if (grp.mode === "follow") alignFollowRow(g, grp); else alignDelayRow(g, grp);
      if (gs.length > 1 && !PUBLIC) cfgBtn(v, "✕", () => editStructure((nd) => {
        const rest = alignGroups(nd).filter((y) => y.id !== grp.id);
        nd.align_groups = rest;
        nd.strips.forEach((s) => { if (s.align === grp.id) s.align = rest[0].id; });   // its strips join the first group
      }), "danger", fmt(T("align.remove", "Supprimer {l} (ses tranches rejoignent {f})"), { l: alignName(grp.id), f: alignName(gs[k === 0 ? 1 : 0].id) }));
    });
    const nFree = DOC.strips.filter((s) => s.align === "free").length;
    if (nFree) div("ac-cfg-hint", p, esc(fmt(T("align.free_n", "Libres : {n} tranche(s)"), { n: nFree })));
    const cl = alignClashes();
    if (cl.length) div("ac-cfg-warn", p, esc(T("align.clash", "Même source dans deux groupes (filtre en peigne possible) : ") + cl.join(" ; ")));
    const acts = div("ac-addpanel-acts", p);
    if (!PUBLIC) cfgBtn(acts, "+ " + T("align.add", "Groupe"), () => editStructure((nd) => {
      const ag = nd.align_groups = alignGroups(nd).slice();
      ag.push({ id: freshId("g", idsOf(nd)), label: fmt(T("align.n", "Groupe {n}"), { n: ag.length + 1 }) });
    }), "ok");
    if (!inSettings) cfgBtn(acts, T("close", "Fermer"), () => { CFG.alignOpen = false; render(); });
    else div("ac-cfg-hint", p, esc(T("align.members_hint", "Le groupe d'une tranche se choisit dans Tranches et bus : champ « Calage » de sa carte, ou pour plusieurs tranches à la fois depuis la sélection multiple.")));
  }

  function renderAddPanel(box) {
    const A = CFG.add, p = div("ac-addpanel", box);
    div("ac-addpanel-title", p, esc(T("cfg.add_title", "Ajouter des tranches")));
    const g = div("ac-addpanel-grid", p);
    const row = (lab) => { div("ac-sec", g, esc(lab)); return div("ac-addpanel-val", g); };
    const nr = row(T("cfg.count", "Nombre"));
    cfgBtn(nr, "−", () => { A.n = Math.max(1, A.n - 1); render(); }, null, T("cfg.less", "Moins"));
    const rd = BC().create("readout", div("", nr), { precision: 0 }); CTLS.push(rd); rd.set(A.n);
    cfgBtn(nr, "+", () => { A.n = Math.min(PAGE, A.n + 1); render(); }, null, T("cfg.more", "Plus"));
    const q = mk("buttons", div("", nr), { value: [1, 2, 4, 8, 16].indexOf(A.n) >= 0 ? A.n : null, options: [1, 2, 4, 8, 16].map((k) => ({ value: k, label: String(k) })) });
    q.on("change", (v) => { if (v) { A.n = Number(v); render(); } });
    const w = mk("buttons", div("", row(T("cfg.width", "Largeur"))), { options: WIDTH_OPTS(), value: A.w });
    w.on("change", (v) => { if (v) A.w = Number(v); });
    const nm = row(T("cfg.names", "Noms"));
    const inp = cfgText(nm, A.tpl, T("cfg.names", "Noms"), (v) => { A.tpl = v; render(); });
    inp.addEventListener("input", () => { A.tpl = inp.value; });
    div("ac-cfg-hint", nm, "→ " + esc(seriesLabels(A.tpl, Math.min(A.n, 4), DOC.strips).join(", ") + (A.n > 4 ? " …" : "")));
    const wh = mk("select", div("", row(T("cfg.where", "Où"))), { value: A.after || "", options: [{ value: "", label: T("cfg.at_end", "À la fin") }]
      .concat(DOC.strips.map((s, k) => ({ value: s.id, label: fmt(T("cfg.after_n", "Après {n} · {l}"), { n: k + 1, l: s.label || s.id }) }))) });
    wh.on("change", (v) => { A.after = v || ""; });
    div("ac-cfg-hint", p, esc(T("cfg.add_note", "Elles arrivent coupées, sans source, avec un départ vers le premier master.")));
    const acts = div("ac-addpanel-acts", p);
    cfgBtn(acts, fmt(T("cfg.add_n", "Ajouter {n} tranche(s)"), { n: A.n }), () => { CFG.add = null; addStrips(A.n, A.w, A.tpl, A.after); }, "ok");
    cfgBtn(acts, T("cancel", "Annuler"), () => { CFG.add = null; render(); });
  }

  // One input of a strip (A main, B backup): a PORT of the console (flow wired on the Cables page) and
  // its channels, or the generator. The patch grid will do the same at scale.
  function sourceRow(host, s, key, ab) {
    const inp = s[key] || { kind: "flow", src: "", channels: [] }, active = (s.input_active || "a") === ab;
    const box = div("ac-card-src" + (active ? " active" : ""), host);
    div("ac-sec", box, esc(fmt(T("cfg.input_ab", "Entrée {x}"), { x: ab.toUpperCase() }) + (active ? " · " + T("cfg.active", "active") : "")));
    // ports of the console, the generator, then the BUSES of the console (« Bus · FX1 » : return strip)
    const opts = [{ value: "", label: T("cfg.no_src", "— aucune") }]
      .concat((DOC.inputs || []).map((i) => ({ value: i.id, label: (i.label || i.flow || i.id) + (i.flow && i.label !== i.flow ? " · " + i.flow : "") })))
      .concat([{ value: "@gen", label: T("cfg.src_gen", "Générateur") }])
      .concat(busSrcOpts(DOC));
    const cur = inp.kind === "generator" ? "@gen" : inp.kind === "bus" ? "@bus:" + inp.bus : (inp.src || "");
    const sel = mk("select", div("", box), { label: T("cfg.source", "Source"), options: opts, value: cur });
    sel.on("change", (v) => { if (v === cur) return; editItem("strips", s.id, (x) => {
      const g = (x[key] || {}).gain_db || 0, ch = ((x[key] || {}).channels || []).length === x.width ? x[key].channels : (x.width === 2 ? [0, 1] : [0]);
      x[key] = v === "@gen" ? { kind: "generator", gain_db: g } : v.indexOf("@bus:") === 0 ? { kind: "bus", bus: v.slice(5), gain_db: g }
        : { kind: "flow", src: v, flow: "", channels: ch, gain_db: g };
    }); });
    if (inp.kind === "bus") {
      div("ac-card-st ac-kt-ok", box, esc(T("cfg.bus_src_note", "Calculée dans la console, dans le même bloc que le bus, à sa latence. Bus stéréo sur une tranche mono : (G+D)/2 ; bus mono sur une tranche stéréo : dupliqué.")));
    } else if (inp.kind === "flow") {
      if (inp.src) {
        const st = div("ac-card-st", box);
        TEXTS.push(() => { const x = srcState(Object.assign({}, s, { input: inp, input_active: "a" })); st.textContent = (inp.flow ? inp.flow + " · " : "") + x.txt; st.className = "ac-card-st ac-kt-" + x.k; });
      }
      const nch = ((STATE && STATE.inputs && STATE.inputs[inp.flow]) || {}).channels || 8;
      const chOpts = Array.from({ length: Math.max(nch, ...(inp.channels || [0]).map((k) => k + 1)) }, (_, k) => ({ value: k, label: String(k + 1) }));
      const row = div("ac-card-chs", box);
      (s.width === 2 ? [T("cfg.ch_l", "Canal G"), T("cfg.ch_r", "Canal D")] : [T("cfg.ch", "Canal")]).forEach((lab, k) => {
        const ch = mk("select", div("", row), { label: lab, options: chOpts, value: (inp.channels || [])[k] || 0 });
        ch.on("change", (v) => editItem("strips", s.id, (x) => { const a = (x[key].channels || []).slice(); a[k] = Number(v); if (a[k] === x[key].channels[k]) return false; x[key].channels = a; }));
      });
    } else {
      const gsel = mk("select", div("", box), { label: T("cfg.gen", "Signal"), value: inp.gen || "tone",
        options: [{ value: "tone", label: T("cfg.gen_tone", "Sinus 1 kHz") }, { value: "pink", label: T("cfg.gen_pink", "Bruit rose") }] });
      gsel.on("change", (v) => editItem("strips", s.id, (x) => { if (x[key].gen === v) return false; x[key].gen = v; }));
    }
  }

  function stripCard(host, s, idx) {
    const c = div("ac-card" + (CFG.sel.has(s.id) ? " sel" : ""), host);
    c.dataset.id = s.id;
    const h = div("ac-card-head", c);
    div("ac-card-n", h, String(idx + 1));
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.className = "ac-card-cb"; cb.checked = CFG.sel.has(s.id); cb.disabled = PUBLIC;
    cb.setAttribute("aria-label", fmt(T("cfg.select_n", "Sélectionner {l}"), { l: s.label || s.id }));
    cb.addEventListener("change", () => { if (cb.checked) CFG.sel.add(s.id); else CFG.sel.delete(s.id); render(); });
    h.appendChild(cb);
    const body = div("ac-card-body", c);
    const main = div("ac-card-main", body);
    cfgText(main, s.label, T("cfg.name", "Nom"), (v) => editItem("strips", s.id, (x) => { x.label = v; }));
    const sr = div("ac-card-short", main);
    div("ac-sec", sr, esc(T("cfg.short", "Court")));
    cfgText(sr, s.short, T("cfg.short_aria", "Nom court"), (v) => editItem("strips", s.id, (x) => { x.short = v; }),
      { empty: true, placeholder: shortOf(Object.assign({}, s, { short: "" })), max: 12, cls: "ac-cfg-short" });
    tmColorRow(main, "strips", s);                           // COLOR
    const wd = mk("buttons", div("", main), { label: T("cfg.width", "Largeur"), options: WIDTH_OPTS(), value: s.width });
    wd.on("change", (v) => { v = Number(v); if (v && v !== s.width) editItem("strips", s.id, (x) => setWidth(x, v)); });
    const al = mk("select", div("", main), { label: T("align.label", "Calage"), options: alignOpts(), value: s.align || (alignGroups()[0] || {}).id });
    al.on("change", (v) => { if (v && v !== s.align) editItem("strips", s.id, (x) => { x.align = v; }); });
    if (vcaList().length) {
      div("ac-sec", main, esc("VCA")); vcaChecks(main, { t: "strip", o: s });
    }
    // FORME SEULEMENT (2026-10-18, l'exploitant) : entrée stéréo, suivi vidéo, Mute Safe et mixage automatique sont de
    // l'EXPLOITATION — ils vivent dans la fiche de la tranche (ficheInputMode, ficheAfv, ficheAutomix, ficheMuteSafe)
    [["input", "a"], ["input_b", "b"]].forEach(([key, ab]) => sourceRow(main, s, key, ab));
    fsRow(main, s);                                          // FADER START link
    cardFicheLink(main, "strips", s);
    meterInto(body, "strip", s, "9rem");
    const f = div("ac-card-foot", c);
    const n = DOC.strips.length;
    cfgBtn(f, "◀", () => moveItem("strips", s.id, -1), null, T("cfg.move_left", "Reculer d'un cran")).setDisabled(idx === 0);
    cfgBtn(f, "▶", () => moveItem("strips", s.id, +1), null, T("cfg.move_right", "Avancer d'un cran")).setDisabled(idx === n - 1);
    cfgBtn(f, "⧉", () => dupStrip(s.id), null, T("cfg.duplicate", "Dupliquer"));
    cfgBtn(f, "✕", () => askRemove("strips", [s.id]), "danger", T("cfg.remove", "Supprimer"));
  }

  // ── audio follow video (AFV, 2026-10-16) ──
  // (2026-10-18: what is followed = a VIDEO SOURCE's tally ; the TRANSITION is adjustable)
  // WHAT A NODE FOLLOWS is structure (editStructure, console.build): the TALLY of a VIDEO SOURCE on a chosen level —
  // the video source the Labels page links to the strip's audio input (`parent_shm`, resolved by the orchestrator:
  // /api/afv/catalog) and/or video sources chosen here (`afv.follow` = stable references of the tally model: flow name
  // or "port:<id>", never a vmid). Older `sources` [{mixer, input}] are still followed, shown and removable. `on` and
  // the TRANSITION are live settings (/set, zones). `open` is driven by the orchestrator (app/afv.py), only SHOWN here.
  // Unavailable catalog (public page, older orchestrator) → raw references, read-only.
  const AFV = { mixers: null, loading: false, add: {}, open: {}, cat: null, catLoading: false };
  function afvMixers() {
    if (AFV.mixers || AFV.loading || PUBLIC) return AFV.mixers || [];
    AFV.loading = true;
    fetch("/api/afv/mixers", { cache: "no-store" }).then((r) => (r.ok ? r.json() : { mixers: [] }))
      .then((j) => { AFV.mixers = j.mixers || []; render(); })
      .catch(() => { AFV.mixers = []; }).finally(() => { AFV.loading = false; });
    return [];
  }
  function afvCatalog() {
    if (AFV.cat || AFV.catLoading || PUBLIC) return AFV.cat;
    AFV.catLoading = true;
    fetch("/api/afv/catalog", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null))
      .then((j) => { AFV.cat = j || { videos: [], parents: {}, labels: {} }; render(); })
      .catch(() => { AFV.cat = { videos: [], parents: {}, labels: {} }; }).finally(() => { AFV.catLoading = false; });
    return null;
  }
  const afvHasFader = (o) => (o.chain || []).some((e) => e.kind === "fader");
  const afvVideoLabel = (ref) => ((AFV.cat && AFV.cat.labels) || {})[ref] || ref;
  // video sources the Labels page links to the strip's inputs A / B: [{ref, flow}]
  function afvLinked(o) {
    const c = AFV.cat, out = [];
    if (!c || !o) return out;
    ["input", "input_b"].forEach((k) => {
      const i = o[k], p = i && i.kind === "flow" && i.flow ? (c.parents || {})[i.flow] : null;
      if (p && !out.some((x) => x.ref === p)) out.push({ ref: p, flow: i.flow });
    });
    return out;
  }
  const afvFollowRefs = (o) => ((o && o.afv && o.afv.follow) || []);
  const afvFollowCount = (o) => ((o.afv && o.afv.sources) || []).length + afvFollowRefs(o).length + afvLinked(o).length;
  function afvFollowLabels(o) {
    return afvLinked(o).map((x) => afvVideoLabel(x.ref) + " (" + T("afv.linked_short", "Libellés") + ")")
      .concat(afvFollowRefs(o).map(afvVideoLabel)).concat(((o.afv && o.afv.sources) || []).map(afvSourceLabel));
  }
  function afvSourceLabel(x) {
    const m = (AFV.mixers || []).find((q) => q.ref === x.mixer);
    if (!m) return fmt(T("afv.unknown_mixer", "mélangeur introuvable ({r})"), { r: x.mixer }) + " · " + fmt(T("afv.input_n", "Entrée {n}"), { n: x.input });
    const inp = (m.inputs || [])[x.input - 1];
    return m.label + " · " + fmt(T("afv.input_n", "Entrée {n}"), { n: x.input }) + (inp && inp.label ? " — " + inp.label : "");
  }
  function afvRow(host, coll, o) {
    if (!o.afv || !afvHasFader(o)) return;
    const a = o.afv, base = coll + "." + o.id + ".afv", srcs = a.sources || [], fol = a.follow || [];
    const cat = afvCatalog(), linked = coll === "strips" ? afvLinked(o) : [];
    if (srcs.length) afvMixers();
    const box = div("ac-afv", host);
    const top = div("ac-afv-top", box);
    const tg = bindParam("toggle", top, { label: T("afv.follow", "Suit la vidéo"), size: "small", tone: "ok" }, base + ".on", { k: "on", type: "bool" });
    tg.el.title = T("afv.follow_hint2", "La tranche s'ouvre quand sa source vidéo passe à l'antenne (tally, sur le niveau choisi), et se referme quand elle la quitte. Le fader n'est jamais déplacé.");
    const any = srcs.length + fol.length + linked.length;
    if (a.on && any) {
      const st = div("ac-afv-st", top);
      const paint = () => { const v = getAt(DOC, base + ".open"); st.textContent = v ? T("afv.state_open", "ouverte") : T("afv.state_closed", "fermée");
        st.className = "ac-afv-st " + (v ? "is-open" : "is-closed"); };
      paint(); SYNC.push(paint);
    }
    const key = coll + "." + o.id;
    const canMap = !PUBLIC && !CURDIS && canBuild();
    if (!a.on && !any && !AFV.open[key]) {           // nothing followed, not following: keep the section light
      if (canMap) cfgBtn(top, T("afv.follow_video", "Suivre une source vidéo…"), () => { AFV.open[key] = true; render(); });
      else div("ac-out-sub", box, esc(T("afv.none2", "Aucune source vidéo suivie.")));
      return;
    }
    // FOLLOWED video sources: linked in Labels (read-only here: it is the Labels page's link), chosen, older form
    linked.forEach((x) => {
      const r = div("ac-afv-src", box);
      div("ac-out-sub", r, esc(fmt(T("afv.followed_linked", "Source vidéo suivie : {l} (liée dans Libellés)"), { l: afvVideoLabel(x.ref) })));
    });
    fol.forEach((ref, k) => {
      const r = div("ac-afv-src", box);
      div("ac-out-sub", r, esc(fmt(T("afv.followed", "Source vidéo suivie : {l}"), { l: afvVideoLabel(ref) })));
      if (canMap) cfgBtn(r, "✕", () => editItem(coll, o.id, (y) => { y.afv.follow = (y.afv.follow || []).filter((_, i) => i !== k); }),
        "danger", T("afv.remove_source", "Retirer cette source"));
    });
    srcs.forEach((x, k) => {
      const r = div("ac-afv-src", box);
      div("ac-out-sub", r, esc(fmt(T("afv.followed_legacy", "{l} (mélangeur et entrée, ancienne forme)"), { l: afvSourceLabel(x) })));
      if (canMap) cfgBtn(r, "✕", () => editItem(coll, o.id, (y) => { y.afv.sources = (y.afv.sources || []).filter((_, i) => i !== k); }),
        "danger", T("afv.remove_source", "Retirer cette source"));
    });
    if (!any) div("ac-out-sub", box, esc(T("afv.none_linked", "Aucune source vidéo liée dans Libellés à l'entrée de cette tranche.")));
    if (canMap && cat) {
      const taken = linked.map((x) => x.ref).concat(fol);
      const opts = (cat.videos || []).filter((v) => taken.indexOf(v.ref) < 0);
      if (!opts.length) div("ac-out-sub", box, esc(T("afv.no_video", "Aucune autre source vidéo connue de l'orchestrateur.")));
      else {
        const cur = AFV.add[key] && opts.some((v) => v.ref === AFV.add[key]) ? AFV.add[key] : opts[0].ref;
        AFV.add[key] = cur;
        const r = div("ac-afv-add", box);
        const vsel = mk("select", div("", r), { label: T("afv.follow_video", "Suivre une source vidéo…"), value: cur,
          options: opts.map((v) => ({ value: v.ref, label: v.label })) });
        vsel.on("change", (v) => { AFV.add[key] = v; });
        cfgBtn(r, "+ " + T("afv.add_follow", "Suivre"), () => editItem(coll, o.id, (y) => {
          const l = (y.afv.follow = y.afv.follow || []), v = AFV.add[key];
          if (!v || l.indexOf(v) >= 0) return false;
          l.push(v);
        }), "ok");
      }
    }
    // TALLY LEVEL (structure): console's by default, or this node's
    const tv = afvTallyOf(o);
    const ts = div("ac-afv-add", box);
    const tsel = mkBuild("select", div("", ts), { label: T("afv.tally_level", "Niveau de tally"), value: tv, options: afvTallyOptions(tv, true) });
    tsel.el.classList.add("ac-afv-tally-node");
    tsel.on("change", (v) => { if (!canBuild() || v === tv) return;
      editItem(coll, o.id, (y) => { if (!y.afv || (y.afv.tally || "") === v) return false; if (v) y.afv.tally = v; else delete y.afv.tally; }); });
    div("ac-out-sub ac-afv-tsrc", box, esc(T("afv.tally_level", "Niveau de tally") + " : " + afvTallyLabel(tv, true)));
    // TRANSITION: the console's, or this node's own
    afvTransitionBlock(box, base, true);
  }

  // ═══ AFV TRANSITION (2026-10-18) ══════════════════════════════════════════════════════════════════════════════════
  // Opening (incoming) and closing (outgoing) each have a START relative to the cut (ms; negative = before the cut, only
  // meaningful in mode « au programme et en préparation » where the source opens as soon as it goes to preview — the
  // console counts it 0, and in « au programme » the editor says why) and a DURATION ; plus the closed level and the
  // curve SHAPE. Console defaults (`afv.<field>`, Réglages › Suivi vidéo) ; a node uses them unless `own` (fiche).
  // All live settings (/set) — macros reach them through param_tree. Mirror of console_model.afv_curve / afv_gain.
  const AFV_TR_KEYS = ["in_delay_ms", "in_ms", "out_delay_ms", "out_ms", "shape", "closed_db"];
  const AFV_TR_DEF = { in_delay_ms: 0, in_ms: 300, out_delay_ms: 0, out_ms: 300, shape: "classic", closed_db: -120 };
  const SP_AFV_TR = {
    in_delay_ms: { k: "in_delay_ms", type: "number", min: -1000, max: 3000, step: 10, unit: "ms", def: 0 },
    in_ms: { k: "in_ms", type: "number", min: 0, max: 5000, step: 10, unit: "ms", def: 300 },
    out_delay_ms: { k: "out_delay_ms", type: "number", min: -1000, max: 3000, step: 10, unit: "ms", def: 0 },
    out_ms: { k: "out_ms", type: "number", min: 0, max: 5000, step: 10, unit: "ms", def: 300 },
    closed_db: { k: "closed_db", type: "number", min: -120, max: 0, step: 1, unit: "dB", def: -120 },
  };
  function afvTr(base) {
    const out = {};
    AFV_TR_KEYS.forEach((k) => { const v = getAt(DOC, base + "." + k); out[k] = v === undefined ? AFV_TR_DEF[k] : v; });
    return out;
  }
  function afvCurve(shape, t) {
    if (shape === "linear") return t;
    if (shape === "power") return Math.sin(t * (Math.PI / 2));
    if (shape === "scurve") return 0.5 * (1 - Math.cos(Math.PI * t));
    return t * t;
  }
  const afvMs = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)) + " ms";
  const afvDb = (v) => (v <= -120 ? "−∞" : (v < 0 ? "−" : "") + Math.abs(Math.round(v)) + " dB");
  const afvShapeLabel = (s) => ({ classic: T("afv.shape_classic", "Classique"), linear: T("afv.shape_linear", "Linéaire"),
    power: T("afv.shape_power", "Puissance constante"), scurve: T("afv.shape_scurve", "Courbe en S") })[s] || s;
  function afvTrSummary(tr) {
    return fmt(T("afv.tr_summary", "ouverture {a} / {b}, fermeture {c} / {d}, {s}, fermé {f}"),
      { a: afvMs(tr.in_delay_ms), b: Math.round(tr.in_ms) + " ms", c: afvMs(tr.out_delay_ms), d: Math.round(tr.out_ms) + " ms",
        s: afvShapeLabel(tr.shape), f: afvDb(tr.closed_db) });
  }
  // `own` on: the node starts from the console's values (then edited) ; off: it follows the console again
  function afvSetOwn(base, on) {
    if (on) { const c = afvTr("afv"); AFV_TR_KEYS.forEach((k) => sendSet(base + "." + k, c[k])); }
    sendSet(base + ".own", !!on);
    render();
  }
  function afvTransitionBlock(host, base, isNode) {
    if (isNode) {
      const own = !!getAt(DOC, base + ".own");
      const r = div("ac-afv-top", host);
      const tg = mk("toggle", div("", r), { label: T("afv.own", "Transition propre"), size: "small", value: own });
      tg.el.title = T("afv.own_hint", "Sinon, la tranche suit la transition de la console (Réglages › Suivi vidéo).");
      tg.on("change", (on) => afvSetOwn(base, !!on));
      SYNC.push(() => { if (!writing(base + ".own")) tg.set(!!getAt(DOC, base + ".own")); });
      if (!own) { div("ac-out-sub", r, esc(T("afv.own_off", "Celle de la console") + " : " + afvTrSummary(afvTr("afv")))); return; }
    }
    afvTransitionEditor(host, base);
  }
  // the editor: presets, the two curves around the cut, sliders (44 px), shape — every write is a /set
  const AFV_PRESETS = [
    ["simul", "afv.p_simul", "Simultané", { in_delay_ms: 0, in_ms: 400, out_delay_ms: 0, out_ms: 400 }],
    ["open_first", "afv.p_open_first", "Ouvrir puis fermer", { in_delay_ms: 0, in_ms: 300, out_delay_ms: 200, out_ms: 500 }],
    ["close_first", "afv.p_close_first", "Fermer puis ouvrir", { in_delay_ms: 300, in_ms: 300, out_delay_ms: 0, out_ms: 250 }],
    ["cut", "afv.p_cut", "Coupe sèche", { in_delay_ms: 0, in_ms: 0, out_delay_ms: 0, out_ms: 0 }],
  ];
  const SVGNS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs, parent) {
    const e = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach((k) => e.setAttribute(k, attrs[k]));
    if (parent) parent.appendChild(e);
    return e;
  }
  function afvTransitionEditor(host, base) {
    const ed = div("ac-afvx", host);
    const pre = div("ac-afvx-row", ed);
    pre.setAttribute("role", "group"); pre.setAttribute("aria-label", T("afv.presets", "Préréglages"));
    const pbtn = AFV_PRESETS.map(([id, key, fb, v]) => {
      const b = document.createElement("button"); b.type = "button"; b.className = "ac-plug-cat"; b.textContent = T(key, fb);
      b.disabled = PUBLIC || CURDIS;
      b.addEventListener("click", () => { Object.keys(v).forEach((k) => sendSet(base + "." + k, v[k])); redraw(); });
      pre.appendChild(b);
      return { b, v };
    });
    const gbox = div("ac-afvx-graph", ed);
    const leg = div("ac-afvx-legend", gbox);
    leg.innerHTML = '<span class="ac-afvx-in"><i></i>' + esc(T("afv.leg_in", "Source entrante (s'ouvre)")) + '</span>'
      + '<span class="ac-afvx-out"><i></i>' + esc(T("afv.leg_out", "Source sortante (se ferme)")) + '</span>';
    const gap = document.createElement("span"); gap.className = "ac-afvx-gap"; leg.appendChild(gap);
    const svg = svgEl("svg", { viewBox: "0 0 1000 250", role: "img", "aria-label": T("afv.graph_aria", "Courbes de niveau des deux sources autour de la coupe") }, gbox);
    const note = div("ac-afvx-note", ed);
    const sl = div("ac-afvx-sliders", ed);
    const slide = (k, label, cls) => {
      const inst = bindParam("hfader", div(cls || "", sl), Object.assign(knobOpts(SP_AFV_TR[k]), { label }), base + "." + k, SP_AFV_TR[k]);
      inst.on("input", () => redraw());
      return inst;
    };
    slide("in_delay_ms", T("afv.in_delay", "Entrante : début d'ouverture"), "ac-afvx-in");
    slide("in_ms", T("afv.in_ms", "Entrante : durée d'ouverture"), "ac-afvx-in");
    slide("closed_db", T("afv.closed_db2", "Niveau fermé (−120 = −∞)"));
    slide("out_delay_ms", T("afv.out_delay", "Sortante : début de fermeture"), "ac-afvx-out");
    slide("out_ms", T("afv.out_ms", "Sortante : durée de fermeture"), "ac-afvx-out");
    const shp = div("ac-afvx-row", ed);
    bindParam("buttons", shp, { label: T("afv.shape", "Forme des courbes"), value: "classic",
      options: ["classic", "linear", "power", "scurve"].map((s) => ({ value: s, label: afvShapeLabel(s) })) },
      base + ".shape", { k: "shape", type: "enum" }).on("input", () => redraw());
    function redraw() {
      const tr = afvTr(base), pgm = (getAt(DOC, "afv.mode") || "pgm") === "pgm";
      pbtn.forEach(({ b, v }) => { const on = Object.keys(v).every((k) => Number(tr[k]) === v[k]); b.className = "ac-plug-cat" + (on ? " on" : ""); b.setAttribute("aria-pressed", on ? "true" : "false"); });
      const neg = tr.in_delay_ms < 0 || tr.out_delay_ms < 0;
      const di = pgm ? Math.max(0, tr.in_delay_ms) : tr.in_delay_ms, dout = pgm ? Math.max(0, tr.out_delay_ms) : tr.out_delay_ms;
      note.textContent = neg ? (pgm ? T("afv.neg_pgm", "Un début avant la coupe (temps négatif) n'est possible qu'en mode « au programme et en préparation » : ici, il compte 0.")
        : T("afv.neg_pvw", "Début avant la coupe : la source s'ouvre dès qu'elle passe en préparation.")) : "";
      const end = Math.max(di + tr.in_ms, dout + tr.out_ms, 0);
      const T0 = Math.min(-200, Math.min(di, dout) - 100), T1 = Math.max(1000, end * 1.15 + 100);
      const X0 = 56, X1 = 990, Y0 = 12, Y1 = 212, FLOOR = -60;
      const tx = (t) => X0 + (t - T0) / (T1 - T0) * (X1 - X0);
      const ty = (db) => Y0 + (Math.min(0, Math.max(FLOOR, db)) / FLOOR) * (Y1 - Y0);
      const c = tr.closed_db <= -120 ? 0 : Math.pow(10, tr.closed_db / 20);
      const lin2db = (g) => (g <= 0.001 ? FLOOR : Math.max(FLOOR, 20 * Math.log10(g)));
      const pos = (t, d, ms) => (t <= d ? 0 : ms <= 0 || t >= d + ms ? 1 : (t - d) / ms);
      const gIn = (t) => { const u = pos(t, di, tr.in_ms); return u >= 1 ? 1 : c + (1 - c) * afvCurve(tr.shape, u); };
      const gOut = (t) => { const u = 1 - pos(t, dout, tr.out_ms); return u >= 1 ? 1 : c + (1 - c) * afvCurve(tr.shape, u); };
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      [0, -6, -20, -40, -60].forEach((db) => {
        svgEl("line", { x1: X0, x2: X1, y1: ty(db), y2: ty(db), class: "ac-afvx-grid" }, svg);
        svgEl("text", { x: X0 - 6, y: ty(db) + 4, "text-anchor": "end", class: "ac-afvx-axis" }, svg).textContent = db === -60 ? "−∞" : db === 0 ? "0 dB" : "−" + (-db);
      });
      const span = T1 - T0, st0 = [100, 200, 250, 500, 1000, 2000].find((s) => span / s <= 8) || 5000;
      for (let t = Math.ceil(T0 / st0) * st0; t <= T1; t += st0) {
        svgEl("line", { x1: tx(t), x2: tx(t), y1: Y0, y2: Y1, class: "ac-afvx-grid" }, svg);
        svgEl("text", { x: tx(t), y: Y1 + 16, "text-anchor": "middle", class: "ac-afvx-axis" }, svg).textContent = afvMs(t);
      }
      svgEl("line", { x1: tx(0), x2: tx(0), y1: Y0 - 6, y2: Y1 + 2, class: "ac-afvx-cut" }, svg);
      svgEl("text", { x: tx(0), y: Y1 + 34, "text-anchor": "middle", class: "ac-afvx-axis ac-afvx-cutlab" }, svg).textContent = T("afv.cut", "coupe");
      const path = (g) => { let d = ""; for (let i = 0; i <= 240; i++) { const t = T0 + (T1 - T0) * i / 240; d += (i ? "L" : "M") + tx(t).toFixed(1) + " " + ty(lin2db(g(t))).toFixed(1); } return d; };
      const yc = ty(lin2db(c)), yo = ty(0);
      [["ac-afvx-out", gOut, [[dout, yo, afvMs(dout)], [dout + tr.out_ms, yc, Math.round(tr.out_ms) + " ms"]]],
        ["ac-afvx-in", gIn, [[di, yc, afvMs(di)], [di + tr.in_ms, yo, Math.round(tr.in_ms) + " ms"]]]].forEach(([cls, g, pts]) => {
        const grp = svgEl("g", { class: cls }, svg);
        svgEl("path", { d: path(g), class: "ac-afvx-curve" }, grp);
        pts.forEach(([t, y, txt], k) => {
          svgEl("circle", { cx: tx(t), cy: y, r: 6, class: "ac-afvx-dot" }, grp);
          svgEl("text", { x: tx(t) + (k ? 8 : -8), y: y + (y < (Y0 + Y1) / 2 ? 18 : -10), "text-anchor": k ? "start" : "end", class: "ac-afvx-val" }, grp).textContent = txt;
        });
      });
      // gap / overlap: both below −20 dB (a hole) or both above −6 dB (both heard)
      let hole = 0, over = 0;
      for (let t = T0; t <= T1; t += 5) { const a = lin2db(gIn(t)), b = lin2db(gOut(t)); if (t >= Math.min(di, dout, 0) && a < -20 && b < -20) hole += 5; if (a > -6 && b > -6) over += 5; }
      gap.textContent = hole > 0 ? fmt(T("afv.gap_hole", "trou : {n} ms sous −20 dB"), { n: hole })
        : over > 0 ? fmt(T("afv.gap_over", "chevauchement : {n} ms au-dessus de −6 dB"), { n: over }) : T("afv.gap_tight", "enchaînement serré");
      gap.className = "ac-afvx-gap " + (hole > 0 ? "is-hole" : over > 0 ? "is-over" : "is-tight");
    }
    redraw(); SYNC.push(redraw);
  }
  // ── TALLY LEVEL of AFV (2026-10-18): where « on air » comes from. `afv.tally` (console default) and
  // `<node>.afv.tally` ("" = the console's): "level:<uuid>" = a LEVEL of the orchestrator's tally model (TSL from a
  // broadcast controller, IS-07, our own mixers that emit tally — all writers of the same model): on air when the
  // followed video source is red there ; "mixer" = direct reading of the video mixers' /state (the behaviour before,
  // and the only path of the older `sources`). Structure (console.build), read by the orchestrator only (app/afv.py).
  // Levels: GET /api/tally/levels.
  const AFVT = { levels: null, loading: false, q: "", f: "all" };
  function afvLevels() {
    if (AFVT.levels || AFVT.loading || PUBLIC) return AFVT.levels || [];
    AFVT.loading = true;
    fetch("/api/tally/levels", { cache: "no-store" }).then((r) => (r.ok ? r.json() : []))
      .then((j) => { AFVT.levels = Array.isArray(j) ? j : []; render(); })
      .catch(() => { AFVT.levels = []; }).finally(() => { AFVT.loading = false; });
    return [];
  }
  const afvTallyOf = (o) => (o && o.afv && typeof o.afv.tally === "string" ? o.afv.tally : "");
  const afvConsoleTally = () => (DOC && DOC.afv && DOC.afv.tally) || "mixer";
  function afvLevelLabel(l) {
    return fmt(T("afv.tally_level_n", "Niveau de tally {n} · {l}"), { n: l.num != null ? l.num : "?", l: l.nom || l.uuid })
      + (l.owner_nom ? " (" + l.owner_nom + ")" : "");
  }
  // `resolve`: "" is shown as what it resolves to (the console's choice), marked as inherited
  function afvTallyLabel(v, resolve) {
    if (!v) return resolve ? afvTallyLabel(afvConsoleTally()) + " · " + T("afv.tally_inherited", "celle de la console") : T("afv.tally_inherit", "Celle de la console");
    if (v === "mixer") return T("afv.tally_mixer_direct", "Lecture directe des mélangeurs vidéo");
    const id = v.slice(6), l = afvLevels().find((x) => x.uuid === id);
    return l ? afvLevelLabel(l) : fmt(T("afv.tally_level_unknown", "niveau de tally introuvable ({r})"), { r: id });
  }
  function afvTallyOptions(cur, withInherit) {
    const opts = (withInherit ? [{ value: "", label: T("afv.tally_inherit", "Celle de la console") + " · " + afvTallyLabel(afvConsoleTally()) }] : [])
      .concat(afvLevels().map((l) => ({ value: "level:" + l.uuid, label: afvLevelLabel(l) })))
      .concat([{ value: "mixer", label: T("afv.tally_mixer_direct", "Lecture directe des mélangeurs vidéo") }]);
    if (cur && !opts.some((x) => x.value === cur)) opts.push({ value: cur, label: afvTallyLabel(cur) });   // a deleted level stays visible
    return opts;
  }
  const BUILD_ONLY = () => T("fiche.build_only", "Modifier ce réglage demande le droit de configurer la console.");
  // a control created DISABLED when the user may not change the structure (zones still apply through CURDIS)
  function mkBuild(kind, host, opts) {
    const dis0 = CURDIS;
    CURDIS = dis0 || !canBuild();
    try { const inst = mk(kind, host, opts); if (!canBuild() && inst.el) inst.el.title = BUILD_ONLY(); return inst; } finally { CURDIS = dis0; }
  }

  // ═══ FICHE: OPERATION SETTINGS moved from the card of Strips and buses (2026-10-18) ═══════════════════════════════
  // The view « Tranches et bus » keeps the FORM of the console ; what the operator works with lives in the fiche. Same
  // document paths and the same rules as on the card: structure (editItem, console.build) or live (/set, zones).
  function ficheInputMode(sec, it) {                         // ENTRÉE: stereo input mode, stereo strips only
    const s = it.o;
    if (it.t !== "strip" || s.width !== 2) return;
    const im = mkBuild("select", div("ac-frow", sec), { label: T("im.label", "Entrée stéréo"), value: s.input_mode || "normal", options: [
      { value: "normal", label: T("im.normal", "Normale") }, { value: "swap", label: T("im.swap", "Inverser G / D") },
      { value: "left", label: T("im.left", "Gauche seule") }, { value: "right", label: T("im.right", "Droite seule") },
      { value: "mono", label: T("im.mono", "Somme mono") }, { value: "ms", label: T("im.ms", "M/S → G/D") }] });
    im.on("change", (v) => { if (v && v !== (s.input_mode || "normal")) editItem("strips", s.id, (x) => { x.input_mode = v; }); });
    return im;
  }
  function ficheAutomix(sec, it) {                           // DYN: automatic mixing group and weight
    const s = it.o;
    if (it.t !== "strip" || !amList().length) return;
    const r = div("ac-frow ac-frow--wrap", sec);
    const as = mkBuild("select", div("", r), { label: T("automix.group", "Mixage automatique"), options: amOpts(), value: s.automix || "" });
    as.on("change", (v) => { if ((s.automix || "") !== v) editItem("strips", s.id, (x) => { x.automix = v || null; if (!v) delete x.automix_weight; delete x.automix_mode; }); });
    if (s.automix) bindParam("knob", div("", r), knobOpts(SP_AMW, { label: T("automix.weight", "Poids") }), "strips." + s.id + ".automix_weight", SP_AMW);
    if (s.automix) bindParam("buttons", div("", r), { label: T("automix.role", "Rôle"), options: [
      { value: "auto", label: T("automix.role_auto", "Auto") }, { value: "override", label: T("automix.role_override", "Plein") },
      { value: "mute", label: T("automix.role_mute", "Coupé") }] }, "strips." + s.id + ".automix_mode", { k: "automix_mode", type: "enum" });
    return as;
  }
  function ficheMuteSafe(foot, it) {                         // PIED: next to the mute
    const s = it.o;
    if (it.t !== "strip") return;
    const ms = mkBuild("toggle", div("", foot), { label: T("vca.mute_safe", "Mute Safe").toUpperCase(), tone: "warn", value: !!s.mute_safe });
    ms.el.title = T("vca.mute_safe_hint", "Le mute d'un VCA ne coupe jamais cette tranche") + (canBuild() ? "" : " · " + BUILD_ONLY());
    ms.on("change", (on) => editItem("strips", s.id, (x) => { if (!!x.mute_safe === !!on) return false; x.mute_safe = !!on; }));
    return ms;
  }
  const ficheHasAfv = (it) => !!(it.o.afv && afvHasFader(it.o) && (it.t === "strip" || it.o.kind === "group" || it.o.kind === "aux"));
  function ficheAfv(sec, it) {                               // SUIT LA VIDÉO: its own section
    afvRow(sec, it.t === "strip" ? "strips" : "buses", it.o);
  }
  // the card says where the operation settings went, and opens the fiche there
  function cardFicheLink(host, coll, o) {
    const it = { t: coll === "strips" ? "strip" : "bus", o };
    cfgBtn(host, T("cfg.open_fiche", "Fiche") + " ▸", () => { CUR = o.id; DOCK_OPEN = true; FICHE.jump = it.t === "strip" && o.input ? "in" : "afv"; setView("console"); },
      null, coll === "strips" ? T("cfg.fiche_hint", "Entrée stéréo, suivi vidéo, Mute Safe et mixage automatique se règlent dans la fiche de la tranche.")
        : T("cfg.fiche_hint_bus", "Le suivi vidéo se règle dans la fiche."));
  }

  // ═══ SETTINGS › SUIVI VIDÉO (AFV) (2026-10-18) ═══════════════════════════════════════════════════════════════════
  // Every strip of the console in one table (model: Latences): follows video or not, video sources, tally source,
  // current state, link to the fiche ; search and filter ; above it, the console's rules and its DEFAULT tally source.
  // console.build changes ; the others read (controls disabled).
  function afvTabNodes() {
    const out = [];
    (DOC.strips || []).forEach((s, k) => out.push({ coll: "strips", o: s, name: (k + 1) + " · " + (s.label || s.id) }));
    (DOC.buses || []).filter((b) => (b.kind === "group" || b.kind === "aux") && b.afv)
      .forEach((b) => out.push({ coll: "buses", o: b, name: busKindLabel(b.kind) + " · " + (b.label || b.id) }));
    return out;
  }
  // "off" (not following / nothing mapped / no fader), "disabled" (console's switch off), "open", "closed"
  function afvRowState(n) {
    const a = n.o.afv;
    if (!a || !afvHasFader(n.o) || !getAt(DOC, n.coll + "." + n.o.id + ".afv.on") || !afvFollowCount(n.o)) return "off";
    if (getAt(DOC, "afv.enabled") === false) return "disabled";
    return getAt(DOC, n.coll + "." + n.o.id + ".afv.open") ? "open" : "closed";
  }
  const AFV_FILTERS = ["all", "follow", "open", "closed", "off"];
  function afvRowKeep(n, f, q) {
    const st = afvRowState(n);
    if (q) {
      const txt = (n.name + " " + afvFollowLabels(n.o).join(" ")).toLowerCase();
      if (txt.indexOf(q) < 0) return false;
    }
    if (f === "follow") return st !== "off";
    if (f === "open" || f === "closed" || f === "off") return st === f;
    return true;
  }
  function renderAfvTab(host) {
    if (!DOC) return;
    const dis0 = CURDIS, can = canBuild();
    afvCatalog(); afvLevels();
    if ((DOC.strips || []).concat(DOC.buses || []).some((o) => o.afv && (o.afv.sources || []).length)) afvMixers();
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("afv.title", "Audio suit la vidéo")));
    div("ac-zones-note", sec, esc(T("afv.tab_note2", "Une tranche qui suit la vidéo s'ouvre quand sa source vidéo passe à l'antenne (tally, sur le niveau choisi) et se referme quand elle la quitte ; le fader ne bouge jamais. La source vidéo est celle que la page Libellés lie à l'entrée de la tranche, ou celle choisie dans sa fiche.")));
    if (!can) div("ac-scn-note", sec, esc(T("afv.read_only", "Lecture seule : modifier demande le droit de configurer la console.")));
    CURDIS = dis0 || !can;
    try {
      const rules = div("ac-afv-rules", sec);
      if (DOC.afv) {
        const en = bindParam("toggle", div("", rules), { label: T("afv.enabled", "Suivi vidéo en service"), size: "small", tone: "ok" }, "afv.enabled", { k: "enabled", type: "bool" });
        en.el.title = T("afv.enabled_hint", "Hors service, toutes les tranches qui suivent la vidéo se rouvrent (en fondu) : la console redevient manuelle.");
        bindParam("buttons", div("", rules), { label: T("afv.mode", "Ouvrir"), value: "pgm", options: [
          { value: "pgm", label: T("afv.mode_pgm", "au programme") }, { value: "pgm_pvw", label: T("afv.mode_pgm_pvw", "au programme et en préparation") }] },
          "afv.mode", { k: "mode", type: "enum" });
      }
      // DEFAULT TALLY LEVEL of the console
      const ts = div("ac-afv-tsel", sec);
      const cur = (DOC.afv && DOC.afv.tally) || "mixer";
      const dsel = mk("select", div("", ts), { label: T("afv.tally_level_default", "Niveau de tally (par défaut)"), value: cur, options: afvTallyOptions(cur, false) });
      dsel.el.classList.add("ac-afv-tally-default");
      dsel.on("change", (v) => { if (!can || !v || v === cur) return;
        editStructure((nd) => { nd.afv = nd.afv || {}; if ((nd.afv.tally || "mixer") === v) return false; if (v === "mixer") delete nd.afv.tally; else nd.afv.tally = v; },
          T("afv.tally_level_default", "Niveau de tally (par défaut)") + " → " + afvTallyLabel(v)); });
      div("ac-zones-note", ts, esc(T("afv.tally_note2", "Niveau de tally : l'information « à l'antenne » de l'orchestrateur (contrôleur broadcast en TSL, IS-07, nos mélangeurs qui émettent) ; la tranche s'ouvre quand sa source vidéo y est rouge. Lecture directe des mélangeurs vidéo : leur programme (le comportement d'avant). Chaque tranche peut en choisir un autre dans le tableau ou dans sa fiche.")));
      if (AFVT.levels && !AFVT.levels.length) div("ac-zones-note", ts, esc(T("afv.no_levels", "Aucun niveau de tally défini dans l'orchestrateur (Réglages › Tally).")));

      // THE TRANSITION (console default ; a strip may have its own, in its fiche)
      const xsec = div("ac-mon-sec", host);
      div("ac-zones-title", xsec, esc(T("afv.tr_title", "Transition entre deux sources")));
      div("ac-zones-note", xsec, esc(T("afv.tr_note", "Par défaut de la console ; chaque tranche peut avoir la sienne dans sa fiche. Les temps sont comptés depuis la coupe : la transition est toujours celle qui est réglée.")));
      if (DOC.afv) afvTransitionEditor(xsec, "afv");

      // THE TABLE
      const tsec = div("ac-mon-sec", host);
      div("ac-zones-title", tsec, esc(T("afv.tab_table", "Tranches")));
      const tools = div("ac-stab-tools", tsec);
      const q = document.createElement("input");
      q.type = "search"; q.className = "ac-zinput ac-stab-q"; q.placeholder = T("afv.search", "Rechercher une tranche ou une source"); q.setAttribute("aria-label", q.placeholder);
      q.value = AFVT.q || ""; tools.appendChild(q);
      const fl = div("ac-stab-filters", tools); fl.setAttribute("role", "radiogroup"); fl.setAttribute("aria-label", T("lat.filter", "Filtrer"));
      const FL = { all: T("afv.f_all", "Toutes"), follow: T("afv.f_follow", "Suivent la vidéo"), open: T("afv.f_open", "Ouvertes"), closed: T("afv.f_closed", "Fermées"), off: T("afv.f_off", "Sans suivi") };
      const fbtn = {};
      AFV_FILTERS.forEach((k) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-plug-cat"; b.setAttribute("role", "radio"); b.dataset.f = k;
        b.textContent = FL[k]; b.addEventListener("click", () => { AFVT.f = k; paint(); }); fl.appendChild(b); fbtn[k] = b; });
      const count = div("ac-zones-note", tsec);
      const w = div("ac-stab-wrap", tsec), tb = document.createElement("table"); tb.className = "ac-stab ac-afv-tab"; w.appendChild(tb);
      const hr = tb.createTHead().insertRow();
      [T("afv.col_node", "Tranche / bus"), T("afv.col_follow", "Suit la vidéo"), T("afv.col_sources2", "Source vidéo suivie"), T("afv.col_tally2", "Niveau de tally"),
        T("afv.col_state", "État"), ""].forEach((h) => { const th = document.createElement("th"); th.scope = "col"; th.textContent = h; hr.appendChild(th); });
      const body = tb.createTBody();
      const rows = afvTabNodes().map((n) => {
        const r = body.insertRow(), base = n.coll + "." + n.o.id + ".afv", a = n.o.afv, fader = !!a && afvHasFader(n.o);
        r.dataset.id = n.o.id;
        r.insertCell().textContent = n.name;
        const cf = r.insertCell();
        if (fader) bindParam("toggle", div("", cf), { label: T("afv.follow", "Suit la vidéo"), size: "small", tone: "ok" }, base + ".on", { k: "on", type: "bool" });
        else cf.textContent = T("afv.no_fader", "sans fader");
        const fl = a ? afvFollowLabels(n.o) : [];
        const cs = r.insertCell(); cs.className = "ac-afv-srcs"; cs.textContent = fl.length ? fl.join(" ; ") : "—";
        const ct = r.insertCell();
        if (fader) {
          const tv = afvTallyOf(n.o);
          const sel = mk("select", div("", ct), { label: n.name + " · " + T("afv.col_tally2", "Niveau de tally"), value: tv, options: afvTallyOptions(tv, true) });
          sel.el.classList.add("ac-afv-tally-node");
          sel.on("change", (v) => { if (!can || v === tv) return;
            editItem(n.coll, n.o.id, (y) => { if (!y.afv || (y.afv.tally || "") === v) return false; if (v) y.afv.tally = v; else delete y.afv.tally; }); });
        } else ct.textContent = "—";
        const cst = r.insertCell(); const pill = div("ac-afv-st", cst);
        const pst = () => { const st = afvRowState(n);
          pill.textContent = st === "open" ? T("afv.state_open", "ouverte") : st === "closed" ? T("afv.state_closed", "fermée") : st === "disabled" ? T("afv.state_disabled", "hors service") : "—";
          pill.className = "ac-afv-st" + (st === "open" ? " is-open" : st === "closed" ? " is-closed" : ""); };
        pst(); SYNC.push(pst);
        const cg = r.insertCell(); cg.className = "ac-stab-act";
        const d1 = CURDIS; CURDIS = PUBLIC;                  // opening the fiche is reading: never disabled by the rights
        cfgBtn(cg, T("afv.open_fiche", "Fiche") + " ▸", () => { CUR = n.o.id; DOCK_OPEN = true; FICHE.jump = "afv"; setView("console"); }, null,
          fmt(T("afv.open_fiche_aria", "Ouvrir la fiche de {n}"), { n: n.name }));
        CURDIS = d1;
        return { n, r };
      });
      function paint() {
        const f = AFV_FILTERS.indexOf(AFVT.f) >= 0 ? AFVT.f : "all", txt = (AFVT.q || "").trim().toLowerCase();
        Object.keys(fbtn).forEach((k) => { const on = f === k; fbtn[k].className = "ac-plug-cat" + (on ? " on" : ""); fbtn[k].setAttribute("aria-checked", on ? "true" : "false"); });
        let shown = 0;
        rows.forEach((x) => { const keep = afvRowKeep(x.n, f, txt); x.r.hidden = !keep; if (keep) shown++; });
        count.textContent = fmt(T("afv.count", "{n} tranche(s) sur {t}"), { n: shown, t: rows.length });
      }
      q.addEventListener("input", () => { AFVT.q = q.value; paint(); });
      SYNC.push(paint);                                      // open / closed move: the filter follows
      paint();
    } finally { CURDIS = dis0; }
  }

  // Console view: a chip on a strip that follows video — the fader does not move when AFV closes it, so the
  // operator must SEE why the strip is silent. Live (paint at each /doc), never a structure change.
  function afvChip(host, coll, o) {
    if (!o.afv) return;
    if (o.afv.on && coll === "strips") afvCatalog();          // the Labels link (audio input → its video source)
    if (!afvFollowCount(o)) return;
    const base = coll + "." + o.id + ".afv";
    const ch = div("ac-vca-chip ac-afv-chip", host);
    const paint = () => {
      const on = !!getAt(DOC, base + ".on"), open = !!getAt(DOC, base + ".open"), en = getAt(DOC, "afv.enabled") !== false;
      const closed = en && on && !open;
      propIf(ch, "hidden", !on);
      textIf(ch, T("afv.chip", "AFV") + (closed ? " · " + T("afv.state_closed", "fermée") : ""));
      ch.classList.toggle("muted", closed);
      propIf(ch, "title", T("afv.title", "Audio suit la vidéo") + " · " + (closed ? T("afv.state_closed", "fermée") : T("afv.state_open", "ouverte")));
    };
    paint(); SYNC.push(paint);
  }
  // FADER FANTÔME (2026-10-29) : l'AFV multiplie la cible du fader sans écrire `gain_db` ; le capot fantôme du catalogue
  // montre le niveau qu'il applique (consigne + gain AFV publié dans /state afv.nodes), suivi à chaque /state pendant le
  // fondu. AFV seul (décision de l'utilisateur) : ni les VCA ni l'automix n'y entrent. Caché AFV ouverte.
  function afvGhost(fi, id) {
    if (!fi || !fi.setGhost) return;
    GRAPHS.push((s) => {
      const n = (((s && s.afv) || {}).nodes || {})[id], g = fi.get();
      const a = n && typeof n.gain_db === "number" ? n.gain_db : 0;
      fi.setGhost(a > -0.05 ? null : (a <= -119.9 || g === -Infinity ? -Infinity : Math.min(10, g + a)));
    });
  }
  // (console-level rules — enabled, mode, default tally level and transition — live in Réglages › Suivi vidéo (AFV),
  // renderAfvTab, 2026-10-18 ; « fondu calé sur la transition vidéo » retired the same day)

  // ── buses page ──
  function renderBusPage(box, head) {
    const buses = DOC.buses;
    const kinds = BUS_ORDER.filter((k) => buses.some((b) => b.kind === k));
    if (!CFG.kind || BUS_ORDER.indexOf(CFG.kind) < 0) CFG.kind = kinds[0] || "aux";
    const nTodo = buses.filter((b) => busKey(b) === "wait").length;
    const sum = div("ac-cfg-sum", head);
    sum.textContent = fmt(T("cfg.bus_sum", "{n} flux publiés"), { n: (DOC.outputs || []).length + buses.filter((b) => b.expose).length });
    if (nTodo) div("ac-cfg-warn", sum, " · " + esc(fmt(T("cfg.bus_todo", "{n} à compléter"), { n: nTodo })));
    const ov = div("ac-ov", box);
    const blocks = div("ac-ov-blocks", ov);
    kinds.forEach((k) => {
      const list = buses.filter((b) => b.kind === k);
      const bl = div("ac-ov-block" + (k === CFG.kind ? " sel" : ""), blocks);
      const lab = document.createElement("button");
      lab.type = "button"; lab.className = "ac-ov-lab";
      lab.textContent = busKindLabel(k).toUpperCase() + " · " + list.length;
      lab.setAttribute("aria-pressed", k === CFG.kind ? "true" : "false");
      lab.addEventListener("click", () => { CFG.kind = k; render(); });
      bl.appendChild(lab);
      const row = div("ac-ov-row", bl);
      list.forEach((b) => {
        const m = div("ac-mini ac-mini--bus" + (b.width === 2 ? " ac-mini--st" : ""), row);
        m.title = (b.label || b.id) + " · " + busKindLabel(b.kind);
        meterInto(m, "bus", b);
        const nm = div("ac-mini-name" + (!b.short && CFG.show === "short" ? " ac-derived" : ""), m);
        nm.textContent = CFG.show === "long" ? (b.label || b.id) : shortOf(b);
        stateBar(m, () => busKey(b));
        m.addEventListener("click", () => { CFG.kind = k; render(); });
      });
    });
    const add = div("ac-ov-addbus", blocks);
    const has = (k) => buses.some((b) => b.kind === k);
    const ks = mk("select", div("", add), { label: T("cfg.kind", "Type"), value: CFG.newKind || "aux",
      options: BUS_ORDER.filter((k) => k !== "listen" || !has("listen")).map((k) => ({ value: k, label: busKindLabel(k) })) });
    ks.on("change", (v) => { CFG.newKind = v; });
    cfgBtn(add, "+ " + T("cfg.bus_one", "Bus"), () => { CFG.kind = CFG.newKind || "aux"; addBus(CFG.kind, 2); }, "ok");
    div("ac-ov-legend", ov, esc(T("cfg.bus_legend", "Rangés par type · trait vert : sort sur un flux ; orange : à compléter (groupe sans master, matrice sans source).")));

    const list = buses.filter((b) => b.kind === CFG.kind);
    const nav = div("ac-cfg-nav", box);
    div("ac-cfg-navlab", nav, esc(busKindLabel(CFG.kind).toUpperCase() + " · " + list.length));
    const cards = div("ac-cards ac-cards--bus", box);
    list.forEach((b, i) => busCard(cards, b, i, list.length));
    if (CFG.kind !== "listen" || !list.length) {
      const plus = document.createElement("button");
      plus.type = "button"; plus.className = "ac-card ac-card--add"; plus.disabled = PUBLIC;
      plus.textContent = "+ " + busKindLabel(CFG.kind);
      plus.addEventListener("click", () => addBus(CFG.kind, list.length ? list[list.length - 1].width : 2));
      cards.appendChild(plus);
    }
    const note = { group: T("cfg.note_group", "L'affectation d'un groupe aux masters relève de l'exploitation."),
      matrix: T("cfg.note_matrix", "Les sources d'une matrice relèvent de l'exploitation."),
      mixminus: T("cfg.note_nm", "Les retours N-1 se créent sur les tranches des duplex (exploitation)."),
      listen: T("cfg.listen_note", "Repli, niveau et mode PFL / AFL : section Monitoring.") }[CFG.kind];
    if (note) div("ac-cfg-hint", box, esc(note));
    renderVcaCards(box);
    renderAutomixCards(box);
  }

  // Flows page: what the console RECEIVES (input ports, wired on the Cables page at flow level) and
  // PUBLISHES (output flows of 8, plus the exposed buses). Channels are chosen per input / in the patch.
  // ── patch page (0.4.18) ── the PATCH, never the routing (strip → bus sends stay on the console):
  // INPUTS (mock-up Q4) — sources in rows (internal generators, then one row per input flow of 8
  // channels, folded = the patched channel shown, unfolded = one row per channel), destinations in
  // columns on two tiers (strip → A / B / its inserts' returns ; talkback) ; OUTPUTS (Q2) — the
  // console's signals in rows, the output flows × 8 channels in columns, exposed buses shown locked.
  // One touch = one structure edit (validate → apply), as everywhere in the Configuration view.
  const PATCH = { side: "in", q: "", show: { a: true, b: true, ins: true, tb: true }, unp: false, open: new Set(), oopen: new Set(), sort: "doc",
    flows: null, flowsAt: 0,
    oshow: { bus: true, mon: true, nminus: true, direct: true, ins: true }, ounp: false };
  const GENS = () => [{ id: "tone", label: T("gen.tone", "1 kHz") }, { id: "pink", label: T("gen.pink", "Bruit rose") }];
  function destOf(nd, gid, key) {
    if (gid === "talkback") return nd.talkback && nd.talkback.input;
    if (key.startsWith("key:")) { const e = keyDest(nd, gid, key); return e ? e.key : null; }
    if (key.startsWith("ext:")) {
      const l = (nd.buses || []).find((b) => b.id === gid), x = l && (l.externals || []).find((z) => z.id === key.slice(4));
      return x ? x.input : null;
    }
    const s = (nd.strips || []).find((x) => x.id === gid);
    if (!s) return null;
    if (key.startsWith("ins:")) { const e = (s.chain || []).find((x) => x.id === key.slice(4)); return e ? e.return : null; }
    return s[key];
  }
  // key / sidechain patched on a port (0.4.43): destination « key:<module id> » of a strip or a bus
  function keyDest(nd, gid, key) {
    const n = (nd.strips || []).concat(nd.buses || []).find((x) => x.id === gid);
    const e = n && (n.chain || []).find((x) => x.id === key.slice(4));
    return e || null;
  }
  function setDest(nd, gid, key, v) {
    if (gid === "talkback") { nd.talkback.input = v; return; }
    if (key.startsWith("key:")) { const e = keyDest(nd, gid, key); if (e) e.key = Object.assign({ kind: "flow" }, v, { kind: "flow" }); return; }
    if (key.startsWith("ext:")) { const l = nd.buses.find((b) => b.id === gid); l.externals.find((z) => z.id === key.slice(4)).input = v; return; }
    const s = nd.strips.find((x) => x.id === gid);
    if (key.startsWith("ins:")) { const e = s.chain.find((x) => x.id === key.slice(4)); e.return = v; } else s[key] = v;
  }
  const isPatched = (d) => !!d && (d.kind === "generator" || d.kind === "bus" || !!d.src);   // bus : tranche de retour
  const keyedOf = (o) => (o.chain || []).filter((e) => e.kind === "module" && e.key && e.key.kind === "flow");
  const chText = (chs) => chs.length > 1 ? (chs[0] + 1) + "-" + (chs[chs.length - 1] + 1) : String(chs[0] + 1);
  function inCols() {
    const q = PATCH.q.trim().toLowerCase(), ports = DOC.inputs || [], cols = [];
    const pname = (d) => { if (d && d.kind === "bus") return busInputText(DOC, d);
      const p = d && ports.find((x) => x.id === d.src); return p ? (p.label || "") + " " + (p.flow || "") : ""; };
    const hit = (...t) => !q || t.some((x) => String(x || "").toLowerCase().includes(q));
    (DOC.strips || []).forEach((s, i) => {
      const name = (i + 1) + " · " + (s.label || s.id), subs = [];
      if (PATCH.show.a) subs.push({ key: "input", label: "A", w: s.width || 1, gen: true });
      if (PATCH.show.b) subs.push({ key: "input_b", label: "B", w: s.width || 1, gen: true });
      if (PATCH.show.ins) insList(s).forEach((e, k) => subs.push({ key: "ins:" + e.id, label: T("patch.ins", "Ins") + " " + (k + 1), title: insName(s, e), w: widthBefore(s, e.id) }));
      if (PATCH.show.ins) keyedOf(s).forEach((e) => subs.push({ key: "key:" + e.id, label: "Key", title: MOD_LABEL(e.type) + " · key", w: (e.key.channels || [0]).length }));
      const keep = subs.filter((c) => (!PATCH.unp || !isPatched(destOf(DOC, s.id, c.key)))
        && hit(name, pname(destOf(DOC, s.id, c.key)), c.title));
      if (keep.length) cols.push({ gid: s.id, kind: T("patch.strip", "TRANCHE"), label: name, active: s.input_active || "a", subs: keep });
    });
    if (PATCH.show.ins) (DOC.buses || []).forEach((b) => {         // bus whose compressor / gate is keyed on a port
      const keep = keyedOf(b).map((e) => ({ key: "key:" + e.id, label: "Key", title: MOD_LABEL(e.type) + " · key", w: (e.key.channels || [0]).length }))
        .filter((c) => (!PATCH.unp || !isPatched(destOf(DOC, b.id, c.key))) && hit(b.label, c.title, pname(destOf(DOC, b.id, c.key))));
      if (keep.length) cols.push({ gid: b.id, kind: busKindLabel(b.kind).toUpperCase(), label: b.label || b.id, subs: keep });
    });
    if (PATCH.show.tb) listens().forEach((l) => {
      const keep = (l.externals || []).map((x) => ({ key: "ext:" + x.id, label: x.label || x.id, title: x.label, w: l.width || 1 }))
        .filter((c) => (!PATCH.unp || !isPatched(destOf(DOC, l.id, c.key))) && hit(l.label, c.label, pname(destOf(DOC, l.id, c.key))));
      if (keep.length) cols.push({ gid: l.id, kind: T("patch.mon", "MONITORING"), label: l.label || l.id, mon: true, subs: keep });
    });
    const tb = DOC.talkback;
    if (PATCH.show.tb && tb && tb.input && (tb.input.kind || "flow") === "flow" && (!PATCH.unp || !isPatched(tb.input))
        && hit(T("talkback", "Ordre"), pname(tb.input)))
      cols.push({ gid: "talkback", kind: T("patch.mon", "MONITORING"), label: T("talkback", "Ordre"), mon: true,
        subs: [{ key: "input", label: T("patch.mic", "Micro"), w: (tb.input.channels || [0]).length }] });
    return cols;
  }
  function patchIn(gid, key, port, c, w) {
    editStructure((nd) => {
      const d = destOf(nd, gid, key) || {};
      const chs = Array.from({ length: w }, (_, k) => c + k);
      let v;
      if (d.kind !== "generator" && d.src === port.id && (d.channels || [])[0] === c)       // same patch: unpatch
        v = { kind: "flow", src: "", flow: "", channels: d.channels };
      else {
        if (c + w > 8) { toastErr(fmt(T("patch.no_room", "Stéréo : il faut les canaux {a} et {b}"), { a: c + 1, b: c + 2 })); return false; }
        v = { kind: "flow", src: port.id, flow: port.flow || "", channels: chs };
      }
      if ("gain_db" in d) v.gain_db = d.gain_db;
      setDest(nd, gid, key, v);
    });
  }
  // UN côté d'une destination stéréo (L : lr = 0, R : lr = 1) sur un canal du flux. Un toucher sur la case qui le porte
  // déjà dépatche la destination (une entrée stéréo a toujours ses deux canaux). Depuis un autre flux, l'autre côté prend
  // le canal voisin, qu'on déplace ensuite à volonté.
  function patchInOne(gid, key, port, ch, lr) {
    editStructure((nd) => {
      const d = destOf(nd, gid, key) || {}, same = d.kind !== "generator" && d.src === port.id && (d.channels || []).length === 2;
      let v;
      if (same && d.channels[lr] === ch) v = { kind: "flow", src: "", flow: "", channels: d.channels };
      else {
        const chs = same ? d.channels.slice() : (lr === 0 ? [ch, Math.min(ch + 1, 7)] : [Math.max(ch - 1, 0), ch]);
        chs[lr] = ch;
        v = { kind: "flow", src: port.id, flow: port.flow || "", channels: chs };
      }
      if ("gain_db" in d) v.gain_db = d.gain_db;
      setDest(nd, gid, key, v);
    });
  }
  function patchGen(gid, key, gen, w) {
    editStructure((nd) => {
      const d = destOf(nd, gid, key) || {};
      const v = d.kind === "generator" && d.gen === gen
        ? { kind: "flow", src: "", flow: "", channels: Array.from({ length: w }, (_, k) => k) }
        : { kind: "generator", gen, level_dbfs: d.kind === "generator" ? d.level_dbfs : -20 };
      if ("gain_db" in d) v.gain_db = d.gain_db;
      setDest(nd, gid, key, v);
    });
  }
  function patchToolbar(box, chips, onq, placeholder) {
    const bar = div("ac-patch-bar", box);
    const side = mk("buttons", div("", bar), { value: PATCH.side, options: [
      { value: "in", label: T("patch.inputs", "Entrées") }, { value: "out", label: T("patch.outputs", "Sorties") }] });
    side.on("change", (v) => { if (v && v !== PATCH.side) { PATCH.side = v; render(); } });
    const q = document.createElement("input");
    q.type = "search"; q.className = "ac-zinput ac-patch-q"; q.value = PATCH.q; q.placeholder = placeholder;
    q.setAttribute("aria-label", T("patch.search", "Rechercher"));
    let t = null;
    q.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => { PATCH.q = q.value; PATCH.typing = true; onq(); }, 250); });
    div("", bar).appendChild(q);
    if (PATCH.typing) { PATCH.typing = false; q.focus(); q.setSelectionRange(q.value.length, q.value.length); }   // redrawn while typing
    chips.forEach((c) => {
      const b = mk("toggle", div("", bar), { label: c.label, size: "small", value: c.on() });
      b.on("change", (v) => { c.set(!!v); render(); });
    });
    return bar;
  }
  function cellBtn(host, txt, cls, title, fn) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-pc" + (cls ? " " + cls : ""); b.textContent = txt;
    if (title) { b.title = title; b.setAttribute("aria-label", title); }
    b.disabled = PUBLIC;
    b.addEventListener("click", fn);
    host.appendChild(b);
    return b;
  }
  // Flow order in the input grid: the console's own order, by name, the most used first, or by NODE
  // (producer container and its node, from the orchestrator — fetched when that sort is chosen).
  function portUse(pt) {
    let n = 0;
    (DOC.strips || []).forEach((s) => { ["input", "input_b"].forEach((k) => { if (s[k] && s[k].src === pt.id) n++; });
      insList(s).forEach((e) => { if (e.return && e.return.src === pt.id) n++; }); });
    listens().forEach((l) => (l.externals || []).forEach((x) => { if (x.input && x.input.src === pt.id) n++; }));
    if (DOC.talkback && DOC.talkback.input && DOC.talkback.input.src === pt.id) n++;
    return n;
  }
  function sortedPorts() {
    const ports = (DOC.inputs || []).slice(), nm = (p) => (p.label || p.flow || p.id).toLowerCase();
    if (PATCH.sort === "name") ports.sort((a, b) => nm(a).localeCompare(nm(b)));
    else if (PATCH.sort === "use") ports.sort((a, b) => portUse(b) - portUse(a) || nm(a).localeCompare(nm(b)));
    else if (PATCH.sort === "node") {
      if (!PATCH.flows || Date.now() - PATCH.flowsAt > 30000) fetchFlowInfo();
      const fi = (p) => (PATCH.flows || {})[p.flow] || {};
      ports.sort((a, b) => (fi(a).node || "\uffff").localeCompare(fi(b).node || "\uffff") || (fi(a).producer || "").localeCompare(fi(b).producer || "") || nm(a).localeCompare(nm(b)));
    }
    return ports;
  }
  async function fetchFlowInfo() {
    const u = orch("/flows");
    PATCH.flowsAt = Date.now();
    if (!u) { PATCH.flows = {}; return; }
    try { const r = await fetch(u, { cache: "no-store" }); if (r.ok) { PATCH.flows = await r.json(); render(); } } catch (e) { /* unsorted */ }
  }
  // Diagonal wiring: hold a channel cell and slide right / down — destination k of the run takes the next
  // channels of the SAME flow (1→1, 2→2… ; stereo destinations take two). One structure edit for the run.
  const DIAG = { on: null };
  function diagPlan(start, endCol, flat) {
    const out = [];
    let ch = start.ch;
    for (let j = start.col; j <= endCol; j++) {
      const c = flat[j];
      const cw = c && c.lr != null ? 1 : (c ? c.w : 1);          // une colonne L ou R prend UN canal
      if (!c || ch + cw > 8) break;
      out.push({ c, ch }); ch += cw;
    }
    return out;
  }
  function wireDiagonal(grid, flat) {
    const cells = () => grid.querySelectorAll("button[data-diag]");
    const mark = (plan) => cells().forEach((b) => b.classList.toggle("diag", plan.some((x) => x.c.idx === Number(b.dataset.col) && x.ch === Number(b.dataset.ch) && b.dataset.pt === DIAG.on.pt)));
    grid.addEventListener("touchmove", (ev) => { if (DIAG.on && DIAG.on.live) ev.preventDefault(); }, { passive: false });
    grid.addEventListener("pointerdown", (ev) => {
      const b = ev.target.closest && ev.target.closest("button[data-diag]");
      if (!b || PUBLIC || ev.button !== 0) return;
      const touch = ev.pointerType !== "mouse", x0 = ev.clientX, y0 = ev.clientY;
      DIAG.on = { pt: b.dataset.pt, ch: Number(b.dataset.ch), col: Number(b.dataset.col), live: false, plan: [] };
      let timer = touch ? setTimeout(() => { if (DIAG.on) { DIAG.on.live = true; b.classList.add("diag"); } }, 350) : null;
      const move = (e) => {
        if (!DIAG.on) return;
        if (!DIAG.on.live) {
          const d = Math.hypot(e.clientX - x0, e.clientY - y0);
          if (!touch && d > 6) DIAG.on.live = true;
          else if (touch && d > 10) { clearTimeout(timer); DIAG.on = null; cleanup(); return; }    // a scroll
          else return;
        }
        e.preventDefault();
        const hit = document.elementFromPoint(e.clientX, e.clientY), t = hit && hit.closest && hit.closest("button[data-diag]");
        if (!t || t.dataset.pt !== DIAG.on.pt) return;
        DIAG.on.plan = diagPlan(DIAG.on, Math.max(DIAG.on.col, Number(t.dataset.col)), flat);
        mark(DIAG.on.plan);
      };
      const up = () => {
        clearTimeout(timer);
        const d = DIAG.on; DIAG.on = null; cleanup();
        cells().forEach((x) => x.classList.remove("diag"));
        if (!d || !d.live || d.plan.length < 2) return;
        const swallow = (e2) => { e2.stopPropagation(); e2.preventDefault(); };
        grid.addEventListener("click", swallow, { capture: true, once: true });
        setTimeout(() => grid.removeEventListener("click", swallow, { capture: true }), 400);
        const pt = (DOC.inputs || []).find((p) => p.id === d.pt);
        editStructure((nd) => {
          const acc = {};                                         // L / R d'une même destination : un seul setDest
          d.plan.forEach(({ c, ch }) => {
            const old = destOf(nd, c.g.gid, c.key) || {}, k = c.g.gid + "|" + c.key;
            let chs;
            if (c.lr == null) chs = Array.from({ length: c.w }, (_, i) => ch + i);
            else {
              chs = acc[k] ? acc[k].channels : (old.kind !== "generator" && old.src === pt.id && (old.channels || []).length === 2
                ? old.channels.slice() : [Math.max(ch - c.lr, 0), Math.min(ch - c.lr + 1, 7)]);
              chs[c.lr] = ch;
            }
            const v = { kind: "flow", src: pt.id, flow: pt.flow || "", channels: chs };
            if ("gain_db" in old) v.gain_db = old.gain_db;
            acc[k] = v;
            setDest(nd, c.g.gid, c.key, v);
          });
        });
      };
      const cleanup = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); };
      window.addEventListener("pointermove", move, { passive: false });
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    });
  }

  // PREMIÈRE COLONNE redimensionnable (2026-10-18) : une poignée au bord droit du coin, glissée à la souris ou au doigt ;
  // double-clic / double-toucher = largeur par défaut. Mémorisée par navigateur, une largeur par côté (entrées, sorties).
  const PCW_KEY = "ac.patch.colw.";
  function patchColResize(grid, corner, side) {
    const get = () => { try { return parseFloat(localStorage.getItem(PCW_KEY + side)) || 0; } catch (e) { return 0; } };
    const put = (px) => { try { if (px) localStorage.setItem(PCW_KEY + side, String(Math.round(px))); else localStorage.removeItem(PCW_KEY + side); } catch (e) { /* private window */ } };
    const apply = (px) => { if (px) grid.style.setProperty("--ac-pl", px + "px"); else grid.style.removeProperty("--ac-pl"); };
    apply(get());
    const h = document.createElement("button");
    h.type = "button"; h.className = "ac-pcw"; h.setAttribute("aria-label", T("patch.colw", "Largeur de la colonne (glisser ; double-toucher : par défaut)"));
    h.title = h.getAttribute("aria-label");
    corner.appendChild(h);
    let last = 0;
    h.addEventListener("pointerdown", (e) => {
      if (e.button > 0) return;
      e.preventDefault(); e.stopPropagation();
      const now = Date.now();
      if (now - last < 350) { apply(0); put(0); last = 0; return; }        // double toucher : par défaut
      last = now;
      const x0 = e.clientX, w0 = corner.getBoundingClientRect().width;
      try { h.setPointerCapture(e.pointerId); } catch (_) { /* ignoré */ }
      const move = (ev) => { const w = Math.max(96, Math.min(window.innerWidth * 0.8, w0 + ev.clientX - x0)); apply(w); put(w); };
      const up = () => { h.removeEventListener("pointermove", move); h.removeEventListener("pointerup", up); h.removeEventListener("pointercancel", up); };
      h.addEventListener("pointermove", move); h.addEventListener("pointerup", up); h.addEventListener("pointercancel", up);
    });
    h.addEventListener("keydown", (e) => {                                    // clavier : flèches
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const w = Math.max(96, corner.getBoundingClientRect().width + (e.key === "ArrowRight" ? 16 : -16)); apply(w); put(w);
    });
  }
  function renderPatchPage(box) {
    if (PATCH.side === "out") return renderPatchOut(box);
    patchToolbar(box, [
      { label: T("patch.f_a", "Entrées A"), on: () => PATCH.show.a, set: (v) => { PATCH.show.a = v; } },
      { label: T("patch.f_b", "Entrées B"), on: () => PATCH.show.b, set: (v) => { PATCH.show.b = v; } },
      { label: T("patch.f_ins", "Inserts"), on: () => PATCH.show.ins, set: (v) => { PATCH.show.ins = v; } },
      { label: T("patch.f_mon", "Monitoring"), on: () => PATCH.show.tb, set: (v) => { PATCH.show.tb = v; } },
      { label: T("patch.f_unp", "Non patchées"), on: () => PATCH.unp, set: (v) => { PATCH.unp = v; } }],
      () => render(), T("patch.q_in", "tranche, flux…"));
    const srt = mk("select", div("", box.querySelector(".ac-patch-bar")), { label: T("patch.sort", "Tri des flux"), value: PATCH.sort, options: [
      { value: "doc", label: T("patch.s_doc", "ordre de la console") }, { value: "name", label: T("patch.s_name", "nom") },
      { value: "use", label: T("patch.s_use", "les plus utilisés") }, { value: "node", label: T("patch.s_node", "nœud") }] });
    srt.on("change", (v) => { if (v && v !== PATCH.sort) { PATCH.sort = v; render(); } });
    // STÉRÉO (2026-10-18, « une tranche stéréo n'a qu'une colonne, c'est pas logique ») : une destination stéréo a DEUX
    // colonnes, L et R, chacune patchée sur le canal de son choix — comme les lignes dépliées du patch des sorties
    const cols = inCols(), flat = [];
    cols.forEach((g) => g.subs.forEach((c, k) => {
      if (c.w === 2) [0, 1].forEach((lr) => flat.push(Object.assign({ g, first: k === 0 && lr === 0, idx: flat.length }, c,
        { lr, side: lr ? "R" : "L", base: c.label, label: c.label + " · " + (lr ? "R" : "L"), title: (c.title || c.label) + " · " + (lr ? T("patch.right", "droite") : T("patch.left", "gauche")) })));
      else flat.push(Object.assign({ g, first: k === 0, idx: flat.length }, c));
    }));
    if (!flat.length) { div("ac-empty", box, esc(T("patch.none", "Rien à afficher avec ces filtres."))); return; }
    const scroll = div("ac-patch-scroll", box);
    const grid = div("ac-patch", scroll);
    grid.style.gridTemplateColumns = "var(--ac-pl) repeat(" + flat.length + ", var(--ac-pc))";
    if (!PUBLIC) wireDiagonal(grid, flat);
    const corner = div("ac-pl ac-ph ac-patch-corner", grid, esc(T("patch.corner_in", "SOURCES ↓ · DESTINATIONS →")));
    patchColResize(grid, corner, "in");
    corner.style.gridRow = "span 2";
    cols.forEach((g) => {
      const h = div("ac-ph ac-pg" + (g.mon ? " ac-pg--mon" : ""), grid, '<span class="ac-pg-k">' + esc(g.kind) + '</span><span class="ac-pg-n">' + esc(g.label) + "</span>");
      h.style.gridColumn = "span " + flat.filter((c) => c.g === g).length; h.title = g.label;
    });
    flat.forEach((c) => {
      const act = c.gen && c.g.active === (c.key === "input" ? "a" : "b");
      const h = div("ac-ph ac-ps" + (c.first ? " ac-first" : "") + (c.lr === 1 ? " ac-ps--r" : "") + (act ? " ac-ps--" + (c.key === "input" ? "a" : "b") : ""), grid,
        c.lr == null ? esc(c.label) : esc(c.base) + '<span class="ac-ps-sep">·</span><span class="ac-ps-lr">' + c.side + "</span>");
      h.title = c.g.label + " · " + (c.title || c.label) + (act ? " · " + T("cfg.active", "active") : "");
    });
    const sec = (t) => { const x = div("ac-psec", grid, esc(t)); x.style.gridColumn = "span " + (flat.length + 1); };
    // internal generators: only A / B take them
    sec(T("patch.gens", "GÉNÉRATEURS (internes)"));
    GENS().forEach((gn) => {
      div("ac-pl ac-pl--gen", grid, "◆ " + esc(gn.label));
      flat.forEach((c) => {
        const d = destOf(DOC, c.g.gid, c.key), on = !!d && d.kind === "generator" && d.gen === gn.id;
        if (!c.gen) { div("ac-pc ac-pc--na" + (c.first ? " ac-first" : ""), grid); return; }
        cellBtn(grid, on ? "●" : "·", (on ? "on" : "") + (c.first ? " ac-first" : ""), c.g.label + " · " + c.label + " ← " + gn.label,
          () => patchGen(c.g.gid, c.key, gn.id, c.w));
      });
    });
    sec(T("patch.flows", "FLUX D'ENTRÉE"));
    sortedPorts().forEach((pt) => {
      const open = PATCH.open.has(pt.id);
      const fi = pt.flow && STATE && STATE.inputs && STATE.inputs[pt.flow];
      const absent = !pt.flow || (fi && fi.state === "absent");
      const lab = document.createElement("button");
      lab.type = "button"; lab.className = "ac-pl ac-pl--flow" + (absent ? " ac-pl--absent" : "");
      lab.textContent = (open ? "▾ " : "▸ ") + (pt.label || pt.id) + (!pt.flow ? "  · " + T("cfg.port_unwired", "non branché (page Câbles)")
        : pt.flow !== pt.label ? "  " + pt.flow : "");
      lab.setAttribute("aria-expanded", open ? "true" : "false");
      const fnode = PATCH.sort === "node" && PATCH.flows && PATCH.flows[pt.flow];
      if (fnode && (fnode.node || fnode.producer)) lab.title = [fnode.node, fnode.producer].filter(Boolean).join(" · ");
      lab.addEventListener("click", () => { if (open) PATCH.open.delete(pt.id); else PATCH.open.add(pt.id); render(); });
      grid.appendChild(lab);
      flat.forEach((c) => {
        const d = destOf(DOC, c.g.gid, c.key), mine = d && d.kind !== "generator" && d.src === pt.id;
        const t = mine ? (c.lr == null ? chText(d.channels || [0]) : String(((d.channels || [])[c.lr] ?? 0) + 1)) : (open ? "" : "·");
        const b = cellBtn(grid, t, "ac-pc--flow" + (mine ? " on" : "") + (c.first ? " ac-first" : ""), c.g.label + " · " + c.label + (mine ? " ← " + (pt.label || pt.id) + " " + t : ""),
          () => { PATCH.open.add(pt.id); render(); });
        b.disabled = false;
      });
      if (!open) return;
      for (let ch = 0; ch < 8; ch++) {
        div("ac-pl ac-pl--ch", grid, esc(fmt(T("patch.ch", "canal {n}"), { n: ch + 1 })));
        flat.forEach((c) => {
          const d = destOf(DOC, c.g.gid, c.key), same = d && d.kind !== "generator" && d.src === pt.id;
          const mine = same && (c.lr == null ? (d.channels || []).indexOf(ch) >= 0 : (d.channels || [])[c.lr] === ch);
          const start = mine && (c.lr != null || d.channels[0] === ch);
          const cb = cellBtn(grid, mine ? (start ? "●" : "◦") : "·", (mine ? "on" : "") + (c.first ? " ac-first" : ""),
            c.g.label + " · " + c.label + " ← " + (pt.label || pt.id) + " " + fmt(T("patch.ch", "canal {n}"), { n: ch + 1 }),
            () => (c.lr == null ? patchIn(c.g.gid, c.key, pt, ch, c.w) : patchInOne(c.g.gid, c.key, pt, ch, c.lr)));
          cb.dataset.diag = "1"; cb.dataset.pt = pt.id; cb.dataset.ch = String(ch); cb.dataset.col = String(c.idx);
        });
      }
    });
    // internal buses (return strips): only A / B take them, as for the generators — APRÈS les flux d'entrée (ordre voulu par
    // l'exploitant le 2026-10-18 : générateurs, entrées, bus)
    const brows = busPatchRows(DOC);
    if (brows.length) sec(T("patch.buses", "BUS (internes)"));
    brows.forEach((br) => {
      div("ac-pl ac-pl--gen ac-pl--bus", grid, "◇ " + esc(br.label));
      flat.forEach((c) => {
        const d = destOf(DOC, c.g.gid, c.key), on = !!d && d.kind === "bus" && d.bus === br.id;
        if (!c.gen) { div("ac-pc ac-pc--na ac-pc--bus" + (c.first ? " ac-first" : ""), grid); return; }
        cellBtn(grid, on ? "●" : "·", "ac-pc--bus" + (on ? " on" : "") + (c.first ? " ac-first" : ""), c.g.label + " · " + c.label + " ← " + br.label,
          () => editStructure((nd) => { setDest(nd, c.g.gid, c.key, busPatchValue(destOf(nd, c.g.gid, c.key), br.id, c.w)); }));
      });
    });
    div("ac-cfg-hint", box, esc(T("patch.in_hint", "Une ligne par flux d'entrée (8 canaux) : replié, la case montre le canal patché ; déplié (▸), un toucher patche ou dépatche ; glisser en diagonale (appui long au doigt) câble 1→1, 2→2… d'un coup. Une destination stéréo a deux colonnes, L et R, chacune sur le canal de son choix. L'entrée active d'une tranche est soulignée : vert A, orange B. Les flux se branchent sur la page Câbles.")));    if (busPatchRows(DOC).length) div("ac-cfg-hint", box, esc(T("patch.bus_hint", "Ligne « Bus » : l'entrée A ou B de la tranche lit ce bus de la console (tranche de retour d'un effet). Une tranche qui renvoie déjà vers ce bus est refusée : le signal tournerait sans fin.")));
  }

  // Output side: rows = what the console can put out (mirror of console_model.signals), columns = the
  // output flows × 8 channels. A stereo signal takes two channels in a row. Exposed buses: locked.
  function outRows() {
    const q = PATCH.q.trim().toLowerCase(), rows = [], sig = signalsOf(DOC);
    const hit = (t) => !q || String(t).toLowerCase().includes(q);
    const used = new Set(); (DOC.outputs || []).forEach((o) => (o.patch || []).forEach((x) => used.add(x.src)));
    Object.keys(sig).forEach((id) => {
      const [sid, sub] = id.split("/"), s = sub ? (DOC.strips || []).find((x) => x.id === sid) : null;
      const b = sub ? null : (DOC.buses || []).find((x) => x.id === id);
      let cat, badge;
      if (b) { cat = b.kind === "listen" ? "mon" : "bus"; badge = busKindLabel(b.kind).toUpperCase(); }
      else if (sub === "mixminus_out") { cat = "nminus"; badge = "N-1"; }
      else if ((s.direct_outs || []).some((d) => d.id === sub)) { cat = "direct"; badge = T("patch.direct", "DIRECT"); }
      else { cat = "ins"; badge = T("patch.send", "ENVOI"); }
      const label = sigName(id);
      if (PATCH.oshow[cat] && hit(label) && (!PATCH.ounp || !used.has(id))) rows.push({ id, cat, badge, label, w: sig[id] });
    });
    const order = { bus: 0, mon: 1, nminus: 2, direct: 3, ins: 4 };
    return rows.sort((a, b) => order[a.cat] - order[b.cat]);
  }
  function patchOut(oid, ch, sig, w) {
    editStructure((nd) => {
      const o = (nd.outputs || []).find((x) => x.id === oid);
      if (!o) return false;
      o.patch = o.patch || [];
      const here = o.patch.find((x) => x.ch === ch);
      if (here && here.src === sig) {                       // touch on it: unpatch the whole signal there
        const c0 = ch - here.c;
        o.patch = o.patch.filter((x) => !(x.src === sig && x.ch >= c0 && x.ch < c0 + w));
        return;
      }
      if (ch + w > 8) { toastErr(fmt(T("patch.no_room", "Stéréo : il faut les canaux {a} et {b}"), { a: ch + 1, b: ch + 2 })); return false; }
      const chs = Array.from({ length: w }, (_, k) => ch + k);
      o.patch = o.patch.filter((x) => chs.indexOf(x.ch) < 0).concat(chs.map((c, k) => ({ ch: c, src: sig, c: k })));
    });
  }
  // Un SEUL canal d'un signal (L : c = 0, R : c = 1) vers un canal de sortie — ligne dépliée (2026-10-17). Un toucher
  // sur la case qui porte déjà ce canal du signal le retire.
  function patchOutOne(oid, ch, sig, c) {
    editStructure((nd) => {
      const o = (nd.outputs || []).find((x) => x.id === oid);
      if (!o) return false;
      o.patch = o.patch || [];
      const here = o.patch.find((x) => x.ch === ch);
      if (here && here.src === sig && here.c === c) { o.patch = o.patch.filter((x) => x !== here); return; }
      o.patch = o.patch.filter((x) => x.ch !== ch && !(x.src === sig && x.c === c)).concat([{ ch, src: sig, c }]);
    });
  }
  function renderPatchOut(box) {
    const bar = patchToolbar(box, [
      { label: T("patch.f_bus", "Bus"), on: () => PATCH.oshow.bus, set: (v) => { PATCH.oshow.bus = v; } },
      { label: T("patch.f_mon", "Monitoring"), on: () => PATCH.oshow.mon, set: (v) => { PATCH.oshow.mon = v; } },
      { label: "N-1", on: () => PATCH.oshow.nminus, set: (v) => { PATCH.oshow.nminus = v; } },
      { label: T("patch.f_direct", "Directs"), on: () => PATCH.oshow.direct, set: (v) => { PATCH.oshow.direct = v; } },
      { label: T("patch.f_ins", "Inserts"), on: () => PATCH.oshow.ins, set: (v) => { PATCH.oshow.ins = v; } },
      { label: T("patch.f_ounp", "Non patchés"), on: () => PATCH.ounp, set: (v) => { PATCH.ounp = v; } }],
      () => render(), T("patch.q_out", "bus, tranche, sortie…"));
    if (!PUBLIC) cfgBtn(bar, "+ " + T("cfg.out_flow", "Flux de sortie"), () => editStructure((nd) => {
      nd.outputs = nd.outputs || [];
      nd.outputs.push({ id: freshId("o", idsOf(nd)), label: seriesLabels(T("cfg.out_n", "Sortie") + " {n}", 1, nd.outputs)[0], short: "", channels: 8, patch: [] });
    }), "ok");
    const outs = DOC.outputs || [], expo = (DOC.buses || []).filter((b) => b.expose);
    const groups = expo.map((b) => ({ id: b.id, label: b.label || b.id, kind: T("patch.exposed", "BUS EXPOSÉ"), locked: true, bus: b }))
      .concat(outs.map((o) => ({ id: o.id, label: o.label || o.id, kind: T("patch.out", "FLUX DE SORTIE"), o })));
    const rows = outRows();
    if (!groups.length) { div("ac-empty", box, esc(T("patch.no_out", "Aucun flux de sortie : « + Flux de sortie »."))); return; }
    const scroll = div("ac-patch-scroll", box);
    const grid = div("ac-patch", scroll);
    grid.style.gridTemplateColumns = "var(--ac-pl) repeat(" + (groups.length * 8) + ", var(--ac-pc8))";
    const corner = div("ac-pl ac-ph ac-patch-corner", grid, esc(T("patch.corner_out", "SIGNAUX ↓ · FLUX DE SORTIE →")));
    patchColResize(grid, corner, "out");
    corner.style.gridRow = "span 2";
    groups.forEach((g) => {
      const h = div("ac-ph ac-pg" + (g.locked ? " ac-pg--locked" : ""), grid, '<span class="ac-pg-k">' + esc(g.kind) + '</span><span class="ac-pg-n">' + esc(g.label) + "</span>");
      h.style.gridColumn = "span 8"; h.title = g.label;
    });
    groups.forEach(() => { for (let k = 0; k < 8; k++) div("ac-ph ac-ps" + (k === 0 ? " ac-first" : ""), grid, String(k + 1)); });
    if (!rows.length) { const x = div("ac-psec", grid, esc(T("patch.none", "Rien à afficher avec ces filtres."))); x.style.gridColumn = "span " + (groups.length * 8 + 1); }
    let cat = null;
    const CATS = { bus: T("patch.c_bus", "BUS"), mon: T("patch.c_mon", "MONITORING"), nminus: T("patch.c_nminus", "RETOURS N-1"),
      direct: T("patch.c_direct", "SORTIES DIRECTES"), ins: T("patch.c_ins", "ENVOIS D'INSERT") };
    rows.forEach((r) => {
      if (r.cat !== cat) { cat = r.cat; const x = div("ac-psec", grid, esc(CATS[cat])); x.style.gridColumn = "span " + (groups.length * 8 + 1); }
      const L = STATE && STATE.latency && STATE.latency[r.id];
      const st = r.w > 1, open = st && PATCH.oopen.has(r.id);
      // un signal stéréo se DÉPLIE (▸ / ▾) en deux lignes L et R qui se patchent séparément (2026-10-17)
      const lab = div("ac-pl" + (st ? " ac-pl--fold" : ""), grid, (st ? '<span class="ac-pfold">' + (open ? "▾" : "▸") + "</span> " : "")
        + '<span class="ac-pbadge">' + esc(r.badge) + "</span> " + esc(r.label) + (st ? ' <span class="ac-pst">ST</span>' : "")
        // latence EN CLAIR (2026-10-18) : au survol seul, elle était invisible au doigt
        + (L ? ' <span class="ac-plat">' + esc(latText(L)) + "</span>" : ""));
      lab.title = r.label + (L ? " · " + compLabel(L.mode) + " " + latText(L) : "");
      if (st) {
        lab.setAttribute("role", "button"); lab.tabIndex = 0; lab.setAttribute("aria-expanded", open ? "true" : "false");
        const tog = () => { if (open) PATCH.oopen.delete(r.id); else PATCH.oopen.add(r.id); render(); };
        lab.addEventListener("click", tog);
        lab.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); tog(); } });
      }
      const LR = (c) => (st ? (c === 0 ? "L" : "R") : "●");
      groups.forEach((g) => {
        const cells = [];
        for (let ch = 0; ch < 8; ch++) {
          const first = ch === 0 ? " ac-first" : "";
          if (g.locked) {
            const on = g.bus.id === r.id && ch < r.w;
            div("ac-pc" + (on ? " on ac-pc--lock" : " ac-pc--na") + first, grid, on ? (st ? (ch === 0 ? "L" : "R") : "■") : "");
            continue;
          }
          const x = (g.o.patch || []).find((p) => p.ch === ch);
          const mine = x && x.src === r.id;
          const b = cellBtn(grid, mine ? LR(x.c) : (x ? "" : "·"), (mine ? "on" : x ? "taken" : "") + first,
            g.label + " · " + fmt(T("patch.ch", "canal {n}"), { n: ch + 1 }) + " ← " + r.label + (st ? " (L + R)" : "") + (x && !mine ? " (" + T("patch.replaces", "remplace") + " " + sigName(x.src) + ")" : ""),
            () => patchOut(g.id, ch, r.id, r.w));
          cells[ch] = b;
          // survol : un signal stéréo prend DEUX canaux — les deux cases se colorent, marquées L et R
          if (st) {
            b.addEventListener("pointerenter", () => { for (let k = 0; k < r.w && ch + k < 8; k++) { const c = cells[ch + k]; if (c) { c.classList.add("ac-pc--pre"); c.dataset.pre = k === 0 ? "L" : "R"; } } });
            b.addEventListener("pointerleave", () => { for (let k = 0; k < r.w && ch + k < 8; k++) { const c = cells[ch + k]; if (c) { c.classList.remove("ac-pc--pre"); delete c.dataset.pre; } } });
          }
        }
      });
      if (open) [0, 1].forEach((c) => {                   // lignes dépliées : L puis R, un canal chacune
        const sl = div("ac-pl ac-pl--sub", grid, '<span class="ac-psub">' + (c === 0 ? "L" : "R") + "</span> " + esc(r.label));
        sl.title = r.label + " · " + (c === 0 ? T("patch.left", "gauche") : T("patch.right", "droite"));
        groups.forEach((g) => {
          for (let ch = 0; ch < 8; ch++) {
            const first = ch === 0 ? " ac-first" : "";
            if (g.locked) { const on = g.bus.id === r.id && ch === c; div("ac-pc" + (on ? " on ac-pc--lock" : " ac-pc--na") + first, grid, on ? (c === 0 ? "L" : "R") : ""); continue; }
            const x = (g.o.patch || []).find((p) => p.ch === ch);
            const mine = x && x.src === r.id && x.c === c, other = x && !mine;
            const b = cellBtn(grid, mine ? (c === 0 ? "L" : "R") : (other ? (x.src === r.id ? (x.c === 0 ? "L" : "R") : "") : "·"),
              (mine ? "on" : other ? "taken" : "") + first + " ac-pc--sub",
              g.label + " · " + fmt(T("patch.ch", "canal {n}"), { n: ch + 1 }) + " ← " + r.label + " " + (c === 0 ? "L" : "R") + (other ? " (" + T("patch.replaces", "remplace") + " " + sigName(x.src) + ")" : ""),
              () => patchOutOne(g.id, ch, r.id, c));
            b.dataset.hover = c === 0 ? "L" : "R";
          }
        });
      });
    });
    div("ac-cfg-hint", box, esc(T("patch.out_hint", "Un toucher patche le signal à partir de ce canal (deux canaux à la suite en stéréo) ; un toucher dessus le retire. Un signal peut aller dans plusieurs flux. Les bus exposés ont leur propre flux, fixe (■). Ce sont ces flux que l'on branche sur la page Câbles.")));
  }

  function renderFlowsPage(box) {
    renderInputPorts(box);
    renderOutputFlows(box);
  }
  function portUsers(nd, id) {
    const out = [];
    (nd.strips || []).forEach((s) => ["input", "input_b"].forEach((k) => { if (s[k] && s[k].src === id) out.push((s.label || s.id) + " · " + (k === "input" ? "A" : "B")); }));
    if (nd.talkback && nd.talkback.input && nd.talkback.input.src === id) out.push(T("talkback", "Ordre"));
    return out;
  }
  function renderInputPorts(box) {
    const ports = DOC.inputs || [];
    const nav = div("ac-cfg-nav", box);
    div("ac-cfg-navlab", nav, esc(T("cfg.in_flows", "Flux d'entrée") + " · " + ports.length));
    const cards = div("ac-cards ac-cards--bus", box);
    ports.forEach((pt, i) => {
      const c = div("ac-card ac-card--bus", cards);
      const h = div("ac-card-head", c);
      div("ac-cfg-kind", h, esc(T("cfg.flow8", "8 canaux")));
      div("ac-zid", h, esc(pt.id));
      const main = div("ac-card-main", div("ac-card-body", c));
      cfgText(main, pt.label, T("cfg.name", "Nom"), (v) => editItem("inputs", pt.id, (x) => { x.label = v; }));
      const sr = div("ac-card-short", main);
      div("ac-sec", sr, esc(T("cfg.short", "Court")));
      cfgText(sr, pt.short, T("cfg.short_aria", "Nom court"), (v) => editItem("inputs", pt.id, (x) => { x.short = v; }),
        { empty: true, placeholder: shortOf(Object.assign({}, pt, { short: "" })), max: 12, cls: "ac-cfg-short" });
      div("ac-card-flow", main, pt.flow ? esc(pt.flow) : '<span class="ac-cfg-none">' + esc(T("cfg.port_unwired", "non branché (page Câbles)")) + "</span>");
      if (pt.flow) {
        const st = div("ac-card-st", main);
        TEXTS.push(() => { const fi = STATE && STATE.inputs && STATE.inputs[pt.flow]; const ok_ = fi && fi.state !== "absent";
          st.textContent = ok_ ? T("cfg.st_ok", "présente") : T("cfg.st_wait", "attendue, absente"); st.className = "ac-card-st " + (ok_ ? "" : "ac-kt-wait"); });
      }
      const users = portUsers(DOC, pt.id);
      div("ac-card-st", main, esc(users.length ? fmt(T("cfg.port_used", "utilisée par {n} entrée(s)"), { n: users.length }) : T("cfg.port_free", "utilisée par aucune entrée"))).title = users.join(", ");
      const f = div("ac-card-foot", c);
      cfgBtn(f, "◀", () => moveItem("inputs", pt.id, -1), null, T("cfg.move_left", "Reculer d'un cran")).setDisabled(i === 0);
      cfgBtn(f, "▶", () => moveItem("inputs", pt.id, +1), null, T("cfg.move_right", "Avancer d'un cran")).setDisabled(i === ports.length - 1);
      cfgBtn(f, "✕", () => askRemove("inputs", [pt.id]), "danger", T("cfg.remove", "Supprimer"));
    });
    const plus = document.createElement("button");
    plus.type = "button"; plus.className = "ac-card ac-card--add"; plus.disabled = PUBLIC;
    plus.textContent = "+ " + T("cfg.in_flow", "Flux d'entrée");
    plus.addEventListener("click", () => editStructure((nd) => {
      nd.inputs = nd.inputs || [];
      const label = seriesLabels(T("cfg.in_n", "Entrée") + " {n}", 1, nd.inputs)[0];
      nd.inputs.push({ id: freshId("i", idsOf(nd)), label, short: "", flow: "" });
    }));
    cards.appendChild(plus);
    div("ac-cfg-hint", box, esc(T("cfg.in_hint", "Une prise = un flux de 8 canaux reçu par la console. On la branche sur la page Câbles ; les entrées des tranches y prennent leurs canaux. Rebrancher la prise suit partout.")));
  }

  // Output flows (2026-10-15): what the console PUBLISHES — flows of 8 channels filled by the patch (grid),
  // plus the masters / listen bus exposed with their own flow. Created and named here; filled in the patch.
  function renderOutputFlows(box) {
    const outs = DOC.outputs || [];
    const nav = div("ac-cfg-nav", box);
    div("ac-cfg-navlab", nav, esc(T("cfg.out_flows", "Flux de sortie") + " · " + outs.length));
    const cards = div("ac-cards ac-cards--bus", box);
    outs.forEach((o, i) => {
      const c = div("ac-card ac-card--bus", cards);
      const h = div("ac-card-head", c);
      div("ac-cfg-kind", h, esc(T("cfg.flow8", "8 canaux")));
      div("ac-zid", h, esc(o.id));
      const main = div("ac-card-main", div("ac-card-body", c));
      cfgText(main, o.label, T("cfg.name", "Nom"), (v) => editItem("outputs", o.id, (x) => { x.label = v; }));
      const sr = div("ac-card-short", main);
      div("ac-sec", sr, esc(T("cfg.short", "Court")));
      cfgText(sr, o.short, T("cfg.short_aria", "Nom court"), (v) => editItem("outputs", o.id, (x) => { x.short = v; }),
        { empty: true, placeholder: shortOf(Object.assign({}, o, { short: "" })), max: 12, cls: "ac-cfg-short" });
      const used = new Set((o.patch || []).map((x) => x.ch));
      const strip = div("ac-out-chs", main);
      for (let k = 0; k < 8; k++) div("ac-out-ch" + (used.has(k) ? " on" : ""), strip, String(k + 1));
      div("ac-card-st", main, esc(fmt(T("cfg.out_used", "{n}/8 canaux patchés"), { n: used.size })));
      const f = div("ac-card-foot", c);
      cfgBtn(f, "◀", () => moveItem("outputs", o.id, -1), null, T("cfg.move_left", "Reculer d'un cran")).setDisabled(i === 0);
      cfgBtn(f, "▶", () => moveItem("outputs", o.id, +1), null, T("cfg.move_right", "Avancer d'un cran")).setDisabled(i === outs.length - 1);
      cfgBtn(f, "✕", () => askRemove("outputs", [o.id]), "danger", T("cfg.remove", "Supprimer"));
    });
    const plus = document.createElement("button");
    plus.type = "button"; plus.className = "ac-card ac-card--add"; plus.disabled = PUBLIC;
    plus.textContent = "+ " + T("cfg.out_flow", "Flux de sortie");
    plus.addEventListener("click", () => editStructure((nd) => {
      nd.outputs = nd.outputs || [];
      const label = seriesLabels(T("cfg.out_n", "Sortie") + " {n}", 1, nd.outputs)[0];
      nd.outputs.push({ id: freshId("o", idsOf(nd)), label, short: "", channels: 8, patch: [] });
    }));
    cards.appendChild(plus);
    div("ac-cfg-hint", box, esc(T("cfg.out_hint", "Chaque flux a 8 canaux ; on les remplit dans le patch (bus, sorties directes, retours N-1, envois d'insert). Ce sont ces flux, et les bus exposés, que l'on branche sur la page Câbles.")));
  }
  function busCard(host, b, i, n) {
    const c = div("ac-card ac-card--bus", host);
    c.dataset.id = b.id;                                     // COLOR (tmColorDecorate)
    const h = div("ac-card-head", c);
    div("ac-cfg-kind", h, esc(busKindLabel(b.kind)));
    div("ac-zid", h, esc(b.id));
    const body = div("ac-card-body", c);
    const main = div("ac-card-main", body);
    cfgText(main, b.label, T("cfg.name", "Nom"), (v) => editItem("buses", b.id, (x) => { x.label = v; }));
    const sr = div("ac-card-short", main);
    div("ac-sec", sr, esc(T("cfg.short", "Court")));
    cfgText(sr, b.short, T("cfg.short_aria", "Nom court"), (v) => editItem("buses", b.id, (x) => { x.short = v; }),
      { empty: true, placeholder: shortOf(Object.assign({}, b, { short: "" })), max: 12, cls: "ac-cfg-short" });
    tmColorRow(main, "buses", b);                            // COLOR
    if (b.kind !== "mixminus") {
      const wd = mk("buttons", div("", main), { label: T("cfg.width", "Largeur"), options: WIDTH_OPTS(), value: b.width });
      wd.on("change", (v) => { v = Number(v); if (v && v !== b.width) editItem("buses", b.id, (x) => { x.width = v; }); });
    }
    if (COMP_KINDS.indexOf(b.kind) >= 0) {
      const opts = [{ value: "aligned", label: compLabel("aligned") }, { value: "minimal", label: compLabel("minimal") }];
      if (DIRECT_KINDS.indexOf(b.kind) >= 0) opts.push({ value: "direct", label: compLabel("direct") });
      const cp = mk("buttons", div("", main), { label: T("cfg.comp", "Latence"), value: b.compensation || "aligned", options: opts });
      cp.on("change", (v) => { if (v && v !== (b.compensation || "aligned")) editItem("buses", b.id, (x) => { x.compensation = v; }); });
      compHint(main, b);
    }
    if ((b.kind === "group" || b.kind === "aux") && vcaList().length) {
      div("ac-sec", main, esc("VCA")); vcaChecks(main, { t: "bus", o: b });
    }
    if ((b.kind === "group" || b.kind === "aux") && b.afv && afvHasFader(b)) cardFicheLink(main, "buses", b);   // suivi vidéo : fiche
    if (b.kind === "master" || b.kind === "listen") {
      const ex = mk("toggle", div("", main), { label: T("cfg.expose", "Flux propre (8 canaux)"), size: "small", value: !!b.expose });
      ex.on("change", (on) => editItem("buses", b.id, (x) => { if (!!x.expose === !!on) return false; x.expose = !!on; }));
    }
    if (busKey(b) === "wait") div("ac-card-st ac-kt-wait", main, esc(b.kind === "group" ? T("cfg.todo_group", "aucun master : n'alimente rien")
      : T("cfg.todo_matrix", "aucune source : muette")));
    if (b.kind === "aux" && !PUBLIC) {                     // RETURN STRIP shortcut: aux → strip (reverb on it) → master
      const rets = (DOC.strips || []).filter((s) => ["input", "input_b"].some((k) => s[k] && s[k].kind === "bus" && s[k].bus === b.id));
      const rr = div("ac-card-ret", main);
      cfgBtn(rr, T("ret.create", "Créer la tranche de retour"), () => addReturnStrip(b.id), null,
        T("ret.create_hint", "Une tranche dont la source est ce bus, affectée au master, sans départ vers lui : posez-y la reverb"));
      if (rets.length) div("ac-card-st ac-kt-ok", rr, esc(fmt(T("ret.existing", "Tranche(s) de retour : {l}"), { l: rets.map((s) => s.label || s.id).join(", ") })));
    }
    meterInto(body, "bus", b, "9rem");
    const f = div("ac-card-foot", c);
    cfgBtn(f, "◀", () => moveItem("buses", b.id, -1), null, T("cfg.move_left", "Reculer d'un cran")).setDisabled(i === 0);
    cfgBtn(f, "▶", () => moveItem("buses", b.id, +1), null, T("cfg.move_right", "Avancer d'un cran")).setDisabled(i === n - 1);
    cfgBtn(f, "✕", () => askRemove("buses", [b.id]), "danger", T("cfg.remove", "Supprimer"));
  }

  // Notice bar (errors, stale version, latency-jump confirmation).
  function showNotice(kind, lines, buttons) {
    // purement INFORMATIF (réussite, sans question) : un toast en bas à droite, comme les autres plugins — le bandeau en
    // tête de page apparaissait puis disparaissait et faisait sauter toute la console (2026-10-18)
    if (kind === "ok" && !buttons) { TOAST(lines.join(" "), "success"); return; }
    notice = { kind, lines };
    const n = document.getElementById("ac-notice");
    if (!n) return;
    // une QUESTION (boutons fournis : saut de latence, confirmation) flotte au-dessus de la page, là où l'on regarde —
    // dans le bandeau en tête de page, elle passait inaperçue et le clic semblait « ne rien faire » (2026-10-18)
    n.className = "ac-notice ac-notice--" + kind + (buttons ? " ac-notice--ask" : "");
    n.innerHTML = "";
    const ul = div("ac-notice-lines", n);
    lines.forEach((l, i) => div(i === 0 ? "ac-notice-first" : "", ul, esc(l)));
    const acts = div("ac-notice-acts", n);
    (buttons || [{ label: T("dismiss", "Fermer"), fn: () => hideNotice() }]).forEach((b) => {
      const t = BC().create("toggle", div("", acts), { label: b.label, mode: "momentary", size: "small", tone: b.tone });
      t.on("change", (on) => { if (on) b.fn(); });
    });
    n.hidden = false;
    if (kind === "ok") setTimeout(() => { if (notice && notice.lines === lines) hideNotice(); }, 4000);
  }
  function hideNotice() { notice = null; const n = document.getElementById("ac-notice"); if (n) { n.hidden = true; n.innerHTML = ""; } }
  // A latency-report id in words: "<sid>/<did>" → « Strip · Direct out », "<sid>/mixminus_out" → « Strip · N-1 ».
  function sigName(oid) {
    const [sid, sub] = oid.split("/"), s = (DOC.strips || []).find((x) => x.id === sid);
    if (!sub) { const b = (DOC.buses || []).find((x) => x.id === oid); return b ? (b.label || b.id) : oid; }
    if (!s) return oid;
    const d = (s.direct_outs || []).find((x) => x.id === sub), e = (s.chain || []).find((x) => x.id === sub);
    return (s.label || s.id) + " · " + (d ? doutName(s, d) : e ? insName(s, e) : sub === "mixminus_out" ? T("bus.mixminus", "N-1") : sub);
  }
  function askJumps(jumps) {
    return new Promise((resolve) => {
      const lines = [T("jump_title", "Cette modification décale la latence de sortie :")].concat(jumps.map((j) =>
        sigName(j.output || "") + (j.group && (alignGroups().length > 1 || j.group.startsWith("free:")) ? " · " + alignName(j.group) : "") + " : " + num(j.before_ms, { unit: "ms", precision: 1 }) + " → " + num(j.after_ms, { unit: "ms", precision: 1 })));
      showNotice("warn", lines, [
        { label: T("accept_jump", "Accepter le saut"), tone: "warn", fn: () => { hideNotice(); resolve(true); } },
        { label: T("cancel", "Annuler"), fn: () => { hideNotice(); resolve(false); } }]);
    });
  }


  // ═══ SHARED SELECTION (2026-10-19) ═══════════════════════════════════════════════════════════
  // app/console_operator.py: ONE selected strip per operator and console, shared by their browsers and their control
  // surface — Select on the surface selects the strip here, a click here lights its Select LED. It opens nothing (the
  // panel stays this screen's business). Short poll, not a long one: the server has few threads.
  const SEL_POLL_MS = 400;
  const SELSH = { id: null, seq: null, gen: 0, timer: null };     // id = last shared; gen = pushes made (stale answers)
  function selPush() {
    if (WIN || !CUR || CUR === SELSH.id || SELSH.seq === null) return;   // nothing before the first read: the surface wins
    const u = orch("/selection");
    if (!u) return;
    SELSH.id = CUR; SELSH.gen++;
    fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: CUR }) })
      .then((r) => (r.ok ? r.json() : null)).then((j) => { if (j) SELSH.seq = j.seq; }).catch(() => { /* next click */ });
  }
  async function selPoll() {
    SELSH.timer = null;
    const u = orch("/selection"), vmid = VMID, gen = SELSH.gen;
    if (!u || !alive || WIN) return;
    try {
      const r = await fetch(u + "?since=" + (SELSH.seq === null ? "" : SELSH.seq), { cache: "no-store" });
      if (r.status === 200 && vmid === VMID && gen === SELSH.gen) {
        const j = await r.json(), first = SELSH.seq === null;
        SELSH.seq = j.seq;
        if (j.id && j.id !== SELSH.id) {
          SELSH.id = j.id;
          if (j.id !== CUR && findItem(j.id)) { CUR = j.id; SEL = null; render(); }
        } else if (first) render();                // nothing shared yet: this screen's selection becomes it
      }
    } catch (e) { /* retried */ }
    if (alive && vmid === VMID) SELSH.timer = setTimeout(selPoll, SEL_POLL_MS);
  }

  // ═══ Zones panel (button in the top bar) ═════════════════════════════════════════════════════
  async function fetchMe() {
    const u = orch("/me");
    lastMeAt = Date.now();
    if (!u) return;
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (!r.ok) return;
      const j = await r.json();
      const nm = { restricted: !!j.restricted, zones: (j.zones || []).slice().sort(), user: j.user || "",
        user_id: j.user_id == null ? null : j.user_id, monitor: j.monitor || null, screen: j.screen || null, can_assign: !!j.can_assign,
        surfaces: Array.isArray(j.surfaces) ? j.surfaces : [] };
      if (JSON.stringify(nm) !== JSON.stringify(ME)) {
        const was = ME.monitor && ME.monitor.current;          // chosen on another screen: the browser follows
        ME = nm;
        if (LST.on && !MONLOCAL && (nm.monitor || {}).current !== was && was !== undefined) { listenStop(); listenStart(); }
        if (DOC && ELV) render();
        surfPaint();
      }
    } catch (e) { /* stays open */ }
  }
  // CONTROL SURFACES on this console (2026-10-19): the selection is shared PER OPERATOR, so the bar says whose
  // selection each surface follows — a browser under another account took Select for broken. Mine: accented;
  // another operator's: muted, the tooltip says it does not follow this screen.
  function surfPaint() {
    const host = EL && EL.querySelector("#ac-surf");
    if (!host) return;
    host.innerHTML = "";
    (ME.surfaces || []).forEach((x) => {
      const c = div("ac-surf-chip" + (x.mine ? " ac-surf-chip--mine" : "") + (x.connected ? "" : " ac-surf-chip--off"), host);
      c.textContent = (x.name || T("surf.name", "Pupitre")) + " · " + (x.operator || "");
      c.title = !x.connected ? fmt(T("surf.off", "{s} : hors ligne"), { s: x.name || "" })
        : x.mine ? T("surf.mine", "Ce pupitre suit votre sélection")
        : fmt(T("surf.other", "Ce pupitre suit la sélection de {who}, pas la vôtre"), { who: x.operator || "" });
    });
    host.hidden = !(ME.surfaces || []).length;
  }
  async function loadZoneData() {
    const u = orch("");
    if (!u) return;
    ZUI.err = null;
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (r.status === 403) ZUI.err = "forbidden";
      else if (!r.ok) ZUI.err = "http_" + r.status;
      else ZUI.grants = (await r.json()).grants || [];
      const g = await fetch("/api/user-groups", { cache: "no-store" });
      if (g.ok) { const j = await g.json(); ZUI.groups = j.groups || []; ZUI.users = j.users || []; }
    } catch (e) { ZUI.err = "network"; }
  }
  async function grantCall(method, zoneId, sel) {
    const u = orch("/grants");
    if (!u || !sel) return;
    const [kind, id] = sel.split(":");
    const r = await fetch(u, { method, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zone_id: zoneId, subject_kind: kind, subject_id: Number(id) }) });
    if (!r.ok) {
      let b = {}; try { b = await r.json(); } catch (e) { /* none */ }
      toastErr(r.status === 403 ? fmt(T("err.perm", "Droit manquant : {p}"), { p: b.missing_permission || "settings.edit" }) : (b.error || ("HTTP " + r.status)));
    }
    await loadZoneData(); await fetchMe(); render();
  }
  const subjectName = (g) => g.subject_kind === "group"
    ? ((ZUI.groups.find((x) => x.id === g.subject_id) || {}).name || "#" + g.subject_id)
    : ((ZUI.users.find((x) => x.id === g.subject_id) || {}).label || "#" + g.subject_id);

  function renderZones() {
    if (!ZEL) return;
    ZEL.innerHTML = "";
    ZEL.hidden = !ZUI.open || PUBLIC;
    if (ZEL.hidden) return;
    const box = div("ac-zones", ZEL);
    const hd = div("ac-zones-head", box);
    div("ac-zones-title", hd, esc(T("zones", "Zones")));
    div("ac-zones-note", hd, esc(T("zones_note", "Sans attribution, tout le monde opère tout. Un opérateur à qui l'on attribue une zone est limité à ses zones ; une tranche hors de toute zone reste ouverte à tous.")));
    const all = itemsOf();
    const optsItems = all.map((x) => ({ value: x.o.id, label: x.o.label || x.o.id }));
    const subj = [].concat(ZUI.groups.map((g) => ({ value: "group:" + g.id, label: T("subj.group", "Groupe") + " · " + g.name })),
      ZUI.users.map((u) => ({ value: "user:" + u.id, label: T("subj.user", "Utilisateur") + " · " + u.label })));
    (DOC.zones || []).forEach((z) => {
      const row = div("ac-zrow", box);
      row.style.setProperty("--ac-zh", hueOf(z.id));
      const h = div("ac-zrow-head", row);
      div("ac-zdot", h);
      const inp = document.createElement("input");
      inp.type = "text"; inp.value = z.label || ""; inp.className = "ac-zinput"; inp.disabled = false;
      inp.setAttribute("aria-label", T("zone_name", "Nom de la zone"));
      inp.addEventListener("change", () => { const v = inp.value.trim(); if (v && v !== z.label) editStructure((nd) => { nd.zones.find((q) => q.id === z.id).label = v; }); });
      inp.addEventListener("keydown", (ev) => { if (ev.key === "Enter") inp.blur(); });
      h.appendChild(inp);
      div("ac-zid", h, esc(z.id));
      const del = BC().create("toggle", div("", h), { label: T("zone_delete", "Supprimer"), mode: "momentary", size: "small", tone: "danger" });
      CTLS.push(del);
      del.on("change", (on) => { if (on) editStructure((nd) => { nd.zones = nd.zones.filter((q) => q.id !== z.id); }); });
      const mem = BC().create("buttons", div("ac-zmembers", row), { multiple: true, label: T("zone_members", "Tranches et bus"), options: optsItems, value: z.members || [] });
      CTLS.push(mem);
      mem.on("change", (v) => editStructure((nd) => { nd.zones.find((q) => q.id === z.id).members = v; }));
      // grants
      const gr = div("ac-zgrants", row);
      div("ac-sec", gr, esc(T("zone_grants", "Attribuée à")));
      if (ZUI.err === "forbidden") div("ac-zgrants-err", gr, esc(fmt(T("err.perm", "Droit manquant : {p}"), { p: "settings.edit" })));
      else if (ZUI.err) div("ac-zgrants-err", gr, esc(T("err.grants", "Attributions indisponibles")));
      else {
        const mine = (ZUI.grants || []).filter((g) => g.zone_id === z.id);
        if (!mine.length) div("ac-zgrants-none", gr, esc(T("zone_open", "personne (zone ouverte)")));
        mine.forEach((g) => {
          const it = div("ac-zgrant", gr);
          div("ac-zgrant-n", it, esc((g.subject_kind === "group" ? T("subj.group", "Groupe") : T("subj.user", "Utilisateur")) + " · " + subjectName(g)));
          const rv = BC().create("toggle", div("", it), { label: T("zone_revoke", "Retirer"), mode: "momentary", size: "small" });
          CTLS.push(rv); rv.on("change", (on) => { if (on) grantCall("DELETE", z.id, g.subject_kind + ":" + g.subject_id); });
        });
        if (subj.length) {
          const add = div("ac-zgrant-add", gr);
          if (!ZUI.sel[z.id]) ZUI.sel[z.id] = subj[0].value;
          const sel = BC().create("select", div("", add), { options: subj, value: ZUI.sel[z.id], label: T("zone_subject", "Utilisateur ou groupe") });
          CTLS.push(sel); sel.on("change", (v) => { ZUI.sel[z.id] = v; });
          const ab = BC().create("toggle", div("", add), { label: T("zone_grant", "Attribuer"), mode: "momentary", size: "small" });
          CTLS.push(ab); ab.on("change", (on) => { if (on) grantCall("POST", z.id, ZUI.sel[z.id]); });
        }
      }
    });
    const cr = div("ac-zcreate", box);
    const ni = document.createElement("input");
    ni.type = "text"; ni.className = "ac-zinput"; ni.value = ZUI.draft; ni.placeholder = T("zone_new_name", "Nom de la nouvelle zone");
    ni.setAttribute("aria-label", T("zone_new_name", "Nom de la nouvelle zone"));
    ni.addEventListener("input", () => { ZUI.draft = ni.value; });
    cr.appendChild(ni);
    const doCreate = () => { const v = ZUI.draft.trim(); if (!v) return; ZUI.draft = "";
      editStructure((nd) => { (nd.zones = nd.zones || []).push({ id: rid("z"), label: v, members: [] }); }); };
    ni.addEventListener("keydown", (ev) => { if (ev.key === "Enter") doCreate(); });
    const cb = BC().create("toggle", div("", cr), { label: T("zone_create", "Créer la zone"), mode: "momentary", size: "small" });
    CTLS.push(cb); cb.on("change", (on) => { if (on) doCreate(); });
  }


  // ═══ Browser audio: listening (GET stream -> speakers) and microphone talkback (-> POST) ═════════
  // Ring buffer shared by the AudioWorklet (its source is Ring.toString()) and the ScriptProcessor
  // fallback. Interleaved stereo float32; ~60 ms jitter target; above ~150 ms it drops to the live edge.
  class Ring {
    constructor(frames) { this.buf = new Float32Array(frames * 2); this.cap = frames; this.r = 0; this.w = 0; this.n = 0;
      this.target = 2880; this.maxF = 7200; this.primed = false; this.under = 0; this.dropped = 0; }
    push(f) {
      const nf = f.length >> 1;
      for (let i = 0; i < nf; i++) {
        if (this.n >= this.cap) { this.r = (this.r + 1) % this.cap; this.n--; }
        this.buf[this.w * 2] = f[i * 2]; this.buf[this.w * 2 + 1] = f[i * 2 + 1];
        this.w = (this.w + 1) % this.cap; this.n++;
      }
      if (this.n > this.maxF) { const d = this.n - this.target; this.r = (this.r + d) % this.cap; this.n -= d; this.dropped++; }
    }
    pull(L, R) {
      const len = L.length;
      if (!this.primed) { if (this.n >= this.target) this.primed = true; else { L.fill(0); R.fill(0); return; } }
      for (let i = 0; i < len; i++) {
        if (this.n <= 0) { this.primed = false; this.under++; for (; i < len; i++) { L[i] = 0; R[i] = 0; } return; }
        L[i] = this.buf[this.r * 2]; R[i] = this.buf[this.r * 2 + 1];
        this.r = (this.r + 1) % this.cap; this.n--;
      }
    }
  }
  const LISTEN_WORKLET = Ring.toString() + `
    class LP extends AudioWorkletProcessor {
      constructor() { super(); this.ring = new Ring(48000); this.t = 0; this.port.onmessage = (e) => this.ring.push(e.data); }
      process(i, o) { const out = o[0]; this.ring.pull(out[0], out[1] || out[0]); this.t += out[0].length;
        if (this.t >= 4800) { this.t = 0; this.port.postMessage({ n: this.ring.n, u: this.ring.under, d: this.ring.dropped }); } return true; }
    }
    registerProcessor("ac-listen", LP);`;
  const MIC_WORKLET = `
    class MP extends AudioWorkletProcessor {
      process(i) { const c = i[0] && i[0][0]; if (c) this.port.postMessage(c.slice()); return true; }
    }
    registerProcessor("ac-mic", MP);`;
  const workletURL = (src) => URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
  const secure = () => !!window.isSecureContext && !!window.AudioContext;
  const dbToGain = (db) => (db === -Infinity || db <= -90 ? 0 : Math.pow(10, db / 20));

  const LST = { on: false, abort: null, ctx: null, node: null, gain: null, ring: null, bufMs: 0, under: 0, dropped: 0, err: "",
    vol: 0, muted: false, mode: "", poll: null, pc: null, loc: null, el: null };
  // Transport of the browser listening (0.4.35): « l16 » (uncompressed, /listen.pcm) or « webrtc » (Opus via the
  // gateway's on-demand relay, /api/webrtc/console-listen/<vmid>) for links that cannot carry 1.5 Mbit/s.
  const LTR = { want: "l16", avail: null, reason: "", info: null, at: 0 };
  try { LTR.want = localStorage.getItem("ac.listen.transport") === "webrtc" ? "webrtc" : "l16"; } catch (e) { /* private window */ }
  async function listenProbe(force) {
    if (PUBLIC) { LTR.avail = false; LTR.reason = "public"; return; }
    if (!force && Date.now() - LTR.at < 10000 && LTR.avail !== null) return;
    const lb = listenBus();
    try {
      const r = await fetch("/api/webrtc/console-listen/" + VMID + (lb ? "?bus=" + encodeURIComponent(lb.id) : ""), { cache: "no-store" });
      const j = await r.json().catch(() => ({}));
      LTR.avail = !!(r.ok && j.available); LTR.reason = j.reason || (r.ok ? "" : "http_" + r.status); LTR.info = j;
    } catch (e) { LTR.avail = false; LTR.reason = "gateway_unreachable"; }
    LTR.at = Date.now();
  }
  async function listenStartWebrtc() {
    await listenProbe(true);
    if (!LTR.avail) throw new Error(T("lst.webrtc." + LTR.reason, T("lst.webrtc_off", "WebRTC indisponible")));
    const Ctx = window.AudioContext || window.webkitAudioContext;
    LST.ctx = new Ctx({ sampleRate: 48000, latencyHint: "interactive" });
    LST.gain = LST.ctx.createGain(); LST.gain.connect(LST.ctx.destination); applyListenGain();
    const pc = LST.pc = new RTCPeerConnection();
    pc.addTransceiver("audio", { direction: "recvonly" });
    pc.ontrack = (ev) => {
      // a short jitter buffer (Chrome waits ~100 ms by default): listening is monitoring, not playback
      try { if ("jitterBufferTarget" in ev.receiver) ev.receiver.jitterBufferTarget = 40; else ev.receiver.playoutDelayHint = 0.04; } catch (e) { /* not supported */ }
      const ms = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
      // Chrome only feeds WebAudio from a remote WebRTC stream that is also attached to a media element
      const el = LST.el = document.createElement("audio"); el.muted = true; el.srcObject = ms; el.play().catch(() => {});
      LST.node = LST.ctx.createMediaStreamSource(ms); LST.node.connect(LST.gain);
    };
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((res) => { if (pc.iceGatheringState === "complete") return res();
      const t = setTimeout(res, 2000); pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); res(); } }); });
    const r = await fetch(LTR.info.whep_url, { method: "POST", headers: { "Content-Type": "application/sdp" }, body: pc.localDescription.sdp });
    if (r.status !== 201) { let code = "relay_failed"; try { code = (await r.json()).error || code; } catch (e) { /* not JSON */ }
      throw new Error(T("lst.webrtc." + code, T("lst.webrtc_off", "WebRTC indisponible"))); }
    LST.loc = r.headers.get("Location");
    await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
    LST.mode = "webrtc";
    LST.poll = setInterval(async () => {          // jitter buffer and losses, from the receiver's statistics
      if (!LST.pc) return;
      try { (await LST.pc.getStats()).forEach((x) => { if (x.type === "inbound-rtp" && x.kind === "audio") {
        LST.bufMs = x.jitterBufferEmittedCount ? 1000 * x.jitterBufferDelay / x.jitterBufferEmittedCount : 0;
        LST.under = x.packetsLost || 0; LST.dropped = x.concealedSamples || 0; } }); } catch (e) { /* closed */ }
    }, 500);
    pc.onconnectionstatechange = () => { if (["failed", "closed"].indexOf(pc.connectionState) >= 0 && LST.on) { LST.err = T("lst.ended", "Flux terminé"); listenStop(true); } };
  }
  async function listenStart() {
    if (LST.on) return;
    if (LTR.want === "webrtc") {
      LST.err = ""; LST.on = true; LST.under = 0; LST.dropped = 0; LST.bufMs = 0;
      try { await listenStartWebrtc(); } catch (e) { LST.err = String(e && e.message || e); listenStop(true); }
      lstSyncAll();
      return;
    }
    LST.err = ""; LST.on = true; LST.under = 0; LST.dropped = 0; LST.bufMs = 0;
    lstSyncAll();                                  // le bouton casque et le panneau suivent dès le départ
    LST.abort = new AbortController();
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      LST.ctx = new Ctx({ sampleRate: 48000, latencyHint: "interactive" });
      LST.gain = LST.ctx.createGain(); LST.gain.connect(LST.ctx.destination); applyListenGain();
      if (secure() && LST.ctx.audioWorklet) {
        try {
          await LST.ctx.audioWorklet.addModule(workletURL(LISTEN_WORKLET));
          LST.node = new AudioWorkletNode(LST.ctx, "ac-listen", { outputChannelCount: [2] });
          LST.node.port.onmessage = (e) => { LST.bufMs = e.data.n / 48; LST.under = e.data.u; LST.dropped = e.data.d; };
          LST.mode = "worklet";
        } catch (e) { LST.node = null; }
      }
      if (!LST.node) {
        LST.ring = new Ring(48000);
        LST.node = LST.ctx.createScriptProcessor(1024, 0, 2);
        const ring = LST.ring;                       // l'anneau de CE démarrage : un rappel tardif après l'arrêt ne lit pas null
        LST.node.onaudioprocess = (e) => ring.pull(e.outputBuffer.getChannelData(0), e.outputBuffer.getChannelData(1));
        LST.poll = setInterval(() => { LST.bufMs = LST.ring.n / 48; LST.under = LST.ring.under; LST.dropped = LST.ring.dropped; }, 250);
        LST.mode = "script";
      }
      LST.node.connect(LST.gain);
      const lbs = listenBus();
      const resp = await fetch(api(PATHS.listenStream) + (lbs ? "?bus=" + encodeURIComponent(lbs.id) : ""), { signal: LST.abort.signal, cache: "no-store" });
      if (!resp.ok || !resp.body) throw new Error("HTTP " + resp.status);
      const rd = resp.body.getReader();
      let carry = new Uint8Array(0);
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        let u8 = value;
        if (carry.length) { u8 = new Uint8Array(carry.length + value.length); u8.set(carry); u8.set(value, carry.length); }
        const n = u8.length - (u8.length % 4);
        carry = u8.slice(n);
        const dv = new DataView(u8.buffer, u8.byteOffset, n);
        const f = new Float32Array(n / 2);
        for (let i = 0; i < f.length; i++) f[i] = dv.getInt16(i * 2, true) / 32768;
        if (LST.mode === "worklet") LST.node.port.postMessage(f, [f.buffer]); else LST.ring.push(f);
      }
      if (LST.on) LST.err = T("lst.ended", "Flux terminé");
    } catch (e) {
      if (!(e && e.name === "AbortError")) LST.err = String(e && e.message || e);
    }
    listenStop(true);
  }
  function listenStop(keepErr) {
    LST.on = false;
    if (LST.loc) { fetch(LST.loc, { method: "DELETE" }).catch(() => {}); LST.loc = null; }      // the session first, then the peer
    if (LST.pc) { const pc = LST.pc; LST.pc = null; setTimeout(() => { try { pc.close(); } catch (e) { /* done */ } }, 300); }
    if (LST.el) { try { LST.el.srcObject = null; } catch (e) { /* done */ } LST.el = null; }
    if (LST.abort) { try { LST.abort.abort(); } catch (e) { /* done */ } LST.abort = null; }
    if (LST.poll) { clearInterval(LST.poll); LST.poll = null; }
    try { if (LST.node) LST.node.disconnect(); } catch (e) { /* done */ }
    try { if (LST.ctx) LST.ctx.close(); } catch (e) { /* done */ }
    LST.node = null; LST.ctx = null; LST.gain = null; LST.ring = null; LST.bufMs = 0;
    if (!keepErr) LST.err = "";
    lstSyncAll();
  }
  // The listening STAYS ON across a reload or a change of page (2026-10-17): the operator's intent (the Écouter
  // button) is remembered per console and replayed at mount. A browser — Safari on iPad first — refuses to start
  // audio without a gesture after a load: the stream is opened anyway and the FIRST touch anywhere resumes it
  // (said on screen), instead of hunting for the button again.
  const listenKey = () => "ac.listen.on." + VMID;
  function listenRemember(on) { try { localStorage.setItem(listenKey(), on ? "1" : "0"); } catch (e) { /* private window */ } }
  const listenWaiting = () => !!LST.on && LST.err === T("lst.tap_resume", "Touchez la page pour reprendre l'écoute");
  function listenResumeNow() {
    if (LST.ctx) LST.ctx.resume().catch(() => {});
    if (LST.el) LST.el.play().catch(() => {});
    if (listenWaiting()) LST.err = "";
    LST.resumedAt = Date.now();
    lstSyncAll();
  }
  function listenAutoResume() {
    let want = false;
    try { want = localStorage.getItem(listenKey()) === "1"; const v = parseFloat(localStorage.getItem("ac.listen.vol"));
      if (isFinite(v) || v === -Infinity) LST.vol = v; } catch (e) { /* private window */ }
    if (!want || PUBLIC) return;
    let tries = 0;
    const go = () => {
      if (!alive) return;
      if (!DOC && ++tries < 50) { setTimeout(go, 300); return; }     // listenBus() needs the document
      listenStart();
      let waits = 0;
      const check = () => {
        if (!alive || !LST.on) return;
        // flux non compressé : un contexte audio ; WebRTC (Opus) : un élément <audio> — Safari bloque l'un ou l'autre
        // sans geste. L'élément était ignoré : l'écoute WebRTC restait « active » et muette après un changement de page.
        if (!LST.ctx && !LST.el) { if (++waits < 25) setTimeout(check, 200); return; }
        const blocked = (LST.ctx && LST.ctx.state === "suspended") || (!!LST.el && LST.el.paused);
        if (!blocked) return;
        LST.err = T("lst.tap_resume", "Touchez la page pour reprendre l'écoute");
        lstSyncAll();
        // any gesture the browser counts as an activation resumes, a key as well as a touch (2026-10-18)
        const once = () => { ["pointerdown", "keydown"].forEach((t) => document.removeEventListener(t, once, true)); listenResumeNow(); };
        ["pointerdown", "keydown"].forEach((t) => document.addEventListener(t, once, true));
      };
      setTimeout(check, 400);
    };
    go();
  }
  // What this browser is HEARING, in the top bar on every page (window.BobiListen, layout.html): console, then the
  // monitoring and what feeds it (the PFL in hand, else the fallback). Several listenings are told apart there.
  function heardText() {
    const lb = listenBus(), l = listenState();
    const ids = l ? (l.pfl_strips || []).concat(l.pfl_buses || []) : [];
    const what = ids.length ? ((lb && lb.mode) || "pfl").toUpperCase() + " " + ids.map((i) => { const it = findItem(i); return it ? (it.o.label || i) : i; }).join(" · ")
      : (l && l.source === "fallback" ? busLabel(l.fallback) : T("listen.none", "rien"));
    return (lb ? (lb.label || lb.id) + " · " : "") + what;
  }
  function listenBadge() {
    const BL = window.BobiListen; if (!BL || PUBLIC || !VMID) return;
    const id = "audio_console:" + VMID;
    if (!LST.on) { BL.clear(id); return; }
    const wait = LST.ctx && LST.ctx.state === "suspended" ? T("lst.tap_resume", "Touchez la page pour reprendre l'écoute") : "";
    BL.set(id, ((STATE && STATE.hostname) || "Console") + " · " + heardText(), wait);
  }
  function applyListenGain() { if (LST.gain) LST.gain.gain.value = LST.muted ? 0 : dbToGain(LST.vol); }
  const listenLatencyMs = () => LST.ctx ? LST.bufMs + 1000 * ((LST.ctx.baseLatency || 0) + (LST.ctx.outputLatency || 0)) : 0;

  // Microphone talkback: 48 kHz mono int16, one POST every 40 ms (1920 frames), <= 6 in flight.
  // 40 ms et non 20 : chaque POST traverse l'orchestrateur (~10-15 ms mesurés sur banc) ; 25 req/s
  // tiennent là où 50 décrochaient (paquets perdus, sous-alimentation du tampon côté console).
  const MIC_FRAMES = 1920;
  const MIC = { armed: false, sending: false, ctx: null, stream: null, node: null, src: null, q: [], qn: 0, seq: 0, inflight: 0,
    sent: 0, dropped: 0, err: "", lastPeak: -120 };
  const talkActive = () => { for (const p of HELD) if (/\.mixminus_out\.talk$/.test(p)) return true; return TALK.latch; };
  const TALK = { latch: false };
  function micGate() {
    MIC.sending = talkActive();
    const tb = DOC && DOC.talkback;
    if (MIC.sending && tb && tb.input && tb.input.kind === "web" && !MIC.armed && !PUBLIC) micArm();
  }
  async function micArm() {
    if (MIC.armed || PUBLIC) return;
    MIC.err = "";
    if (!secure() || !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
      MIC.err = "secure"; if (MON.syncMic) MON.syncMic(); return;
    }
    MIC.armed = true;
    try {
      MIC.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      if (!MIC.armed) { MIC.stream.getTracks().forEach((t) => t.stop()); return; }
      MIC.ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      MIC.src = MIC.ctx.createMediaStreamSource(MIC.stream);
      let ok = false;
      if (MIC.ctx.audioWorklet) {
        try {
          await MIC.ctx.audioWorklet.addModule(workletURL(MIC_WORKLET));
          MIC.node = new AudioWorkletNode(MIC.ctx, "ac-mic", { numberOfOutputs: 0 });
          MIC.node.port.onmessage = (e) => micSamples(e.data);
          MIC.src.connect(MIC.node); ok = true;
        } catch (e) { MIC.node = null; }
      }
      if (!ok) {
        MIC.node = MIC.ctx.createScriptProcessor(1024, 1, 1);
        MIC.node.onaudioprocess = (e) => micSamples(new Float32Array(e.inputBuffer.getChannelData(0)));
        MIC.src.connect(MIC.node);
        const z = MIC.ctx.createGain(); z.gain.value = 0; MIC.node.connect(z); z.connect(MIC.ctx.destination);   // keeps the node pulled
      }
    } catch (e) {
      MIC.err = (e && e.name === "NotAllowedError") ? "denied" : String(e && e.message || e);
      micDisarm(true);
    }
    if (MON.syncMic) MON.syncMic();
  }
  function micDisarm(keepErr) {
    MIC.armed = false;
    try { if (MIC.node) MIC.node.disconnect(); } catch (e) { /* done */ }
    try { if (MIC.stream) MIC.stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* done */ }
    try { if (MIC.ctx) MIC.ctx.close(); } catch (e) { /* done */ }
    MIC.ctx = MIC.stream = MIC.node = MIC.src = null; MIC.q = []; MIC.qn = 0;
    if (!keepErr) MIC.err = "";
    if (MON.micMeter) MON.micMeter.set({ peak: [-120], rms: [-120] });
    if (MON.syncMic) MON.syncMic();
  }
  function micSamples(f32) {
    let pk = 0; for (let i = 0; i < f32.length; i++) { const a = Math.abs(f32[i]); if (a > pk) pk = a; }
    MIC.lastPeak = pk > 1e-6 ? 20 * Math.log10(pk) : -120;
    if (MON.micMeter) MON.micMeter.set({ peak: [MIC.lastPeak], rms: [MIC.lastPeak - 6] });
    if (!MIC.sending) { MIC.q = []; MIC.qn = 0; return; }
    const ratio = MIC.ctx ? MIC.ctx.sampleRate / 48000 : 1;
    let x = f32;
    if (Math.abs(ratio - 1) > 1e-3) {            // linear resample to 48 kHz
      const n = Math.floor(f32.length / ratio); x = new Float32Array(n);
      for (let i = 0; i < n; i++) { const p = i * ratio, k = Math.floor(p), fr = p - k; x[i] = f32[k] * (1 - fr) + (f32[k + 1] !== undefined ? f32[k + 1] : f32[k]) * fr; }
    }
    MIC.q.push(x); MIC.qn += x.length;
    while (MIC.qn >= MIC_FRAMES) {
      const pkt = new Int16Array(MIC_FRAMES); let fill = 0;
      while (fill < MIC_FRAMES) {
        const h = MIC.q[0], need = MIC_FRAMES - fill;
        const take = Math.min(need, h.length);
        for (let i = 0; i < take; i++) { const v = Math.max(-1, Math.min(1, h[i])); pkt[fill + i] = v < 0 ? v * 32768 : v * 32767; }
        fill += take; MIC.qn -= take;
        if (take === h.length) MIC.q.shift(); else MIC.q[0] = h.subarray(take);
      }
      micPost(pkt);
    }
  }
  function micPost(pkt) {
    const seq = MIC.seq++;
    if (MIC.inflight >= 6) { MIC.dropped++; return; }            // backlogged: drop, never queue
    MIC.inflight++;
    fetch(api(PATHS.talkStream) + "?seq=" + seq + "&ch=1", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: pkt.buffer })
      .then(() => { MIC.sent++; }).catch(() => { MIC.dropped++; }).finally(() => { MIC.inflight--; });
  }

  // ═══ ARRANGEMENTS / MONITOR ASSIGNMENT ═══════════════════════════════════════════════════════════
  // docs/chantiers/CONSOLE_MEMOIRES.md, « Répartitions par opérateur et monitoring » (2026-10-17).
  // MONITORING, server side (app/console_operator.py): the admin assigns a monitoring to a user; the operator
  // switches between that one and the console's default, nothing else. /me carries {monitor: {assigned, default,
  // current, choice}}; the browser falls back to its own memory (localStorage) only when the server call fails.
  // ARRANGEMENTS (app/console_layouts.py): ordered pages of strips / buses / VCAs at a page size, the rows layout
  // they carry, a master (9th fader) fixed whatever the page, and a « Rest » page COMPUTED here (never stored).
  let MONLOCAL = false;                                    // the server refused / failed: browser memory again
  const monServer = () => (!PUBLIC && !MONLOCAL && ME.monitor && ME.monitor.default !== undefined) ? ME.monitor : null;
  function monCurrentId() { const ms = monServer(); return ms ? ms.current : null; }
  // the monitorings the operator may pick: the default one and the one assigned to them (all of them offline)
  function monOptions(ls) {
    const ms = monServer();
    if (!ms) return ls;
    return ls.filter((b) => b.id === ms.default || b.id === ms.assigned);
  }
  const monIsDefault = (b, k) => { const ms = monServer(); return ms ? b.id === ms.default : k === 0; };
  function monPick(id) {                                   // true = handled by the server
    const ms = monServer();
    if (!ms || (id !== ms.default && id !== ms.assigned)) return false;
    const choice = id === ms.assigned ? "assigned" : "default";
    const u = orch("/monitor");
    if (!u) return false;
    fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ choice }) })
      .then((r) => r.json().then((j) => ({ r, j })))
      .then(({ r, j }) => {
        if (!r.ok) throw new Error(j.error_code || ("http_" + r.status));
        ME.monitor = j.monitor;
        if (LST.on) { listenStop(); listenStart(); }
        render();
      })
      .catch(() => { MONLOCAL = true; toastErr(T("mon.err_server", "Choix du monitoring non retenu par le serveur : gardé par ce navigateur")); pickMonitor(id); });
    return true;
  }

  // ── arrangements: storage ──
  // SHARING (2026-10-17): the server says which shared ones are offered to me (`offered`: to everybody, or to me by a
  // targeted share, directly or through a group), which personal ones other operators shared with me (`with_me`, read
  // only, `author`), and who has access to mine (`shares` {"<which>:<id>": [targets]}; none = me alone / everybody)
  const ARR = { mine: [], shared: [], with_me: [], offered: null, shares: {}, canShare: false, loaded: false, edit: null, page: 0,
    users: null, monAdmin: null, err: null, recips: null, share: null };
  const arrOffered = (a) => (ARR.offered ? ARR.offered.indexOf(a.id) >= 0 : a.for_user == null || a.for_user === ME.user_id);
  const arrAll = () => ARR.mine.concat(ARR.shared.filter(arrOffered), ARR.with_me);
  // « · partagée » / « · partagée par Léo » after a name (nothing for my own)
  const arrTag = (a) => (ARR.mine.indexOf(a) >= 0 ? "" : a.author ? " · " + fmt(T("arr.shared_by", "partagée par {who}"), { who: a.author.name || "" })
    : " · " + T("arr.shared_short", "partagée"));
  const arrSharesOf = (which, id) => ARR.shares[which + ":" + id] || [];
  async function loadArrangements() {
    const u = orch("/arrangements");
    if (!u) { ARR.loaded = true; return; }
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (r.ok) {
        const j = await r.json(); ARR.mine = j.mine || []; ARR.shared = j.shared || []; ARR.canShare = !!j.can_share;
        ARR.with_me = j.with_me || []; ARR.offered = Array.isArray(j.offered) ? j.offered : null; ARR.shares = j.shares || {};
      }
    } catch (e) { /* the whole console stays usable */ }
    ARR.loaded = true;
  }
  // POST / DELETE /arrangements/share (app/routes/console_zones_api.py), then the lists again
  async function arrShare(method, body, okText) {
    const u = orch("/arrangements/share");
    if (!u) return false;
    try {
      const r = await fetch(u, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { toastErr(T("arr.err." + (j.error_code || "share"), T("arr.err.share", "Partage refusé"))); return false; }
      await loadArrangements();
      if (okText) toastOk(okText);
      render();
      return j;
    } catch (e) { toastErr(T("arr.err.share", "Partage refusé")); return false; }
  }
  async function arrRecips() {
    try {
      const r = await fetch("/api/console-library/recipients", { cache: "no-store" });
      ARR.recips = r.ok ? await r.json() : { users: [], groups: [] };
    } catch (e) { ARR.recips = { users: [], groups: [] }; }
    render();
  }
  async function saveArrangements(which, list) {
    const u = orch("/arrangements");
    if (!u) return false;
    try {
      const r = await fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ which, arrangements: list }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { toastErr(T("arr.err." + (j.error_code || "save"), T("arr.err.save", "Répartition non enregistrée"))); return false; }
      ARR[which] = j.arrangements || [];
      return true;
    } catch (e) { toastErr(T("arr.err.save", "Répartition non enregistrée")); return false; }
  }

  // ── screen choice: « whole console » (default) / « my arrangement » / « my surface's » ──
  const scrKey = () => "ac_screen_" + VMID;
  function screenLocal() { try { const v = JSON.parse(localStorage.getItem(scrKey()) || "null"); return v && typeof v === "object" ? v : null; } catch (e) { return null; } }
  const screenChoice = () => screenLocal() || ME.screen || { mode: "all", arrangement: null };
  const surfaceArr = () => (ME.screen && ME.screen.surface) || null;
  async function setScreen(mode, arrangement) {
    const v = { mode, arrangement: arrangement || null };
    ARR.page = 0;
    // LIBRARIES (one shared with me by another operator is counted under its author's ref: not from here)
    if (mode === "mine" && arrangement && !ARR.with_me.some((a) => a.id === arrangement)) libUse("arrangement", arrangement, ARR.mine.some((a) => a.id === arrangement) ? "mine" : "shared");
    const local = () => { try { localStorage.setItem(scrKey(), JSON.stringify(v)); } catch (e) { /* private window */ } };
    if (screenLocal()) { local(); render(); return; }        // « propre à cet écran »
    const u = orch("/screen");
    if (!u) { local(); render(); return; }
    try {
      const r = await fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) ME.screen = j.screen;
      else toastErr(T("arr.err." + (j.error_code || "save"), T("arr.err.screen", "Choix de l'écran non retenu")));
    } catch (e) { local(); toastErr(T("arr.err.screen_local", "Serveur injoignable : choix gardé par cet écran")); }
    render();
  }
  function activeArrangement() {
    if (PUBLIC) return null;
    const s = screenChoice(), all = arrAll();
    if (s.mode === "surface") { const id = surfaceArr(); return (id && all.find((a) => a.id === id)) || null; }
    if (s.mode !== "mine") return null;
    // a chosen arrangement deleted since (or no longer offered): back to the whole console, never an empty screen
    return s.arrangement ? all.find((a) => a.id === s.arrangement) || null : all[0] || null;
  }
  // the rows layout the active arrangement carries (null = the operator's own layout choice)
  function arrRowsLayout() {
    const a = activeArrangement();
    return a && a.rows_layout ? layAll().find((l) => l.id === a.rows_layout) || null : null;
  }

  // ── resolution (mirror of console_operator.resolve_arrangement) ──
  function arrElems() {
    return [].concat((DOC.strips || []).map((o) => ({ t: "strip", o })), (DOC.buses || []).map((o) => ({ t: "bus", o })),
      (DOC.vcas || []).map((o) => ({ t: "vca", o })));
  }
  const arrKey = (k, id) => k + ":" + id;
  function arrResolve(a) {
    const els = arrElems(), by = {};
    els.forEach((e) => { by[arrKey(e.t, e.o.id)] = e; });
    const ps = a.page_size || 8;
    let master = null;
    // le master d'une répartition est une affaire de SURFACE (service des surfaces) : l'écran ne l'ajoute plus
    const placed = new Set(), pages = [];
    (a.pages || []).forEach((p, pi) => {
      // emplacements VIDES permis (2026-10-17) : un trou reste un trou (null) ; un élément disparu de la console est sauté
      const items = (p.items || []).map((it) => (it ? by[arrKey(it.kind, it.id)] || undefined : null)).filter((e) => e !== undefined);
      while (items.length && items[items.length - 1] === null) items.pop();
      items.forEach((e) => { if (e) placed.add(arrKey(e.t, e.o.id)); });
      const n = Math.ceil(items.length / ps);
      for (let k = 0; k < n; k++) pages.push({ name: p.name || fmt(T("arr.page_n", "Page {n}"), { n: pi + 1 }), part: n > 1 ? k + 1 : null, items: items.slice(k * ps, (k + 1) * ps) });
    });
    const mk_ = master ? arrKey(master.t, master.o.id) : null;
    const rest = els.filter((e) => !placed.has(arrKey(e.t, e.o.id)) && arrKey(e.t, e.o.id) !== mk_);
    for (let k = 0; k < rest.length; k += ps)
      pages.push({ name: T("arr.rest", "Reste"), rest: true, part: rest.length > ps ? k / ps + 1 : null, items: rest.slice(k, k + ps) });
    return { pages, master, unplaced: rest.length };
  }
  // what the Console view draws in arrangement mode: the current page, then the master
  function arrView() {
    const a = activeArrangement();
    if (!a || !DOC) return null;
    const R = arrResolve(a);
    if (!R.pages.length && !R.master) return null;        // nothing to show: the whole console instead of an empty screen
    if (ARR.page >= R.pages.length) ARR.page = Math.max(0, R.pages.length - 1);
    const pg = R.pages[ARR.page];
    const list = pg ? pg.items.slice() : [];
    if (R.master) list.push({ t: R.master.t, o: R.master.o, m: true });
    return { a, pages: R.pages, list };
  }
  const arrPageName = (p) => p.name + (p.part ? " · " + p.part : "");
  function arrPageBar(bar, AV) {
    const w = div("ac-arrbar", bar);
    w.setAttribute("role", "group"); w.setAttribute("aria-label", T("arr.pages", "Pages") + " · " + AV.a.name);
    const btn = (txt, aria, on, dis, fn) => { const b = document.createElement("button"); b.type = "button";
      b.className = "ac-arr-pg" + (on ? " on" : ""); b.textContent = txt; b.disabled = !!dis; b.setAttribute("aria-label", aria);
      if (on) b.setAttribute("aria-current", "page");
      b.addEventListener("click", fn); w.appendChild(b); };
    btn("◀", T("arr.prev", "Page précédente"), false, ARR.page <= 0, () => { ARR.page--; render(); });
    if (AV.pages.length > 5) { const p = AV.pages[ARR.page]; btn(arrPageName(p) + " · " + (ARR.page + 1) + "/" + AV.pages.length, arrPageName(p), true, false, () => {}); }
    else AV.pages.forEach((p, k) => btn(arrPageName(p), arrPageName(p), k === ARR.page, false, () => { ARR.page = k; render(); }));
    btn("▶", T("arr.next", "Page suivante"), false, ARR.page >= AV.pages.length - 1, () => { ARR.page++; render(); });
  }

  // ── Affichage tab: what this screen shows ──
  function renderScreenSettings(host) {
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("arr.screen_title", "Vue à l'écran")));
    const s = screenChoice(), surf = surfaceArr();
    const row = div("ac-arr-opts", sec);
    [["all", T("arr.mode_all", "Toute la console")], ["mine", T("arr.mode_mine", "Ma répartition")],
      ["surface", T("arr.mode_surface", "Celle de ma surface")]].forEach(([k, lab]) => {
      const b = document.createElement("button"); b.type = "button"; b.className = "ac-arr-opt" + (s.mode === k ? " on" : "");
      b.textContent = lab; b.setAttribute("aria-pressed", s.mode === k ? "true" : "false");
      b.disabled = PUBLIC || (k === "surface" && !surf) || (k === "mine" && !arrAll().length);
      if (k === "surface" && !surf) b.title = T("arr.no_surface", "Aucune surface ne vous est rattachée");
      if (k === "mine" && !arrAll().length) b.title = T("arr.none_yet", "Aucune répartition : créez-en une (onglet Répartitions)");
      b.addEventListener("click", () => setScreen(k, k === "mine" ? (s.arrangement || (arrAll()[0] || {}).id) : null));
      row.appendChild(b);
    });
    if (s.mode === "mine" && arrAll().length) {
      const cur = activeArrangement();
      const sel = mk("select", div("", sec), { label: T("arr.which", "Répartition"), value: cur ? cur.id : "",
        options: arrAll().map((a) => ({ value: a.id, label: a.name + arrTag(a) })) });
      sel.on("change", (v) => { if (v) setScreen("mine", v); });
    }
    const lr = div("ac-lay-el" + (screenLocal() ? " on" : ""), sec);
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.className = "ios-toggle"; cb.id = "ac-scr-local"; cb.checked = !!screenLocal();
    cb.addEventListener("change", () => {
      try { if (cb.checked) localStorage.setItem(scrKey(), JSON.stringify(screenChoice())); else localStorage.removeItem(scrKey()); } catch (e) { /* private window */ }
      ARR.page = 0; render();
    });
    const lab = document.createElement("label"); lab.htmlFor = cb.id; lab.textContent = T("arr.this_screen", "Propre à cet écran (sinon : mon choix, retrouvé sur tout écran)");
    lr.appendChild(cb); lr.appendChild(lab);
  }

  // ── Répartitions tab: mine, the shared ones, the editor ──
  const ARR_SIZES = [8, 12, 16, 24];
  function arrNew() { return { id: rid("r"), name: T("arr.new_name", "Ma répartition"), page_size: 8, pages: [{ name: null, items: [] }], rows_layout: null, master: null, for_user: null }; }
  function arrElemLabel(it) {
    const e = arrElems().find((x) => x.t === it.kind && x.o.id === it.id);
    if (!e) return it.id + " · " + T("arr.gone", "absent");
    return (e.o.label || e.o.id) + (e.t === "vca" ? " · VCA" : e.t === "bus" ? " · " + busKindLabel(e.o.kind) : "");
  }
  // The list only: an arrangement is BUILT in the « Tranches et bus » view, mode Répartition (ARRANGEMENT EDITOR
  // below) — by dragging the miniatures onto slots, never by picking strips one by one in a menu (2026-10-17).
  function renderArrangementsTab(host) {
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("arr.title", "Répartitions")));
    div("ac-zones-note", sec, esc(T("arr.note2", "Une répartition présente les tranches, bus et VCA dans l'ordre voulu, par pages. Elle se construit dans la vue Tranches et bus, en glissant les miniatures sur des emplacements. Ce qui n'est rangé nulle part tombe dans la page « Reste ». Le choix de la vue se fait dans l'onglet Affichage.")));
    const cur = activeArrangement();
    const group = (title, arr, which) => {
      div("ac-sec", sec, esc(title));
      if (!arr.length) { div("ac-zones-note", sec, esc(T("arr.empty", "Aucune."))); return; }
      arr.forEach((a) => {
        const line = div("ac-arr-line", sec);
        const n = (a.pages || []).reduce((t, p) => t + (p.items || []).filter(Boolean).length, 0);
        const who = arrSharesOf(which, a.id).map((x) => x.label).join(", ");
        const access = which === "with_me" ? fmt(T("arr.shared_by", "partagée par {who}"), { who: (a.author || {}).name || "" })
          : who ? fmt(T("arr.access_to", "Accès : {who}"), { who }) : which === "shared" ? T("arr.access_all", "Accès : tous les opérateurs") : "";
        div("ac-lay-item" + (cur && cur.id === a.id ? " sel" : ""), line, '<span class="ac-lay-name">' + esc(a.name) + '</span><span class="ac-lay-desc">'
          + esc(fmt(T("arr.desc", "{p} page(s) de {s} · {n} élément(s)"), { p: (a.pages || []).length, s: a.page_size, n }) + (access ? " · " + access : "")) + "</span>");
        if (which !== "shared" || arrOffered(a)) cfgBtn(line, T("arr.use", "Afficher"), () => setScreen("mine", a.id), "ok");
        cfgBtn(line, which === "mine" || (which === "shared" && ARR.canShare) ? T("are.edit_in", "Modifier dans Tranches et bus") : T("are.view_in", "Voir dans Tranches et bus"),
          () => areOpen(which, a.id));
      });
    };
    group(T("arr.mine", "Mes répartitions"), ARR.mine, "mine");
    group(T("arr.shared", "Partagées"), ARR.canShare ? ARR.shared : ARR.shared.filter(arrOffered), "shared");
    if (ARR.with_me.length) group(T("arr.with_me", "Partagées avec moi"), ARR.with_me, "with_me");
    if (!PUBLIC) cfgBtn(div("ac-mon-row", sec), "+ " + T("arr.create", "Nouvelle répartition"), () => { areOpen("mine", null); areCreate(); }, "ok");
  }
  const toastOk = (m) => TOAST(m, "success");

  // ── Opérateurs tab (admin, `settings.edit`; hidden for the others) ──
  async function loadOperatorData() {
    const u = orch("/monitors");
    if (!u) return;
    ARR.err = null;
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (r.status === 403) ARR.err = "forbidden"; else if (!r.ok) ARR.err = "http_" + r.status; else ARR.monAdmin = await r.json();
      if (!ARR.users) { const g = await fetch("/api/user-groups", { cache: "no-store" }); if (g.ok) ARR.users = (await g.json()).users || []; }
    } catch (e) { ARR.err = "network"; }
  }
  async function monAdminPut(body) {
    const u = orch("/monitors");
    if (!u) return;
    try {
      const r = await fetch(u, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) toastErr(T("arr.err." + (j.error_code || "save"), T("mon.err_assign", "Attribution refusée")));
      else ARR.monAdmin = j;
    } catch (e) { toastErr(T("mon.err_assign", "Attribution refusée")); }
    await fetchMe(); render();
  }
  // ═══ LATENCIES — Réglages › Latences (2026-10-18, lecture seule) ═══════════════════════════════════════════════
  // « Est-ce qu'on affiche quelque part les différentes latences ? » : elles l'étaient, mais en sept endroits. Ici, d'où
  // vient le total de CHAQUE sortie : base de la console (bloc + marge de lecture) + traitements sur le chemin + calage
  // (retard ajouté pour s'aligner sur la sortie la plus tardive de son groupe), puis la liste des éléments qui ajoutent
  // de la latence. Source : GET /latency (console_model.latency_detail, le même plan que le moteur).
  const LATV = { data: null, at: 0, busy: false, q: "", f: "all" };
  function latOutLabel(oid) {
    const [a, b] = String(oid).split("/");
    const n = (DOC && findIn(DOC, a)) || null, nm = n ? (n.label || n.id) : a;
    if (!b) return nm;
    if (b === "mixminus_out") return nm + " · " + T("lat.nminus", "retour N-1");
    const d = n && (n.direct_outs || []).find((x) => x.id === b);
    if (d) return nm + " · " + (d.label || T("lat.direct", "sortie directe"));
    const e = n && (n.chain || []).find((x) => x.id === b);
    return nm + " · " + (e ? insName(n, e) : b);
  }
  // ── LATENCE DE BASE (2026-10-18). Bloc B + marge de lecture M : la part de latence que paie CHAQUE sortie, avant tout
  // traitement. Réglable par console, mais c'est un réglage à coût (plus de calcul par seconde, moins de tolérance aux
  // sources en retard) : il vit ici, derrière une fenêtre qui dit ce que chaque choix implique, avec l'alerte en direct
  // si des blocs arrivent en retard ou des lectures à sec depuis le changement. Source : GET /latency (base, health).
  function renderBaseLatency(sec, L, ms) {
    const b = L.base || {}, h = L.health || {}, B = b.B || L.B, M = b.M != null ? b.M : L.M;
    div("ac-zones-title", sec, esc(T("lat.base_title", "Latence de base")));
    const cur = (b.presets || []).find((p) => p.B === B && p.M === M);
    div("ac-zones-note", sec, esc(fmt(T("lat.base_now", "Bloc de {b} ({bms}) + marge de lecture de {m} ({mms}) = {t} sur chaque sortie, avant les traitements."),
      { b: B, bms: ms(B), m: M, mms: ms(M), t: ms(B + M) }) + " " + (cur ? T("lat.preset." + cur.id, cur.id) : T("lat.preset.custom", "Réglage personnalisé"))
      + (b.is_default ? " · " + T("lat.base_default", "réglage par défaut") : "")));
    // TEMPS DE CALCUL (2026-11-07, demande utilisateur : « le temps de process et l'attente, on peut les afficher indépendamment ? ») :
    // la base n'est faite que d'ATTENTES (bloc = accumuler B échantillons, marge = laisser les sources écrire) ; le calcul
    // se fait pendant que le bloc suivant s'accumule et n'ajoute rien à la latence — il doit seulement tenir dans le bloc.
    // Mesuré par le fil audio : /state cpu.compute_ms (moyenne) et sched.done_us (fin de bloc depuis l'échéance).
    const cl = div("ac-zones-note", sec);
    cl.setAttribute("role", "status");
    const paintCompute = () => {
      const c = (STATE && STATE.cpu) || {}, sd = ((STATE && STATE.sched) || {}).done_us || {};
      if (c.compute_ms == null) { cl.textContent = ""; return; }
      const over = sd.p999 != null && sd.p999 / 1000 > B * 1000 / (L.fs || 48000);
      cl.className = "ac-zones-note" + (over ? " ac-zgrants-err" : "");
      cl.textContent = fmt(T("lat.compute", "Temps de calcul mesuré : {avg} en moyenne, bloc terminé en {p} pour 99,9 % des blocs (au pire {mx}) — il se fait pendant que le bloc suivant s'accumule et n'ajoute rien à la latence ; il doit seulement rester sous la durée du bloc ({b})."),
        { avg: num(c.compute_ms, { unit: "ms", precision: 2 }), p: sd.p999 != null ? num(sd.p999 / 1000, { unit: "ms", precision: 2 }) : "—",
          mx: sd.max != null ? num(sd.max / 1000, { unit: "ms", precision: 2 }) : "—", b: ms(B) });
    };
    paintCompute(); TEXTS.push(paintCompute);
    if (!b.is_default && h.blocks > 0) {
      const bad = (h.late || 0) + (h.dry || 0) > 0;
      const line = div("ac-zones-note" + (bad ? " ac-zgrants-err" : ""), sec);
      line.setAttribute("role", "status");
      let txt = fmt(T("lat.health", "Depuis le changement ({s}) : {late} bloc(s) en retard, {dry} lecture(s) à sec."),
        { s: num(h.since_s / 60, { unit: "min", precision: 0 }), late: h.late || 0, dry: h.dry || 0 });
      if (h.late) txt += " " + T("lat.health_late", "Le cœur de la console ne tient pas ce bloc : revenez à un bloc plus grand.");
      if (h.dry) txt += " " + fmt(T("lat.health_dry", "Une source écrit trop tard pour cette marge ({f}) : augmentez la marge."), { f: (h.dry_flows || []).join(", ") });
      line.textContent = txt;
    }
    if (!PUBLIC) cfgBtn(div("ac-mon-row", sec), T("lat.base_change", "Changer…"), () => baseLatencyDialog(L, ms));
  }
  function baseLatencyDialog(L, ms) {
    const b = L.base || {}, ttl = T("lat.base_title", "Latence de base");
    const ov = div("ac-tm-dlg", document.body);
    ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-label", ttl);
    const close = () => ov.remove();
    ov.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); close(); } });
    ov.addEventListener("pointerdown", (ev) => { if (ev.target === ov) close(); });
    const box = div("ac-tm-dlg-in", ov), head = div("ac-tm-dlg-h", box);
    div("ac-tm-title", head, esc(ttl));
    div("ac-top-sp", head);
    const x = document.createElement("button"); x.type = "button"; x.className = "ac-fiche-btn ac-tm-btn"; x.textContent = "✕";
    x.setAttribute("aria-label", T("close", "Fermer")); x.addEventListener("click", close); head.appendChild(x);
    div("ac-zones-note", box, esc(T("lat.base_intro", "Chaque sortie paie un bloc (la console calcule par paquets d'échantillons) plus une marge de lecture (le temps laissé aux sources pour écrire avant que la console les lise). Les deux se réduisent, au prix de plus de calcul et de moins de tolérance aux sources en retard.")));
    const presets = b.presets || [];
    let pick = presets.find((p) => p.B === (b.B || L.B) && p.M === (b.M != null ? b.M : L.M)) || null;
    const list = div("ac-cores-opts", box);
    const draw = () => {
      list.innerHTML = "";
      presets.forEach((p) => {
        const o = document.createElement("label"); o.className = "ac-cores-opt" + (pick === p ? " on" : "");
        const rb = document.createElement("input"); rb.type = "radio"; rb.name = "ac-baselat"; rb.checked = pick === p;
        rb.addEventListener("change", () => { pick = p; draw(); });
        o.appendChild(rb);
        const t = document.createElement("span"); t.className = "ac-cores-opt-t";
        t.innerHTML = "<b>" + esc(T("lat.preset." + p.id, p.id) + " — " + fmt(T("lat.preset_sum", "{t} ({b} + {m})"), { t: ms(p.B + p.M), b: ms(p.B), m: ms(p.M) }))
          + "</b><br>" + esc(T("lat.preset." + p.id + "_when", "")) + "<br>" + esc(T("lat.preset." + p.id + "_cost", ""));
        o.appendChild(t); list.appendChild(o);
      });
    };
    draw();
    div("ac-zones-note", box, esc(T("lat.base_apply_note", "Le changement est une modification de structure : chaque sortie saute de la différence (confirmation demandée), le son continue. Surveillez ensuite cet onglet : blocs en retard ou lectures à sec y sont signalés en direct.")));
    const row = div("ac-mon-row", box);
    cfgBtn(row, T("cancel", "Annuler"), close);
    cfgBtn(row, T("lat.base_apply", "Appliquer"), async () => {
      if (!pick) { close(); return; }
      const p = pick, dflt = b.default || {};
      close();
      await editStructure((nd) => {
        nd.block_samples = p.B;
        if (p.M === dflt.M) delete nd.read_margin_samples; else nd.read_margin_samples = p.M;   // défaut : champ absent
      }, ttl);
      LATV.at = 0;
    }, "danger");
  }
  function renderLatencyTab(host) {
    const bsec = div("ac-mon-sec", host);           // LATENCE DE BASE (bloc + marge), réglable : rempli quand /latency est là
    renderAlignPanel(div("ac-mon-sec", host), true);   // groupes de calage et leur délai de lecture : le MÊME panneau
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("lat.title", "Latences des sorties")));
    div("ac-zones-note", sec, esc(T("lat.note", "Total = base de la console (un bloc + la marge de lecture) + traitements sur le chemin + calage. Le calage retarde une sortie alignée pour qu'elle parte en phase avec la plus tardive de son groupe ; une sortie minimale n'en a pas.")));
    div("ac-zones-note", sec, esc(T("lat.direct_note", "Un bus direct n'a pas un seul chiffre : chaque source y arrive avec la latence de son chemin. On donne la plus rapide et la plus lente, puis chaque source.")));
    if (!LATV.data || Date.now() - LATV.at > 5000) {
      if (!LATV.busy) { LATV.busy = true; getJSON("/latency").then((r) => { LATV.data = r; LATV.at = Date.now(); }).catch(() => { LATV.data = LATV.data || { error: true }; })
        .finally(() => { LATV.busy = false; if (alive && VIEW === "settings" && CFGP.tab === "latency") render(); }); }
      if (!LATV.data) { div("ac-zones-note", sec, esc(T("loading", "Chargement…"))); return; }
    }
    const L = LATV.data;
    if (L.error || !L.outputs) { div("ac-zgrants-err", sec, esc(T("lat.err", "Latences indisponibles"))); return; }
    const fs = L.fs || 48000, ms = (n) => num(n * 1000 / fs, { unit: "ms", precision: 1 });
    renderBaseLatency(bsec, L, ms);
    const table = (host2, heads, numCols) => {
      const w = div("ac-stab-wrap", host2), tb = document.createElement("table"); tb.className = "ac-stab"; w.appendChild(tb);
      const hr = tb.createTHead().insertRow();
      heads.forEach((h, i) => { const th = document.createElement("th"); th.scope = "col"; th.textContent = h; if (numCols.indexOf(i) >= 0) th.className = "ac-stab-num"; hr.appendChild(th); });
      return tb.createTBody();
    };
    const multi = new Set(Object.values(L.groups || {})).size > 1;
    // RECHERCHE ET FILTRE (2026-10-18) : sur le nom de la sortie, et par genre — le tableau se repeint seul, le champ
    // garde le focus (pas de rendu complet à chaque frappe)
    const tools = div("ac-stab-tools", sec);
    const q = document.createElement("input");
    q.type = "search"; q.className = "ac-zinput ac-stab-q"; q.placeholder = T("lat.search", "Rechercher une sortie"); q.setAttribute("aria-label", q.placeholder);
    q.value = LATV.q || ""; tools.appendChild(q);
    const fl = div("ac-stab-filters", tools); fl.setAttribute("role", "radiogroup"); fl.setAttribute("aria-label", T("lat.filter", "Filtrer"));
    const FILTERS = [["all", T("lat.f_all", "Toutes")], ["aligned", T("lat.f_aligned", "Alignées")], ["minimal", T("lat.f_minimal", "Minimales")],
      ["direct", T("lat.f_direct", "Directes")],
      ["pad", T("lat.f_pad", "Avec calage")], ["path", T("lat.f_path", "Avec traitements")]];
    const fbtn = {};
    FILTERS.forEach(([k, lab]) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-plug-cat"; b.setAttribute("role", "radio");
      b.textContent = lab; b.addEventListener("click", () => { LATV.f = k; paint(); }); fl.appendChild(b); fbtn[k] = b; });
    const count = div("ac-zones-note", sec);
    const body = table(sec, [T("lat.col_out", "Sortie"), T("lat.col_mode", "Mode")].concat(multi ? [T("lat.col_group", "Groupe")] : [])
      .concat([T("lat.col_block", "Bloc"), T("lat.col_margin", "Marge"), T("lat.col_path", "Traitements"), T("lat.col_pad", "Calage"), T("lat.col_total", "Total")]),
      multi ? [3, 4, 5, 6, 7] : [2, 3, 4, 5, 6]);
    // la base en DEUX attentes distinctes (2026-11-07) : le bloc (accumuler B échantillons) et la marge (laisser les
    // sources écrire) — le temps de calcul, lui, n'y est pas (cf. renderBaseLatency)
    const blk = L.B || 0, mrg = L.M || 0, base = blk + mrg;
    const all = Object.keys(L.outputs).sort((x, y) => latOutLabel(x).localeCompare(latOutLabel(y)));
    const keep = (oid) => {
      const o = L.outputs[oid], f = LATV.f || "all", txt = (LATV.q || "").trim().toLowerCase();
      if (txt && latOutLabel(oid).toLowerCase().indexOf(txt) < 0) return false;
      const gs = Object.keys(o.latency || {});
      if (f === "aligned" || f === "minimal" || f === "direct") return o.mode === f;
      if (f === "pad") return gs.some((G) => o.latency[G] - base - ((o.path || {})[G] || 0) > 0);
      if (f === "path") return gs.some((G) => ((o.path || {})[G] || 0) > 0);
      return true;
    };
    function paint() {
      body.innerHTML = "";
      Object.keys(fbtn).forEach((k) => { const on = (LATV.f || "all") === k; fbtn[k].className = "ac-plug-cat" + (on ? " on" : ""); fbtn[k].setAttribute("aria-checked", on ? "true" : "false"); });
      const shown = all.filter(keep);
      count.textContent = fmt(T("lat.count", "{n} sortie(s) sur {t}"), { n: shown.length, t: all.length });
      shown.forEach(row);
    }
    q.addEventListener("input", () => { LATV.q = q.value; paint(); });
    const modeName = (m) => m === "aligned" ? T("lat.aligned", "alignée") : m === "direct" ? T("lat.direct_mode", "directe") : T("lat.minimal", "minimale");
    function row(oid) {
      const o = L.outputs[oid], gs = Object.keys(o.latency || {});
      if (o.sources) { directRows(oid, o); return; }
      gs.forEach((G, gi) => {
        const r = body.insertRow(), tot = o.latency[G], path = (o.path || {})[G] || 0, pad = Math.max(0, tot - base - path);
        const c0 = r.insertCell(); c0.textContent = gi === 0 ? latOutLabel(oid) : "";
        r.insertCell().textContent = gi === 0 ? modeName(o.mode) : "";
        if (multi) r.insertCell().textContent = G;
        [blk, mrg, path, pad].forEach((n) => { const c = r.insertCell(); c.className = "ac-stab-num"; c.textContent = n ? ms(n) : "—"; });
        const ct = r.insertCell(); ct.className = "ac-stab-num ac-stab-strong"; ct.textContent = ms(tot);
      });
    }
    // DIRECT bus (2026-10-18): one line for the bus (fastest–slowest), then one per source, the slowest named — the
    // bus has no single figure any more. Sources: GET /latency outputs[oid].sources (the engine's own plan).
    function directRows(oid, o) {
      const r = body.insertRow(), sn = o.slowest && DOC && findIn(DOC, o.slowest);
      r.insertCell().textContent = latOutLabel(oid) + (o.slowest && o.min !== o.max
        ? " · " + fmt(T("lat.slowest", "plus lente : {s}"), { s: sn ? (sn.label || sn.id) : o.slowest }) : "");
      r.insertCell().textContent = modeName(o.mode);
      if (multi) r.insertCell().textContent = "";
      [blk, mrg, 0, 0].forEach((v) => { const c = r.insertCell(); c.className = "ac-stab-num"; c.textContent = v ? ms(v) : "—"; });
      const ct = r.insertCell(); ct.className = "ac-stab-num ac-stab-strong";
      ct.textContent = o.min != null && o.min !== o.max ? ms(o.min) + " – " + ms(o.max) : ms(o.max != null ? o.max : Math.max(...Object.values(o.latency)));
      const VIA = { pfl: "PFL", afl: "AFL", fallback: T("lat.via_fallback", "repli"), send: "" };
      o.sources.slice().sort((a, b) => Math.max(...Object.values(b.latency)) - Math.max(...Object.values(a.latency))).forEach((x) => {
        const n = DOC && findIn(DOC, x.id), tot = Math.max(...Object.values(x.latency));
        const rr = body.insertRow(); rr.className = "ac-stab-sub";
        rr.insertCell().textContent = "   ↳ " + (n ? (n.label || n.id) : x.id) + (VIA[x.via] ? " · " + VIA[x.via] : "");
        rr.insertCell().textContent = x.id === o.slowest && o.min !== o.max ? T("lat.sources", "source") + " ▲" : T("lat.sources", "source");
        if (multi) rr.insertCell().textContent = Object.keys(x.latency).join(", ");
        [blk, mrg, tot - base, 0].forEach((v) => { const c = rr.insertCell(); c.className = "ac-stab-num"; c.textContent = v ? ms(v) : "—"; });
        const c = rr.insertCell(); c.className = "ac-stab-num"; c.textContent = ms(tot);
      });
    }
    paint();
    const warns = (L.warnings || []).filter((w) => w.code === "dual_path");
    if (warns.length) {
      const sw = div("ac-mon-sec", host);
      div("ac-zones-title", sw, esc(T("lat.dual_title", "Chemins doubles vers un bus direct")));
      warns.forEach((w) => {
        const b = DOC && findIn(DOC, w.bus), n = DOC && findIn(DOC, w.origin);
        div("ac-zgrants-err", sw, esc(fmt(T("lat.dual", "⚠ {s} atteint {b} par deux chemins ({l}) : filtre en peigne. Retirez un des chemins ou repassez le bus en minimal."),
          { s: n ? (n.label || n.id) : w.origin, b: b ? (b.label || b.id) : w.bus, l: w.latencies.map(ms).join(" / ") })));
      });
    }
    const sec2 = div("ac-mon-sec", host);
    div("ac-zones-title", sec2, esc(T("lat.elements", "Ce qui ajoute de la latence")));
    const ids = Object.keys(L.elements || {});
    if (!ids.length) { div("ac-zones-note", sec2, esc(T("lat.no_elements", "Aucun traitement n'ajoute de latence : seule la base de la console compte."))); return; }
    div("ac-zones-note", sec2, esc(T("lat.elements_note", "Toucher une ligne ouvre l'ordre du signal de la tranche ou du bus.")));
    const b2 = table(sec2, [T("lat.col_where", "Tranche / bus"), T("lat.col_el", "Élément"), T("lat.col_lat", "Latence")], [2]);
    ids.forEach((id) => {
      const n = DOC && findIn(DOC, id);
      (L.elements[id] || []).forEach((e) => {
        const r = b2.insertRow(); r.className = "ac-stab-link"; r.tabIndex = 0; r.setAttribute("role", "button");
        r.insertCell().textContent = n ? (n.label || n.id) : id;
        r.insertCell().textContent = e.type === "plugin" ? pluginName(e.uri) : e.kind === "insert" ? (n ? insName(n, e) : T("lat.insert", "Insert")) : MOD_LABEL(e.type || e.kind);
        const c = r.insertCell(); c.className = "ac-stab-num";
        // retard d'EFFET (module Retard non compensé) : dit ici, hors du calcul — il décale sa tranche, pas les sorties
        c.textContent = e.effect_samples ? fmt(T("lat.effect", "{d} · effet, hors calcul"), { d: ms(e.effect_samples) + " (" + e.effect_samples + ")" })
          : ms(e.samples) + " (" + e.samples + ")";
        const go = () => setView("chain", id);
        r.addEventListener("click", go);
        r.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); go(); } });
      });
    });
  }

  function renderOperatorsTab(host) {
    if (!ARR.monAdmin && !ARR.err) { loadOperatorData().then(() => { if (alive && VIEW === "settings") render(); }); div("ac-zones-note", host, esc(T("loading", "Chargement…"))); return; }
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("ops.monitors", "Monitoring des opérateurs")));
    div("ac-zones-note", sec, esc(T("ops.monitors_note", "Chaque opérateur bascule entre le monitoring qui lui est attribué et celui de la console, rien d'autre. Sa surface le suit.")));
    if (ARR.err) { div("ac-zgrants-err", sec, esc(ARR.err === "forbidden" ? fmt(T("err.perm", "Droit manquant : {p}"), { p: "settings.edit" }) : T("err.grants", "Attributions indisponibles"))); return; }
    const M = ARR.monAdmin, ls = M.listens || [];
    // TABLES (2026-10-18, « c'est pas très joli cette page, on peut faire ça sous forme de tableau ? ») : une ligne par
    // opérateur, le libellé de la colonne une seule fois en tête, au lieu d'un libellé au-dessus de chaque menu
    const sel = (label, value, options, onChange) => {
      const x = document.createElement("select"); x.className = "ac-zinput ac-stab-sel"; x.setAttribute("aria-label", label);
      options.forEach((o) => { const op = document.createElement("option"); op.value = o.value; op.textContent = o.label; if (o.value === value) op.selected = true; x.appendChild(op); });
      x.addEventListener("change", () => onChange(x.value));
      return x;
    };
    const table = (host2, heads) => {
      const w = div("ac-stab-wrap", host2), tb = document.createElement("table"); tb.className = "ac-stab"; w.appendChild(tb);
      const hr = tb.createTHead().insertRow();
      heads.forEach((h) => { const th = document.createElement("th"); th.scope = "col"; th.textContent = h; hr.appendChild(th); });
      return tb.createTBody();
    };
    if (!ls.length) { div("ac-zones-note", sec, esc(T("mon.no_listen", "Aucun bus d'écoute dans cette console (kind « listen »)."))); }
    else {
      const busOpts = ls.map((b) => ({ value: b.id, label: b.label || b.id }));
      const body = table(sec, [T("ops.col_user", "Opérateur"), T("ops.assigned", "Monitoring attribué")]);
      const r0 = body.insertRow(); r0.className = "ac-stab-default";
      r0.insertCell().textContent = T("ops.default", "Monitoring de la console (par défaut)");
      r0.insertCell().appendChild(sel(T("ops.default", "Monitoring de la console (par défaut)"), M.default || "",
        [{ value: "", label: T("ops.default_first", "— le premier") + " · " + (ls[0].label || ls[0].id) }].concat(busOpts), (v) => monAdminPut({ default: v || null })));
      (ARR.users || []).forEach((usr) => {
        const r = body.insertRow(), nm = usr.label || ("#" + usr.id);
        r.insertCell().textContent = nm;
        r.insertCell().appendChild(sel(nm + " · " + T("ops.assigned", "Monitoring attribué"), (M.assigned || {})[String(usr.id)] || "",
          [{ value: "", label: T("ops.none", "— aucun (celui de la console)") }].concat(busOpts), (v) => monAdminPut({ user_id: usr.id, bus: v || null })));
      });
      if (!ARR.users) div("ac-zones-note", sec, esc(T("ops.no_users", "Liste des utilisateurs indisponible")));
    }
    // shared arrangements, per operator
    const sh = div("ac-mon-sec", host);
    div("ac-zones-title", sh, esc(T("ops.arrangements", "Répartitions partagées")));
    if (!ARR.canShare) { div("ac-zones-note", sh, esc(fmt(T("err.perm", "Droit manquant : {p}"), { p: "console.build" }))); return; }
    if (!ARR.shared.length) { div("ac-zones-note", sh, esc(T("ops.no_shared", "Aucune répartition partagée : partagez-en une depuis l'onglet Répartitions."))); return; }
    // à qui chacune est proposée : tous, ou des utilisateurs / groupes précis (ex-`for_user`, un seul utilisateur) — réglé
    // dans le panneau « Partager… » de l'éditeur, le même que pour une répartition personnelle
    const body2 = table(sh, [T("ops.col_arr", "Répartition"), T("ops.col_who", "Proposée à"), ""]);
    ARR.shared.forEach((a) => {
      const r = body2.insertRow();
      const who = arrSharesOf("shared", a.id).map((x) => x.label).join(", ");
      r.insertCell().textContent = a.name;
      r.insertCell().textContent = who || T("ops.for_all", "Tous les opérateurs");
      const c = r.insertCell(); c.className = "ac-stab-act";
      cfgBtn(c, T("arr.share_open", "Partager…"), () => {
        ARE.more = true; ARE.share = true; ARE.sharePick = new Set(); ARE.shareQ = "";
        if (!ARR.recips) arrRecips();
        areOpen("shared", a.id);
      });
    });
  }

  // ═══ ARRANGEMENT EDITOR — view « Tranches et bus », mode « Répartition » ═══════════════════════════════════════
  // Asked by the operator (2026-10-17): « il faut que ça se fasse en glisser-déposer depuis une vue globale, et pas
  // en sélectionnant une par une les tranches dans un menu ». The global view shows every strip, bus and VCA as a
  // miniature; the editor beside it shows the PAGES as grids of `page_size` SLOTS.
  // The model has no holes (a page is a list of items, app/console_layouts.py): an empty slot past the last item
  // means « at the end of the page », and removing an item closes the gap.
  // Gestures, mouse AND finger (the iPad is the reference): DRAG with pointer events (mouse: 6 px; finger: long
  // press), or TAP-TAP (tap a miniature, then a slot — the cart machine's gesture). From the global view a drop
  // OVERWRITES from the slot aimed at (a group fills the next slots, past the end it extends the page); slot onto
  // slot MOVES (SWAPS when the target is taken); a slot dropped outside the pages is REMOVED. Every gesture is
  // saved at once (PUT /arrangements) and can be undone for a few seconds from a banner in the page.
  const ARE = { on: false, which: "mine", id: null, sel: [], multi: false, arm: null, confirm: false, renaming: false,
    undo: null, undoT: null, hint: null, q: Promise.resolve(), last: {}, share: false, sharePick: null, shareQ: "" };
  const ARE_MAX = 128;                                     // MAX_PAGE_ITEMS (app/console_layouts.py)
  const areKey = (it) => it.kind + ":" + it.id;
  const areItem = (key) => { const i = key.indexOf(":"); return { kind: key.slice(0, i), id: key.slice(i + 1) }; };
  const areCopy = (it) => ({ kind: it.kind, id: it.id });

  // ── the gestures, on one arrangement (pure: the node guard calls them) ── false = nothing changed
  function arePlace(A, items, pi, idx) {                   // from the global view: overwrite from the slot aimed at
    const p = A.pages[pi];
    if (!p || !items.length) return false;
    let k = idx, done = 0;
    items.forEach((it) => {
      if (k >= ARE_MAX) return;
      while (p.items.length < k) p.items.push(null);      // emplacements vides permis : on peut viser n'importe quelle case
      p.items[k] = areCopy(it); done++;
      k++;
    });
    areTrim(p);
    return done > 0;
  }
  function areMove(A, from, to) {                          // slot -> slot: move, or swap when the target is taken
    const ps = A.pages[from.page], pt = A.pages[to.page];
    if (!ps || !pt || !ps.items[from.idx] || to.idx >= ARE_MAX) return false;
    if (ps === pt && from.idx === to.idx) return false;
    while (pt.items.length <= to.idx) pt.items.push(null);
    const t = pt.items[to.idx] || null;                     // occupé : échange ; libre : déplacement, la case quittée reste VIDE
    pt.items[to.idx] = ps.items[from.idx]; ps.items[from.idx] = t;
    areTrim(ps); areTrim(pt);
    return true;
  }
  function areRemove(A, pi, idx) {
    const p = A.pages[pi];
    if (!p || !p.items[idx]) return false;
    p.items[idx] = null;                                    // la case devient vide, les suivantes ne bougent pas
    areTrim(p);
    return true;
  }
  function areTrim(p) { while (p.items.length && !p.items[p.items.length - 1]) p.items.pop(); }
  function areFill(A, pi, items) {                         // « Remplir la page avec la sélection »: the page = the selection
    const p = A.pages[pi];
    if (!p || !items.length) return false;
    p.items = items.slice(0, ARE_MAX).map(areCopy);
    return true;
  }
  function areClear(A, pi) {
    const p = A.pages[pi];
    if (!p || !p.items.some(Boolean)) return false;
    p.items = [];
    return true;
  }
  // where a drag would land: info from the DOM ({slot:[pi, idx]} | {master} | {inside} | {out}) → {kind, ok, page, idx}
  function areResolve(A, src, n, info) {
    if (!A || !info) return null;
    if (info.slot) {
      const pi = info.slot[0], p = A.pages[pi];
      if (!p) return null;
      const idx = info.slot[1];                               // toute case est une cible, trous permis
      if (src.from === "slot" && src.page === pi && idx === src.idx) return null;
      return { kind: "slot", page: pi, idx, ok: idx < ARE_MAX };
    }
    if (info.master) return { kind: "master", ok: n === 1 };
    if (info.out && src.from === "slot") return { kind: "out", ok: true };
    return null;
  }

  // ── the arrangement being edited, the selection, saving ──
  function areLists() {                                    // [{which, a, ro}]: mine, the shared ones, then those shared with me
    const sh = ARR.canShare ? ARR.shared : ARR.shared.filter(arrOffered);
    return ARR.mine.map((a) => ({ which: "mine", a, ro: false })).concat(sh.map((a) => ({ which: "shared", a, ro: !ARR.canShare })),
      ARR.with_me.map((a) => ({ which: "with_me", a, ro: true })));     // read only, even with console.build: it is someone's own
  }
  function areCur() {
    const L = areLists();
    const c = L.find((x) => x.which === ARE.which && x.a.id === ARE.id) || L[0] || null;
    if (c) { ARE.which = c.which; ARE.id = c.a.id; }
    return c;
  }
  function areSelItems() {                                 // the selection, in the console's order
    return arrElems().filter((e) => ARE.sel.indexOf(arrKey(e.t, e.o.id)) >= 0).map((e) => ({ kind: e.t, id: e.o.id }));
  }
  function areUndoShow(text, fn) {
    ARE.undo = { text, fn };
    clearTimeout(ARE.undoT);
    ARE.undoT = setTimeout(() => { ARE.undo = null; if (alive && ARE.on && VIEW === "config") render(); }, 8000);
  }
  // fn(list) edits a copy of ARR[which]; shown at once, then PUT. Gestures are queued: their PUTs leave in order.
  function areSave(which, label, fn) {
    const prev = clone(ARR[which] || []), list = clone(prev);
    if (fn(list) === false) { render(); return false; }
    ARR[which] = list; ARE.last[which] = list; ARE.arm = null; ARE.hint = null;
    render();
    ARE.q = ARE.q.then(() => saveArrangements(which, list)).then((ok) => {
      if (!ok) ARR[which] = prev;                          // the toast said why
      else {
        if (ARE.last[which] !== list) ARR[which] = ARE.last[which];   // a newer gesture is on its way: keep showing it
        if (label) areUndoShow(label, () => { ARE.undo = null; areSave(which, null, (l) => { l.splice(0, l.length, ...clone(prev)); }); });
      }
      render();
      return ok;
    });
    return true;
  }
  function areEdit(label, fn) {                            // a gesture on the current arrangement
    const C = areCur();
    if (!C || C.ro) return false;
    return areSave(C.which, label, (list) => { const A = list.find((x) => x.id === C.a.id); return A ? fn(A, list) : false; });
  }
  function areOpen(which, id) {                            // from Réglages › Répartitions: straight into the mode
    ARE.on = true; ARE.which = which; ARE.id = id; ARE.sel = []; ARE.arm = null; ARE.confirm = false; ARE.renaming = false;
    CFG.page = "strips";
    setView("config");
  }
  function areCreate() {
    const a = arrNew();
    a.name = T("arr.new_name", "Ma répartition") + (ARR.mine.length ? " " + (ARR.mine.length + 1) : "");
    ARE.which = "mine"; ARE.id = a.id; ARE.renaming = true;
    areSave("mine", T("are.u_create", "Répartition créée"), (l) => { l.push(a); });
  }

  // ── tap-tap: tap a miniature (or a slot), then a slot ──
  function areTapMini(key, e) {
    ARE.arm = null; ARE.hint = null;
    const i = ARE.sel.indexOf(key);
    if (ARE.multi || (e && (e.shiftKey || e.ctrlKey || e.metaKey))) { if (i >= 0) ARE.sel.splice(i, 1); else ARE.sel.push(key); }
    else ARE.sel = i >= 0 && ARE.sel.length === 1 ? [] : [key];
    render();
  }
  function areTapSlot(pi, idx) {
    const C = areCur();
    if (!C || C.ro) return false;
    const p = C.a.pages[pi];
    if (!p) return false;
    if (ARE.arm) {
      const f = ARE.arm;
      ARE.arm = null;
      if (f.page === pi && f.idx === idx) { render(); return false; }
      if (!areResolve(C.a, { from: "slot", page: f.page, idx: f.idx }, 1, { slot: [pi, idx] })) { render(); return false; }
      return areEdit(p.items[idx] ? T("are.u_swap", "Emplacements échangés") : T("are.u_move", "Élément déplacé"), (A) => areMove(A, f, { page: pi, idx }));
    }
    if (ARE.sel.length) {
      const items = areSelItems();
      ARE.sel = [];
      return areEdit(fmt(T("are.u_place", "{n} élément(s) placé(s)"), { n: items.length }), (A) => arePlace(A, items, pi, idx));
    }
    if (p.items[idx]) { ARE.arm = { page: pi, idx }; render(); return true; }
    ARE.hint = "pick"; render();
    return false;
  }
  function areTapMaster() {
    const C = areCur();
    if (!C || C.ro) return false;
    let it = null;
    if (ARE.arm) { const p = C.a.pages[ARE.arm.page]; it = p && p.items[ARE.arm.idx]; }
    else if (ARE.sel.length === 1) it = areSelItems()[0];
    else { ARE.hint = ARE.sel.length ? "one" : "pick"; render(); return false; }
    ARE.arm = null; ARE.sel = [];
    return !!it && areEdit(T("are.u_master", "Master changé"), (A) => { A.master = areCopy(it); });
  }

  // ── drag (pointer events: mouse, pen, finger after a long press) ──
  let ADR = null;
  function areHit(x, y) {
    const h = document.elementFromPoint(x, y);
    if (!h || !h.closest) return { out: true };
    const s = h.closest("[data-are-slot]");
    if (s) { const v = s.dataset.areSlot.split(":"); return { slot: [Number(v[0]), Number(v[1])] }; }
    if (h.closest("[data-are-master]")) return { master: true };
    if (h.closest(".ac-are-pages")) return { inside: true };
    return { out: true };
  }
  function areDraggable(el, src, onTap) {
    el.classList.add("ac-pdrag");
    el.addEventListener("touchmove", (ev) => { if (ADR) ev.preventDefault(); }, { passive: false });
    el.addEventListener("keydown", (ev) => { if (ev.target === el && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); onTap(ev); } });
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ADR || PD || DRAG) return;
      if (ev.target !== el && ev.target.closest && ev.target.closest("button")) return;   // the ✕ of a slot
      const x0 = ev.clientX, y0 = ev.clientY, touch = ev.pointerType !== "mouse";
      let timer = src && touch ? setTimeout(() => begin(ev), 350) : null, moved = false;
      const begin = (e) => { timer = null; areDragStart(el, src, e); };
      const move = (e) => {
        if (!ADR) {
          const d = Math.hypot(e.clientX - x0, e.clientY - y0);
          if (!touch && src && d > 6) begin(e);
          else if (touch && d > 10) { if (timer) clearTimeout(timer); timer = null; moved = true; }
          return;
        }
        e.preventDefault(); areDragMove(e);
      };
      const end = (e, cancel) => {
        window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cc);
        if (timer) clearTimeout(timer);
        if (ADR) { areDragEnd(cancel); el.addEventListener("click", (c) => { c.stopPropagation(); c.preventDefault(); }, { capture: true, once: true }); }
        else if (!cancel && !moved) onTap(e);
      };
      const up = (e) => end(e, false), cc = (e) => end(e, true);
      window.addEventListener("pointermove", move, { passive: false });
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cc);
    });
  }
  function areDragStart(el, src, e) {
    const C = areCur();
    if (!C || C.ro) return;
    let items;
    if (src.from === "pal") items = ARE.sel.indexOf(src.key) >= 0 ? areSelItems() : [areItem(src.key)];
    else { const it = (C.a.pages[src.page] || { items: [] }).items[src.idx]; items = it ? [it] : []; }
    if (!items.length) return;
    const names = items.map(areShort);
    const ghost = div("ac-ghost ctl-dragging ac-are-ghost", document.body);
    ghost.textContent = names.slice(0, 4).join(", ") + (names.length > 4 ? " … (" + names.length + ")" : "");
    const esc_ = (ev) => { if (ev.key === "Escape") areDragEnd(true); };
    window.addEventListener("keydown", esc_);
    ADR = { src, items, ghost, el, esc: esc_, tgt: null, names };
    el.classList.add("ac-pdrag--lift");
    areDragMove(e);
  }
  function areDragMark(t) {
    if (!ELV) return;
    ELV.querySelectorAll(".ac-are-over, .ac-are-bad").forEach((x) => x.classList.remove("ac-are-over", "ac-are-bad"));
    let n = null;
    if (t && t.kind === "slot") n = ELV.querySelector('[data-are-slot="' + t.page + ":" + t.idx + '"]');
    else if (t && t.kind === "master") n = ELV.querySelector("[data-are-master]");
    if (n) n.classList.add(t.ok ? "ac-are-over" : "ac-are-bad");
    ADR.ghost.classList.toggle("ac-are-ghost--bad", !!t && !t.ok);
    ADR.ghost.classList.toggle("ac-are-ghost--out", !!t && t.kind === "out");
  }
  function areDragMove(e) {
    if (!ADR) return;
    ADR.ghost.style.left = (e.clientX + 14) + "px"; ADR.ghost.style.top = (e.clientY + 10) + "px";
    const C = areCur();
    ADR.tgt = C ? areResolve(C.a, ADR.src, ADR.items.length, areHit(e.clientX, e.clientY)) : null;
    areDragMark(ADR.tgt);
    const base = ADR.names.slice(0, 4).join(", ") + (ADR.names.length > 4 ? " … (" + ADR.names.length + ")" : "");
    ADR.ghost.textContent = ADR.tgt && ADR.tgt.kind === "out" ? T("are.drop_remove", "Retirer de la page") + " · " + base
      : ADR.tgt && !ADR.tgt.ok ? T("are.drop_bad", "Impossible ici") + " · " + base : base;
  }
  function areDragEnd(cancel) {
    if (!ADR) return;
    const d = ADR;
    areDragMark(null);
    ADR = null;
    window.removeEventListener("keydown", d.esc);
    d.ghost.remove(); d.el.classList.remove("ac-pdrag--lift");
    const t = d.tgt;
    if (cancel || !t || !t.ok) { if (t && !t.ok) { ARE.hint = t.kind === "master" ? "one" : "full"; render(); } return; }
    if (t.kind === "out") { areEdit(T("are.u_remove", "Élément retiré"), (A) => areRemove(A, d.src.page, d.src.idx)); return; }
    if (t.kind === "master") { areEdit(T("are.u_master", "Master changé"), (A) => { A.master = areCopy(d.items[0]); }); return; }
    if (d.src.from === "slot") {
      const C = areCur(), taken = C && !!C.a.pages[t.page].items[t.idx];
      areEdit(taken ? T("are.u_swap", "Emplacements échangés") : T("are.u_move", "Élément déplacé"), (A) => areMove(A, { page: d.src.page, idx: d.src.idx }, { page: t.page, idx: t.idx }));
      return;
    }
    if (ARE.sel.length && d.items.length > 1) ARE.sel = [];
    areEdit(fmt(T("are.u_place", "{n} élément(s) placé(s)"), { n: d.items.length }), (A) => arePlace(A, d.items, t.page, t.idx));
  }

  // ── drawing ──
  function areElem(it) { return arrElems().find((x) => x.t === it.kind && x.o.id === it.id) || null; }
  function areShort(it) {
    const e = areElem(it);
    if (!e) return it.id;
    return e.t === "vca" ? (e.o.label || e.o.id) : shortOf(e.o);
  }
  function areTag(e) {                                     // what sits above the name: number / bus kind / VCA
    if (e.t === "strip") return String((DOC.strips || []).indexOf(e.o) + 1);
    return e.t === "bus" ? busKindLabel(e.o.kind) : "VCA";
  }
  function areBtn(host, txt, fn, opts) {
    opts = opts || {};
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-arr-opt" + (opts.on ? " on" : "") + (opts.cls ? " " + opts.cls : "");
    b.textContent = txt; b.disabled = !!opts.dis;
    if (opts.aria) { b.setAttribute("aria-label", opts.aria); b.title = opts.aria; }
    if (opts.on !== undefined) b.setAttribute("aria-pressed", opts.on ? "true" : "false");
    b.addEventListener("click", fn);
    host.appendChild(b);
    return b;
  }
  // hook from renderConfig: the toggle in the toolbar; true = the mode drew the view
  function areConfig(box, head) {
    // choix EXPLICITE (2026-10-17 : un bouton « Répartition » seul ne se comprenait pas) : la répartition générale = la
    // console telle qu'elle est (ses tranches et bus, dans son ordre) ; les personnalisées = les pages par opérateur
    const seg = div("ac-are-seg", head);
    seg.setAttribute("role", "tablist");
    const go = (on) => { if (ARE.on === on) return; ARE.on = on; ARE.sel = []; ARE.arm = null; ARE.confirm = false; render(); };
    areBtn(seg, T("are.general", "Répartition générale"), () => go(false),
      { on: !ARE.on, aria: T("are.general_t", "La console elle-même : ses tranches et ses bus, dans son ordre") });
    areBtn(seg, T("are.custom", "Répartitions personnalisées"), () => go(true),
      { on: ARE.on, aria: T("are.mode_t", "Construire une répartition en glissant les miniatures sur des emplacements") });
    if (!ARE.on) return false;
    renderLabelLinks(head);                                // les libellés servent aussi aux répartitions personnalisées
    const wrap = div("ac-are", box);
    const C = areCur();
    arePalette(div("ac-are-pal", wrap), C);
    areEditor(div("ac-are-ed", wrap), C);
    return true;
  }
  function arePalette(host, C) {
    const placed = {};                                     // key -> ["1", "3", "M"]
    if (C) {
      C.a.pages.forEach((p, pi) => p.items.forEach((it) => { if (!it) return; const k = areKey(it), l = placed[k] = placed[k] || []; if (l.indexOf(String(pi + 1)) < 0) l.push(String(pi + 1)); }));
      if (C.a.master && C.a.master.kind !== "monitor") { const k = areKey(C.a.master); (placed[k] = placed[k] || []).push("M"); }
    }
    const tools = div("ac-are-tools", host);
    iconBtn(tools, "multi", T("are.multi", "Sélection multiple"), () => { ARE.multi = !ARE.multi; if (!ARE.multi && ARE.sel.length > 1) ARE.sel = []; render(); }, ARE.multi);
    if (ARE.sel.length) {
      div("ac-are-count", tools, esc(fmt(T("multi.count", "{n} sélectionnée(s)"), { n: ARE.sel.length })));
      areBtn(tools, T("cfg.unselect", "Désélectionner"), () => { ARE.sel = []; render(); });
    }
    div("ac-cfg-hint", tools, esc(ARE.multi ? T("are.multi_hint", "Touchez les miniatures à ajouter, puis glissez-en une, ou touchez un emplacement.")
      : T("are.pal_hint", "Glissez une miniature sur un emplacement, ou touchez-la puis touchez l'emplacement. Maj+clic : plusieurs.")));
    const groups = [[T("cfg.strips", "Tranches"), "strip", DOC.strips || []],
      [T("cfg.buses", "Bus"), "bus", BUS_ORDER.reduce((o, k) => o.concat((DOC.buses || []).filter((b) => b.kind === k)), [])
        .concat((DOC.buses || []).filter((b) => BUS_ORDER.indexOf(b.kind) < 0))],
      ["VCA", "vca", DOC.vcas || []]];
    groups.forEach(([title, t, list]) => {
      if (!list.length) return;
      div("ac-sec", host, esc(title + " · " + list.length));
      const row = div("ac-are-row", host);
      list.forEach((o) => {
        const key = arrKey(t, o.id), e = { t, o }, sel = ARE.sel.indexOf(key) >= 0, where = placed[key];
        const m = div("ac-mini ac-are-mini ac-are-mini--" + t + (o.width === 2 ? " ac-mini--st" : "") + (sel ? " sel" : "")
          + (where ? " ac-are-mini--placed" : "") + (canOperate(o.id) ? "" : " ac-st--dim"), row);
        if (t !== "vca") m.dataset.id = o.id;
        m.dataset.areKey = key; m.tabIndex = 0; m.setAttribute("role", "button");
        m.setAttribute("aria-pressed", sel ? "true" : "false");
        const lab = (o.label || o.id) + (where ? " · " + fmt(T("are.placed_on", "placée : {p}"), { p: where.join(", ") }) : "");
        m.setAttribute("aria-label", lab); m.title = lab;
        div("ac-mini-n", m, esc(areTag(e)));
        if (t !== "vca") meterInto(m, t, o);
        div("ac-mini-name", m).textContent = t === "vca" ? (o.label || o.id) : shortOf(o);
        if (t === "strip") stateBar(m, () => stripKey(o)); else if (t === "bus") stateBar(m, () => busKey(o));
        if (where) div("ac-are-badge", m, esc(where.join("·")));
        areDraggable(m, C && !C.ro ? { from: "pal", key } : null, (ev) => areTapMini(key, ev));
      });
    });
  }
  // ── « Partager… » : à tous, à des utilisateurs / groupes, qui y a accès, retirer (2026-10-17) ──
  // Same vocabulary and storage as the tool memories (library_shares, app/console_layouts.py). Mine: « to all » = a COPY
  // joins the shared list (console.build, as before), to people = its author; shared: « to all » = restriction lifted,
  // to people = reserved to them, « no longer shared » = back into my own (console.build). Rows of 44 px, a search past
  // 8 recipients; ticking and searching do NOT redraw the view (the focus stays where the finger is).
  function areSharePanel(host, C) {
    const title = fmt(T("arr.share_title", "Partager « {n} »"), { n: C.a.name });
    const f = div("ac-are-share", host);
    f.setAttribute("role", "region"); f.setAttribute("aria-label", title);
    const head = div("ac-are-share-head", f);
    div("ac-sec", head, esc(title));
    areBtn(head, T("close", "Fermer"), () => { ARE.share = false; render(); });
    const body = { which: C.which, id: C.a.id };
    const cur = arrSharesOf(C.which, C.a.id);
    const gtag = (k) => (k === "group" ? T("arr.group_tag", "Groupe") + " · " : "");
    // 1. who has access, and withdrawing a share
    div("ac-scn-flab", f, esc(T("arr.who_access", "Qui y a accès")));
    const acc = div("ac-are-share-list", f);
    if (C.which === "mine") div("ac-are-share-who", acc, esc(T("arr.access_me", "Vous, son auteur")));
    else if (!cur.length) div("ac-are-share-who", acc, esc(T("arr.access_all_ops", "Tous les opérateurs de la console")));
    cur.forEach((s) => {
      const r = div("ac-are-share-row", acc);
      div("ac-are-share-who", r, esc(gtag(s.subject_kind) + s.label));
      areBtn(r, T("arr.unshare", "Retirer"), () => arrShare("DELETE", Object.assign({ subject_kind: s.subject_kind, subject_id: s.subject_id }, body),
        fmt(T("arr.unshared_ok", "Partage retiré : {who}"), { who: s.label })),
      { cls: "ac-are-danger", aria: fmt(T("arr.unshare_t", "Retirer le partage avec {who}"), { who: s.label }) });
    });
    // 2. every operator of the console
    div("ac-scn-flab", f, esc(T("arr.to_all", "À tous les opérateurs de la console")));
    const all = div("ac-are-acts", f);
    if (!ARR.canShare) div("ac-zones-note", all, esc(fmt(T("arr.to_all_perm", "Partager à tous demande le droit {p}."), { p: "console.build" })));
    else if (C.which === "mine") {
      areBtn(all, T("arr.share_all", "Partager à tous"), () => arrShare("POST", Object.assign({ to: "all" }, body), T("arr.shared_ok", "Répartition partagée")), { cls: "ac-are-ok" });
      div("ac-zones-note", all, esc(T("arr.share_all_note", "Une copie rejoint les répartitions partagées ; la vôtre reste à vous.")));
    } else {
      if (cur.length) areBtn(all, T("arr.open_all", "Rendre accessible à tous"), () => arrShare("POST", Object.assign({ to: "all" }, body), T("arr.opened_ok", "Accessible à tous les opérateurs")), { cls: "ac-are-ok" });
      areBtn(all, T("arr.unshare_all", "Ne plus partager (la reprendre dans les miennes)"), async () => {
        if (await arrShare("DELETE", Object.assign({ to: "all" }, body), T("arr.unshared_all_ok", "Reprise dans vos répartitions"))) { ARE.which = "mine"; ARE.share = false; render(); }
      }, { cls: "ac-are-danger" });
    }
    // 3. given users / groups
    div("ac-scn-flab", f, esc(C.which === "shared" ? T("arr.to_people_shared", "Réserver à des utilisateurs ou des groupes") : T("arr.to_people", "À des utilisateurs ou des groupes")));
    div("ac-zones-note", f, esc(C.which === "shared" ? T("arr.restrict_note", "Réservée à ces personnes, elle n'est plus proposée aux autres opérateurs.")
      : T("arr.people_note", "Elles la voient, l'affichent et peuvent la copier dans les leurs, sans la modifier.")));
    const R = ARR.recips;
    if (!R) { div("ac-zones-note", f, esc(T("loading", "Chargement…"))); return; }
    const taken = new Set(cur.map((s) => s.subject_kind + ":" + s.subject_id));
    const cands = [].concat((R.groups || []).map((g) => ({ k: "group", id: g.id, label: g.label, sub: fmt(T("arr.members", "{n} membre(s)"), { n: g.members }) })),
      (R.users || []).map((u) => ({ k: "user", id: u.id, label: u.label }))).filter((x) => !taken.has(x.k + ":" + x.id));
    if (!cands.length) { div("ac-zones-note", f, esc(T("arr.no_recips", "Personne d'autre à qui la partager."))); return; }
    const pick = ARE.sharePick || (ARE.sharePick = new Set());
    const rows = [];
    if (cands.length > 8) {
      const q = document.createElement("input");
      q.type = "search"; q.className = "ac-zinput ac-tm-search"; q.maxLength = 60; q.value = ARE.shareQ || "";
      q.placeholder = T("arr.search", "Rechercher un utilisateur ou un groupe"); q.setAttribute("aria-label", q.placeholder);
      q.addEventListener("input", () => { ARE.shareQ = q.value; const s = q.value.trim().toLowerCase(); rows.forEach((r) => { r.el.hidden = !!s && r.txt.indexOf(s) < 0; }); });
      f.appendChild(q);
    }
    const list = div("ac-are-share-pick", f);
    list.setAttribute("role", "group"); list.setAttribute("aria-label", T("arr.to_people", "À des utilisateurs ou des groupes"));
    const go = div("ac-are-acts", f);
    const btn = areBtn(go, "", async () => {
      const users = [], groups = [];
      pick.forEach((k) => { const i = k.indexOf(":"); (k.slice(0, i) === "group" ? groups : users).push(Number(k.slice(i + 1))); });
      if (!users.length && !groups.length) return;
      if (await arrShare("POST", Object.assign({ users, groups }, body), T("arr.shared_people_ok", "Partage enregistré"))) { pick.clear(); render(); }
    }, { cls: "ac-are-ok" });
    const sync = () => { btn.textContent = fmt(T("arr.share_sel", "Partager avec la sélection ({n})"), { n: pick.size }); btn.disabled = !pick.size; };
    const s0 = (ARE.shareQ || "").trim().toLowerCase();
    cands.forEach((x) => {
      const key = x.k + ":" + x.id, txt = (x.label || "").toLowerCase();
      const row = div("ac-lay-el ac-are-share-opt" + (pick.has(key) ? " on" : ""), list);
      const cb = document.createElement("input"); cb.type = "checkbox"; cb.id = "ac-arsh-" + VMID + "-" + x.k + "-" + x.id; cb.checked = pick.has(key);
      cb.addEventListener("change", () => { if (cb.checked) pick.add(key); else pick.delete(key); row.classList.toggle("on", cb.checked); sync(); });
      const lab = document.createElement("label"); lab.htmlFor = cb.id; lab.textContent = gtag(x.k) + x.label + (x.sub ? " (" + x.sub + ")" : "");
      row.appendChild(cb); row.appendChild(lab);
      row.hidden = !!s0 && txt.indexOf(s0) < 0;
      rows.push({ el: row, txt });
    });
    sync();
  }
  function areEditor(host, C) {
    // en-tête COMPACT (2026-10-17 : « pas très esthétique ») : le choix de la répartition, « Nouvelle » et « Afficher à
    // l'écran » sur une ligne ; les gestes rares (renommer, partager, copier, supprimer) derrière « ⋯ »
    const top = div("ac-are-head", host);
    const L = areLists();
    // une rangée de BOUTONS, un par répartition (2026-10-17) : le menu déroulant ouvrait le menu natif du navigateur par-
    // dessus le nôtre ; il y a peu de répartitions, un toucher suffit (comme pour les pages)
    if (L.length) {
      const chips = div("ac-are-chips", top);
      chips.setAttribute("role", "tablist"); chips.setAttribute("aria-label", T("arr.which", "Répartition"));
      L.forEach((x) => {
        const on = !!C && C.which === x.which && C.a.id === x.a.id;
        const b = areBtn(chips, x.a.name + arrTag(x.a), () => {
          if (on) return;
          ARE.which = x.which; ARE.id = x.a.id; ARE.arm = null; ARE.confirm = false; ARE.renaming = false; ARE.more = false; ARE.share = false; render();
        }, { on });
        b.setAttribute("role", "tab"); b.setAttribute("aria-selected", on ? "true" : "false");
      });
    }
    areBtn(top, "+ " + T("are.new", "Nouvelle"), areCreate);
    // pas de « Afficher à l'écran » ici (2026-10-17) : le menu de la barre de la vue Console fait ce choix
    if (C) areBtn(top, "⋯", () => { ARE.more = !ARE.more; render(); }, { on: !!ARE.more, aria: T("are.more", "Autres actions sur cette répartition") });
    const acts = div("ac-are-acts", host);
    acts.hidden = !(C && ARE.more);
    if (C && !C.ro) {
      areBtn(acts, T("are.rename", "Renommer"), () => { ARE.renaming = !ARE.renaming; ARE.confirm = false; render(); }, { on: ARE.renaming });
    }
    // « Partager… » (2026-10-17) : un panneau dans la page — à tous, à des utilisateurs / groupes, qui y a accès, retirer
    if (C && (C.which === "mine" || (C.which === "shared" && ARR.canShare))) areBtn(acts, T("arr.share_open", "Partager…"), () => {
      ARE.share = !ARE.share; ARE.confirm = false; ARE.renaming = false; ARE.sharePick = new Set(); ARE.shareQ = "";
      if (ARE.share && !ARR.recips) arrRecips();
      render();
    }, { on: !!ARE.share });
    if (C && C.ro) areBtn(acts, T("arr.copy_mine", "Copier dans les miennes"), () => {
      const c = Object.assign(clone(C.a), { id: rid("r"), for_user: null });
      delete c.author;
      ARE.which = "mine"; ARE.id = c.id;
      areSave("mine", T("are.u_copy", "Répartition copiée dans les vôtres"), (l) => { l.push(c); });
    });
    if (C && !C.ro) areBtn(acts, T("arr.delete", "Supprimer"), () => { ARE.confirm = !ARE.confirm; ARE.renaming = false; render(); }, { cls: "ac-are-danger" });
    if (ARE.undo) {
      const u = div("ac-are-undo", host);
      u.setAttribute("role", "status"); u.setAttribute("aria-live", "polite");
      div("ac-are-undo-txt", u, esc(ARE.undo.text));
      const fn = ARE.undo.fn;
      areBtn(u, T("are.undo", "Annuler"), () => { clearTimeout(ARE.undoT); fn(); });
    }
    if (!C) { div("ac-zones-note", host, esc(T("are.none", "Aucune répartition : créez-en une avec « Nouvelle »."))); return; }
    const A = C.a;
    if (ARE.renaming && !C.ro) {
      const f = div("ac-are-form", host);
      const nm = document.createElement("input"); nm.type = "text"; nm.maxLength = 60; nm.className = "ac-zinput"; nm.value = A.name || "";
      nm.setAttribute("aria-label", T("arr.name", "Nom"));
      f.appendChild(nm);
      const go = () => { const v = nm.value.trim(); if (!v) { toastErr(T("arr.err.no_name", "Donnez un nom à la répartition")); return; }
        ARE.renaming = false; areEdit(T("are.u_rename", "Répartition renommée"), (X) => { if (X.name === v) return false; X.name = v; }); };
      nm.addEventListener("keydown", (ev) => { if (ev.key === "Enter") go(); else if (ev.key === "Escape") { ARE.renaming = false; render(); } });
      areBtn(f, T("are.ok", "Valider"), go, { cls: "ac-are-ok" });
      areBtn(f, T("cancel", "Annuler"), () => { ARE.renaming = false; render(); });
      setTimeout(() => { try { nm.focus(); nm.select(); } catch (e) { /* gone */ } }, 0);
    }
    if (ARE.confirm && !C.ro) {
      const f = div("ac-are-form ac-are-confirm", host);
      f.setAttribute("role", "alertdialog");
      div("", f, esc(fmt(T("are.confirm_del", "Supprimer « {n} » ? Un écran qui l'affiche revient à toute la console."), { n: A.name })));
      areBtn(f, T("arr.delete", "Supprimer"), () => { ARE.confirm = false; const which = C.which, id = A.id;
        areSave(which, fmt(T("are.u_delete", "« {n} » supprimée"), { n: A.name }), (l) => { const i = l.findIndex((x) => x.id === id); if (i < 0) return false; l.splice(i, 1); }); }, { cls: "ac-are-danger" });
      areBtn(f, T("cancel", "Annuler"), () => { ARE.confirm = false; render(); });
    }
    if (ARE.share && ARE.more && C.which !== "with_me") areSharePanel(host, C);
    if (C.ro) div("ac-zones-note", host, esc(C.which === "with_me"
      ? fmt(T("are.ro_with_me", "Partagée par {who} : lecture seule. Copiez-la dans les vôtres pour l'adapter."), { who: (C.a.author || {}).name || "" })
      : fmt(T("are.ro", "Répartition partagée : modifiable avec le droit {p}. Copiez-la dans les vôtres pour l'adapter."), { p: "console.build" })));
    // page size, rows layout, master (the same controls as before)
    const set = div("ac-are-set", host);
    const sz = mk("buttons", div("", set), { label: T("arr.page_size", "Tranches par page"), value: String(A.page_size),
      options: ARR_SIZES.concat(ARR_SIZES.indexOf(A.page_size) < 0 ? [A.page_size] : []).map((n) => ({ value: String(n), label: String(n) })) });
    sz.on("change", (v) => { const n = parseInt(v, 10); if (n) areEdit(T("are.u_size", "Taille de page changée"), (X) => { if (X.page_size === n) return false; X.page_size = n; }); });
    const rl = mk("select", div("", set), { label: T("arr.rows_layout", "Vue des tranches"), value: A.rows_layout || "",
      options: [{ value: "", label: T("arr.rows_mine", "— celle de l'opérateur") }].concat(layAll().map((l) => ({ value: l.id, label: layName(l) }))) });
    rl.on("change", (v) => areEdit(T("are.u_rows", "Vue des tranches changée"), (X) => { if ((X.rows_layout || null) === (v || null)) return false; X.rows_layout = v || null; }));
    // pas de « master / fader fixe » ici (2026-10-17) : c'est une propriété de la SURFACE (une surface à 8 + 1 faders),
    // réglée dans le service des surfaces quand on lui affecte une répartition — pas de la répartition
    if (C.ro) { sz.setDisabled(true); rl.setDisabled(true); }
    // what is armed / what to do next
    if (ARE.arm || ARE.sel.length || ARE.hint) {
      const h = div("ac-are-armed", host);
      h.setAttribute("role", "status");
      let txt;
      if (ARE.arm) { const it = (A.pages[ARE.arm.page] || { items: [] }).items[ARE.arm.idx]; txt = fmt(T("are.armed_slot", "« {n} » pris : touchez un autre emplacement (échange s'il est occupé)."), { n: it ? areShort(it) : "" }); }
      else if (ARE.sel.length) txt = fmt(T("are.armed_sel", "{n} élément(s) en main : touchez l'emplacement de départ."), { n: ARE.sel.length });
      else txt = ARE.hint === "one" ? T("are.hint_one", "Le master reçoit un seul élément.") : ARE.hint === "full" ? T("are.hint_full", "Page pleine (128 éléments).")
        : T("are.hint_pick", "Touchez d'abord une miniature, ou un emplacement occupé.");
      div("ac-are-armed-txt", h, esc(txt));
      if (ARE.arm || ARE.sel.length) areBtn(h, T("cfg.unselect", "Désélectionner"), () => { ARE.arm = null; ARE.sel = []; render(); });
    }
    // the pages, as grids of slots
    const ps = A.page_size || 8, pagesBox = div("ac-are-pages", host);
    A.pages.forEach((p, pi) => {
      const pg = div("ac-are-page", pagesBox);
      const ph = div("ac-are-phead", pg);
      const pn = document.createElement("input"); pn.type = "text"; pn.maxLength = 40; pn.className = "ac-zinput"; pn.value = p.name || "";
      pn.placeholder = fmt(T("arr.page_n", "Page {n}"), { n: pi + 1 }); pn.setAttribute("aria-label", T("arr.page_name", "Nom de la page")); pn.disabled = C.ro;
      pn.addEventListener("change", () => { const v = pn.value.trim() || null;
        areEdit(T("are.u_page_name", "Page renommée"), (X) => { if ((X.pages[pi].name || null) === v) return false; X.pages[pi].name = v; }); });
      ph.appendChild(pn);
      if (!C.ro) {
        areBtn(ph, "▲", () => areEdit(T("are.u_page_move", "Page déplacée"), (X) => { X.pages.splice(pi - 1, 0, X.pages.splice(pi, 1)[0]); }), { dis: pi === 0, aria: T("arr.page_up", "Monter la page") });
        areBtn(ph, "▼", () => areEdit(T("are.u_page_move", "Page déplacée"), (X) => { X.pages.splice(pi + 1, 0, X.pages.splice(pi, 1)[0]); }), { dis: pi === A.pages.length - 1, aria: T("arr.page_down", "Descendre la page") });
        areBtn(ph, "✕", () => areEdit(T("are.u_page_remove", "Page retirée"), (X) => { X.pages.splice(pi, 1); }), { aria: T("arr.page_remove", "Retirer la page (ses éléments vont dans « Reste »)") });
      }
      if (p.items.length > ps) div("ac-lay-warn", ph, esc(fmt(T("arr.overflow", "{n} éléments : la page sera coupée en {k}"), { n: p.items.length, k: Math.ceil(p.items.length / ps) })));
      if (!C.ro) {
        const pt = div("ac-are-ptools", pg);
        if (ARE.sel.length) areBtn(pt, T("are.fill", "Remplir la page avec la sélection"), () => { const items = areSelItems(); ARE.sel = [];
          areEdit(fmt(T("are.u_fill", "Page remplie : {n} élément(s)"), { n: items.length }), (X) => areFill(X, pi, items)); });
        if (p.items.length) areBtn(pt, T("are.clear", "Vider la page"), () => areEdit(T("are.u_clear", "Page vidée"), (X) => areClear(X, pi)));
      }
      const grid = div("ac-are-grid", pg);
      grid.style.setProperty("--are-cols", String(Math.min(ps, 8)));
      const cells = Math.max(ps, Math.ceil(p.items.length / ps) * ps);
      for (let k = 0; k < cells; k++) {
        const it = p.items[k], e = it ? areElem(it) : null;
        const armed = ARE.arm && ARE.arm.page === pi && ARE.arm.idx === k;
        const c = div("ac-are-slot" + (it ? " full" : "") + (armed ? " armed" : "") + (k && k % ps === 0 ? " ac-are-slot--cut" : "")
          + (it && !e ? " ac-are-slot--gone" : "") + (e && !canOperate(e.o.id) ? " ac-st--dim" : ""), grid);
        c.dataset.areSlot = pi + ":" + k; c.tabIndex = 0; c.setAttribute("role", "button");
        div("ac-are-slot-n", c, esc(e ? areTag(e) : it ? "?" : String(k + 1)));
        if (it) {
          if (e && e.t !== "vca") c.dataset.id = e.o.id;
          div("ac-are-slot-name", c).textContent = e ? areShort(it) : it.id + " · " + T("arr.gone", "absent");
          c.setAttribute("aria-label", fmt(T("are.slot_full", "Emplacement {k} : {n}"), { k: k + 1, n: arrElemLabel(it) }));
          if (e && !canOperate(e.o.id)) c.title = T("arr.out_of_zone", "Hors de vos zones : visible, pas pilotable");
          if (!C.ro) {
            const x = document.createElement("button"); x.type = "button"; x.className = "ac-are-x"; x.textContent = "✕";
            x.setAttribute("aria-label", T("arr.remove", "Retirer")); x.title = T("arr.remove", "Retirer");
            x.addEventListener("click", (ev) => { ev.stopPropagation(); areEdit(T("are.u_remove", "Élément retiré"), (X) => areRemove(X, pi, k)); });
            c.appendChild(x);
          }
        } else c.setAttribute("aria-label", fmt(T("are.slot_empty", "Emplacement {k}, libre"), { k: k + 1 }));
        if (!C.ro) areDraggable(c, it ? { from: "slot", page: pi, idx: k } : null, () => areTapSlot(pi, k));
      }
    });
    if (!C.ro) areBtn(div("ac-are-ptools", host), "+ " + T("arr.add_page", "Page"),
      () => areEdit(T("are.u_page_add", "Page ajoutée"), (X) => { if (X.pages.length >= 32) return false; X.pages.push({ name: null, items: [] }); }), { cls: "ac-are-ok" });
    const R = arrResolve(A);
    div("ac-zones-note", host, esc(fmt(T("arr.rest_note", "Page « Reste » automatique : {n} élément(s) rangé(s) nulle part."), { n: R.unplaced })));
    if (!C.ro) div("ac-cfg-hint", host, esc(T("are.legend", "Glisser une miniature sur un emplacement : elle s'y place (une sélection remplit les suivants). Glisser un emplacement sur un autre : déplacement, ou échange s'il est occupé ; hors des pages : retiré. Au doigt : appui long, ou toucher puis toucher. Chaque geste est enregistré ; « Annuler » pendant quelques secondes.")));
  }

  // ── the screen selector in the Console view's bar (asked by the operator, 2026-10-17): the everyday gesture; the
  // setting of Réglages › Affichage stays. Same mechanism (setScreen: PUT /screen, or « propre à cet écran »).
  function scrOptions() {                                  // [{mode, id, label, on}]
    const cur = activeArrangement(), s = screenChoice(), surf = surfaceArr();
    const out = [{ mode: "all", id: null, label: T("arr.mode_all", "Toute la console"), on: !cur }];
    arrAll().forEach((a) => out.push({ mode: "mine", id: a.id, label: a.name + arrTag(a),
      on: !!cur && s.mode === "mine" && cur.id === a.id }));
    if (surf) out.push({ mode: "surface", id: null, label: T("arr.mode_surface", "Celle de ma surface"), on: !!cur && s.mode === "surface" });
    return out;
  }
  function scrMenu(bar) {
    const opts = scrOptions(), cur = opts.find((o) => o.on) || opts[0];
    const w = div("ac-laym", bar);
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-laym-b"; b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
    b.innerHTML = esc(cur.label) + (ICON.chev || "");
    b.setAttribute("aria-label", T("arr.screen_title", "Vue à l'écran") + " : " + cur.label); b.title = T("arr.screen_title", "Vue à l'écran");
    w.appendChild(b);
    let pop = null;
    const close = () => { if (pop) { pop.remove(); pop = null; b.setAttribute("aria-expanded", "false"); document.removeEventListener("pointerdown", outside, true); document.removeEventListener("keydown", esc_); } };
    const outside = (e) => { if (pop && !w.contains(e.target)) close(); };
    const esc_ = (e) => { if (e.key === "Escape") close(); };
    const item = (label, on, fn, cls, role) => {
      const it = document.createElement("button");
      it.type = "button"; it.className = "ac-laym-i" + (on ? " on" : "") + (cls ? " " + cls : ""); it.setAttribute("role", role || "menuitemradio");
      if (!role) it.setAttribute("aria-checked", on ? "true" : "false");
      it.textContent = label;
      it.addEventListener("click", () => { close(); fn(); });
      pop.appendChild(it);
    };
    b.addEventListener("click", () => {
      if (pop) { close(); return; }
      pop = div("ac-laym-pop", w); pop.setAttribute("role", "menu");
      opts.forEach((o) => item(o.label, o.on, () => setScreen(o.mode, o.id)));
      div("ac-laym-sep", pop);
      item(T("are.manage", "Répartitions…"), false, () => { const c = areCur(); areOpen(c ? c.which : "mine", c ? c.a.id : null); }, "ac-laym-i--manage", "menuitem");
      b.setAttribute("aria-expanded", "true");
      document.addEventListener("pointerdown", outside, true); document.addEventListener("keydown", esc_);
    });
  }

  // ═══ Monitoring panel (button in the top bar) ═════════════════════════════════════════════════
  const PFL_KINDS = ["group", "master", "aux", "matrix"];
  // Page RÉGLAGES de la console : des onglets, Monitoring en premier ; les préférences de l'opérateur viendront s'y
  // ranger. renderMonitor dessine l'onglet Monitoring dans SETHOST (posé par cette page, null ailleurs).
  let SETHOST = null;
  const CFGP = { tab: "monitor" };
  function renderSettings() {
    const page = div("ac-cfgp", ELV);
    const head = div("ac-cfgp-head", page);
    div("ac-cfgp-title", head, esc(T("cfgp.title", "Réglages de la console")));
    const tabs = div("ac-cfgp-tabs", page);
    tabs.setAttribute("role", "tablist");
    // Répartitions: every operator; Opérateurs: admin only, HIDDEN for the others (plan validated 2026-10-17)
    if (CFGP.tab === "operators" && !ME.can_assign) CFGP.tab = "monitor";
    [["monitor", T("cfgp.monitor", "Monitoring")], ["display", T("cfgp.display", "Affichage")],
      ["arrangements", T("cfgp.arrangements", "Répartitions")], ["scenes", T("cfgp.scenes", "Scènes")], ["shows", T("cfgp.shows", "Shows")], ["console", T("cfgp.console", "Console")], ["libraries", T("cfgp.libraries", "Bibliothèques")], ["cart", T("cfgp.cart", "Cartouchier")]].concat(ME.can_assign ? [["operators", T("cfgp.operators", "Opérateurs")]] : [],
      [["cores", T("cfgp.cores", "Cœurs des plugins")], ["latency", T("cfgp.latency", "Latences")], ["afv", T("cfgp.afv", "Suivi vidéo (AFV)")], ["journals", T("cfgp.journals", "Journaux")]]).forEach(([k, lab]) => {
      const t = document.createElement("button");
      t.type = "button"; t.className = "ac-cfgp-tab" + (CFGP.tab === k ? " on" : ""); t.setAttribute("role", "tab");
      t.setAttribute("aria-selected", CFGP.tab === k ? "true" : "false"); t.textContent = lab;
      t.addEventListener("click", () => { CFGP.tab = k; render(); });
      tabs.appendChild(t);
    });
    SETHOST = div("ac-cfgp-body", page);
    if (CFGP.tab === "display") { renderDisplaySettings(SETHOST); SETHOST = null; }
    else if (CFGP.tab === "arrangements") { renderArrangementsTab(SETHOST); SETHOST = null; }
    else if (CFGP.tab === "operators") { renderOperatorsTab(SETHOST); SETHOST = null; }
    else if (CFGP.tab === "scenes") { renderSceneSettings(SETHOST); SETHOST = null; }   // SCENES / SAFE
    else if (CFGP.tab === "journals") { renderJournalsTab(SETHOST); SETHOST = null; }
    else if (CFGP.tab === "cores") { renderCoresTab(SETHOST); SETHOST = null; }   // PLUGIN CORES
    else if (CFGP.tab === "latency") { renderLatencyTab(SETHOST); SETHOST = null; }   // LATENCIES
    else if (CFGP.tab === "afv") { renderAfvTab(SETHOST); SETHOST = null; }   // AUDIO FOLLOW VIDEO
    else if (CFGP.tab === "shows") { renderShowsTab(SETHOST); SETHOST = null; }   // SHOWS
    else if (CFGP.tab === "console") { renderConsoleTab(SETHOST); SETHOST = null; }   // CREATION WIZARD, MY TEMPLATES
    else if (CFGP.tab === "libraries") { renderLibrariesTab(SETHOST); SETHOST = null; }   // LIBRARIES
    else if (CFGP.tab === "cart") { renderCartSettings(SETHOST); SETHOST = null; }   // CART PANEL
  }
  // ── PLUGIN CORES (2026-10-18). Third-party plugins run on the console's core (default) or on cores DEDICATED to them,
  // reserved by the orchestrator. Changing the number RECREATES the container: a setting with a price, so it lives
  // here, in a window that says what each choice implies — never a control at hand in the working view.
  function renderCoresTab(host) {
    const pc = (STATE && STATE.plugin_cores) || {}, plugs = (STATE && STATE.plugins) || {};
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("cores.title", "Cœurs pour les plugins")));
    const n = pc.requested || 0, cpus = pc.plugin_cpus || [];
    div("ac-zones-note", sec, esc(cpus.length
      ? fmt(T("cores.now_dedicated", "Console sur le cœur {c} ; plugins sur {p} (dédiés, réservés à cette console)."), { c: pc.console_cpu, p: cpus.join(", ") })
      : n ? fmt(T("cores.now_refused", "{n} cœur(s) demandé(s) mais non obtenus ({e}) : les plugins tournent sur le cœur de la console."), { n, e: T("cores.err." + String(pc.error || "").split(":")[0], pc.error || "?") })
        : T("cores.now_shared", "Les plugins tournent sur le cœur de la console (réglage par défaut).")));
    const ids = Object.keys(plugs);
    if (ids.length) {
      const tb = document.createElement("table"); tb.className = "ac-cores-tab";
      const hr = tb.insertRow();
      [T("cores.col_plugin", "Plugin"), T("cores.col_core", "Cœur"), T("cores.col_sched", "Priorité"), T("cores.col_cost", "Coût / budget"), T("cores.col_dry", "Blocs secs")]
        .forEach((h) => { const th = document.createElement("th"); th.textContent = h; hr.appendChild(th); });
      ids.forEach((id) => {
        const i = plugs[id] || {}, sc = i.sched || {}, c = i.counts || {}, r = tb.insertRow();
        const name = pluginName(i.uri) || id;
        [name, sc.cpus_allowed || (sc.cpu >= 0 ? String(sc.cpu) : "—"),
          sc.policy ? (sc.policy === "fifo" ? "FIFO " + sc.priority : T("cores.normal", "normale")) : "—",
          i.budget_us ? Math.round(i.qual_p999_us || 0) + " / " + Math.round(i.budget_us) + " µs" : "—",
          String((c.dry_late || 0) + (c.dry_busy || 0))].forEach((v) => { r.insertCell().textContent = v; });
      });
      const wrap = div("ac-cores-wrap", sec); wrap.appendChild(tb);
    }
    if (!PUBLIC) cfgBtn(div("ac-mon-row", sec), T("cores.change", "Changer…"), () => coresDialog(n));
  }
  // Budget of the plugins of ONE block, per placement — MIRRORS src/plugin_host.py (SHARED_BUDGET_FRACTION,
  // DEDICATED_BUDGET_FRACTION; tests/verif_console_coeurs_plugins.py). Computed from the console's REAL block: the texts
  // said « 2 ms out of 5 ms » whatever the block, i.e. 15 times too much on a 16-sample console (2026-11-25).
  const CORES_FRAC = { shared: 0.4, dedicated: 0.7 };
  function coresBudgets() {
    const st = (STATE && STATE.structure) || {}, b = (st.block_samples || 240) * 1e6 / (st.sample_rate || 48000);
    const t = (us) => us >= 1000 ? num(us / 1000, { unit: "ms", precision: 1 }) : Math.round(us) + " µs";
    return { block: t(b), shared: t(b * CORES_FRAC.shared), dedicated: t(b * CORES_FRAC.dedicated) };
  }
  function coresChoices() {
    const p = coresBudgets();
    return [
      [0, T("cores.opt0", "Sur le cœur de la console (recommandé)"),
        T("cores.opt0_when", "Quand s'en servir : des plugins légers (égaliseurs, compresseurs, mesureurs)."),
        fmt(T("cores.opt0_cost_b", "Ce que ça implique : aucun cœur de plus ; les plugins d'un bloc ont {shared} à eux tous, sur les {block} du bloc (40 %)."), p)],
      [1, T("cores.opt1", "1 cœur dédié aux plugins"),
        T("cores.opt1_when", "Quand s'en servir : un plugin annonce un coût proche ou au-delà de son budget (réverbes, réflexions, convolution)."),
        fmt(T("cores.opt1_cost_b", "Ce que ça implique : un cœur du nœud réservé à cette console, que plus aucun conteneur ne peut prendre ; le budget des plugins passe à {dedicated} par bloc (70 % de {block}). Aucune latence ajoutée : la console attend toujours chaque bloc."), p)],
      [2, T("cores.opt2", "2 cœurs dédiés aux plugins"),
        T("cores.opt2_when", "Quand s'en servir : des plugins qui font travailler leurs propres fils en arrière-plan (convolution longue), à séparer."),
        T("cores.opt2_cost", "Ce que ça implique : deux cœurs réservés. Les plugins d'un bloc passent toujours l'un après l'autre : le second cœur ne donne pas plus de budget, il isole les fils d'arrière-plan.")]];
  }
  // The three choices as radio cards: the Réglages window and the wizard's Résumé (same words, same numbers).
  function coresPicker(host, get, set, name) {
    const list = div("ac-cores-opts", host);
    const draw = () => {
      list.innerHTML = "";
      coresChoices().forEach(([v, lab, when, cost]) => {
        const o = document.createElement("label"); o.className = "ac-cores-opt" + (get() === v ? " on" : "");
        const rb = document.createElement("input"); rb.type = "radio"; rb.name = name; rb.checked = get() === v;
        rb.addEventListener("change", () => { set(v); draw(); });
        o.appendChild(rb);
        const t = document.createElement("span"); t.className = "ac-cores-opt-t";
        t.innerHTML = "<b>" + esc(lab) + "</b><br>" + esc(when) + "<br>" + esc(cost);
        o.appendChild(t); list.appendChild(o);
      });
    };
    draw();
    return list;
  }
  const coresRequested = () => (((STATE && STATE.plugin_cores) || {}).requested) || 0;
  // Asks the orchestrator for `n` plugin cores: it RECREATES the container. "" on success, else the reason, in words.
  async function coresApply(n) {
    try {
      const r = await fetch("/api/containers/" + VMID + "/plugin_config", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ params: { plugin_cores: n } }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) return r.status === 403 ? T("cores.forbidden", "Droit « containers.deploy » requis.") : String(b.error || r.status);
      return "";
    } catch (e) { return String(e); }
  }
  function coresDialog(cur) {
    const ov = div("ac-tm-dlg", document.body);
    ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-label", T("cores.title", "Cœurs pour les plugins"));
    const close = () => ov.remove();
    ov.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); close(); } });
    ov.addEventListener("pointerdown", (ev) => { if (ev.target === ov) close(); });
    const box = div("ac-tm-dlg-in", ov), head = div("ac-tm-dlg-h", box);
    div("ac-tm-title", head, esc(T("cores.title", "Cœurs pour les plugins")));
    div("ac-top-sp", head);
    const x = document.createElement("button"); x.type = "button"; x.className = "ac-fiche-btn ac-tm-btn"; x.textContent = "✕";
    x.setAttribute("aria-label", T("close", "Fermer")); x.addEventListener("click", close); head.appendChild(x);
    let pick = cur;
    coresPicker(box, () => pick, (v) => { pick = v; }, "ac-cores");
    div("ac-zones-note", box, esc(T("cores.recreate", "Changer ce nombre RECRÉE le conteneur de la console : coupure du son de quelques secondes, le temps du redéploiement. À faire hors antenne.")));
    const msg = div("ac-zones-note", box), row = div("ac-mon-row", box);
    cfgBtn(row, T("cancel", "Annuler"), close);
    cfgBtn(row, T("cores.apply", "Recréer la console"), async () => {
      if (pick === cur) { close(); return; }
      msg.textContent = T("cores.sending", "Envoi…");
      const err = await coresApply(pick);
      if (err) { msg.textContent = err; return; }
      msg.textContent = T("cores.done", "Recréation lancée : la console revient dans quelques secondes.");
      setTimeout(close, 2500);
    }, "danger");
  }
  // Onglet Affichage : préférences de l'opérateur, retenues par navigateur.
  const legendShown = () => { try { return localStorage.getItem("ac.legend") !== "0"; } catch (e) { return true; } };
  function renderDisplaySettings(host0) {
    // une carte par section : les titres se perdaient entre des rangées de boutons qui se touchaient (2026-10-18)
    const host = div("ac-disp", host0);
    renderScreenSettings(host);              // vue à l'écran (ARRANGEMENTS)
    // dispositions des rangées et réglage au toucher : ici depuis le plan des Réglages (2026-10-17) ; le CHOIX de la
    // disposition reste dans le menu de la barre (c'est un changement de vue, pas un réglage)
    const ui = div("ac-mon-sec", host);
    div("ac-zones-title", ui, esc(T("cfgp.interface", "Interface")));
    const ur = div("ac-mon-row", ui);
    const tm = mk("buttons", div("", ur), { label: T("tool.mode", "Réglage au toucher"), value: toolMode(), options: [
      { value: "popup", label: T("tool.popup", "Popup sur l'outil") }, { value: "fiche", label: T("tool.fiche", "Fiche latérale") }] });
    tm.on("change", (v) => setToolMode(v === "fiche" ? "fiche" : "popup"));
    const lgw = mk("buttons", div("", ur), { label: T("legend.set", "Noms des rangées (vue Console)"), value: legendShown() ? "1" : "0", options: [
      { value: "1", label: T("legend.show", "Affichés") }, { value: "0", label: T("legend.hide", "Masqués") }] });
    lgw.on("change", (v) => { try { localStorage.setItem("ac.legend", v === "0" ? "0" : "1"); } catch (e) { /* private window */ } });
    if (!PUBLIC) {
      const g = div("ac-disp-grp", ur);
      div("ac-disp-lab", g, esc(T("lay.title", "Vues des tranches (vue Console)")));
      cfgBtn(g, T("lay.edit_short", "Modifier…"), () => openLayoutEditor());
    }
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("clip.set_title", "Témoin de saturation")));
    div("ac-zones-note", sec, esc(T("clip.set_note", "Une crête à 0 dBFS ou plus allume l'alerte CLIP de la barre du haut et le témoin du vu-mètre concerné.")));
    const r = div("ac-mon-row", sec);
    const mode = mk("buttons", div("", r), { label: T("clip.set_mode", "Durée"), value: clipMode(), options: [
      { value: "secs", label: T("clip.opt_secs", "Quelques secondes") }, { value: "ack", label: T("clip.opt_ack", "Jusqu'à acquittement") }] });
    mode.on("change", (v) => { try { localStorage.setItem("ac.clip_mode", v === "ack" ? "ack" : "secs"); } catch (e) { /* private window */ } render(); });
    if (clipMode() === "secs") {
      const sp = { k: "clip_secs", min: 1, max: 60, step: 1, unit: "s", def: 3 };
      const kn = mk("knob", div("", r), knobOpts(sp, { label: T("clip.set_secs", "Secondes"), value: clipSecs() }));
      kn.on("input", (v) => { try { localStorage.setItem("ac.clip_secs", String(Math.round(v))); } catch (e) { /* private window */ } });
    }
  }
  function renderMonitor() {
    MON.micMeter = MON.lstMeter = null; MON.syncLst = MON.syncMic = null;
    if (MEL) { MEL.innerHTML = ""; MEL.hidden = true; }  // l'ancien panneau au-dessus de la vue : remplacé par la page Réglages
    const host = SETHOST;
    if (!host || PUBLIC) return;
    const box = div("ac-mon", host);
    const lb = listenBus(), tb = DOC.talkback;
    // ── Écoute ──
    const L = div("ac-mon-sec", box);
    div("ac-zones-title", L, esc(T("mon.listen", "Écoute")) + (lb ? " · " + esc(lb.label || lb.id) : ""));
    if (!lb) div("ac-zones-note", L, esc(T("mon.no_listen", "Aucun bus d'écoute dans cette console (kind « listen »).")));
    if (lb && !PUBLIC) {                       // which monitoring: the default one, or one of my own
      const ls = monOptions(listens()), g0 = div("ac-mon-row", L);
      const ps = mk("select", div("", g0), { label: T("mon.which", "Monitoring"), value: lb.id,
        options: ls.map((b, k) => ({ value: b.id, label: (b.label || b.id) + (monIsDefault(b, k) ? " · " + T("mon.default", "par défaut")
          : monServer() ? " · " + T("mon.assigned", "attribué") : "") })) });
      ps.on("change", (v) => { if (v && v !== lb.id) pickMonitor(v); });
      cfgBtn(g0, "+ " + T("mon.create_mine", "Créer le mien"), addMonitor, "ok");
      if (listens()[0] && lb.id !== listens()[0].id) cfgBtn(g0, T("mon.remove", "Supprimer ce monitoring"), () => { const id = lb.id;
        editStructure((nd) => { nd.buses = nd.buses.filter((b) => b.id !== id); prunePatch(nd); MYMON = ""; }); }, "danger");
    }
    if (lb && !PUBLIC) {
      const g1 = div("ac-mon-row", L);
      // source: PFL list + clear
      const src = div("ac-mon-src", g1);
      div("ac-sec", src, esc(T("mon.source", "Source")));
      const pl = div("ac-mon-pfl", src);
      TEXTS.push(() => {
        const l = listenState(); if (!l) { pl.textContent = ""; return; }
        const ids = (l.pfl_strips || []).concat(l.pfl_buses || []);
        pl.textContent = ids.length ? ids.map((i) => { const it = findItem(i); return it ? (it.o.label || i) : i; }).join(" · ")
          : (l.source === "fallback" ? fmt(T("listen.fallback", "repli : {b}"), { b: busLabel(l.fallback) }) : T("listen.none", "rien"));
      });
      const clr = mk("toggle", div("", src), { label: T("mon.clear_pfl", "Effacer les PFL"), mode: "momentary", size: "small", tone: "warn" });
      clr.on("change", (on) => { if (!on) return;
        const l = listenState(); if (!l) return;
        (l.pfl_strips || []).concat(l.pfl_buses || []).forEach((i) => sendSet(soloPath(lb, i), false)); });
      // AUTO (2026-10-17, logique d'une console de diffusion) : PFL sur les tranches, AFL sur les bus — le défaut
      bindParam("buttons", div("", g1), { label: T("mon.mode", "Mode"), value: "auto",
        options: [{ value: "auto", label: T("mon.mode_auto", "AUTO · PFL tranches, AFL bus") }, { value: "pfl", label: "PFL" }, { value: "afl", label: "AFL" }] },
        "buses." + lb.id + ".mode", { k: "mode", type: "enum" });
      const cu = mk("toggle", div("", g1), { label: T("mon.pfl_cumul", "PFL cumulatifs"), size: "small", value: soloCumul() });
      cu.el.title = T("mon.pfl_cumul_hint", "Désactivé (défaut) : activer un PFL éteint les autres. Activé : les PFL s'additionnent.");
      cu.on("change", (v) => { try { localStorage.setItem("ac.pfl_cumul", v ? "1" : "0"); } catch (e) { /* private window */ } });
      const fbs = (DOC.buses || []).filter((b) => PFL_KINDS.indexOf(b.kind) >= 0);
      const fb = mk("select", div("", g1), { label: T("mon.fallback", "Repli (sans PFL)"),
        options: [{ value: "", label: "—" }].concat(fbs.map((b) => ({ value: b.id, label: b.label || b.id })),
          (lb.externals || []).map((x) => ({ value: x.id, label: "↳ " + (x.label || x.id) }))), value: lb.fallback || "" });
      const lid = lb.id;
      fb.on("change", (v) => editStructure((nd) => { const l = (nd.buses || []).find((b) => b.id === lid); if (!l) return false;
        l.fallback = v || ""; }));
      // external listening sources of THIS monitoring (off-air, another room's PGM…): read on an input port
      const gx = div("ac-mon-row ac-mon-ext", L);
      div("ac-sec", gx, esc(T("mon.externals", "Sources externes")));
      (lb.externals || []).forEach((x) => {
        const r = div("ac-gen-row", gx);
        cfgText(r, x.label, T("cfg.name", "Nom"), (v) => editStructure((nd) => { const l = nd.buses.find((b) => b.id === lid);
          const y = l && (l.externals || []).find((z) => z.id === x.id); if (!y || y.label === v) return false; y.label = v; }));
        const pt = (DOC.inputs || []).find((i) => i.id === (x.input || {}).src);
        div("ac-card-st", r, esc(pt ? (pt.label || pt.id) + " · " + chText(x.input.channels || [0]) : T("mon.ext_unpatched", "non patchée (Configuration → Patch)")));
        cfgBtn(r, "✕", () => editStructure((nd) => { const l = nd.buses.find((b) => b.id === lid); if (!l) return false;
          l.externals = (l.externals || []).filter((z) => z.id !== x.id); if (l.fallback === x.id) l.fallback = ""; }), "danger", T("cfg.remove", "Supprimer"));
      });
      cfgBtn(gx, "+ " + T("mon.add_external", "Source externe"), () => editStructure((nd) => {
        const l = nd.buses.find((b) => b.id === lid); if (!l) return false;
        l.externals = l.externals || [];
        l.externals.push({ id: freshId("e", idsOf(nd)), label: fmt(T("mon.ext_n", "Externe {n}"), { n: l.externals.length + 1 }),
          input: { kind: "flow", src: "", flow: "", channels: Array.from({ length: l.width || 1 }, (_, k) => k) } });
      }), "ok");
      // monitor controls
      const g2 = div("ac-mon-row", L);
      bindParam("knob", div("", g2), knobOpts({ min: -60, max: 12, step: 0.1, unit: "dB", def: 0 }, { label: T("mon.level", "Niveau") }), PATHS.listenLevel(lb.id), { k: "level_db" });
      // the dim knob's push = dim on/off
      const dimKnob = bindParam("knob", div("", g2), knobOpts({ min: -60, max: 0, step: 0.1, unit: "dB", def: -20 }, { label: T("mon.dim_db", "Atténuation"), push: { value: !!lb.dim } }),
        PATHS.listenDimDb(lb.id), { k: "dim_db" });
      dimKnob.on("push", (on) => sendSet(PATHS.listenDim(lb.id), !!on));
      SYNC.push(() => { const d = getAt(DOC, PATHS.listenDim(lb.id)); if (d !== undefined && !writing(PATHS.listenDim(lb.id))) dimKnob.setPush(!!d); });
      bindFlag(div("", g2), PATHS.listenMono(lb.id), { label: T("mon.mono", "MONO"), size: "small" }, null);
      bindFlag(div("", g2), PATHS.listenCut(lb.id), { label: T("mon.cut", "CUT"), size: "small", tone: "danger" }, null);
    }
    if (lb) {
      const g3 = div("ac-mon-row", L);
      const mh = div("ac-mon-meter ctl-dense ctl-tight", g3);
      const lm = mk("meter", div("", mh), { channels: 2, orientation: "horizontal", floor: -60, ceil: 0, warnAt: -12, errAt: -3, readout: false, label: T("mon.meter", "Niveau d'écoute") });
      METERS.push({ inst: lm, kind: "bus", id: lb.id });
      const fl = div("ac-mon-flow", g3);
      const flow = (STATE && STATE.hostname ? STATE.hostname : "console") + "_" + lb.id;
      fl.innerHTML = '<span class="ac-sec">' + esc(T("mon.out_flow", "Flux de sortie")) + '</span> <code>' + esc(flow) + "</code>" +
        (PUBLIC ? "" : ' · <a href="' + esc(PATHS.cablesPage) + '">' + esc(T("mon.cables", "Page Câbles")) + "</a>");
      // browser listening
      const bl = div("ac-mon-browser", L);
      div("ac-sec", bl, esc(T("mon.browser", "Écouter dans le navigateur")));
      const trow = div("ac-mon-row", bl);
      const tsel = BC().create("buttons", div("", trow), { label: T("mon.transport", "Transport"), value: LTR.want, options: [
        { value: "l16", label: T("mon.tr_l16", "Non compressé") }, { value: "webrtc", label: T("mon.tr_webrtc", "Opus (WebRTC)") }] });
      CTLS.push(tsel);
      const tnote = div("ac-mon-note", trow);
      const tsync = () => {
        tnote.textContent = LTR.want === "webrtc" ? (LTR.avail === false ? T("lst.webrtc." + LTR.reason, T("lst.webrtc_off", "WebRTC indisponible"))
          : T("mon.tr_webrtc_note", "~100 kbit/s, ~60 ms de plus")) : T("mon.tr_l16_note", "~1,5 Mbit/s, latence minimale");
        tnote.classList.toggle("ac-mon-err", LTR.want === "webrtc" && LTR.avail === false);
      };
      tsel.on("change", (v) => { if (!v || v === LTR.want) return; LTR.want = v;
        try { localStorage.setItem("ac.listen.transport", v); } catch (e) { /* private window */ }
        const was = LST.on; if (was) listenStop();
        listenProbe(true).then(() => { tsync(); if (was) listenStart(); }); tsync(); });
      listenProbe(false).then(tsync); tsync();
      const row = div("ac-mon-row", bl);
      const bt = BC().create("toggle", div("", row), { label: T("mon.listen_btn", "Écouter"), value: LST.on, tone: "ok" });
      CTLS.push(bt);
      bt.on("change", (on) => { listenRemember(on); if (on) listenStart(); else listenStop(); });
      const vol = BC().create("fader", div("ac-mon-vol", row), { orientation: "horizontal", min: -Infinity, max: 6, scale: "db", unit: "dB", default: 0, value: LST.vol, label: T("mon.volume", "Volume"), ticks: [] });
      CTLS.push(vol); vol.on("input", (v) => { LST.vol = v; applyListenGain();
        try { localStorage.setItem("ac.listen.vol", String(v)); } catch (e) { /* private window */ } });
      const mu = BC().create("toggle", div("", row), { label: T("mon.mute", "MUTE"), tone: "danger", size: "small", value: LST.muted });
      CTLS.push(mu); mu.on("change", (v) => { LST.muted = !!v; applyListenGain(); });
      const st = div("ac-mon-stats", bl);
      const rb = BC().create("readout", div("", st), { label: T("mon.buffer", "Tampon"), unit: "ms", precision: 0 });
      const rl = BC().create("readout", div("", st), { label: T("mon.latency", "Latence"), unit: "ms", precision: 0 });
      const ru = BC().create("readout", div("", st), { label: T("mon.underruns", "Coupures"), precision: 0 });
      CTLS.push(rb, rl, ru);
      const msg = div("ac-mon-msg", bl);
      MON.syncLst = () => {
        bt.set(LST.on);
        rb.set(LST.bufMs); rl.set(listenLatencyMs()); ru.set(LST.under);
        const e = !secure() ? T("mon.insecure_note", "Mode compatibilité (ScriptProcessor) : interface sans HTTPS.") : "";
        msg.textContent = LST.err ? fmt(T("mon.error", "Erreur : {m}"), { m: LST.err }) : (LST.on ? (LST.mode === "webrtc" ? "WebRTC · Opus" : LST.mode === "worklet" ? "AudioWorklet" : "ScriptProcessor") + (e && LST.mode === "script" ? " — " + e : "") : "");
        msg.classList.toggle("ac-mon-err", !!LST.err);
      };
      TEXTS.push(() => MON.syncLst && MON.syncLst());
      MON.syncLst();
    }
    if (PUBLIC) return;
    // ── Ordre ──
    const O = div("ac-mon-sec", box);
    div("ac-zones-title", O, esc(T("mon.talk", "Ordre (talkback)")));
    if (!tb) {
      div("ac-zones-note", O, esc(T("mon.no_talk", "Pas d'ordre configuré dans cette console.")));
      const cb = BC().create("toggle", div("", O), { label: T("mon.create_talk", "Créer l'ordre"), mode: "momentary", size: "small" });
      CTLS.push(cb); cb.on("change", (on) => { if (on) editStructure((nd) => { nd.talkback = { input: { kind: "flow", flow: "", channels: [1] }, level_db: 0, dim_db: -20 }; }); });
      return;
    }
    const kind = (tb.input && tb.input.kind) || "flow";
    const o1 = div("ac-mon-row", O);
    const sk = mk("buttons", div("", o1), { label: T("mon.talk_src", "Source de l'ordre"), value: kind,
      options: [{ value: "flow", label: T("mon.src_flow", "Flux MXL") }, { value: "web", label: T("mon.src_web", "Micro du navigateur") }] });
    sk.on("change", (v) => { if (v && v !== kind) editStructure((nd) => { nd.talkback.input.kind = v; if (v === "web") nd.talkback.input.channels = [1]; }); });
    if (kind === "flow") {
      const fi = document.createElement("input");
      fi.type = "text"; fi.className = "ac-zinput"; fi.value = (tb.input && tb.input.flow) || ""; fi.placeholder = T("mon.flow_name", "Nom du flux MXL");
      fi.setAttribute("aria-label", T("mon.flow_name", "Nom du flux MXL"));
      fi.addEventListener("change", () => { const v = fi.value.trim(); if (v !== ((tb.input && tb.input.flow) || "")) editStructure((nd) => { nd.talkback.input.flow = v; nd.talkback.input.src = ""; }); });
      fi.addEventListener("keydown", (ev) => { if (ev.key === "Enter") fi.blur(); });
      div("ac-mon-flowin", o1).appendChild(fi);
      div("ac-mon-flow", o1, '<a href="' + esc(PATHS.cablesPage) + '">' + esc(T("mon.cables", "Page Câbles")) + "</a>");
    } else {
      const wb = div("ac-mon-web", O);
      const note = div("ac-mon-msg", wb);
      const row = div("ac-mon-row", wb);
      const arm = BC().create("toggle", div("", row), { label: T("mon.arm", "Armer le micro"), value: MIC.armed, tone: "ok" });
      CTLS.push(arm);
      arm.on("change", (on) => { if (on) micArm(); else micDisarm(); });
      const mm = BC().create("meter", div("ac-mon-meter ctl-dense ctl-tight", row), { channels: 1, orientation: "horizontal", floor: -60, ceil: 0, warnAt: -12, errAt: -3, readout: false, label: T("mon.mic_meter", "Niveau du micro") });
      CTLS.push(mm); MON.micMeter = mm;
      MON.syncMic = () => {
        arm.set(MIC.armed);
        const msgs = { secure: T("mon.mic_https", "Le micro du navigateur exige l'interface en HTTPS — Réglages → Sécurité → Accès web"),
          denied: T("mon.mic_denied", "Accès au micro refusé par le navigateur") };
        note.textContent = MIC.err ? (msgs[MIC.err] || fmt(T("mon.error", "Erreur : {m}"), { m: MIC.err })) : (!secure() ? msgs.secure : "");
        note.classList.toggle("ac-mon-err", !!(MIC.err || !secure()));
      };
      MON.syncMic();
    }
    const o2 = div("ac-mon-row", O);
    bindParam("knob", div("", o2), knobOpts({ min: -60, max: 12, step: 0.1, unit: "dB", def: 0 }, { label: T("mon.level", "Niveau") }), PATHS.talkLevel, { k: "level_db" });
    bindParam("knob", div("", o2), knobOpts({ min: -60, max: 0, step: 0.1, unit: "dB", def: -20 }, { label: T("mon.dim_prog", "Atténuation programme") }), PATHS.talkDim, { k: "dim_db" });
    // ORDRE per N-1 destination + "all" + latched mode
    const o3 = div("ac-mon-row ac-mon-orders", O);
    const dests = (DOC.strips || []).filter((x) => x.mixminus_out);
    dests.forEach((x) => bindMomentary(div("", o3), PATHS.talkOf("strips." + x.id), { label: (x.label || x.id), tone: "warn", needsTalk: true }));
    const all = mk("toggle", div("", o3), { label: T("mon.all", "ORDRE à tous"), mode: "momentary", tone: "warn" });
    TEXTS.push(() => all.setDisabled(PUBLIC || !talkOk()));
    all.on("change", (on) => { dests.forEach((x) => { const p = PATHS.talkOf("strips." + x.id); if (on) HELD.add(p); else HELD.delete(p); sendSet(p, !!on); }); micGate(); });
    const lat = mk("toggle", div("", o3), { label: T("mon.latch", "Talk verrouillé"), value: TALK.latch, tone: "warn" });
    lat.on("change", (on) => { TALK.latch = !!on; dests.forEach((x) => sendSet(PATHS.talkOf("strips." + x.id), !!on)); micGate(); });
    // link stats
    const o4 = div("ac-mon-row", O);
    const stat = (label, unit, f, prec) => { const r = mk("readout", div("", o4), { label, unit, precision: prec || 0 });
      READS.push({ inst: r, f: (s) => { const v = s.talkback && s.talkback[f]; return v == null ? 0 : v; } }); };
    stat(T("mon.buffer", "Tampon"), "ms", "buffer_ms", 0);
    stat(T("mon.underruns", "Coupures"), "", "underruns");
    stat(T("mon.overflows", "Débordements"), "", "overflows");
    stat(T("mon.packets", "Paquets"), "", "packets");
    const ls = div("ac-mon-msg", o4);
    TEXTS.push(() => { const t = STATE && STATE.talkback; ls.textContent = t ? (t.kind || kind) + " · " + (t.wired ? T("mon.wired", "câblé") : T("talkback_off", "non câblé")) + (t.active && t.active.length ? " · ORDRE → " + t.active.map((i) => { const it = findItem(i); return it ? (it.o.label || i) : i; }).join(", ") : "") : ""; });
  }


  // ═══ Data flow: state poll + document sync ═══════════════════════════════════════════════════
  let startShown = false;
  function syncAll() {
    tmColorDecorate();                               // TOOL MEMORIES / CLIPBOARD / COLOR
    SYNC.forEach((f) => { try { f(); } catch (e) { /* control gone */ } });
    TEXTS.forEach((f) => { try { f(); } catch (e) { /* node gone */ } });
  }
  function applyState(s) {
    identRepair(s);
    scnState(s);                                     // SCENES / SAFE
    try { listenBadge(); } catch (e) { /* the badge never breaks the console */ }
    const set = (id, txt) => { const e = EL && EL.querySelector(id); if (e) e.textContent = txt; };
    set("#ac-conn", s.running ? T("running", "En marche") : s.error_code ? T("start.refused", "Démarrage refusé") : T("stopped", "Arrêtée"));
    const ce = EL && EL.querySelector("#ac-conn");
    let rt = s.last_error_code ? T("rterr." + s.last_error_code, s.last_error_code) + " : " + (s.last_error || "") : (s.last_error || "");
    const at = s.audio_thread;                    // fil audio C refusé : la console le DIT (repli sur la boucle Python)
    if (at && at.fallback) rt = (rt ? rt + " · " : "") + T("athread." + at.error_code, at.error_code);
    if (ce) { ce.classList.toggle("ok", !!s.running); ce.classList.toggle("bad", !s.running);
      ce.title = [ce.textContent, "v" + (DOC ? DOC.version : (s.structure || {}).applied_version), rt].filter(Boolean).join(" · "); }
    if (s.error_code && !startShown) {           // the console refused to start: say why, in the reader's language
      startShown = true;
      showNotice("error", [T("start." + s.error_code, s.error_code), s.error || ""].concat((s.errors || []).map((e) => errText(e))));
    }
    set("#ac-ver", "v" + (DOC ? DOC.version : (s.structure || {}).applied_version));
    if (s.hostname) { set("#ac-name", s.hostname); const ne = EL && EL.querySelector("#ac-name"); if (ne) ne.title = s.hostname + " · #" + VMID; }
    const stx = EL && EL.querySelector("#ac-st-txt");
    if (stx) {                                       // état en texte court sur la ligne de la barre (plus de rangée à part)
      const cpu = (((s.cpu || {}).load || 0) * 100).toFixed(1), late = s.late_blocks || 0;
      stx.innerHTML = esc(T("st.cpu", "CPU")) + " " + esc(cpu) + " %" + ' · <span class="ac-st-late' + (late ? " warn" : "") + '">' + esc(fmt(T("st.late_n", "retard {n}"), { n: late })) + "</span>"
        + (s.d_ms == null ? "" : " · " + esc((+s.d_ms).toFixed(1)) + " ms");
      stx.title = T("st.cpu", "CPU") + " · " + T("st.late", "Blocs en retard") + " · " + T("st.latency", "Latence D");
    }
    const M = s.meters || {};
    histAppend(s);
    clipSync(s);
    clipTrack(M);
    METERS.forEach((m) => {
      const g = (M[m.kind === "bus" ? "buses" : "strips"] || {})[m.id];
      if (!g) return;
      if (m.gr) m.inst.set(grOfMeter(g, m.field, m.mod));
      else {
        m.inst.set({ peak: g.peak_db_ch || [g.peak_db], rms: g.rms_db_ch || [g.rms_db] });
        if (m.inst.resetClip && !CLIP.items[m.id]) m.inst.resetClip();      // témoin du vu-mètre : même durée que l'alerte
      }
    });
    READS.forEach((r) => r.inst.set(r.f(s)));
    GRAPHS.forEach((f) => { try { f(s); } catch (e) { /* node gone */ } });
    TEXTS.forEach((f) => { try { f(); } catch (e) { /* node gone */ } });
    if (s.mutes) { /* mute state flows through the document sync */ }
  }

  let RENDERED_WIRE = null;
  const wireSig = (d) => JSON.stringify([(d.inputs || []).map((i) => [i.id, i.flow || ""]), (d.outputs || []).map((o) => [o.id, o.flow || ""])]);
  async function fetchDoc(force) {
    if (!alive) return;
    if (docBusy) {                                 // a poll's read in flight: a forced reload waits for it, then reads itself
      if (!force) return;
      for (let k = 0; docBusy && k < 100; k++) await new Promise((r) => setTimeout(r, 20));
      if (docBusy) return;
    }
    docBusy = true;
    try {
      const d = await getJSON("/doc?live=1");
      const first = !DOC, changed = !DOC || d.version !== DOC.version;
      // `force` = the caller's OWN edit just applied (editStructure reloads while editBusy is still set): skipping it left
      // DOC one version behind, and « Créer mon monitoring » then never claimed the bus (2026-11-25, console 1339)
      if (changed && !first && ((editBusy && !force) || document.querySelector(".ctl-dragging"))) { return; }
      DOC = d; lastDocAt = Date.now();
      // the general meter setting is live (no new version) but MOVES the meter chips: redraw for it
      const moved = d.strip_meter !== RENDERED_SM && !document.querySelector(".ctl-dragging");
      // BRANCHEMENTS (2026-10-18) : la page Câbles change le flux d'une prise SANS nouvelle version du document ; sans
      // cette comparaison la console affichait « non branché » sur une prise branchée jusqu'au prochain rendu
      const wired = wireSig(d), rewired = wired !== RENDERED_WIRE;
      if (first || changed || moved || rewired) { RENDERED_SM = d.strip_meter; RENDERED_WIRE = wired; render(); } else syncAll();
    } catch (e) { /* the poll shows the connection state */ } finally { docBusy = false; }
  }

  async function poll() {
    if (!alive || polling) return;
    polling = true;
    try {
      const s = await getJSON("/state");
      STATE = s;
      if (!DOC || ((s.structure || {}).applied_version !== DOC.version) || Date.now() - lastDocAt > 1500) await fetchDoc();
      applyState(s);
      if (!PUBLIC && Date.now() - lastMeAt > 10000) fetchMe();
    } catch (e) {
      const ce = EL && EL.querySelector("#ac-conn");
      if (ce) { ce.textContent = T("unreachable", "Console injoignable"); ce.classList.remove("ok"); ce.classList.add("bad"); }
    } finally {
      polling = false;
      if (alive) pollTimer = setTimeout(poll, 100);       // ~10 Hz, never a second request in flight
    }
  }

  // ═══ SCENES / SAFE (2026-10-17, docs/chantiers/CONSOLE_MEMOIRES.md) ═════════════════════════════════════════════
  // Operation panel « Scènes » (top bar): the cue list, recall, next / previous, store, rename / renumber / delete with
  // the confirmation inside the page, one-shot protections for the NEXT recall. Common protections (« safe ») per
  // strip / bus / VCA, whole or by tool: badge on the columns, editing (pop-over) reserved to console.build — the
  // proxy enforces it (control.zones.admin). Defaults and the protections overview: Settings › Scènes.
  // Everything the console answers is a CODE (+ values), translated here.
  ICON.scenes = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M3 5h10M3 9h10M3 13h6M3 17h6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 12v6l5-3z" fill="currentColor"/></svg>';
  const SCN = { open: false, data: null, busy: false, form: null, edit: null, confirm: null, extraOn: false, extra: [],
    report: null, sig: "", curEl: null };
  let SCEL = null;
  const SAFE_TOOLS = ["fader", "mute", "pan", "trim", "input", "eq", "dyn", "filter", "gain", "plugins", "inserts", "sends", "gen", "automix", "outs", "name"];
  const SAFE_LABEL = (t) => T("safe.tool." + t, ({ all: "Tout", fader: "Fader", mute: "Mute", pan: "Pan", trim: "Trim", input: "Entrée",
    eq: "EQ", dyn: "Dynamique", filter: "Filtre", gain: "Gain", plugins: "Plugins", inserts: "Inserts", sends: "Départs / affectations",
    gen: "Générateur", automix: "Automix", outs: "Sorties directes / N-1", name: "Nom et couleur" })[t] || t);
  const safeOf = (id) => ((DOC && DOC.safe) || {})[id] || [];
  const safeItems = () => [].concat((DOC.strips || []).map((o) => ({ t: "strip", o })),
    (DOC.buses || []).filter((b) => b.kind !== "listen").map((o) => ({ t: "bus", o })), (DOC.vcas || []).map((o) => ({ t: "vca", o })));
  const nodeName = (id) => { const it = safeItems().find((x) => x.o.id === id); return it ? (it.o.label || it.o.id) : id; };
  const scnLabel = (x) => String(x.number) + (x.name ? " · " + x.name : "");
  function scnBtn(host, label, fn, tone) {
    const b = mk("toggle", div("ac-scn-bw", host), { label, mode: "momentary", tone });
    b.on("change", (on) => { if (on) fn(); });
    return b;
  }
  function scnText(code, b) {
    b = b || {};
    return fmt(T("scn.err." + code, T("scn.err.other", "Scènes : refusé ({c})")), { c: code, number: b.number, max: b.max, id: b.id });
  }
  async function scnLoad() {
    try { SCN.data = await getJSON("/scenes"); } catch (e) { /* the poll shows the connection state */ }
  }
  async function scnPost(p, body) {
    if (PUBLIC || SCN.busy) return null;
    SCN.busy = true;
    try {
      const r = await post(p, body || {});
      const b = r.body || {};
      if (!r.ok && b.error && b.error !== "forbidden") { toastErr(scnText(b.error, b)); return null; }
      if (writeRefused(r)) return null;
      if (!r.ok) { toastErr(scnText("http_" + r.status, b)); return null; }
      return b;
    } catch (e) { toastErr(e.message); return null; } finally {
      SCN.busy = false;
      await scnLoad();
      renderScenes();
    }
  }
  // Recall / next / previous, with the one-shot protections (whole elements) of THIS recall only.
  async function scnGo(p, body) {
    body = Object.assign({}, body);
    if (SCN.extraOn && SCN.extra.length) { body.extra_safe = {}; SCN.extra.forEach((id) => { body.extra_safe[id] = "all"; }); }
    const r = await scnPost(p, body);
    if (!r) return;
    SCN.report = r; SCN.extraOn = false; SCN.extra = [];
    fetchDoc(true);
    renderScenes();
  }
  function scnReport(host) {
    const r = SCN.report, lines = [];
    if ((r.skipped_zone || []).length) lines.push(fmt(T("scn.rep.zone", "Hors de vos zones, non rappelé : {names}"), { names: r.skipped_zone.map(nodeName).join(", ") }));
    Object.keys(r.skipped_safe || {}).forEach((id) => lines.push(fmt(T("scn.rep.safe", "Protégé, non rappelé : {name} ({tools})"),
      { name: nodeName(id), tools: r.skipped_safe[id].map(SAFE_LABEL).join(", ") })));
    (r.missing_sends || []).forEach((m) => lines.push(fmt(T("scn.rep.send", "Affectation sans départ, non rappelée : {strip} → {bus}"),
      { strip: nodeName(m.strip), bus: busLabel(m.bus) })));
    if (r.missing_count) lines.push(fmt(T("scn.rep.missing", "{n} réglage(s) de la scène introuvable(s) dans la console"), { n: r.missing_count }));
    const box = div("ac-scn-rep", host);
    div("ac-scn-rep-t", box, esc(fmt(T("scn.rep.title", "Scène {n} rappelée : {k} réglage(s)"), { n: r.number, k: r.applied })));
    lines.forEach((l) => div("ac-scn-rep-l", box, esc(l)));
    scnBtn(box, T("scn.rep.close", "Fermer"), () => { SCN.report = null; renderScenes(); });
  }
  function scnFadeText(D) {
    const cur = D && (D.scenes || []).find((x) => x.id === D.current);
    let t = cur ? fmt(T("scn.current", "En cours : {n}"), { n: scnLabel(cur) }) : T("scn.none", "Aucune scène rappelée");
    if (D && D.fading) t += " · " + fmt(T("scn.fading", "fondu {p} %"), { p: Math.round((D.fading.progress || 0) * 100) });
    return t;
  }
  function renderScenes() {
    if (!SCEL) return;
    SCEL.innerHTML = ""; SCN.curEl = null;
    SCEL.hidden = !SCN.open || PUBLIC || !DOC;
    if (SCEL.hidden) return;
    const D = SCN.data || { scenes: [], defaults: { fade_ms: 0, switch_at: "end" } };
    const box = div("ac-scn", SCEL);
    const hd = div("ac-scn-head", box);
    div("ac-scn-title", hd, esc(T("scn.title", "Scènes")));
    SCN.curEl = div("ac-scn-cur", hd, esc(scnFadeText(D)));
    const nav = div("ac-scn-nav", box);
    scnBtn(nav, "◀ " + T("scn.prev", "Précédente"), () => scnGo("/scenes/prev", {}));
    scnBtn(nav, T("scn.next", "Suivante") + " ▶", () => scnGo("/scenes/next", {}), "accent");
    scnBtn(nav, T("scn.store", "Enregistrer…"), () => {
      SCN.form = SCN.form ? null : { number: "", name: "", fade: ((D.defaults || {}).fade_ms || 0) / 1000, at: (D.defaults || {}).switch_at || "end" };
      SCN.confirm = null; renderScenes(); });
    const ex = mk("toggle", div("ac-scn-bw", nav), { label: T("scn.extra", "Protéger en plus pour ce rappel"), value: SCN.extraOn });
    ex.on("change", (on) => { SCN.extraOn = on; if (!on) SCN.extra = []; renderScenes(); });
    if (SCN.extraOn) {
      const xs = div("ac-scn-extra", box);
      div("ac-scn-note", xs, esc(T("scn.extra_note", "Ces éléments ne bougeront pas au prochain rappel (ce rappel seulement).")));
      const sel = mk("buttons", div("", xs), { multiple: true, label: T("scn.extra_items", "Tranches et bus"),
        options: safeItems().map((it) => ({ value: it.o.id, label: it.o.label || it.o.id })), value: SCN.extra });
      sel.on("change", (v) => { SCN.extra = v; });
    }
    if (SCN.form) scnForm(box, D);
    if (SCN.report) scnReport(box);
    const list = div("ac-scn-list", box);
    list.setAttribute("role", "list");
    (D.scenes || []).forEach((x) => scnRow(list, x, D));
    if (!(D.scenes || []).length) div("ac-scn-note", list, esc(T("scn.empty", "Aucune scène. Réglez la console puis « Enregistrer… ».")));
    const sh = div("ac-scn-safe", box);
    div("ac-sec", sh, esc(T("safe.title", "Protections au rappel (communes)")));
    safeGrid(sh);
  }
  // Store form: number (empty = next whole number), name, fade (s), switches at the end or the start.
  function scnForm(host, D) {
    const f = SCN.form, box = div("ac-scn-form", host);
    const field = (lab, inp) => { const l = div("ac-scn-field", box); div("ac-scn-flab", l, esc(lab)); l.appendChild(inp); return inp; };
    const inp = (type, val, ph, aria) => { const i = document.createElement("input"); i.type = type; i.className = "ac-zinput"; i.value = val;
      if (ph) i.placeholder = ph; i.setAttribute("aria-label", aria); return i; };
    const n = field(T("scn.number", "Numéro"), inp("text", f.number, T("scn.number_auto", "suivant"), T("scn.number", "Numéro")));
    n.inputMode = "decimal"; n.addEventListener("input", () => { f.number = n.value; });
    const nm = field(T("scn.name", "Nom"), inp("text", f.name, "", T("scn.name", "Nom")));
    nm.maxLength = 80; nm.addEventListener("input", () => { f.name = nm.value; });
    const fd = field(T("scn.fade", "Fondu (s)"), inp("number", f.fade, "0", T("scn.fade", "Fondu (s)")));
    fd.min = "0"; fd.max = "600"; fd.step = "0.1"; fd.addEventListener("input", () => { f.fade = fd.value; });
    const at = mk("buttons", div("ac-scn-field", box), { label: T("scn.switch_at", "Commutateurs (mutes, A/B…)"), value: f.at,
      options: [{ value: "end", label: T("scn.at_end", "à la fin") }, { value: "start", label: T("scn.at_start", "au début") }] });
    at.on("change", (v) => { f.at = v; });
    const act = div("ac-scn-nav", box);
    scnBtn(act, T("scn.save", "Enregistrer"), () => {
      const num = String(f.number).trim().replace(",", ".");
      const exist = num && (D.scenes || []).find((x) => String(x.number) === String(Number(num)));
      if (exist && !(SCN.confirm && SCN.confirm.kind === "replace")) { SCN.confirm = { kind: "replace", x: exist }; renderScenes(); return; }
      scnStore(num);
    }, "accent");
    scnBtn(act, T("scn.cancel", "Annuler"), () => { SCN.form = null; SCN.confirm = null; renderScenes(); });
    if (SCN.confirm && SCN.confirm.kind === "replace") {
      const c = div("ac-scn-confirm", box);
      c.setAttribute("role", "alert");
      div("", c, esc(fmt(T("scn.replace_q", "La scène {n} existe : la remplacer par l'état actuel de la console ?"), { n: scnLabel(SCN.confirm.x) })));
      scnBtn(c, T("scn.replace", "Remplacer"), () => scnStore(String(SCN.confirm.x.number)), "danger");
      scnBtn(c, T("scn.cancel", "Annuler"), () => { SCN.confirm = null; renderScenes(); });
    }
    setTimeout(() => { try { nm.focus({ preventScroll: true }); } catch (e) { /* ignored */ } }, 0);
  }
  async function scnStore(num) {
    const f = SCN.form, body = { name: f.name.trim(), fade_ms: Math.max(0, Math.round(Number(f.fade || 0) * 1000)), switch_at: f.at };
    if (num) { if (!isFinite(Number(num))) { toastErr(scnText("bad_number")); return; } body.number = Number(num); }
    const r = await scnPost("/scenes/store", body);
    if (r) { SCN.form = null; SCN.confirm = null; TOAST(fmt(T("scn.stored", "Scène {n} enregistrée"), { n: scnLabel(r.scene) })); renderScenes(); }
  }
  // One row: recall (the big target), then edit (rename, renumber, fade, switch moment, delete — confirmed in place).
  function scnRow(host, x, D) {
    const row = div("ac-scn-row" + (x.id === D.current ? " on" : ""), host);
    row.setAttribute("role", "listitem");
    const go = document.createElement("button");
    go.type = "button"; go.className = "ac-scn-go";
    go.innerHTML = '<span class="ac-scn-num">' + esc(x.number) + '</span><span class="ac-scn-name">' + esc(x.name || T("scn.unnamed", "Sans nom")) + "</span>"
      + '<span class="ac-scn-meta">' + esc((x.fade_ms ? fmt(T("scn.fade_s", "fondu {s} s"), { s: (x.fade_ms / 1000).toFixed(1).replace(/\.0$/, "") }) : T("scn.cut", "coupe franche"))
      + (x.scope ? " · " + fmt(T("scn.partial", "{n} élément(s)"), { n: x.scope.length }) : "")) + "</span>";
    go.title = fmt(T("scn.recall_t", "Rappeler la scène {n}"), { n: scnLabel(x) });
    go.addEventListener("click", () => scnGo("/scenes/recall", { id: x.id }));
    row.appendChild(go);
    const ed = iconBtn(row, "settings", T("scn.edit", "Modifier la scène"), () => { SCN.edit = SCN.edit && SCN.edit.id === x.id ? null : { id: x.id, number: x.number, name: x.name,
      fade: (x.fade_ms || 0) / 1000, at: x.switch_at, del: false }; renderScenes(); }, !!(SCN.edit && SCN.edit.id === x.id));
    ed.classList.add("ac-scn-edb");
    if (!(SCN.edit && SCN.edit.id === x.id)) return;
    const e = SCN.edit, box = div("ac-scn-form ac-scn-form--edit", host);
    const field = (lab, type, val, set) => { const l = div("ac-scn-field", box); div("ac-scn-flab", l, esc(lab));
      const i = document.createElement("input"); i.type = type; i.className = "ac-zinput"; i.value = val; i.setAttribute("aria-label", lab);
      i.addEventListener("input", () => set(i.value)); l.appendChild(i); return i; };
    field(T("scn.number", "Numéro"), "text", e.number, (v) => { e.number = v; }).inputMode = "decimal";
    field(T("scn.name", "Nom"), "text", e.name || "", (v) => { e.name = v; }).maxLength = 80;
    const fd = field(T("scn.fade", "Fondu (s)"), "number", e.fade, (v) => { e.fade = v; });
    fd.min = "0"; fd.step = "0.1";
    const at = mk("buttons", div("ac-scn-field", box), { label: T("scn.switch_at", "Commutateurs (mutes, A/B…)"), value: e.at,
      options: [{ value: "end", label: T("scn.at_end", "à la fin") }, { value: "start", label: T("scn.at_start", "au début") }] });
    at.on("change", (v) => { e.at = v; });
    const act = div("ac-scn-nav", box);
    scnBtn(act, T("scn.apply", "Valider"), async () => {
      const r = await scnPost("/scenes/edit", { id: x.id, number: Number(String(e.number).replace(",", ".")), name: (e.name || "").trim(),
        fade_ms: Math.max(0, Math.round(Number(e.fade || 0) * 1000)), switch_at: e.at });
      if (r) { SCN.edit = null; renderScenes(); }
    }, "accent");
    scnBtn(act, T("scn.update", "Remplacer par l'état actuel"), () => { SCN.edit.del = "replace"; renderScenes(); });
    scnBtn(act, T("scn.delete", "Supprimer"), () => { SCN.edit.del = "delete"; renderScenes(); }, "danger");
    if (e.del) {
      const c = div("ac-scn-confirm", box);
      c.setAttribute("role", "alert");
      div("", c, esc(fmt(e.del === "delete" ? T("scn.delete_q", "Supprimer la scène {n} ?") : T("scn.replace_q", "La scène {n} existe : la remplacer par l'état actuel de la console ?"), { n: scnLabel(x) })));
      scnBtn(c, e.del === "delete" ? T("scn.delete", "Supprimer") : T("scn.replace", "Remplacer"), async () => {
        const r = e.del === "delete" ? await scnPost("/scenes/delete", { id: x.id }) : await scnPost("/scenes/store", { id: x.id });
        if (r) { SCN.edit = null; renderScenes(); }
      }, "danger");
      scnBtn(c, T("scn.cancel", "Annuler"), () => { SCN.edit.del = false; renderScenes(); });
    }
  }
  // Common protections: one 44 px chip per strip / bus / VCA; tapping opens the tools pop-over (console.build only).
  function safeGrid(host) {
    const g = div("ac-safe-grid", host), can = canBuild();
    if (!can) div("ac-scn-note", host, esc(T("safe.admin_only", "Modifier les protections demande le droit de configurer la console.")));
    safeItems().forEach((it) => {
      const tools = safeOf(it.o.id);
      const b = document.createElement("button");
      b.type = "button"; b.className = "ac-safe-chip" + (tools.length ? " on" : "");
      b.innerHTML = '<span class="ac-safe-n">' + esc(it.o.short || it.o.label || it.o.id) + "</span>"
        + '<span class="ac-safe-t">' + esc(tools.length ? tools.map(SAFE_LABEL).join(", ") : T("safe.none", "libre")) + "</span>";
      b.setAttribute("aria-pressed", tools.length ? "true" : "false");
      b.disabled = !can;
      b.title = (it.o.label || it.o.id) + " · " + (tools.length ? T("safe.on", "protégé") : T("safe.off", "non protégé"));
      b.addEventListener("click", () => safePop(b, it));
      g.appendChild(b);
    });
  }
  function safePop(anchor, it) {
    closePop();
    POP = div("ac-pop ctl-dense ac-safe-pop", document.body);
    div("ac-pop-t", POP, esc((it.o.label || it.o.id) + " · " + T("safe.pop", "Protection au rappel")));
    const cur = safeOf(it.o.id);
    const sel = BC().create("buttons", div("", POP), { multiple: true, label: T("safe.tools", "Outils protégés"),
      options: [{ value: "all", label: SAFE_LABEL("all") }].concat(SAFE_TOOLS.map((t) => ({ value: t, label: SAFE_LABEL(t) }))), value: cur });
    CTLS.push(sel);
    sel.on("change", async (v) => {
      const was = safeOf(it.o.id);
      let r = null;
      if (v.indexOf("all") >= 0 && was.indexOf("all") < 0) r = await scnPost("/safe", { id: it.o.id, on: true, tools: "all" });
      else if (v.indexOf("all") < 0 && was.indexOf("all") >= 0) {
        r = await scnPost("/safe", { id: it.o.id, on: false, tools: "all" });
        const keep = v.filter((t) => t !== "all");
        if (r && keep.length) r = await scnPost("/safe", { id: it.o.id, on: true, tools: keep });
      } else {
        const add = v.filter((t) => was.indexOf(t) < 0), rem = was.filter((t) => v.indexOf(t) < 0);
        if (add.length) r = await scnPost("/safe", { id: it.o.id, on: true, tools: add });
        if (rem.length) r = await scnPost("/safe", { id: it.o.id, on: false, tools: rem });
      }
      if (r) { DOC.safe = Object.assign({}, DOC.safe || {}); if (r.tools.length) DOC.safe[it.o.id] = r.tools; else delete DOC.safe[it.o.id];
        sel.set(r.tools); scnDecorate(); if (VIEW === "settings") render(); else renderScenes(); }
    });
    const r = anchor.getBoundingClientRect(), w = Math.min(440, window.innerWidth - 32);
    POP.style.width = w + "px";
    POP.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.left)) + "px";
    POP.style.top = Math.min(window.innerHeight - 60, r.bottom + 6) + "px";
    document.addEventListener("pointerdown", popAway, true);
    POP.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closePop(); });
  }
  // Visual mark on every protected column (console, detailed view): a badge that names it, never a control.
  function scnDecorate() {
    if (!ELV || !DOC) return;
    ELV.querySelectorAll(".ac-safe-badge").forEach((n) => n.remove());
    ELV.querySelectorAll(".ac-st[data-id], .ac-col[data-id]").forEach((col) => {
      const tools = safeOf(col.dataset.id);
      col.classList.toggle("ac-safe", tools.length > 0);
      if (!tools.length) return;
      const b = div("ac-safe-badge", col, esc(tools.indexOf("all") >= 0 ? T("safe.badge", "SAFE") : T("safe.badge_part", "SAFE ·") + " " + tools.length));
      b.title = T("safe.title", "Protections au rappel (communes)") + " : " + tools.map(SAFE_LABEL).join(", ");
      b.setAttribute("aria-label", b.title);
    });
  }
  // /state.scenes (every poll): current scene and fade progress in the panel header; the list reloads on change.
  function scnState(s) {
    const sc = s && s.scenes;
    if (!sc || PUBLIC) return;
    const sig = [sc.current, sc.count].join("|");
    if (SCN.data) { SCN.data.current = sc.current; SCN.data.fading = sc.fading; }
    if (SCN.curEl) SCN.curEl.textContent = scnFadeText(SCN.data);
    if (sig !== SCN.sig) { SCN.sig = sig; if (SCN.open || VIEW === "settings") scnLoad().then(() => { if (SCN.open) renderScenes(); }); }
  }
  // Settings › Scènes: defaults of a new scene, and the overview of the common protections (editing: console.build).
  function renderSceneSettings(host) {
    const D = SCN.data || { defaults: { fade_ms: 0, switch_at: "end" } };
    if (!SCN.data) scnLoad().then(() => { if (VIEW === "settings" && CFGP.tab === "scenes") render(); });
    const sec = div("ac-mon-sec", host);
    div("ac-sec", sec, esc(T("scn.defaults", "Nouvelle scène : réglages par défaut")));
    const l = div("ac-scn-field", sec);
    div("ac-scn-flab", l, esc(T("scn.fade", "Fondu (s)")));
    const i = document.createElement("input");
    i.type = "number"; i.min = "0"; i.max = "600"; i.step = "0.1"; i.className = "ac-zinput"; i.value = (D.defaults.fade_ms || 0) / 1000;
    i.setAttribute("aria-label", T("scn.fade", "Fondu (s)"));
    i.addEventListener("change", () => scnPost("/scenes/defaults", { fade_ms: Math.max(0, Math.round(Number(i.value || 0) * 1000)) }));
    l.appendChild(i);
    const at = mk("buttons", div("ac-scn-field", sec), { label: T("scn.switch_at", "Commutateurs (mutes, A/B…)"), value: D.defaults.switch_at || "end",
      options: [{ value: "end", label: T("scn.at_end", "à la fin") }, { value: "start", label: T("scn.at_start", "au début") }] });
    at.on("change", (v) => scnPost("/scenes/defaults", { switch_at: v }));
    const sf = div("ac-mon-sec", host);
    div("ac-sec", sf, esc(T("safe.title", "Protections au rappel (communes)")));
    div("ac-scn-note", sf, esc(T("safe.note", "Un élément protégé ne bouge pas quand une scène est rappelée, quel que soit l'opérateur. Par outil (le fader du présentateur reste, son EQ suit) ou en entier.")));
    safeGrid(sf);
  }

  // ═══ SHOWS (lot 3 of the memories, 2026-10-17) ═══════════════════════════════════════════════
  // A show = the WHOLE console document (strips, buses, patch, routing, plugins, zones and its cue list), kept by the
  // orchestrator in a library of the installation (app/plugin_shows.py), readable from every console. Loading is a
  // STRUCTURE application, off air: the report comes first (validation, latency jumps, absent flows, orphan zone
  // grants), then the confirmation — built into the page, never confirm(). Save / load / import / delete: console.build.
  const SHW = { data: null, err: null, busy: false, report: null, opts: { unwire_missing: false, rebind_own: true }, del: null, name: "" };
  const showsUrl = (p) => BASE ? null : ("/api/plugin-shows/" + TYPE + p);
  const showsCtUrl = (p) => BASE ? null : ("/api/containers/" + VMID + "/shows" + p);
  function showsReset() { SHW.data = null; SHW.err = null; SHW.busy = false; SHW.report = null; SHW.del = null; }
  function shwErr(b, status) {
    b = b || {};
    if (b.error === "forbidden" || status === 403) return fmt(T("err.perm", "Droit manquant : {p}"), { p: b.missing_permission || "console.build" });
    const fb = { name_taken: "Ce nom de show existe déjà.", name_required: "Donnez un nom au show.", name_too_long: "Nom trop long ({max} caractères au plus).",
      not_found: "Show introuvable.", show_newer_than_plugin: "Show écrit par une version plus récente de la console ({show_version}) que celle-ci ({plugin_version}) : mettez la console à jour.",
      wrong_plugin_type: "Ce fichier est un show d'un autre type de plugin ({found}).", bad_format: "Ce fichier n'est pas un show.",
      bad_format_version: "Version de fichier non gérée ({found}).", bad_document: "Show vide ou illisible.",
      container_unreachable: "La console ne répond pas : rien n'a été chargé.", snapshot_unreadable: "Document de la console illisible : rien n'a été enregistré.",
      stale_version: "La console a changé depuis le rapport : rapport refait, vérifiez-le avant de charger.", no_shows: "Ce plugin n'a pas de shows." }[b.error];
    return fmt(T("shw.err." + (b.error || "x"), fb || (b.error || ("HTTP " + status))), b);
  }
  async function shwFetch(url, opts) {
    const r = await fetch(url, Object.assign({ cache: "no-store" }, opts || {}));
    let b = {};
    try { b = await r.json(); } catch (e) { /* empty body */ }
    return { ok: r.ok, status: r.status, body: b };
  }
  const shwPost = (url, body, method) => shwFetch(url, { method: method || "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  async function showsLoad() {
    const u = showsUrl("");
    if (!u) return;
    try {
      const r = await shwFetch(u);
      if (r.ok) { SHW.data = r.body; SHW.err = null; } else SHW.err = shwErr(r.body, r.status);
    } catch (e) { SHW.err = fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message }); }
  }
  const shwRerender = () => { if (alive && VIEW === "settings" && CFGP.tab === "shows") render(); };
  function shwBtn(host, label, fn, tone) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-shw-btn" + (tone ? " ac-shw-btn--" + tone : ""); b.textContent = label;
    b.addEventListener("click", fn);
    host.appendChild(b);
    return b;
  }
  function shwSummary(s) {
    const m = s.summary || {};
    return [fmt(T("shw.n_strips", "{n} tranches"), { n: m.strips || 0 }), fmt(T("shw.n_buses", "{n} bus"), { n: m.buses || 0 }),
      fmt(T("shw.n_outputs", "{n} sorties"), { n: m.outputs || 0 }), fmt(T("shw.n_scenes", "{n} scènes"), { n: m.scenes || 0 }),
      fmt(T("shw.n_inputs", "{n} flux d'entrée"), { n: (m.inputs || []).length })].join(" · ");
  }
  async function shwSave(overwrite) {
    const name = SHW.name.trim();
    if (!name) { showNotice("error", [shwErr({ error: "name_required" })]); return; }
    SHW.busy = true; render();
    try {
      const r = await shwPost(showsCtUrl(""), { name, overwrite: !!overwrite });
      if (r.ok) { SHW.name = ""; showNotice("ok", [fmt(T("shw.saved", "Show « {n} » enregistré."), { n: r.body.show.name })]); await showsLoad(); }
      else if (r.body.error === "name_taken") {
        showNotice("warn", [shwErr(r.body)], [{ label: T("shw.replace", "Remplacer"), tone: "warn", fn: () => { hideNotice(); shwSave(true); } },
          { label: T("cancel", "Annuler"), fn: () => hideNotice() }]);
      } else showNotice("error", [shwErr(r.body, r.status)]);
    } catch (e) { showNotice("error", [fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message })]); }
    finally { SHW.busy = false; shwRerender(); }
  }
  function shwImport(file) {
    const rd = new FileReader();
    rd.onload = async () => {
      let doc;
      try { doc = JSON.parse(rd.result); } catch (e) { showNotice("error", [shwErr({ error: "bad_format" })]); return; }
      const send = async (mode) => {
        const r = await shwPost(showsUrl("/import"), { document: doc, mode });
        if (r.ok) { showNotice("ok", [fmt(T("shw.imported", "Show « {n} » importé."), { n: r.body.show.name })]); await showsLoad(); shwRerender(); }
        else if (r.body.error === "name_taken") showNotice("warn", [shwErr(r.body)], [{ label: T("shw.replace", "Remplacer"), tone: "warn", fn: () => { hideNotice(); send("overwrite"); } },
          { label: T("cancel", "Annuler"), fn: () => hideNotice() }]);
        else showNotice("error", [shwErr(r.body, r.status)]);
      };
      try { await send("new"); } catch (e) { showNotice("error", [fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message })]); }
    };
    rd.readAsText(file);
  }
  async function shwCheck(s) {
    SHW.busy = true; SHW.report = { sid: s.id, name: s.name, rep: null }; render();
    try {
      const r = await shwPost(showsCtUrl("/" + s.id + "/check"), SHW.opts);
      if (SHW.report && SHW.report.sid === s.id) SHW.report.rep = r.ok ? r.body : { error: shwErr(r.body, r.status) };
    } catch (e) { if (SHW.report) SHW.report.rep = { error: fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message }) }; }
    finally { SHW.busy = false; shwRerender(); }
  }
  async function shwLoadShow() {
    const R = SHW.report, rep = R && R.rep;
    if (!rep || !rep.validation) return;
    SHW.busy = true; render();
    try {
      // the latency jumps were READ in the report: loading accepts those (a different jump → stale → report again)
      const r = await shwPost(showsCtUrl("/" + R.sid + "/load"), Object.assign({ base_version: rep.base_version,
        accept_latency_jump: (rep.validation.latency_jump || []).length > 0 }, SHW.opts));
      if (r.ok) {
        SHW.report = null;
        showNotice("ok", [fmt(T("shw.loaded", "Show « {n} » chargé (version {v})."), { n: R.name, v: r.body.version })]);
        await fetchDoc(true);
        scnLoad();
        await showsLoad();
      } else if (r.body.error === "stale_version" || r.body.error === "latency_jump") {
        showNotice("warn", [shwErr({ error: "stale_version" })]);
        await shwCheck({ id: R.sid, name: R.name });
      } else showNotice("error", [shwErr(r.body, r.status)].concat((r.body.errors || []).map((e) => errText(e, {}))));
    } catch (e) { showNotice("error", [fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message })]); }
    finally { SHW.busy = false; shwRerender(); }
  }
  function shwReport(host) {
    const box = div("ac-shw-report", host);
    const rep = SHW.report.rep;
    const warn = div("ac-shw-warn", box);
    div("ac-shw-warn-t", warn, esc(T("shw.offair", "Hors antenne : charger un show recompile la console.")));
    div("", warn, esc(T("shw.offair_note", "Tranches, bus, patch, routage, plugins, zones et conduite de scènes sont remplacés par ceux du show ; les latences de sortie peuvent bouger.")));
    if (!rep) { div("ac-scn-note", box, esc(T("shw.checking", "Vérification par la console…"))); return; }
    if (rep.error) { div("ac-shw-bad", box, esc(rep.error)); shwBtn(div("ac-shw-acts", box), T("cancel", "Annuler"), () => { SHW.report = null; render(); }); return; }
    const v = rep.validation || {}, nm = (id) => (rep.names || {})[(id || "").split("/")[0]] || id;
    const sec = (title) => { const d = div("ac-shw-sec", box); div("ac-shw-sec-t", d, esc(title)); return d; };
    if (!v.ok) {
      const d = sec(T("shw.invalid", "La console refuse ce show :"));
      (v.errors || []).forEach((e) => div("ac-shw-bad", d, esc(errText(e, {}))));
      if (!(v.errors || []).length) div("ac-shw-bad", d, esc(shwErr({ error: v.error || "bad_document" }, v.status)));
    }
    const jumps = v.latency_jump || [];
    if (jumps.length) {
      const d = sec(T("jump_title", "Cette modification décale la latence de sortie :"));
      jumps.forEach((j) => div("", d, esc(nm(j.output) + " : " + num(j.before_ms, { unit: "ms", precision: 1 }) + " → " + num(j.after_ms, { unit: "ms", precision: 1 }))));
    } else if (v.ok) div("ac-scn-note", box, esc(T("shw.no_jump", "Aucune latence de sortie ne bouge.")));
    const fl = rep.flows || [], absent = fl.filter((f) => f.status === "absent" || f.status === "unwired"), rebound = fl.filter((f) => f.status === "rebound");
    if (absent.length) {
      const d = sec(fmt(T("shw.absent", "{n} flux d'entrée absent(s) de ce plateau :"), { n: absent.length }));
      absent.forEach((f) => div("", d, esc(f.label + " · " + (f.was || f.flow) + " — " + (f.status === "unwired" ? T("shw.unwired", "sera débranché") : T("shw.kept", "gardé : se branchera s'il apparaît")))));
    }
    if (rebound.length) {
      const d = sec(T("shw.rebound", "Sorties de la console d'origine rebouclées, rattachées à celle-ci :"));
      rebound.forEach((f) => div("", d, esc(f.label + " · " + f.was + " → " + f.flow)));
    }
    div("ac-scn-note", box, esc(fmt(T("shw.present", "{n} flux d'entrée présent(s) sur ce plateau."), { n: fl.filter((f) => f.status === "present").length })));
    const og = (rep.zones || {}).orphan_grants || [];
    if (og.length) div("ac-shw-bad", sec(T("shw.zones", "Zones attribuées sur cette console et absentes du show :")), esc(og.join(", ") + " — " + T("shw.zones_note", "leurs opérateurs ne piloteront que les éléments hors zone.")));
    const opt = div("ac-shw-opts", box);
    [["unwire_missing", T("shw.opt_unwire", "Débrancher les flux absents")], ["rebind_own", T("shw.opt_rebind", "Rattacher les sorties rebouclées à cette console")]].forEach(([k, lab]) => {
      const l = document.createElement("label"); l.className = "ac-shw-opt";
      const c = document.createElement("input"); c.type = "checkbox"; c.checked = !!SHW.opts[k];
      c.addEventListener("change", () => { SHW.opts[k] = c.checked; shwCheck({ id: SHW.report.sid, name: SHW.report.name }); });
      l.appendChild(c); l.appendChild(document.createTextNode(lab)); opt.appendChild(l);
    });
    const acts = div("ac-shw-acts", box);
    const go = shwBtn(acts, jumps.length ? T("shw.load_jump", "Charger hors antenne et accepter le saut") : T("shw.load_go", "Charger hors antenne"), () => shwLoadShow(), "danger");
    go.disabled = !v.ok || SHW.busy;
    shwBtn(acts, T("cancel", "Annuler"), () => { SHW.report = null; render(); });
  }
  function renderShowsTab(host) {
    const sec = div("ac-mon-sec", host);
    div("ac-sec", sec, esc(T("shw.title", "Shows")));
    div("ac-scn-note", sec, esc(T("shw.note", "Un show est la console ENTIÈRE (tranches, bus, patch, routage, plugins, zones et conduite de scènes), réutilisable d'une émission à l'autre et sur une autre console. Le charger recompile la console : hors antenne seulement. Une scène, elle, se rappelle en direct.")));
    if (PUBLIC) return;
    if (!SHW.data && !SHW.err) { showsLoad().then(shwRerender); div("ac-scn-note", sec, esc(T("shw.loading", "Chargement…"))); return; }
    if (SHW.err) { div("ac-shw-bad", sec, esc(SHW.err)); return; }
    const can = !!SHW.data.can_save;
    if (can) {
      const row = div("ac-shw-row", sec);
      const i = document.createElement("input");
      i.type = "text"; i.className = "ac-zinput ac-shw-name"; i.maxLength = 80; i.value = SHW.name;
      i.placeholder = T("shw.name_ph", "Nom du show (ex. Matinale)"); i.setAttribute("aria-label", T("shw.name", "Nom du show"));
      i.addEventListener("input", () => { SHW.name = i.value; });
      i.addEventListener("keydown", (e) => { if (e.key === "Enter") shwSave(false); });
      row.appendChild(i);
      shwBtn(row, T("shw.save", "Enregistrer la console"), () => shwSave(false)).disabled = SHW.busy;
      const f = document.createElement("input");
      f.type = "file"; f.accept = "application/json,.json"; f.hidden = true;
      f.addEventListener("change", () => { if (f.files && f.files[0]) shwImport(f.files[0]); });
      row.appendChild(f);
      shwBtn(row, T("shw.import", "Importer un fichier…"), () => f.click());
    } else div("ac-zones-note", sec, esc(fmt(T("shw.readonly", "Lecture seule : enregistrer ou charger un show demande le droit « {p} »."), { p: SHW.data.permission || "console.build" })));
    const list = div("ac-shw-list", host);
    const shows = SHW.data.shows || [];
    if (!shows.length) div("ac-scn-note", list, esc(T("shw.empty", "Aucun show enregistré sur cette installation.")));
    shows.forEach((s) => {
      const card = div("ac-shw-card", list);
      const head = div("ac-shw-head", card);
      const info = div("ac-shw-info", head);
      div("ac-shw-name-t", info, esc(s.name));
      div("ac-shw-sum", info, esc(shwSummary(s)));
      div("ac-shw-meta", info, esc([s.author, (s.updated_at || "").replace("T", " ").slice(0, 16), "v" + (s.plugin_version || "?"),
        fmt(T("shw.from", "depuis {h}"), { h: s.source_hostname || "?" })].filter(Boolean).join(" · ")
        + (s.last_loaded_at ? " · " + fmt(T("shw.last", "chargé le {d} sur {h}"), { d: s.last_loaded_at.replace("T", " ").slice(0, 16), h: s.last_loaded_on || "?" }) : "")));
      const acts = div("ac-shw-acts", head);
      if (can) shwBtn(acts, T("shw.load", "Charger…"), () => shwCheck(s)).disabled = SHW.busy;
      shwBtn(acts, T("shw.export", "Exporter"), () => { const a = document.createElement("a"); a.href = showsUrl("/" + s.id + "/export"); a.download = ""; document.body.appendChild(a); a.click(); a.remove(); });
      if (can) {
        if (SHW.del === s.id) {
          shwBtn(acts, T("shw.delete_confirm", "Confirmer la suppression"), async () => {
            const r = await shwPost(showsUrl("/" + s.id), {}, "DELETE");
            SHW.del = null;
            if (!r.ok) showNotice("error", [shwErr(r.body, r.status)]);
            await showsLoad(); shwRerender();
          }, "danger");
          shwBtn(acts, T("cancel", "Annuler"), () => { SHW.del = null; render(); });
        } else shwBtn(acts, T("shw.delete", "Supprimer"), () => { SHW.del = s.id; render(); });
      }
      if (SHW.report && SHW.report.sid === s.id) shwReport(card);
    });
  }
  // ═══ end SHOWS ════════════════════════════════════════════════════════════════════════════════
  // ═══ TOOL MEMORIES / CLIPBOARD / COLOR (2026-10-17, docs/chantiers/CONSOLE_MEMOIRES.md, lot 2) ════════════════════
  // From the tool itself (fiche or tool pop-up): « Mémoires… » (recall from the common library or mine, store, rename,
  // delete), « Copier », « Coller » — onto this tool and, chosen with 44 px chips, onto the same tool of other strips.
  // Libraries and clipboard live in the ORCHESTRATOR (/api/console-tools, app/console_tools.py: they follow the operator
  // across consoles); the console applies hot (POST /tools/apply, zone-filtered like any setting). When source and target
  // differ in shape, a dry run comes FIRST and the page says what will pass, stay and be dropped; the operator confirms in
  // place. Strip / bus colour: a closed palette of names, drawn with the theme-invariant --ident-* tokens (base.css).
  // Not on a public page: the orchestrator API is not behind the plugin proxy.
  const TM = { open: null, mode: null, ctx: null, box: null, lists: {}, loading: {}, clip: undefined, form: null, edit: null,
    targets: [], report: null, busy: false, dlg: null, q: "", only: "all" };
  const TM_FAMILY = { filter: "filter", eq4: "eq", comp: "dyn", gate: "dyn", duck: "dyn", limiter: "dyn", limiter_tp: "dyn", delay: "delay",
    gain: "gain", plugin: "plugin" };   // trim : jamais de mémoire ni de copier-coller propre (2026-10-18)
  const TM_COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "violet", "pink", "gray"];
  const TM_COLOR_LABEL = (c) => T("tm.color." + c, ({ none: "Aucune", red: "Rouge", orange: "Orange", yellow: "Jaune", green: "Vert",
    cyan: "Cyan", blue: "Bleu", violet: "Violet", pink: "Rose", gray: "Gris" })[c] || c);
  const tmApi = (p) => (BASE ? null : "/api/console-tools" + p);
  function tmToolOf(e) {
    if (!e) return null;
    if (e.kind === "module" && TM_FAMILY[e.type]) return { type: e.type, uri: e.type === "plugin" ? ((e.params || {}).uri || "") : null };
    if (e.kind === "trim") return { type: "trim", uri: null };
    return null;
  }
  const tmKey = (t) => (t.type === "plugin" ? "plugin:" + t.uri : t.type);
  const tmToolLabel = (t) => (!t ? "" : t.type === "plugin" ? pluginName(t.uri) : t.type === "trim" ? FIXED_LABEL("trim") : MOD_LABEL(t.type));
  function tmParam(rel) {
    const m = /^b(\d)\.(.+)$/.exec(rel);
    if (m) return "B" + m[1] + " " + specLabel({ k: m[2] });
    return rel === "state" ? T("tm.plugin_state", "état interne") : specLabel({ k: rel });
  }
  function tmTargetName(path) {
    const parts = path.split("."), it = findItem(parts[1]);
    const e = it && getAt(DOC, path);
    return (it ? (it.o.label || it.o.id) : parts[1]) + (e ? " · " + tmToolLabel(tmToolOf(e)) : "");
  }
  async function tmFetch(p, method, body) {
    const u = tmApi(p);
    if (!u) return { ok: false, status: 0, body: { error: "public" } };
    let r;
    try {
      r = await fetch(u, { method: method || "GET", headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
    } catch (e) { return { ok: false, status: 0, body: { error: "unreachable" } }; }
    let b = null;
    try { b = await r.json(); } catch (e) { b = { error: "http_" + r.status }; }
    return { ok: r.ok, status: r.status, body: b || {} };
  }
  function tmErrText(b) {
    const c = (b && (b.error_code || b.error)) || "other", p = Object.assign({}, b || {}, (b && b.params) || {});
    return fmt(T("tm.err." + c, T("tm.err.other", "Refusé ({c})")), { c, max: p.max || p.max_len, name: p.name, p: p.missing_permission });
  }
  // The bar under a tool's chip (COMPACT since 2026-10-17, « Bibliothèques et affichage compact des mémoires »): the
  // tool's name, a row of 44 px memory chips — the operator's FAVOURITES first, then the last used, 8 at most, computed
  // by the orchestrator (`compact`) — one touch recalls on this tool (another shape: the « at best » report comes FIRST,
  // as before), then « Toutes… » (the full pop-up: search, infos, apply on several strips, store, rename, delete,
  // favourite), « Copier », « Coller ». The inline box below only carries a chip's report or the paste panel.
  function tmBar(host, it, base, el) {
    if (PUBLIC || WIN || !el || !tmToolOf(el)) return;
    const path = base + ".chain." + el.id, dis = !canOperate(it.o.id);
    const tool = tmToolOf(el), key = tmKey(tool);
    const bar = div("ac-tm-bar", host);
    // l'OUTIL visé est nommé (2026-10-17) : une fiche « Filtre · égaliseur » porte deux rangées identiques (filtre, puis
    // EQ) — sans nom, on copiait le filtre en croyant copier l'EQ, et le collage sur un EQ était refusé
    const tname = tmToolLabel(tool);
    div("ac-tm-name", bar, esc(tname));
    bar.setAttribute("aria-label", tname);
    const box = div("ac-tm-box", host);
    box.hidden = true;
    const chips = div("ac-tm-chips", bar);
    chips.dataset.key = key;
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", fmt(T("tm.compact", "Mémoires favorites et récentes · {t}"), { t: tname }));
    chips._tmDraw = () => tmChips(chips, { it, base, el, path }, box, dis);
    chips._tmDraw();
    if (TM.lists[key] === undefined) tmLoad(key);
    const btn = (txt, fn, off, pressed, title) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-fiche-btn ac-tm-btn";
      b.textContent = txt; b.disabled = !!off; if (pressed !== undefined) b.setAttribute("aria-pressed", pressed ? "true" : "false");
      if (title) { b.title = title; b.setAttribute("aria-label", title); }
      b.addEventListener("click", fn); bar.appendChild(b); return b; };
    const open = TM.open === path;
    btn(T("tm.all", "Toutes…"), () => tmAllOpen({ it, base, el, path }), false, open && TM.mode === "all",
      fmt(T("tm.all_t", "Toutes les mémoires · {t}"), { t: tname }));
    btn(T("tm.copy", "Copier"), () => tmCopy(path), false, undefined, fmt(T("tm.copy_tool", "Copier {t}"), { t: tname }));
    btn(T("tm.paste", "Coller"), () => tmToggle(path, "paste", it, base, el), dis, open && TM.mode === "paste",
      fmt(T("tm.paste_tool", "Coller sur {t}"), { t: tname }));
    if (open && TM.mode !== "all") { TM.box = box; TM.ctx = { it, base, el, path }; tmDraw(); }
  }
  // The compact row: MY favourites (★) then MY last recalls (per user, orchestrator); nothing to show yet → a short hint, never an empty band.
  function tmChips(host, c, box, dis) {
    host.innerHTML = "";
    const L = TM.lists[tmKey(tmToolOf(c.el))];
    if (!L) return;
    const list = L.compact || [];
    if (!list.length) { div("ac-tm-none", host, esc(T("tm.compact_none", "Aucune favorite ni récente"))); return; }
    list.forEach((x) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ac-tm-chip" + (x.favorite ? " ac-tm-chip--fav" : "");
      b.textContent = (x.favorite ? "★ " : "") + x.name;
      b.title = fmt(T("tm.recall_t", "Rappeler « {n} »"), { n: x.name });
      b.disabled = dis;
      b.addEventListener("click", () => {
        TM.open = c.path; TM.mode = "chip"; TM.ctx = c; TM.box = box; TM.report = null; TM.targets = [c.path];
        tmRun({ memory: x.id, name: x.name });
      });
      host.appendChild(b);
    });
  }
  function tmChipsRefresh(key) {
    document.querySelectorAll(".ac-tm-chips").forEach((n) => { if (n.dataset.key === key && n._tmDraw) n._tmDraw(); });
  }
  function tmToggle(path, mode, it, base, el) {
    if (TM.open === path && TM.mode === mode) { TM.open = null; TM.report = null; render(); return; }
    tmAllClose(true);
    TM.open = path; TM.mode = mode; TM.report = null; TM.form = null; TM.edit = null; TM.targets = [path];
    TM.ctx = { it, base, el, path };
    tmLoadClip();
    if (POP && TOOL.cur) toolBuild(); else render();
  }
  async function tmLoad(key) {
    if (TM.loading[key]) return;
    TM.loading[key] = true;
    try {
      const r = await tmFetch("/" + VMID + "/memories?key=" + encodeURIComponent(key));
      TM.lists[key] = r.ok ? r.body : { error: r.body, shared: [], mine: [], shared_with_me: [], compact: [] };
    } finally { TM.loading[key] = false; }
    tmChipsRefresh(key);
    tmDraw();
  }
  async function tmLoadClip() {
    const r = await tmFetch("/clipboard");
    TM.clip = r.ok ? (r.body.clipboard || null) : null;
    tmDraw();
  }
  async function tmCopy(path) {
    const r = await tmFetch("/" + VMID + "/copy", "POST", { element: path });
    if (!r.ok) { toastErr(tmErrText(r.body)); return; }
    TM.clip = r.body.clipboard;
    TOAST(fmt(T("tm.copied", "Copié : {what} (presse-papier personnel, toutes consoles)"), { what: tmTargetName(path) }));
    tmDraw();
  }
  function tmDraw() {
    const box = TM.box, c = TM.ctx;
    if (!box || !box.isConnected || !c || TM.open !== c.path) return;
    box.innerHTML = ""; box.hidden = false;
    const tool = tmToolOf(c.el);
    if (TM.mode === "all") tmAllPanel(box, c, tool);              // the full pop-up (its report is drawn inside)
    else if (TM.report) tmReport(box);
    else if (TM.mode === "chip") box.hidden = true;               // a chip recalled at once: nothing to show
    else tmPastePanel(box, c, tool);
  }
  // « Apply on »: this tool, and the same family of tool on the strips / buses this operator may touch.
  function tmTargets(host, c, family) {
    const opts = [];
    itemsOf().forEach((x) => {
      if (!canOperate(x.o.id)) return;
      (x.o.chain || []).forEach((e) => {
        const t = tmToolOf(e);
        if (t && TM_FAMILY[t.type] === family) opts.push({ value: baseOf(x) + ".chain." + e.id, label: (x.o.short || x.o.label || x.o.id) + " · " + tmToolLabel(t) });
      });
    });
    if (opts.length < 2) return;
    TM.targets = TM.targets.filter((p) => opts.some((o) => o.value === p));
    if (!TM.targets.length) TM.targets = [c.path];
    const sel = mk("buttons", div("ac-tm-targets", host), { multiple: true, label: T("tm.targets", "Appliquer sur"), options: opts, value: TM.targets });
    sel.on("change", (v) => { TM.targets = v.length ? v : [c.path]; });
  }
  // ── the FULL pop-up (« Toutes… »): a dialog of its own, above the tool pop-up / fiche. Built from plain nodes and
  // the same panels as before (targets, store form, report); redrawn after every render (its controls live in the
  // render's registries). Search over name, folder, tags and author; a filter by library; favourites first.
  function tmAllOpen(c) {
    tmAllClose(true);
    TM.open = c.path; TM.mode = "all"; TM.ctx = c; TM.report = null; TM.form = null; TM.edit = null; TM.targets = [c.path];
    const ov = div("ac-tm-dlg", document.body);
    ov.setAttribute("role", "dialog");
    ov.setAttribute("aria-modal", "true");
    ov.setAttribute("aria-label", fmt(T("tm.mem_title", "Mémoires · {t}"), { t: tmToolLabel(tmToolOf(c.el)) }));
    ov.addEventListener("keydown", (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); tmAllClose(); } });
    ov.addEventListener("pointerdown", (ev) => { if (ev.target === ov) tmAllClose(); });
    TM.dlg = div("ac-tm-dlg-in", ov);
    TM.box = TM.dlg;
    tmLoad(tmKey(tmToolOf(c.el)));
    tmDraw();
  }
  function tmAllClose(quiet) {
    const ov = TM.dlg && TM.dlg.parentNode;
    if (ov) ov.remove();
    if (TM.dlg && TM.box === TM.dlg) TM.box = null;
    TM.dlg = null;
    if (TM.mode === "all") { TM.open = null; TM.mode = null; TM.report = null; if (!quiet && POP && TOOL.cur) toolBuild(); }
  }
  // after a render: the context (strip, element) is looked up again; gone → the pop-up closes
  function tmAllRebuild() {
    if (!TM.dlg || TM.mode !== "all" || !TM.ctx) return;
    const it = findItem(TM.ctx.it.o.id), el = it && getAt(DOC, TM.ctx.path);
    if (!it || !el || !tmToolOf(el)) { tmAllClose(true); return; }
    TM.ctx = { it, base: TM.ctx.base, el, path: TM.ctx.path };
    TM.box = TM.dlg;
    tmDraw();
  }
  const TM_ORIGIN = () => ({ shared: T("tm.o_shared", "Commune"), mine: T("tm.o_mine", "La mienne"), shared_with_me: T("tm.o_with_me", "Partagée avec moi") });
  function tmAllPanel(box, c, tool) {
    const key = tmKey(tool), L = TM.lists[key];
    const head = div("ac-tm-dlg-h", box);
    div("ac-tm-title", head, esc(fmt(T("tm.mem_title", "Mémoires · {t}"), { t: tmToolLabel(tool) })));
    div("ac-top-sp", head);
    const x = document.createElement("button");
    x.type = "button"; x.className = "ac-fiche-btn ac-tm-btn"; x.textContent = "✕"; x.setAttribute("aria-label", T("close", "Fermer"));
    x.addEventListener("click", () => tmAllClose());
    head.appendChild(x);
    if (TM.report) { tmReport(box); return; }
    if (!L) { div("ac-scn-note", box, esc(T("tm.loading", "Chargement…"))); return; }
    if (L.error) div("ac-scn-rep-l", box, esc(tmErrText(L.error)));
    const tb = div("ac-tm-tools", box);
    const q = document.createElement("input");
    q.type = "search"; q.className = "ac-zinput ac-tm-search"; q.value = TM.q; q.maxLength = 60;
    q.placeholder = T("tm.search", "Rechercher (nom, dossier, étiquette, auteur)"); q.setAttribute("aria-label", T("tm.search", "Rechercher (nom, dossier, étiquette, auteur)"));
    tb.appendChild(q);
    const only = div("ac-tm-only", tb);
    only.setAttribute("role", "group");
    only.setAttribute("aria-label", T("tm.only", "Bibliothèque"));
    const origins = TM_ORIGIN();
    [["all", T("tm.o_all", "Toutes")], ["fav", "★ " + T("tm.o_fav", "Favorites")], ["mine", origins.mine], ["shared", origins.shared]]
      .concat((L.shared_with_me || []).length ? [["shared_with_me", origins.shared_with_me]] : []).forEach(([v, lab]) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "ac-tm-chip"; b.textContent = lab;
        b.setAttribute("aria-pressed", TM.only === v ? "true" : "false");
        b.addEventListener("click", () => { TM.only = v; tmDraw(); });
        only.appendChild(b);
      });
    const list = div("ac-tm-list", box);
    const draw = () => {
      list.innerHTML = "";
      const s = TM.q.trim().toLowerCase();
      const all = [].concat(L.shared || [], L.mine || [], L.shared_with_me || []).filter((m) =>
        (TM.only === "all" || (TM.only === "fav" ? m.favorite : m.which === TM.only))
        && (!s || [m.name, m.folder || "", (m.tags || []).join(" "), (m.author || {}).name || ""].join(" ").toLowerCase().indexOf(s) >= 0));
      all.sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0) || String(a.name).localeCompare(String(b.name)));
      if (!all.length) div("ac-scn-note", list, esc((L.shared || []).length + (L.mine || []).length ? T("tm.no_match", "Aucune mémoire ne correspond.") : T("tm.empty", "Aucune mémoire pour cet outil.")));
      all.forEach((m) => tmMemRow(list, c, m, m.which === "mine" || (m.which === "shared" && L.can_share)));
    };
    q.addEventListener("input", () => { TM.q = q.value; draw(); });
    draw();
    if (tool.type === "plugin") div("ac-scn-note", box, esc(T("tm.factory_none", "Présélections d'usine du plugin : pas encore listées par l'hôte de plugins.")));
    tmTargets(box, c, TM_FAMILY[tool.type]);
    tmSaveForm(box, c, L);
    const more = div("ac-scn-nav", box);
    const lb = document.createElement("button");
    lb.type = "button"; lb.className = "ac-fiche-btn ac-tm-btn"; lb.textContent = T("tm.manage", "Dossiers, étiquettes, partage : Réglages › Bibliothèques");
    lb.addEventListener("click", () => { tmAllClose(); closePop(); LIB.kind = "tool_memory"; LIB.data = null; CFGP.tab = "libraries"; setView("settings"); });
    more.appendChild(lb);
  }
  function tmMemRow(host, c, x, canEdit) {
    const row = div("ac-tm-row", host);
    const st = document.createElement("button");
    st.type = "button"; st.className = "ac-tm-star"; st.textContent = x.favorite ? "★" : "☆";
    st.setAttribute("aria-pressed", x.favorite ? "true" : "false");
    st.setAttribute("aria-label", x.favorite ? T("lib.unfav", "Retirer des favoris") : T("lib.fav", "Mettre en favori"));
    st.title = st.getAttribute("aria-label");
    st.addEventListener("click", () => tmFav(x));
    row.appendChild(st);
    const go = document.createElement("button");
    go.type = "button"; go.className = "ac-scn-go ac-tm-go";
    const when = x.updated_at ? String(x.updated_at).replace("T", " ").slice(0, 16) : "";
    const meta = [TM_ORIGIN()[x.which], (x.author || {}).name, when, x.folder ? "▸ " + x.folder : "",
      (x.tags || []).map((t) => "#" + t).join(" "), x.use_count ? fmt(T("lib.uses", "{n} rappel(s)"), { n: x.use_count }) : ""].filter(Boolean).join(" · ");
    go.innerHTML = '<span class="ac-scn-name">' + esc(x.name) + '</span><span class="ac-scn-meta">' + esc(meta) + "</span>";
    go.title = fmt(T("tm.recall_t", "Rappeler « {n} »"), { n: x.name });
    go.disabled = !canOperate(c.it.o.id);
    go.addEventListener("click", () => tmRun({ memory: x.id, name: x.name }));
    row.appendChild(go);
    if (!canEdit) return;
    const on = TM.edit && TM.edit.id === x.id;
    iconBtn(row, "settings", T("tm.edit", "Renommer ou supprimer"), () => { TM.edit = on ? null : { id: x.id, name: x.name, del: false }; tmDraw(); }, on).classList.add("ac-scn-edb");
    if (!on) return;
    const e = TM.edit, f = div("ac-scn-form ac-scn-form--edit", host);
    const l = div("ac-scn-field", f);
    div("ac-scn-flab", l, esc(T("tm.name", "Nom")));
    const i = document.createElement("input");
    i.type = "text"; i.className = "ac-zinput"; i.value = e.name; i.maxLength = 60; i.setAttribute("aria-label", T("tm.name", "Nom"));
    i.addEventListener("input", () => { e.name = i.value; });
    l.appendChild(i);
    const act = div("ac-scn-nav", f);
    scnBtn(act, T("tm.rename", "Renommer"), () => tmEdit(x, "PATCH", { name: e.name.trim() }), "accent");
    scnBtn(act, T("tm.delete", "Supprimer"), () => { e.del = true; tmDraw(); }, "danger");
    if (e.del) {
      const q = div("ac-scn-confirm", f);
      q.setAttribute("role", "alert");
      div("", q, esc(fmt(T("tm.delete_q", "Supprimer la mémoire « {n} » ?"), { n: x.name })));
      scnBtn(q, T("tm.delete", "Supprimer"), () => tmEdit(x, "DELETE"), "danger");
      scnBtn(q, T("tm.cancel", "Annuler"), () => { e.del = false; tmDraw(); });
    }
  }
  async function tmFav(x) {
    const u = BASE ? null : "/api/console-library/" + VMID + "/tool_memory/favorite";
    if (!u) return;
    const r = await libFetch(u, "PUT", { ref: String(x.id), on: !x.favorite });
    if (!r.ok) { toastErr(libErrText(r.body)); return; }
    tmLoad(x.key);
  }
  async function tmEdit(x, method, body) {
    const r = await tmFetch("/memories/" + x.id, method, body);
    if (!r.ok) { toastErr(tmErrText(r.body)); return; }
    TM.edit = null;
    tmLoad(x.key);
  }
  function tmSaveForm(box, c, L) {
    const f = TM.form;
    if (!f) { const a = div("ac-scn-nav", box); scnBtn(a, T("tm.store", "Enregistrer l'outil…"), () => { TM.form = { name: "", which: "mine", replace: false }; tmDraw(); }); return; }
    const fm = div("ac-scn-form", box);
    const l = div("ac-scn-field", fm);
    div("ac-scn-flab", l, esc(T("tm.name", "Nom")));
    const i = document.createElement("input");
    i.type = "text"; i.className = "ac-zinput"; i.value = f.name; i.maxLength = 60; i.setAttribute("aria-label", T("tm.name", "Nom"));
    i.addEventListener("input", () => { f.name = i.value; f.replace = false; });
    l.appendChild(i);
    const w = mk("buttons", div("ac-scn-field", fm), { label: T("tm.library", "Bibliothèque"), value: f.which, options: [{ value: "mine", label: T("tm.lib_mine", "La mienne") }]
      .concat(L.can_share ? [{ value: "shared", label: T("tm.lib_shared", "Commune") }] : []) });
    w.on("change", (v) => { f.which = v || "mine"; f.replace = false; });
    if (!L.can_share) div("ac-scn-note", fm, esc(T("tm.shared_admin", "Écrire dans la bibliothèque commune demande le droit de configurer la console.")));
    const act = div("ac-scn-nav", fm);
    scnBtn(act, T("tm.save", "Enregistrer"), () => tmSave(c), "accent");
    scnBtn(act, T("tm.cancel", "Annuler"), () => { TM.form = null; tmDraw(); });
    if (f.replace) {
      const q = div("ac-scn-confirm", fm);
      q.setAttribute("role", "alert");
      div("", q, esc(fmt(T("tm.replace_q", "« {n} » existe déjà pour cet outil : la remplacer par les réglages actuels ?"), { n: f.name.trim() })));
      scnBtn(q, T("tm.replace", "Remplacer"), () => tmSave(c, true), "danger");
      scnBtn(q, T("tm.cancel", "Annuler"), () => { f.replace = false; tmDraw(); });
    }
    setTimeout(() => { try { if (!f.name) i.focus({ preventScroll: true }); } catch (e) { /* ignored */ } }, 0);
  }
  async function tmSave(c, replace) {
    const f = TM.form;
    if (!f || !f.name.trim()) { toastErr(tmErrText({ error: "bad_name", params: { max_len: 60 } })); return; }
    const r = await tmFetch("/" + VMID + "/memories", "POST", { which: f.which, name: f.name.trim(), element: c.path, replace: !!replace });
    if (r.status === 409 && (r.body.error === "name_taken")) { f.replace = true; tmDraw(); return; }
    if (!r.ok) { toastErr(tmErrText(r.body)); return; }
    TOAST(fmt(T("tm.stored", "Mémoire « {n} » enregistrée"), { n: f.name.trim() }));
    TM.form = null;
    tmLoad(tmKey(tmToolOf(c.el)));
  }
  function tmPastePanel(box, c, tool) {
    div("ac-tm-title", box, esc(T("tm.paste_title", "Coller")));
    const clip = TM.clip;
    if (clip === undefined) { div("ac-scn-note", box, esc(T("tm.loading", "Chargement…"))); return; }
    if (!clip) { div("ac-scn-note", box, esc(T("tm.clip_empty", "Presse-papier vide : « Copier » sur un outil, de n'importe quelle console."))); return; }
    const ct = clip.tool || {}, src = clip.source || {};
    div("ac-tm-clip", box, esc(fmt(T("tm.clip", "Presse-papier : {tool} · {from} ({console})"), { tool: tmToolLabel(ct), from: src.label || "", console: src.console || "" })));
    if (TM_FAMILY[ct.type] !== TM_FAMILY[tool.type]) { div("ac-scn-rep-l", box, esc(tmErrText({ error: "incompatible_tools" }))); return; }
    if (ct.type !== tool.type || (ct.type === "plugin" && ct.uri !== tool.uri))
      div("ac-scn-rep-l", box, esc(T("tm.shape_note", "Outil d'une autre forme : vous verrez ce qui passe avant de confirmer.")));
    tmTargets(box, c, TM_FAMILY[tool.type]);
    const a = div("ac-scn-nav", box);
    scnBtn(a, T("tm.paste_go", "Coller"), () => tmRun({ paste: true }), "accent");
  }
  // Dry run first; same shape everywhere → applied at once; otherwise the report and an in-page confirmation.
  async function tmRun(src, confirmed, withState) {
    const c = TM.ctx;
    if (!c || TM.busy) return;
    const targets = TM.targets.length ? TM.targets.slice() : [c.path];
    const url = "/" + VMID + (src.memory != null ? "/recall" : "/paste");
    const body = Object.assign({ targets }, src.memory != null ? { memory: src.memory } : {});
    TM.busy = true;
    try {
      if (!confirmed) {
        const d = await tmFetch(url, "POST", Object.assign({ dry_run: true }, body));
        if (!d.ok) { toastErr(tmErrText(d.body)); return; }
        if ((d.body.targets || []).some((t) => !t.same || t.error || (t.latency || []).length)) { TM.report = { dry: d.body, src }; tmDraw(); return; }
      }
      const r = await tmFetch(url, "POST", Object.assign({ with_state: !!withState }, body));
      if (!r.ok) { toastErr(tmErrText(r.body)); return; }
      const t = r.body.targets || [];
      const quiet = t.every((x) => x.same && !x.error && !(x.clamped || []).length && !(x.refused || []).length) && !(r.body.state && !r.body.state.ok);
      TOAST(fmt(T("tm.applied", "{n} réglage(s) appliqué(s)"), { n: r.body.applied || 0 }));
      TM.report = quiet ? null : { done: r.body, src };
      fetchDoc(true);
      tmDraw();
      if (src.memory != null) tmLoad(tmKey(tmToolOf(c.el)));     // counted by the orchestrator: the compact row moves
    } finally { TM.busy = false; }
  }
  function tmReport(box) {
    const R = TM.report, rep = R.dry || R.done;
    div("ac-tm-title", box, esc(R.dry ? T("tm.rep_dry", "Avant de coller : ce que cela va faire") : fmt(T("tm.rep_done", "Appliqué : {n} réglage(s)"), { n: rep.applied || 0 })));
    const list = (a) => a.map(tmParam).join(", ");
    (rep.targets || []).forEach((t) => {
      const b = div("ac-scn-rep", box);
      div("ac-scn-rep-t", b, esc(tmTargetName(t.target)));
      if (t.error) { div("ac-scn-rep-l", b, esc(tmErrText(t))); return; }
      const line = (txt, warn) => div(warn ? "ac-scn-rep-l" : "ac-tm-rep-l", b, esc(txt));
      if (!t.same) line(fmt(T("tm.rep_shape", "Autre forme : {src} → {dst}"), { src: tmToolLabel(t.src), dst: tmToolLabel(t.dst) }), true);
      line(fmt(T("tm.rep_passed", "Passe : {list}"), { list: list(t.passed || []) || "—" }));
      if ((t.kept || []).length) line(fmt(T("tm.rep_kept", "Reste tel quel : {list}"), { list: list(t.kept) }));
      if ((t.ignored || []).length) line(fmt(T("tm.rep_ignored", "Ignoré : {list}"), { list: list(t.ignored) }), true);
      (t.clamped || []).forEach((x) => line(fmt(T("tm.rep_clamped", "Borné : {p} {from} → {to}"), { p: tmParam(x.param), from: x.from, to: x.to }), true));
      (t.latency || []).forEach((x) => line(fmt(T("tm.rep_latency", "Non appliqué, changerait une latence : {p} {from} → {to} (Ordre du signal)"), { p: tmParam(x.param), from: x.from, to: x.to }), true));
      if (t.state === "structure") line(T("tm.rep_state", "État interne du plugin : se charge par une modification de structure"), true);
      if ((t.refused || []).length) line(fmt(T("tm.rep_refused", "Refusé par la console : {list}"), { list: list(t.refused) }), true);
    });
    const st = R.done && R.done.state;
    if (st) div(st.ok ? "ac-tm-rep-l" : "ac-scn-rep-l", box, esc(st.ok ? T("tm.state_ok", "État interne du plugin chargé (structure appliquée).") : tmErrText(st)));
    const a = div("ac-scn-nav", box);
    if (R.dry) {
      const any = (rep.targets || []).some((t) => !t.error && ((t.passed || []).length || t.state === "structure"));
      if (any) scnBtn(a, T("tm.confirm", "Coller quand même"), () => { TM.report = null; tmRun(R.src, true); }, "accent");
      scnBtn(a, T("tm.cancel", "Annuler"), () => { TM.report = null; tmDraw(); });
    } else {
      if (st && st.error === "state_not_requested" && canBuild())
        scnBtn(a, T("tm.load_state", "Charger aussi l'état interne (recompile la console)"), () => { TM.report = null; tmRun(R.src, true, true); }, "accent");
      scnBtn(a, T("tm.close", "Fermer"), () => { TM.report = null; tmDraw(); });
    }
  }
  // Colour of a strip / bus: 44 px swatches (closed palette), a hot setting (/set <coll>.<id>.color, zone-filtered).
  // Colour of a strip / bus (closed palette, a hot setting /set <coll>.<id>.color, zone-filtered). A DROP-DOWN (2026-10-18,
  // « on ne peut pas simplement faire un déroulant ? ça prendrait moins de place ») : one 44 px button showing the colour
  // and its name ; a touch opens the list (swatch + name, « Aucune » first).
  function tmColorRow(host, coll, o) {
    const row = div("ac-tm-colors", host);
    div("ac-sec", row, esc(T("tm.color", "Couleur")));
    const dis = PUBLIC || !canOperate(o.id);
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-tm-cbtn"; b.disabled = dis; b.setAttribute("aria-haspopup", "listbox");
    const paint = () => { const cn = o.color || "none";
      b.innerHTML = '<span class="ac-tm-dot' + (cn === "none" ? " ac-tm-dot--none" : "") + '"' + (cn === "none" ? "" : ' data-color="' + esc(cn) + '"') + "></span>"
        + '<span class="ac-tm-cname">' + esc(TM_COLOR_LABEL(cn)) + '</span><span class="ac-tm-caret">▾</span>';
      b.setAttribute("aria-label", T("tm.color", "Couleur") + " : " + TM_COLOR_LABEL(cn)); };
    paint(); SYNC.push(paint);
    b.addEventListener("click", () => {
      const r = b.getBoundingClientRect();
      closePop();
      POP = div("ac-pop ctl-dense ac-tm-colpop", document.body);
      div("ac-pop-t", POP, esc(T("tm.color", "Couleur")));
      const list = div("ac-tm-clist", POP); list.setAttribute("role", "listbox");
      ["none"].concat(TM_COLORS).forEach((cn) => {
        const it = document.createElement("button");
        it.type = "button"; it.className = "ac-tm-copt"; it.setAttribute("role", "option");
        const on = (o.color || "none") === cn;
        it.setAttribute("aria-selected", on ? "true" : "false");
        it.innerHTML = '<span class="ac-tm-dot' + (cn === "none" ? " ac-tm-dot--none" : "") + '"' + (cn === "none" ? "" : ' data-color="' + esc(cn) + '"') + "></span>" + esc(TM_COLOR_LABEL(cn));
        it.addEventListener("click", () => {
          closePop();
          o.color = cn === "none" ? null : cn;
          sendSet(coll + "." + o.id + ".color", cn === "none" ? null : cn);
          paint(); tmColorDecorate();
        });
        list.appendChild(it);
      });
      const w = Math.min(220, window.innerWidth - 32);
      POP.style.width = w + "px";
      POP.style.left = Math.max(16, Math.min(window.innerWidth - w - 16, r.left)) + "px";
      POP.style.top = Math.min(window.innerHeight - 60, r.bottom + 6) + "px";
      document.addEventListener("pointerdown", popAway, true);
    });
    row.appendChild(b);
  }
  // Every strip / bus node drawn (console columns, detailed view, synoptic, config cards and overview) carries
  // data-color; the stylesheet draws the band. Called from syncAll: a colour set elsewhere shows up within a poll.
  function tmColorDecorate() {
    if (!ELV || !DOC) return;
    const col = {};
    (DOC.strips || []).concat(DOC.buses || []).forEach((o) => { if (o && o.id) col[o.id] = o.color || ""; });
    ELV.querySelectorAll(".ac-st[data-id], .ac-cl-st[data-id], .ac-col[data-id], .ac-syn-node[data-id], .ac-card[data-id], .ac-mini[data-id]").forEach((n) => {
      const c = col[n.dataset.id];
      if (c) { if (n.dataset.color !== c) n.dataset.color = c; } else if (n.dataset.color) delete n.dataset.color;
    });
  }

  // ═══ CREATION WIZARD (0.4.139, operator's decisions of 2026-10-18; templates: src/templates.py) ═════════════════════
  // A NEW console is deployed « pending » (`setup: "pending"`, the Vide content). At its first open, a user who may
  // configure the console (console.build) gets the wizard: 1 Démarrer (recall a saved console / start from a model
  // / blank) → 2 the console or the dimensions → 3 Flux MXL (how many input and output flows the console DECLARES, 8
  // channels each — no routing in the wizard, operator's decision 2026-10-18: strips are created UNPATCHED, the internal
  // routing is done afterwards in the I/O view, the flows are wired to producers in Câbles) → 4 Résumé, « Créer ». Everyone else sees « en attente de configuration ». The document is built BY
  // THE CONSOLE (POST /templates/build: one place for the templates, validated there) and applied in ONE structure
  // operation (validate → apply, base_version, replace_scenes). Any applied structure ends « pending » (runtime).
  // « Plus tard » closes it (remembered per browser); Réglages › Console reopens it (« Repartir de zéro », confirmed).
  // « Mes modèles » = orchestrator library of kind « template » (app/plugin_shows.py) — structure only, neutral settings.
  const WIZ = { open: false, step: 1, start: "model", model: "standard", tpl: null, counts: null, procs: null, cat: null,
    shows: null, tpls: null, kindsOk: false, pick: null, ro: { settings: true, wiring: true, zones: false },
    built: null, seq: 0, err: null, flows: null, fin: null, fout: null, saveTpl: false, tplName: "", busy: false,
    tplBase: null, tplLim: null, rights: null, cores: null };
  // « Mes modèles » (0.4.142): a saved template takes the same −/+ dimensions; the console adjusts it (src/templates.py
  // adjust: copies of the template's own last element of each kind, removals from the end, every lost reference
  // REPORTED). tplBase = the template's own counts, tplLim = their bounds, both from the console's answer.
  // Zone RIGHTS (0.4.142): recalling a saved console (zones taken) or a template gives the zones back to the accounts
  // that operated them (app/plugin_zones.py, by login); an account absent here → the user picks one, or nobody.
  const WIZ_COUNTS = () => [["mono", T("wiz.d.mono", "Entrées mono"), T("wiz.d.mono_h", "micros")],
    ["stereo", T("wiz.d.stereo", "Entrées stéréo"), T("wiz.d.stereo_h", "lecteurs, retours")],
    ["aux", T("wiz.d.aux", "Aux"), T("wiz.d.aux_h", "départs à −∞")], ["groups", T("wiz.d.groups", "Sous-groupes"), T("wiz.d.groups_h", "stéréo, vers le PGM")],
    ["mixminus", T("wiz.d.mixminus", "N-1"), T("wiz.d.mixminus_h", "duplex, correspondants")],
    ["matrices", T("wiz.d.matrices", "Matrices de sortie"), T("wiz.d.matrices_h", "diffusion, enregistrement…")],
    ["listens", T("wiz.d.listens", "Écoutes"), T("wiz.d.listens_h", "une par poste")], ["vcas", T("wiz.d.vcas", "VCA"), ""]];
  const WIZ_PROCS = () => [["hpf", T("wiz.p.hpf", "Coupe-bas 80 Hz")], ["gate", T("wiz.p.gate", "Gate")], ["eq", T("wiz.p.eq", "EQ 4 bandes")],
    ["comp", T("wiz.p.comp", "Compresseur")], ["delay", T("wiz.p.delay", "Retard")]];
  const WIZ_MODEL = (id) => ({ standard: T("wiz.m.standard", "Standard"), duo: T("wiz.m.duo", "Démo deux postes"), blank: T("wiz.m.blank", "Console vierge") })[id] || id;
  const WIZ_MODEL_SUB = (id) => ({ standard: T("wiz.m.standard_s", "4 mono + 2 stéréo · Aux 1/2 · 2 groupes · limiteur TP"),
    duo: T("wiz.m.duo_s", "Plateau 20 + Machines 12 · 2 zones · 2 Écoutes"), blank: T("wiz.m.blank_s", "PGM + Écoute ; ajoutez ce que vous voulez") })[id] || "";
  // Names written into the document, in the reader's language (src/templates.py NAMES; French by default there).
  const WIZ_NAMES = () => ({ input: T("wiz.n.input", "Entrée {n}"), mic: T("wiz.n.mic", "Micro {n}"), duplex: T("wiz.n.duplex", "Duplex {n}"),
    video_return: T("wiz.n.video_return", "Retour vidéo {n}"), machine: T("wiz.n.machine", "Machine {n}"), player: T("wiz.n.player", "Lecteur {n}"),
    cart: T("wiz.n.cart", "Cartouchier"), pgm: T("wiz.n.pgm", "PGM"), aux: T("wiz.n.aux", "Aux {n}"), group: T("wiz.n.group", "Groupe {n}"),
    matrix: T("wiz.n.matrix", "Matrice {n}"), mixminus: T("wiz.n.mixminus", "N-1 {n}"), listen: T("wiz.n.listen", "Écoute"),
    listen_n: T("wiz.n.listen_n", "Écoute {n}"), listen_zone: T("wiz.n.listen_zone", "Écoute {zone}"), vca: T("wiz.n.vca", "VCA {n}"),
    zone_plateau: T("wiz.n.zone_plateau", "Plateau"), zone_machines: T("wiz.n.zone_machines", "Machines"), grp_mics: T("wiz.n.grp_mics", "Micros"),
    grp_machines: T("wiz.n.grp_machines", "Machines"), vca_mics: T("wiz.n.vca_mics", "Micros"), vca_machines: T("wiz.n.vca_machines", "Machines"),
    vca_all: T("wiz.n.vca_all", "Général"), automix: T("wiz.n.automix", "Micros plateau"), fx_reverb: T("wiz.n.fx_reverb", "Réverb"),
    fx_delay: T("wiz.n.fx_delay", "Delay"), fx_return: T("wiz.n.fx_return", "Retour {name}"), mtx_air: T("wiz.n.mtx_air", "Diffusion"),
    mtx_rec: T("wiz.n.mtx_rec", "Enregistrement"), mtx_web: T("wiz.n.mtx_web", "Web"), flow_in: T("wiz.n.flow_in", "Flux d'entrée {n}"), flow_out: T("wiz.n.flow_out", "Sortie {n}") });
  const wizPending = (d) => !!d && d.setup === "pending";
  // What the page shows instead of the view: "wizard" | "waiting" | null (pure: tests/verif_console_modeles.py)
  function wizMode(d, loaded, build, later, open) {
    if (open && build) return "wizard";
    if (!wizPending(d) || !loaded) return null;
    if (!build) return "waiting";
    return later ? null : "wizard";
  }
  const wizLaterKey = () => "ac.wiz_later." + VMID;
  function wizLater() { try { return localStorage.getItem(wizLaterKey()) === "1"; } catch (e) { return false; } }
  function wizSetLater(on) { try { if (on) localStorage.setItem(wizLaterKey(), "1"); else localStorage.removeItem(wizLaterKey()); } catch (e) { /* private window */ } }
  function wizReset() {
    Object.assign(WIZ, { step: 1, start: "model", model: "standard", tpl: null, counts: null, procs: null, pick: null,
      ro: { settings: true, wiring: true, zones: false }, built: null, err: null, fin: null, fout: null, saveTpl: false, tplName: "", busy: false,
      tplBase: null, tplLim: null, rights: null, cores: null });
  }
  function wizOpen() { wizReset(); WIZ.open = true; VIEW = "console"; render(); }
  function wizClose(later) { if (later) wizSetLater(true); WIZ.open = false; render(); }
  // the model's counts and processing (catalogue served by the console), the operator's changes on top
  function wizModelOf(id) { return ((WIZ.cat || {}).models || []).find((m) => m.id === id) || null; }
  const wizTplOn = () => WIZ.start === "model" && !!WIZ.tpl;
  function wizCounts() {
    if (wizTplOn()) return Object.assign({}, WIZ.tplBase || {}, WIZ.counts || {});
    const m = wizModelOf(WIZ.start === "blank" ? "blank" : WIZ.model); return Object.assign({}, (m || {}).counts || {}, WIZ.counts || {});
  }
  function wizProcs() { const m = wizModelOf(WIZ.start === "blank" ? "blank" : WIZ.model); return Object.assign({}, (m || {}).procs || {}, WIZ.procs || {}); }
  function wizClamp(k, v) { const l = ((wizTplOn() ? WIZ.tplLim : (WIZ.cat || {}).limits) || {})[k] || [0, 99]; return Math.max(l[0], Math.min(l[1], v)); }
  async function wizLoad() {
    if (!WIZ.cat) { try { WIZ.cat = await getJSON("/templates"); } catch (e) { WIZ.err = fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message }); } }
    if (BASE) return;
    if (!WIZ.shows) { const r = await shwFetch(showsUrl("?kind=show")).catch(() => null); WIZ.shows = r && r.ok ? (r.body.shows || []) : []; }
    if (!WIZ.tpls) {
      const r = await shwFetch(showsUrl("?kind=template")).catch(() => null);
      WIZ.kindsOk = !!(r && r.ok && Array.isArray(r.body.kinds) && r.body.kinds.indexOf("template") >= 0);
      WIZ.tpls = WIZ.kindsOk ? (r.body.shows || []) : [];
    }
    if (!WIZ.flows) {
      try {
        const r = await fetch("/api/sources?kind=audio", { cache: "no-store" });
        const all = r.ok ? await r.json() : [];
        const mine = all.find((x) => x.vmid === VMID), node = mine ? mine.node : null;
        // MXL flows are read on THIS node (shared memory): the other nodes' flows are left out when the node is known
        WIZ.flows = all.filter((x) => x.vmid !== VMID && (!node || x.node === node));
      } catch (e) { WIZ.flows = []; }
    }
  }
  const wizRerender = () => { if (alive && (WIZ.open || wizPending(DOC))) render(); };
  // the saved document of the picked show / template (exchange file of the orchestrator)
  async function wizSavedDoc(id) {
    const r = await shwFetch(showsUrl("/" + id + "/export"));
    if (!r.ok) throw new Error(shwErr(r.body, r.status));
    return r.body.document;
  }
  // the body of POST /templates/build for the current choices (wire = {strip: flow} of the checked rows)
  function wizFlowCounts() {
    const m = wizTplOn() ? { flows_in: (WIZ.tplBase || {}).flows_in, flows_out: (WIZ.tplBase || {}).flows_out }
      : (wizModelOf(WIZ.start === "blank" ? "blank" : WIZ.model) || {});
    return { fin: WIZ.fin != null ? WIZ.fin : (m.flows_in || 0), fout: WIZ.fout != null ? WIZ.fout : (m.flows_out || 0) }; }
  // the dimensions asked of a template: only what the user changed ({} = the template as saved)
  function wizTplTargets() {
    const t = Object.assign({}, WIZ.counts || {});
    if (WIZ.fin != null) t.flows_in = WIZ.fin;
    if (WIZ.fout != null) t.flows_out = WIZ.fout;
    return t;
  }
  async function wizBody() {
    if (WIZ.start === "recall" && WIZ.pick) {
      return { from_doc: await wizSavedDoc(WIZ.pick.id), settings: WIZ.ro.settings, wiring: WIZ.ro.wiring, zones: WIZ.ro.zones,
        flows: (WIZ.flows || []).map((f) => f.shm) };
    }
    if (WIZ.start === "model" && WIZ.tpl) return { from_doc: await wizSavedDoc(WIZ.tpl.id), settings: true, wiring: false, zones: true,
      adjust: wizTplTargets(), names: WIZ_NAMES() };
    const fc = wizFlowCounts();
    return { model: WIZ.start === "blank" ? "blank" : WIZ.model, counts: wizCounts(), procs: wizProcs(), names: WIZ_NAMES(),
      flows_in: fc.fin, flows_out: fc.fout };
  }
  async function wizBuild() {
    const seq = ++WIZ.seq;
    try {
      const r = await post("/templates/build", await wizBody());
      if (seq !== WIZ.seq) return null;
      if (!r.ok) { WIZ.err = wizErr(r.body, r.status); WIZ.built = null; return null; }
      WIZ.err = null; WIZ.built = r.body;
      if (r.body.adjust) { WIZ.tplBase = r.body.adjust.base; WIZ.tplLim = r.body.adjust.limits; }
      return r.body;
    } catch (e) { if (seq === WIZ.seq) { WIZ.err = e.message; WIZ.built = null; } return null; }
  }
  let wizTimer = null;
  function wizRebuildSoon() { clearTimeout(wizTimer); wizTimer = setTimeout(() => wizBuild().then(wizRerender), 200); }
  function wizErr(b, status) {
    b = b || {};
    if (status === 403) return fmt(T("err.build", "Droit « {p} » requis pour modifier la structure."), { p: b.missing_permission || "console.build" });
    return fmt(T("wiz.err." + (b.error_code || b.error || "x"), T("wiz.err.other", "Refusé ({c})")), { c: b.error_code || b.error || ("HTTP " + status) });
  }
  function wizBtn(host, label, fn, tone, cls) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-wiz-btn" + (tone ? " ac-wiz-btn--" + tone : "") + (cls ? " " + cls : ""); b.textContent = label;
    b.addEventListener("click", fn);
    host.appendChild(b);
    return b;
  }
  function wizCheck(host, label, on, fn, help) {
    const l = document.createElement("label"); l.className = "ac-wiz-check";
    const c = document.createElement("input"); c.type = "checkbox"; c.checked = !!on;
    c.addEventListener("change", () => fn(c.checked));
    l.appendChild(c);
    div("ac-wiz-check-t", l, esc(label) + (help ? '<span class="ac-wiz-help">' + esc(help) + "</span>" : ""));
    host.appendChild(l);
    return c;
  }
  function wizCard(host, on, tag, title, text, foot, fn) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-wiz-card" + (on ? " on" : ""); b.setAttribute("aria-pressed", on ? "true" : "false");
    b.innerHTML = (tag ? '<span class="ac-wiz-tag">' + esc(tag) + "</span>" : "") + '<span class="ac-wiz-card-t">' + esc(title) + "</span>"
      + (text ? '<span class="ac-wiz-card-x">' + esc(text) + "</span>" : "") + (foot ? '<span class="ac-wiz-card-f">' + esc(foot) + "</span>" : "");
    b.addEventListener("click", fn);
    host.appendChild(b);
    return b;
  }
  function wizSummaryText(m) {
    m = m || {};
    return [fmt(T("wiz.s.strips", "{n} tranches"), { n: m.strips || 0 }), fmt(T("wiz.s.buses", "{n} bus"), { n: m.buses || 0 }),
      fmt(T("wiz.s.zones", "{n} zones"), { n: m.zones || 0 }), fmt(T("wiz.s.vcas", "{n} VCA"), { n: m.vcas || 0 }),
      fmt(T("wiz.s.outputs", "{n} flux de sortie"), { n: m.outputs || 0 })].join(" · ");
  }
  const wizWhen = (s) => (s || "").replace("T", " ").slice(0, 16);
  function wizStepNames() {
    return [T("wiz.step.start", "Démarrer"), WIZ.start === "recall" ? T("wiz.step.console", "Console") : T("wiz.step.dims", "Dimensions"),
      T("wiz.step.flows", "Flux MXL"), T("wiz.step.summary", "Résumé")];
  }
  function renderWaiting(host) {
    const box = div("ac-wiz ac-wiz--wait", host);
    div("ac-wiz-title", box, esc(T("wiz.waiting", "Console en attente de configuration")));
    div("ac-wiz-lead", box, esc(T("wiz.waiting_note", "Cette console n'a encore aucune structure. Un utilisateur qui a le droit de configurer la console la prépare à sa première ouverture.")));
  }
  function renderWizard(host) {
    const box = div("ac-wiz", host);
    box.setAttribute("role", "region"); box.setAttribute("aria-label", T("wiz.title", "Nouvelle console"));
    const head = div("ac-wiz-head", box);
    div("ac-wiz-title", head, esc(T("wiz.title", "Nouvelle console") + ((STATE && STATE.hostname) ? " · " + STATE.hostname : "")));
    div("ac-wiz-lead", head, esc(wizPending(DOC) ? T("wiz.lead", "Cette console n'a encore aucune structure. L'assistant la prépare ; tout reste modifiable ensuite en mode construction.")
      : T("wiz.lead_reset", "Repartir de zéro : la structure créée ici REMPLACE celle de la console (tranches, bus, patch, zones, scènes).")));
    const steps = div("ac-wiz-steps", box);
    steps.setAttribute("role", "list");
    wizStepNames().forEach((n, i) => {
      const s = div("ac-wiz-stp" + (i + 1 === WIZ.step ? " on" : "") + (i + 1 < WIZ.step ? " done" : ""), steps,
        '<span class="ac-wiz-stp-n">' + (i + 1) + "</span>" + esc(n));
      s.setAttribute("role", "listitem");
      if (i + 1 === WIZ.step) s.setAttribute("aria-current", "step");
    });
    const body = div("ac-wiz-body", box);
    if (!WIZ.cat && !WIZ.err) { div("ac-scn-note", body, esc(T("tm.loading", "Chargement…"))); wizLoad().then(wizRerender); return; }
    if (WIZ.step === 1) wizStep1(body);
    else if (WIZ.step === 2) wizStep2(body);
    else if (WIZ.step === 3) wizStep3(body);
    else wizStep4(body);
    if (WIZ.err) div("ac-shw-bad", body, esc(WIZ.err));
    const foot = div("ac-wiz-foot", box);
    if (WIZ.step > 1) wizBtn(foot, T("wiz.back", "Retour"), () => { WIZ.step--; render(); });
    else wizBtn(foot, T("wiz.later", "Plus tard"), () => wizClose(true));
    div("ac-wiz-sp", foot);
    if (WIZ.step < 4) {
      const nx = wizBtn(foot, T("wiz.next", "Suivant"), () => wizNext(), "ok");
      nx.disabled = WIZ.busy || (WIZ.step === 2 && WIZ.start === "recall" && !WIZ.pick);
    } else {
      const go = wizBtn(foot, WIZ.busy ? T("wiz.creating", "Création…") : T("wiz.create", "Créer la console"), () => wizCreate(), "ok");
      go.disabled = WIZ.busy || !WIZ.built;
    }
  }
  async function wizNext() {
    if (WIZ.step === 1) { WIZ.step = 2; if (WIZ.start !== "recall") wizRebuildSoon(); render(); return; }
    WIZ.busy = true; render();
    try {
      if (WIZ.step === 2) { const b = await wizBuild(); if (b) WIZ.step = 3; }
      else if (WIZ.step === 3) { const b = await wizBuild(); if (b) WIZ.step = 4; }
    } finally { WIZ.busy = false; wizRerender(); }
  }
  function wizStep1(body) {
    div("ac-wiz-q", body, esc(T("wiz.q_start", "Comment voulez-vous démarrer ?")));
    const g = div("ac-wiz-cards", body);
    const n = (WIZ.shows || []).length;
    wizCard(g, WIZ.start === "recall", T("wiz.tag.library", "Bibliothèque"), T("wiz.c.recall", "Rappeler une console enregistrée"),
      T("wiz.c.recall_x", "Reprendre une console sauvegardée (show) : sa structure, et au choix ses réglages, son câblage, ses zones."),
      fmt(T("wiz.c.recall_f", "{n} console(s) enregistrée(s)"), { n }), () => { WIZ.start = "recall"; WIZ.built = null; render(); });
    wizCard(g, WIZ.start === "model", T("wiz.tag.model", "Modèle"), T("wiz.c.model", "Partir d'un modèle"),
      T("wiz.c.model_x", "Standard, Démo deux postes ou un de vos modèles, puis ajuster le nombre d'entrées, d'aux, de groupes et de sorties."),
      T("wiz.c.model_f", "Standard présélectionné"), () => { WIZ.start = "model"; WIZ.built = null; render(); });
    wizCard(g, WIZ.start === "blank", T("wiz.tag.blank", "Vierge"), T("wiz.c.blank", "Console vierge"),
      T("wiz.c.blank_x", "Seulement le PGM (limiteur TP) et l'Écoute. Vous pouvez quand même demander des entrées et des bus vides à l'étape suivante."),
      T("wiz.c.blank_f", "Pour construire de zéro"), () => { WIZ.start = "blank"; WIZ.counts = null; WIZ.procs = null; WIZ.fin = null; WIZ.fout = null; WIZ.built = null; render(); });
  }
  function wizStep2(body) {
    if (WIZ.start === "recall") return wizRecall(body);
    const cols = div("ac-wiz-cols", body);
    const left = div("ac-wiz-col", cols);
    div("ac-wiz-q", left, esc(WIZ.start === "blank" ? T("wiz.q_blank", "Console vierge") : T("wiz.q_model", "Modèle")));
    const ml = div("ac-wiz-models", left);
    const pickModel = (id) => { WIZ.model = id; WIZ.tpl = null; WIZ.counts = null; WIZ.procs = null; WIZ.fin = null; WIZ.fout = null;
      WIZ.tplBase = null; WIZ.tplLim = null; WIZ.rights = null; wizRebuildSoon(); render(); };
    if (WIZ.start === "blank") wizCard(ml, true, "", WIZ_MODEL("blank"), WIZ_MODEL_SUB("blank"), "", () => {});
    else {
      ["standard", "duo"].forEach((id) => wizCard(ml, !WIZ.tpl && WIZ.model === id, "", WIZ_MODEL(id), WIZ_MODEL_SUB(id), "", () => pickModel(id)));
      if (WIZ.kindsOk) {
        div("ac-wiz-sub", ml, esc(T("wiz.mine", "Mes modèles")));
        if (!(WIZ.tpls || []).length) div("ac-scn-note", ml, esc(T("wiz.mine_none", "Aucun modèle enregistré. Cochez « Enregistrer aussi comme modèle » au résumé, ou Réglages › Console.")));
        (WIZ.tpls || []).forEach((t) => wizCard(ml, !!WIZ.tpl && WIZ.tpl.id === t.id, "", t.name,
          fmt(T("wiz.mine_by", "enregistré par {a} le {d}"), { a: t.author || "?", d: wizWhen(t.updated_at) }), "",
          () => { WIZ.tpl = { id: t.id, name: t.name }; WIZ.counts = null; WIZ.fin = null; WIZ.fout = null; WIZ.tplBase = null;
            WIZ.tplLim = null; WIZ.built = null; WIZ.rights = null; wizRebuildSoon(); render(); }));
      } else div("ac-zones-note", ml, esc(T("wiz.mine_unavailable", "« Mes modèles » demande la mise à jour de l'orchestrateur.")));
    }
    const right = div("ac-wiz-col", cols);
    if (WIZ.tpl) {
      div("ac-wiz-q", right, esc(fmt(T("wiz.q_tpl_dims", "Dimensions de « {n} », à ajuster"), { n: WIZ.tpl.name })));
      div("ac-scn-note", right, esc(T("wiz.tpl_adjust", "Un élément ajouté copie le dernier de son genre dans le modèle (traitements, départs, zone) ; un élément retiré part de la fin, et ce qu'il emporte est dit ci-dessous. Réglages neutres, comme le modèle.")));
      if (!WIZ.tplBase) div("ac-scn-note", right, esc(T("tm.loading", "Chargement…")));
      else wizDims(right);
      wizAdjNotes(right);
    } else {
      div("ac-wiz-q", right, esc(T("wiz.q_dims", "Dimensions pré-remplies par le modèle, à ajuster")));
      wizDims(right);
      div("ac-wiz-q", right, esc(T("wiz.q_procs", "Traitements d'office sur les entrées")));
      const pr = div("ac-wiz-procs", right), p = wizProcs();
      WIZ_PROCS().forEach(([k, lab]) => {
        const b = wizBtn(pr, lab, () => { WIZ.procs = Object.assign({}, WIZ.procs || {}, { [k]: !p[k] }); wizRebuildSoon(); render(); }, "", "ac-wiz-chip");
        b.setAttribute("aria-pressed", p[k] ? "true" : "false");
      });
      if (WIZ.model === "duo" && WIZ.start === "model")
        div("ac-scn-note", right, esc(T("wiz.duo_procs", "Démo deux postes : coupe-bas et gate sur les micros, EQ et compresseur partout, retard sur les duplex — tous neutres sauf le coupe-bas.")));
    }
    const sum = div("ac-wiz-sum", body);
    sum.setAttribute("aria-live", "polite");
    sum.textContent = WIZ.built ? wizSummaryText(WIZ.built.summary) : T("tm.loading", "Chargement…");
  }
  // the −/+ rows of the dimensions (built-in models and « Mes modèles »)
  function wizDims(host) {
    const c = wizCounts(), dl = div("ac-wiz-dims", host);
    WIZ_COUNTS().forEach(([k, lab, help]) => {
      const r = div("ac-wiz-dim", dl);
      div("ac-wiz-dim-l", r, esc(lab) + (help ? '<span class="ac-wiz-help">' + esc(help) + "</span>" : ""));
      const set = (v) => { WIZ.counts = Object.assign({}, WIZ.counts || {}, { [k]: wizClamp(k, v) }); wizRebuildSoon(); render(); };
      const minus = wizBtn(r, "−", () => set((c[k] || 0) - 1), "", "ac-wiz-step");
      minus.setAttribute("aria-label", lab + " −1");
      const v = div("ac-wiz-dim-v", r, esc(String(c[k] || 0)));
      v.setAttribute("aria-live", "polite");
      const plus = wizBtn(r, "+", () => set((c[k] || 0) + 1), "", "ac-wiz-step");
      plus.setAttribute("aria-label", lab + " +1");
    });
  }
  // What a template adjustment removes and what each removal takes with it (src/templates.py adjust, `removed`),
  // and the N-1 left without a strip to feed — said BEFORE anything is created.
  const WIZ_IMPACT = {
    sends: () => T("wiz.imp.sends", "{n} départ(s) retiré(s)"), nm_outs: () => T("wiz.imp.nm_outs", "{n} sortie(s) N-1 perdue(s)"),
    nm_out: () => T("wiz.imp.nm_out", "le N-1 {l} perd sa source"), returns_removed: () => T("wiz.imp.returns_removed", "tranche(s) de retour supprimée(s) avec lui : {l}"),
    returns: () => T("wiz.imp.returns", "entrée B débranchée : {l}"), feeds: () => T("wiz.imp.feeds", "n'alimente plus : {l}"),
    patch: () => T("wiz.imp.patch", "{n} canal(aux) de flux de sortie dépatché(s)"), directs: () => T("wiz.imp.directs", "{n} sortie(s) directe(s) disparaissent"),
    keys: () => T("wiz.imp.keys", "{n} key de dynamique remise(s) sur elle-même"), zones: () => T("wiz.imp.zones", "retiré des zones : {l}"),
    vca_members: () => T("wiz.imp.vca_members", "{n} membre(s) libéré(s)"), vca_children: () => T("wiz.imp.vca_children", "VCA rattaché(s) à son parent : {l}"),
    port_users: () => T("wiz.imp.port_users", "entrée(s) sans source : {l}"), flow_patch: () => T("wiz.imp.flow_patch", "{n} canal(aux) patché(s) perdus") };
  // pure (tests/verif_console_modeles_ajust.py): the lines said for an adjustment report
  function wizAdjLines(adj) {
    const out = [];
    ((adj || {}).removed || []).forEach((r) => {
      const imp = (r.impacts || []).map((i) => fmt((WIZ_IMPACT[i.code] || (() => i.code))(), { n: i.n, l: (i.labels || []).join(", ") }));
      if (imp.length) out.push(fmt(T("wiz.imp.removed", "« {l} » retiré : {i}"), { l: r.label, i: imp.join(" ; ") }));
    });
    ((adj || {}).added || []).filter((a) => a.unassigned).forEach((a) =>
      out.push(fmt(T("wiz.imp.nm_free", "« {l} » ajouté sans tranche à alimenter (toutes ont déjà un N-1)"), { l: a.label })));
    return out;
  }
  function wizAdjNotes(host) {
    const adj = (WIZ.built || {}).adjust;
    if (!adj) return;
    const nr = (adj.removed || []).length, na = (adj.added || []).length;
    if (!nr && !na) return;
    const box = div("ac-wiz-next", host);
    box.setAttribute("aria-live", "polite");
    div("ac-wiz-sub", box, esc(fmt(T("wiz.adj_t", "{a} ajouté(s), {r} retiré(s)"), { a: na, r: nr })));
    wizAdjLines(adj).forEach((l) => div("ac-wiz-li", box, esc("• " + l)));
  }
  function wizRecall(body) {
    div("ac-wiz-q", body, esc(T("wiz.q_recall", "Rappeler une console enregistrée")));
    const list = div("ac-wiz-list", body);
    if (!(WIZ.shows || []).length) div("ac-scn-note", list, esc(T("shw.empty", "Aucun show enregistré sur cette installation.")));
    (WIZ.shows || []).forEach((s) => {
      const on = !!WIZ.pick && WIZ.pick.id === s.id, m = s.summary || {};
      wizCard(list, on, "", s.name, [fmt(T("shw.n_strips", "{n} tranches"), { n: m.strips || 0 }), fmt(T("shw.n_buses", "{n} bus"), { n: m.buses || 0 })].join(" · "),
        [s.author, wizWhen(s.updated_at)].filter(Boolean).join(" · "), () => { WIZ.pick = { id: s.id, name: s.name }; WIZ.built = null; render(); });
    });
    if (!WIZ.pick) return;
    div("ac-wiz-q", body, esc(fmt(T("wiz.q_take", "Que reprendre de « {n} » ?"), { n: WIZ.pick.name })));
    const o = div("ac-wiz-opts", body);
    wizCheck(o, T("wiz.ro.settings", "Réglages (niveaux, traitements, départs, scènes)"), WIZ.ro.settings, (v) => { WIZ.ro.settings = v; },
      T("wiz.ro.settings_h", "Sinon : structure seule, réglages neutres."));
    wizCheck(o, T("wiz.ro.wiring", "Câblage, quand les flux existent ici"), WIZ.ro.wiring, (v) => { WIZ.ro.wiring = v; },
      T("wiz.ro.wiring_h", "Un flux absent laisse l'entrée non câblée, sans erreur."));
    wizCheck(o, T("wiz.ro.zones", "Opérateurs et zones"), WIZ.ro.zones, (v) => { WIZ.ro.zones = v; },
      T("wiz.ro.zones_h", "Les zones enregistrées ; les comptes s'y rattachent ensuite (Réglages › Opérateurs)."));
  }
  // « Flux MXL »: how many flows the console DECLARES, 8 channels each (the other plugins only take 8-channel audio)
  const wizFlowText = (n, inp) => fmt(inp ? T("wiz.f_in", "{n} flux d'entrée × 8 canaux ({c} canaux)") : T("wiz.f_out", "{n} flux de sortie × 8 canaux ({c} canaux)"), { n, c: n * 8 });
  function wizStep3(body) {
    div("ac-wiz-q", body, esc(T("wiz.q_flows", "Flux MXL que la console déclare — 8 canaux par flux")));
    div("ac-scn-note", body, esc(T("wiz.flows_note", "Aucun routage ici : les tranches sont créées sans patch. Les flux d'entrée se branchent ensuite sur leurs producteurs (page Câbles) ; le routage interne (tranches ← canaux d'entrée, bus → flux de sortie) se fait dans l'onglet I/O de la console.")));
    const b = WIZ.built || {}, m = b.summary || {};
    if (WIZ.start === "recall") {
      div("ac-wiz-wrow", body, esc(wizFlowText(m.flows_in || 0, true)));
      div("ac-wiz-wrow", body, esc(wizFlowText(m.flows_out || 0, false)));
      if (WIZ.start === "recall") div("ac-scn-note", body, esc(WIZ.ro.wiring ? fmt(T("wiz.f_wired", "{n} flux d'entrée branché(s) sur un producteur présent ici"), { n: m.wired || 0 })
        : T("wiz.f_unwired", "Câblage non repris : les flux d'entrée sont à brancher dans Câbles.")));
      return;
    }
    const fc = wizFlowCounts(), dl = div("ac-wiz-dims", body);
    const limOf = (k) => (wizTplOn() && WIZ.tplLim ? WIZ.tplLim[k === "fin" ? "flows_in" : "flows_out"] : null) || (WIZ.cat || {}).flow_limits || [0, 64];
    [["fin", T("wiz.f_in_l", "Flux d'entrée"), T("wiz.f_in_h", "8 canaux par flux ; branchés ensuite dans Câbles")],
      ["fout", T("wiz.f_out_l", "Flux de sortie"), T("wiz.f_out_h", "8 canaux par flux ; remplis ensuite depuis l'onglet I/O")]].forEach(([k, lab, help]) => {
      const r = div("ac-wiz-dim", dl);
      div("ac-wiz-dim-l", r, esc(lab) + '<span class="ac-wiz-help">' + esc(help) + "</span>");
      const set = (v) => { const lim = limOf(k); WIZ[k] = Math.max(lim[0], Math.min(lim[1], v)); wizRebuildSoon(); render(); };
      wizBtn(r, "−", () => set(fc[k] - 1), "", "ac-wiz-step").setAttribute("aria-label", lab + " −1");
      const v = div("ac-wiz-dim-v", r, esc(String(fc[k])));
      v.setAttribute("aria-live", "polite");
      wizBtn(r, "+", () => set(fc[k] + 1), "", "ac-wiz-step").setAttribute("aria-label", lab + " +1");
    });
    const sum = div("ac-wiz-sum", body);
    sum.setAttribute("aria-live", "polite");
    sum.textContent = wizFlowText(fc.fin, true) + " · " + wizFlowText(fc.fout, false);
    if (wizTplOn()) wizAdjNotes(body);
  }
  // the invitation to the internal routing (Résumé and the confirmation): « Ouvrir l'onglet I/O » closes the wizard
  const WIZ_IO_TEXT = () => T("wiz.io_invite", "Les tranches ne sont pas encore patchées : faites le routing interne dans l'onglet I/O.");
  function wizOpenIo() { hideNotice(); wizSetLater(wizPending(DOC)); WIZ.open = false; setView("io"); }   // still pending: « Plus tard »
  function wizStep4(body) {
    div("ac-wiz-q", body, esc(T("wiz.q_summary", "Résumé")));
    const b = WIZ.built || {}, m = b.summary || {}, kinds = m.by_kind || {};
    const what = WIZ.start === "recall" ? (WIZ.pick || {}).name : WIZ.tpl ? WIZ.tpl.name : WIZ_MODEL(WIZ.start === "blank" ? "blank" : WIZ.model);
    const rows = [[T("wiz.r.from", "Départ"), what || ""],
      [T("wiz.r.strips", "Tranches"), fmt(T("wiz.r.strips_v", "{n} ({m} mono, {s} stéréo, {r} retour)"), { n: m.strips || 0, m: m.mono || 0, s: m.stereo || 0, r: m.returns || 0 })],
      [T("wiz.r.buses", "Bus"), Object.keys(kinds).map((k) => kinds[k] + " " + busKindLabel(k)).join(" · ")],
      [T("wiz.r.zones", "Zones"), String(m.zones || 0)], [T("wiz.r.vcas", "VCA"), String(m.vcas || 0)],
      [T("wiz.r.flows_in", "Flux d'entrée"), wizFlowText(m.flows_in || 0, true)], [T("wiz.r.flows_out", "Flux de sortie"), wizFlowText(m.flows_out || 0, false)],
      [T("wiz.r.patch", "Tranches non patchées"), T("wiz.r.patch_v", "patch d'entrée de la console (onglet I/O)")]];
    const t = div("ac-wiz-rows", body);
    rows.forEach(([k, v]) => { const r = div("ac-wiz-r", t); div("ac-wiz-r-k", r, esc(k)); div("ac-wiz-r-v", r, esc(v)); });
    const io = div("ac-wiz-io", body);
    div("ac-wiz-io-t", io, esc(WIZ_IO_TEXT()));
    wizBtn(io, T("wiz.io_open", "Ouvrir l'onglet I/O"), () => wizOpenIo());
    const nx = div("ac-wiz-next", body);
    div("ac-wiz-sub", nx, esc(T("wiz.after", "Ensuite")));
    [T("wiz.after1", "La console s'ouvre en vue Console, mode construction allumé ; les tranches arrivent coupées (mute) et non patchées."),
      (m.zones ? T("wiz.after2", "Zones créées : rattachez les comptes dans Réglages › Opérateurs.") : ""),
      T("wiz.after3", "Tout est modifiable ; l'assistant se rouvre depuis Réglages › Console (« Repartir de zéro », avec confirmation).")]
      .filter(Boolean).forEach((l) => div("ac-wiz-li", nx, esc("• " + l)));
    if (wizTplOn()) wizAdjNotes(body);
    wizCores(body);
    wizRights(body);
    if (WIZ.kindsOk) {
      const o = div("ac-wiz-opts", body);
      wizCheck(o, T("wiz.save_tpl", "Enregistrer aussi comme modèle (« Mes modèles »)"), WIZ.saveTpl, (v) => { WIZ.saveTpl = v; render(); },
        T("wiz.save_tpl_h", "La structure seule : réglages neutres, aucun flux câblé."));
      if (WIZ.saveTpl) {
        const i = document.createElement("input");
        i.type = "text"; i.className = "ac-zinput ac-shw-name"; i.maxLength = 80; i.value = WIZ.tplName;
        i.placeholder = T("wiz.tpl_name_ph", "Nom du modèle"); i.setAttribute("aria-label", T("wiz.tpl_name", "Nom du modèle"));
        i.addEventListener("input", () => { WIZ.tplName = i.value; });
        o.appendChild(i);
      }
    }
  }
  // ── PLUGIN CORES, asked at creation (0.4.181): the one moment recreating the container costs nothing — no sound yet.
  // Later it is Réglages › Cœurs des plugins, off air. null = keep what the console has.
  function wizCores(body) {
    const sec = div("ac-wiz-opts", body), cur = coresRequested();
    div("ac-wiz-sub", sec, esc(T("wiz.cores_t", "Plugins tiers (VST3, LV2)")));
    div("ac-scn-note", sec, esc(T("wiz.cores_note", "Où tournent les plugins tiers que vous insérerez. Un plugin qui dépasse son budget laisse passer des blocs sans traitement : prévoyez un cœur dédié dès maintenant si vous comptez sur des réverbes, des réflexions ou des égaliseurs lourds.")));
    coresPicker(sec, () => (WIZ.cores == null ? cur : WIZ.cores), (v) => { WIZ.cores = v; render(); }, "ac-wiz-cores");
    if (WIZ.cores != null && WIZ.cores !== cur)
      div("ac-zones-note", sec, esc(wizPending(DOC)
        ? T("wiz.cores_recreate", "La console sera recréée juste après sa création, le temps de réserver les cœurs (quelques secondes, avant d'avoir du son).")
        : T("wiz.cores_recreate_live", "La console sera recréée juste après : coupure du son de quelques secondes, à faire hors antenne.")));
  }
  // ── zone RIGHTS of a recalled console / template (Résumé; applied after the structure) ──
  // The saved console's grants, by login (app/plugin_zones.py plan_grants): an account that exists here gets its zone
  // back; for an absent one the user gives the zone to an existing account or leaves it to nobody. Restoring is a grant
  // (settings.edit): without it, nothing is touched and the Résumé says so. The rights REPLACE those of these zones.
  const wizRightsSrc = () => (WIZ.start === "recall" && WIZ.pick && WIZ.ro.zones) ? WIZ.pick.id : (wizTplOn() ? WIZ.tpl.id : null);
  const wizZonesOf = () => (((WIZ.built || {}).doc || {}).zones || []).map((z) => ({ id: z.id, label: z.label || z.id }));
  async function wizRightsLoad() {
    const sid = wizRightsSrc(), zones = wizZonesOf(), key = sid + "|" + zones.map((z) => z.id).join(",");
    if (sid == null || !zones.length || BASE) { WIZ.rights = null; return; }
    if (WIZ.rights && WIZ.rights.key === key && !WIZ.rights.loading) return;
    WIZ.rights = { key, loading: true, choice: {} };
    if (!ME.can_assign) { WIZ.rights = { key, forbidden: true, choice: {} }; return; }
    try {
      const r = await fetch(orch("/grants/plan"), { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ show_id: sid, zones }) });
      const j = await r.json().catch(() => ({}));
      if (r.status === 403) WIZ.rights = { key, forbidden: true, choice: {} };
      else if (!r.ok) WIZ.rights = { key, err: j.error_code || j.error || ("HTTP " + r.status), choice: {} };
      else WIZ.rights = { key, recorded: !!j.recorded, plan: j.plan || [], users: j.users || [], groups: j.groups || [], choice: {} };
    } catch (e) { WIZ.rights = { key, err: e.message, choice: {} }; }
  }
  // pure (tests/verif_console_modeles_ajust.py): the grants to write — the matched ones, plus the choices made for the
  // absent accounts ("" = nobody)
  function wizRightsGrants(R) {
    const out = [];
    ((R || {}).plan || []).forEach((g, i) => {
      if (g.match) out.push({ zone_id: g.zone_id, subject_kind: g.match.kind, subject_id: g.match.id });
      else if (R.choice && R.choice[i]) {
        const [kind, id] = R.choice[i].split(":");
        out.push({ zone_id: g.zone_id, subject_kind: kind, subject_id: Number(id) });
      }
    });
    return out;
  }
  function wizRights(body) {
    if (wizRightsSrc() == null || !wizZonesOf().length) return;
    const sec = div("ac-wiz-opts", body);
    div("ac-wiz-sub", sec, esc(T("wiz.rights_t", "Droits sur les zones")));
    const zk = wizRightsSrc() + "|" + wizZonesOf().map((z) => z.id).join(","), R = WIZ.rights && WIZ.rights.key === zk ? WIZ.rights : null;
    if (!R || R.loading) { div("ac-scn-note", sec, esc(T("tm.loading", "Chargement…"))); if (!R) wizRightsLoad().then(wizRerender); return; }
    if (R.forbidden) { div("ac-zones-note", sec, esc(fmt(T("wiz.rights_forbidden", "Droits non repris : il faut « {p} » pour attribuer des zones. Les attributions actuelles de ces zones ne changent pas ; un administrateur les reprendra (Réglages › Opérateurs)."), { p: "settings.edit" }))); return; }
    if (R.err) { div("ac-shw-bad", sec, esc(fmt(T("wiz.rights_err", "Droits indisponibles ({c}) : les attributions actuelles de ces zones ne changent pas."), { c: R.err }))); return; }
    if (!R.recorded) { div("ac-scn-note", sec, esc(T("wiz.rights_none", "Enregistré avant que les droits soient gardés : rien à reprendre, les attributions actuelles de ces zones ne changent pas."))); return; }
    if (!R.plan.length) { div("ac-scn-note", sec, esc(T("wiz.rights_empty", "Aucun compte n'avait de zone : ces zones seront ouvertes à tous (leurs attributions actuelles sont retirées)."))); return; }
    div("ac-scn-note", sec, esc(T("wiz.rights_note", "Ces droits REMPLACENT les attributions actuelles de ces zones.")));
    const opts = [{ value: "", label: T("wiz.rights_nobody", "Personne (zone sans opérateur)") }]
      .concat(R.users.map((u) => ({ value: "user:" + u.id, label: T("subj.user", "Utilisateur") + " · " + u.label })))
      .concat(R.groups.map((g) => ({ value: "group:" + g.id, label: T("subj.group", "Groupe") + " · " + g.name })));
    R.plan.forEach((g, i) => {
      const row = div("ac-wiz-wrow", sec);
      const who = (g.subject_kind === "group" ? T("subj.group", "Groupe") : T("subj.user", "Utilisateur")) + " · " + (g.label || g.name);
      div("ac-wiz-check-t", row, esc(fmt(T("wiz.rights_row", "{z} — {who}"), { z: g.zone_label, who })));
      if (g.match) { div("ac-wiz-li", row, esc(fmt(T("wiz.rights_back", "rendue à {l}"), { l: g.match.label }))); return; }
      div("ac-wiz-li", row, esc(T("wiz.rights_absent", "compte absent ici, donner la zone à :")));
      const sel = document.createElement("select");
      sel.className = "ac-zinput ac-wiz-sel";
      sel.setAttribute("aria-label", fmt(T("wiz.rights_pick", "Donner la zone {z} à"), { z: g.zone_label }));
      opts.forEach((o) => { const op = document.createElement("option"); op.value = o.value; op.textContent = o.label; sel.appendChild(op); });
      sel.value = R.choice[i] || "";
      sel.addEventListener("change", () => { R.choice[i] = sel.value; });
      row.appendChild(sel);
    });
  }
  async function wizRightsApply() {
    const zk = wizRightsSrc() + "|" + wizZonesOf().map((z) => z.id).join(","), R = WIZ.rights;
    if (!R || R.key !== zk || !R.recorded || R.forbidden || R.err || !R.plan) return false;
    try {
      const r = await fetch(orch("/grants"), { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ zones: wizZonesOf().map((z) => z.id), grants: wizRightsGrants(R) }) });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        showNotice("error", [fmt(T("wiz.rights_failed", "Console créée, mais droits sur les zones non repris ({c}) — attribuez-les dans Réglages › Opérateurs."), { c: j.error_code || j.error || ("HTTP " + r.status) })]);
        return false;
      }
    } catch (e) { showNotice("error", [fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message })]); return false; }
    return true;
  }
  // ONE structure operation: validate → (latency jumps asked) → apply, with the toast naming the change
  async function wizApply(doc, what) {
    const base_version = DOC.version;
    let v = await post("/structure/validate", { doc, base_version, replace_scenes: true });
    if (!v.ok) { await structureFailure(v, doc); return false; }
    let accept = false;
    if ((v.body.latency_jump || []).length) { if (!(await askJumps(v.body.latency_jump))) return false; accept = true; }
    let a = await post("/structure/apply", { doc, base_version, accept_latency_jump: accept, replace_scenes: true });
    if (!a.ok && a.body.error === "latency_jump") {
      if (!(await askJumps(a.body.latency_jump || []))) return false;
      a = await post("/structure/apply", { doc, base_version, accept_latency_jump: true, replace_scenes: true });
    }
    if (!a.ok) { await structureFailure(a, doc); return false; }
    showNotice("ok", [fmt(T("wiz.created", "Console créée : {what}"), { what }), WIZ_IO_TEXT()],
      [{ label: T("wiz.io_open", "Ouvrir l'onglet I/O"), tone: "ok", fn: () => wizOpenIo() }, { label: T("dismiss", "Fermer"), fn: () => hideNotice() }]);
    return true;
  }
  async function wizCreate() {
    if (WIZ.busy || editBusy || !DOC) return;
    WIZ.busy = true; editBusy = true; render();
    let done = false, doc = null;
    const what = (WIZ.start === "recall" ? (WIZ.pick || {}).name : WIZ.tpl ? WIZ.tpl.name : WIZ_MODEL(WIZ.start === "blank" ? "blank" : WIZ.model))
      + " — " + wizSummaryText((WIZ.built || {}).summary);
    try {
      const b = await wizBuild();
      if (b) { doc = b.doc; done = await wizApply(doc, what); }
    } catch (e) { showNotice("error", [fmt(T("err.network", "Erreur réseau : {m}"), { m: e.message })]); }
    finally { editBusy = false; WIZ.busy = false; }
    if (done) {
      const saveAs = WIZ.saveTpl && WIZ.tplName.trim();
      wizSetLater(false); WIZ.open = false; VIEW = "console"; CONS.on = true; selHoldUntil = Date.now() + 3000;
      await fetchDoc(true);
      if (await wizRightsApply()) await fetchMe();
      if (saveAs) await wizSaveTemplate(WIZ.tplName.trim(), doc);
      WIZ.shows = null; WIZ.tpls = null;
      if (WIZ.cores != null && WIZ.cores !== coresRequested()) {      // LAST: it recreates the container (structure already persisted)
        const err = await coresApply(WIZ.cores);
        showNotice(err ? "error" : "ok", [err ? fmt(T("wiz.cores_failed", "Console créée, mais cœurs des plugins non réservés ({e}) — Réglages › Cœurs des plugins."), { e: err })
          : T("cores.done", "Recréation lancée : la console revient dans quelques secondes.")]);
      }
    }
    render();
  }
  // « Enregistrer comme modèle »: the console makes the template (structure only), the orchestrator keeps it
  async function wizSaveTemplate(name, doc, overwrite) {
    const r = await post("/templates/build", { from_doc: doc, template: true });
    if (!r.ok) { showNotice("error", [wizErr(r.body, r.status)]); return false; }
    const file = { format: "bobistudio.plugin-show", format_version: 1, plugin_type: TYPE, plugin_version: (STATE || {}).plugin_version || "",
      name, source_hostname: (STATE || {}).hostname || "", document: r.body.doc };
    const s = await shwPost(showsUrl("/import"), { document: file, mode: overwrite ? "overwrite" : "new", name, kind: "template", grants_from: VMID });
    if (s.ok) { showNotice("ok", [fmt(T("wiz.tpl_saved", "Modèle « {n} » enregistré."), { n: name })]); WIZ.tpls = null; return true; }
    if (s.body.error === "name_taken") {
      showNotice("warn", [shwErr(s.body)], [{ label: T("shw.replace", "Remplacer"), tone: "warn", fn: () => { hideNotice(); wizSaveTemplate(name, doc, true); } },
        { label: T("cancel", "Annuler"), fn: () => hideNotice() }]);
      return false;
    }
    showNotice("error", [shwErr(s.body, s.status)]);
    return false;
  }
  // Réglages › Console: reopen the wizard (confirmed: it replaces the structure), save as template, my templates
  const CTAB = { name: "", del: null };
  function renderConsoleTab(host) {
    const sec = div("ac-mon-sec", host);
    div("ac-sec", sec, esc(T("ctab.wizard", "Assistant de création")));
    div("ac-scn-note", sec, esc(T("ctab.wizard_note", "Repartir de zéro rouvre l'assistant : modèle, dimensions, câblage. La console créée REMPLACE la structure actuelle (tranches, bus, patch, zones, scènes) — hors antenne seulement.")));
    if (PUBLIC) return;
    if (!canBuild()) { div("ac-zones-note", sec, esc(BUILD_ONLY())); return; }
    const row = div("ac-shw-row", sec);
    wizBtn(row, T("ctab.restart", "Repartir de zéro…"), () => {
      showNotice("warn", [T("ctab.restart_q", "Repartir de zéro remplacera TOUTE la structure de la console à la création. Ouvrir l'assistant ?")],
        [{ label: T("ctab.restart_go", "Ouvrir l'assistant"), tone: "warn", fn: () => { hideNotice(); wizOpen(); } },
          { label: T("cancel", "Annuler"), fn: () => hideNotice() }]);
    }, "danger");
    const s2 = div("ac-mon-sec", host);
    div("ac-sec", s2, esc(T("ctab.templates", "Mes modèles")));
    if (!WIZ.tpls && !BASE) { wizLoad().then(() => { if (alive && VIEW === "settings" && CFGP.tab === "console") render(); }); div("ac-scn-note", s2, esc(T("tm.loading", "Chargement…"))); return; }
    if (!WIZ.kindsOk) { div("ac-zones-note", s2, esc(T("wiz.mine_unavailable", "« Mes modèles » demande la mise à jour de l'orchestrateur."))); return; }
    div("ac-scn-note", s2, esc(T("ctab.templates_note", "Un modèle garde la STRUCTURE de la console (tranches, bus, chaînes, routage, zones) avec des réglages neutres et aucun flux câblé. Il est proposé par l'assistant de création de toutes les consoles de l'installation.")));
    const r2 = div("ac-shw-row", s2);
    const i = document.createElement("input");
    i.type = "text"; i.className = "ac-zinput ac-shw-name"; i.maxLength = 80; i.value = CTAB.name;
    i.placeholder = T("wiz.tpl_name_ph", "Nom du modèle"); i.setAttribute("aria-label", T("wiz.tpl_name", "Nom du modèle"));
    i.addEventListener("input", () => { CTAB.name = i.value; });
    r2.appendChild(i);
    wizBtn(r2, T("ctab.save_tpl", "Enregistrer comme modèle"), async () => {
      const n = CTAB.name.trim();
      if (!n) { showNotice("error", [shwErr({ error: "name_required" })]); return; }
      if (await wizSaveTemplate(n, DOC)) { CTAB.name = ""; await wizLoad(); render(); }
    }, "ok");
    const list = div("ac-shw-list", s2);
    if (!(WIZ.tpls || []).length) div("ac-scn-note", list, esc(T("ctab.templates_none", "Aucun modèle enregistré.")));
    (WIZ.tpls || []).forEach((t) => {
      const card = div("ac-shw-card", list), head = div("ac-shw-head", card), info = div("ac-shw-info", head);
      div("ac-shw-name-t", info, esc(t.name));
      div("ac-shw-sum", info, esc(shwSummary(t)));
      div("ac-shw-meta", info, esc([t.author, wizWhen(t.updated_at), "v" + (t.plugin_version || "?")].filter(Boolean).join(" · ")));
      const acts = div("ac-shw-acts", head);
      if (CTAB.del === t.id) {
        wizBtn(acts, T("shw.delete_confirm", "Confirmer la suppression"), async () => {
          const r = await shwPost(showsUrl("/" + t.id), {}, "DELETE");
          CTAB.del = null;
          if (!r.ok) showNotice("error", [shwErr(r.body, r.status)]);
          WIZ.tpls = null; await wizLoad(); render();
        }, "danger");
        wizBtn(acts, T("cancel", "Annuler"), () => { CTAB.del = null; render(); });
      } else wizBtn(acts, T("shw.delete", "Supprimer"), () => { CTAB.del = t.id; render(); });
    });
  }
  // ═══ END CREATION WIZARD ═════════════════════════════════════════════════════════════════════════════════════════
  // ═══ LIBRARIES (Réglages › Bibliothèques, 2026-10-17, docs/chantiers/CONSOLE_MEMOIRES.md) ══════════════════════════
  // One page for every library of the console: tool memories, scenes, shows, arrangements, rows layouts. The content
  // stays where it lives; the orchestrator keeps the CLASSIFICATION (app/console_library.py): a star PER USER
  // (favourites first, here and in the compact row of the tools), free tags, one folder, and the recall counter + date.
  // Sharing is offered for the tool memories only (personal → common with console.build, or to given users / groups);
  // a scene belongs to the console, a show to the installation, an arrangement has its own sharing (Répartitions).
  const LIB = { kind: "tool_memory", sort: "name", desc: "", q: "", tag: "", folder: "*", fav: false, data: null, err: null,
    busy: false, edit: null, share: null, recips: null, pick: "" };
  const LIB_KINDS = () => [["tool_memory", T("lib.k.tool_memory", "Mémoires d'outils")], ["scene", T("lib.k.scene", "Scènes")],
    ["show", T("lib.k.show", "Shows")], ["template", T("lib.k.template", "Modèles")], ["arrangement", T("lib.k.arrangement", "Répartitions")], ["layout", T("lib.k.layout", "Vues des tranches")]];
  const LIB_SORTS = () => [["name", T("lib.s.name", "Nom")], ["date", T("lib.s.date", "Date")], ["author", T("lib.s.author", "Auteur")],
    ["last_used", T("lib.s.last_used", "Dernière utilisation")], ["use_count", T("lib.s.use_count", "Nombre d'utilisations")]];
  const libUrl = (p) => (BASE ? null : "/api/console-library" + p);
  async function libFetch(u, method, body) {
    if (!u) return { ok: false, status: 0, body: { error: "public" } };
    let r;
    try {
      r = await fetch(u, { method: method || "GET", headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
    } catch (e) { return { ok: false, status: 0, body: { error: "unreachable" } }; }
    let b = null;
    try { b = await r.json(); } catch (e) { b = { error: "http_" + r.status }; }
    return { ok: r.ok, status: r.status, body: b || {} };
  }
  function libErrText(b) {
    const c = (b && (b.error_code || b.error)) || "other", p = Object.assign({}, b || {}, (b && b.params) || {});
    return fmt(T("lib.err." + c, T("tm.err." + c, T("lib.err.other", "Refusé ({c})"))), { c, max: p.max, max_len: p.max_len, name: p.name, p: p.missing_permission });
  }
  // a rows layout / an arrangement picked on screen: their recall happens in the page, the orchestrator counts it
  function libUse(kind, id, which) {
    const u = libUrl("/" + VMID + "/use");
    if (!u || PUBLIC || !id) return;
    libFetch(u, "POST", { kind, id, which }).then(() => { if (LIB.kind === kind) LIB.data = null; });
  }
  const libRerender = () => { if (alive && VIEW === "settings" && CFGP.tab === "libraries") render(); };
  async function libLoad() {
    const p = new URLSearchParams({ sort: LIB.sort });
    if (LIB.desc) p.set("desc", LIB.desc);
    if (LIB.q.trim()) p.set("q", LIB.q.trim());
    if (LIB.tag) p.set("tag", LIB.tag);
    if (LIB.folder !== "*") p.set("folder", LIB.folder);
    if (LIB.fav) p.set("fav", "1");
    const r = await libFetch(libUrl("/" + VMID + "/" + LIB.kind + "?" + p.toString()));
    if (r.ok) { LIB.data = r.body; LIB.err = null; } else { LIB.data = null; LIB.err = libErrText(r.body); }
  }
  function libReload() { libLoad().then(libRerender); }
  function libBtn(host, label, fn, tone, title) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "ac-shw-btn" + (tone ? " ac-shw-btn--" + tone : ""); b.textContent = label;
    if (title) { b.title = title; b.setAttribute("aria-label", title); }
    b.addEventListener("click", fn);
    host.appendChild(b);
    return b;
  }
  function libSelect(host, label, value, opts, fn) {
    const l = document.createElement("label"); l.className = "ac-lib-field";
    div("ac-scn-flab", l, esc(label));
    const s = document.createElement("select"); s.className = "ac-zinput ac-lib-sel"; s.setAttribute("aria-label", label);
    opts.forEach(([v, t]) => { const o = document.createElement("option"); o.value = v; o.textContent = t; if (v === value) o.selected = true; s.appendChild(o); });
    s.addEventListener("change", () => fn(s.value));
    l.appendChild(s); host.appendChild(l);
    return s;
  }
  function libDownload(url) { const a = document.createElement("a"); a.href = url; a.download = ""; document.body.appendChild(a); a.click(); a.remove(); }
  function libImport(file, which) {
    const rd = new FileReader();
    rd.onload = async () => {
      let doc;
      try { doc = JSON.parse(rd.result); } catch (e) { showNotice("error", [libErrText({ error: "bad_format" })]); return; }
      const r = await libFetch("/api/console-tools/memories/import", "POST", { document: doc, which });
      if (!r.ok) { showNotice("error", [libErrText(r.body)]); return; }
      const sk = r.body.skipped || [];
      showNotice(sk.length ? "warn" : "ok", [fmt(T("lib.imported", "{c} mémoire(s) importée(s), {s} ignorée(s)"), { c: r.body.created + r.body.replaced, s: sk.length })]
        .concat(sk.slice(0, 8).map((x) => x.name + " : " + libErrText({ error: x.error }))));
      TM.lists = {};
      libReload();
    };
    rd.readAsText(file);
  }
  // ═══ LIB FILE EXCHANGE (2026-10-17) ═ arrangements and rows layouts to / from a versioned JSON file
  // (app/console_layouts.py export_items / import_items, routes /api/console-zones/<vmid>/<arrangements|layouts>/…).
  // Rights = those of creating in the library: mine for anyone, the shared list with console.build.
  const LIBX_PATH = { arrangement: "arrangements", layout: "layouts" };
  function libXUrl(kind, op, which, ids) {
    if (BASE || !LIBX_PATH[kind]) return null;
    const p = "/api/console-zones/" + VMID + "/" + LIBX_PATH[kind] + "/" + op;
    if (op !== "export") return p;
    const q = new URLSearchParams({ which });
    if (ids && ids.length) q.set("ids", ids.join(","));
    return p + "?" + q.toString();
  }
  // may this row be exported? my own, or a shared one with console.build (never one shared WITH me: not mine)
  const libXCan = (x, canBuild) => !!LIBX_PATH[LIB.kind] && (x.origin === "mine" || (x.origin === "shared" && !!canBuild));
  function libXErr(b) {
    const c = (b && (b.error_code || b.error)) || "other", p = Object.assign({}, (b && b.params) || {});
    return fmt(T("lib.xerr." + c, T("arr.err." + c, T("lay.err." + c, T("lib.err.other", "Refusé ({c})")))),
      { c: c === "bad_format_version" ? p.found : c, p: p.missing_permission, max: p.max_arrangements || p.max_layouts });
  }
  const LIBX_EL = () => ({ strip: T("lib.x_el.strip", "tranche"), bus: T("lib.x_el.bus", "bus"), vca: T("lib.x_el.vca", "VCA") });
  // the import report, in the reader's language: counts, then what was renamed / skipped / refused (8 lines at most)
  function libXReport(r) {
    const el = LIBX_EL(), lines = [fmt(T("lib.x_imported", "{c} importée(s), {r} renommée(s), {s} élément(s) absent(s) sauté(s), {e} refusée(s)"),
      { c: (r.created || []).length, r: (r.renamed || []).length, s: (r.skipped || []).length, e: (r.errors || []).length })];
    (r.renamed || []).forEach((x) => lines.push(fmt(T("lib.x_renamed", "« {a} » existait : importée sous « {b} »"), { a: x.from, b: x.to })));
    (r.skipped || []).forEach((x) => lines.push(fmt(x.master ? T("lib.x_skipped_master", "{n} : master {k} {i} absent de cette console, retiré")
      : T("lib.x_skipped", "{n} : {k} {i} absent(e) de cette console, sauté(e)"), { n: x.item || "", k: el[x.kind] || x.kind, i: x.id })));
    (r.errors || []).forEach((x) => lines.push((x.name || "#" + (x.index + 1)) + " : " + libXErr({ error: x.error, params: x.params })));
    return lines.slice(0, 9);
  }
  function libXImport(file, which, kind) {
    const rd = new FileReader();
    rd.onload = async () => {
      let doc;
      try { doc = JSON.parse(rd.result); } catch (e) { showNotice("error", [libXErr({ error: "bad_format" })]); return; }
      const r = await libFetch(libXUrl(kind, "import"), "POST", { document: doc, which });
      if (!r.ok) { showNotice("error", [libXErr(r.body)]); return; }
      const b = r.body || {};
      showNotice((b.skipped || []).length || (b.errors || []).length ? "warn" : "ok", libXReport(b));
      if (kind === "arrangement") loadArrangements(); else loadLayouts();
      libReload();
    };
    rd.readAsText(file);
  }
  function libXButtons(row, kind, canBuild) {
    libBtn(row, T("lib.export_mine", "Exporter les miennes"), () => libDownload(libXUrl(kind, "export", "mine")));
    if (canBuild) libBtn(row, T("lib.x_export_shared", "Exporter les partagées"), () => libDownload(libXUrl(kind, "export", "shared")));
    [["mine", T("lib.import_mine", "Importer dans les miennes…")]].concat(canBuild ? [["shared", T("lib.x_import_shared", "Importer dans les partagées…")]] : []).forEach(([w, lab]) => {
      const f = document.createElement("input");
      f.type = "file"; f.accept = "application/json,.json"; f.hidden = true;
      f.addEventListener("change", () => { if (f.files && f.files[0]) libXImport(f.files[0], w, kind); f.value = ""; });
      row.appendChild(f);
      libBtn(row, lab, () => f.click());
    });
  }
  // ═══ END LIB FILE EXCHANGE
  function libExchange(host) {
    const d = LIB.data || {};
    const row = div("ac-shw-row", host);
    if (LIB.kind === "tool_memory") {
      libBtn(row, T("lib.export_mine", "Exporter les miennes"), () => libDownload("/api/console-tools/memories/export?which=mine"));
      libBtn(row, T("lib.export_shared", "Exporter la commune"), () => libDownload("/api/console-tools/memories/export?which=shared"));
      [["mine", T("lib.import_mine", "Importer dans les miennes…")]].concat(d.can_build ? [["shared", T("lib.import_shared", "Importer dans la commune…")]] : []).forEach(([w, lab]) => {
        const f = document.createElement("input");
        f.type = "file"; f.accept = "application/json,.json"; f.hidden = true;
        f.addEventListener("change", () => { if (f.files && f.files[0]) libImport(f.files[0], w); });
        row.appendChild(f);
        libBtn(row, lab, () => f.click());
      });
    } else if (LIB.kind === "show") {
      div("ac-zones-note", row, esc(T("lib.x_show", "Export et import d'un show : onglet Shows.")));
      libBtn(row, T("cfgp.shows", "Shows"), () => { CFGP.tab = "shows"; render(); });
    } else if (LIB.kind === "template") {
      div("ac-zones-note", row, esc(T("lib.x_template", "Un modèle s'enregistre et se supprime depuis Réglages › Console ; l'assistant de création le propose.")));
      libBtn(row, T("cfgp.console", "Console"), () => { CFGP.tab = "console"; render(); });
    } else if (LIB.kind === "scene") {
      div("ac-zones-note", row, esc(T("lib.x_scene", "Les scènes voyagent avec le show de la console (onglet Shows). Partage : sans objet, une scène appartient à la console et tous ses opérateurs la voient.")));
    } else {
      libXButtons(row, LIB.kind, !!d.can_build);
      div("ac-zones-note", row, esc(LIB.kind === "arrangement" ? T("lib.x_arr", "Une répartition se partage depuis son éditeur (vue Tranches et bus, « ⋯ » puis « Partager… ») : à tous les opérateurs, ou à des utilisateurs et des groupes. En fichier : une seule (« Exporter » sur sa ligne) ou toute une liste ; à l'import, un nom pris est renommé et une tranche ou un bus absent de cette console est signalé puis sauté.")
        : T("lib.x_layout", "Une vue des tranches se partage depuis son éditeur (onglet Affichage). En fichier : une seule (« Exporter » sur sa ligne) ou toute une liste ; à l'import, un nom pris est renommé.")));
    }
  }
  const LIB_ORIGIN = () => ({ shared: T("tm.o_shared", "Commune"), mine: T("tm.o_mine", "La mienne"), shared_with_me: T("tm.o_with_me", "Partagée avec moi"),
    installation: T("lib.o_installation", "Installation"), console: T("lib.o_console", "Console") });
  function libRow(host, x) {
    const card = div("ac-lib-row", host);
    const head = div("ac-lib-head", card);
    const st = document.createElement("button");
    st.type = "button"; st.className = "ac-tm-star"; st.textContent = x.favorite ? "★" : "☆";
    st.setAttribute("aria-pressed", x.favorite ? "true" : "false");
    st.setAttribute("aria-label", x.favorite ? T("lib.unfav", "Retirer des favoris") : T("lib.fav", "Mettre en favori"));
    st.title = st.getAttribute("aria-label");
    st.addEventListener("click", async () => {
      const r = await libFetch(libUrl("/" + VMID + "/" + LIB.kind + "/favorite"), "PUT", { ref: x.ref, on: !x.favorite });
      if (!r.ok) { toastErr(libErrText(r.body)); return; }
      if (LIB.kind === "tool_memory") TM.lists = {};
      libReload();
    });
    head.appendChild(st);
    const info = div("ac-lib-info", head);
    const name = (x.number != null ? x.number + " · " : "") + (x.name || x.id);
    div("ac-shw-name-t", info, esc(name) + ' <span class="ac-lib-badge">' + esc((LIB_ORIGIN()[x.origin] || x.origin) + (x.key_label ? " · " + x.key_label : "")) + "</span>");
    const when = (x.updated_at || x.created_at || "").replace("T", " ").slice(0, 16);
    const used = x.use_count ? fmt(T("lib.used", "{n} rappel(s), dernier le {d}"), { n: x.use_count, d: (x.last_used_at || "").replace("T", " ").slice(0, 16) }) : T("lib.never", "jamais rappelée");
    div("ac-shw-meta", info, esc([(x.author || {}).name, when, used].filter(Boolean).join(" · ")));
    const cls = div("ac-lib-cls", info);
    if (x.folder) div("ac-lib-folder", cls, esc("▸ " + x.folder));
    (x.tags || []).forEach((t) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-lib-tag"; b.textContent = "#" + t;
      b.title = fmt(T("lib.filter_tag", "Filtrer sur « {t} »"), { t }); b.addEventListener("click", () => { LIB.tag = t; libReload(); }); cls.appendChild(b); });
    if ((x.shares || []).length) div("ac-lib-shares", info, esc(fmt(T("lib.shared_to", "Partagée avec : {who}"), { who: x.shares.map((s) => s.label).join(", ") })));
    const acts = div("ac-shw-acts", head);
    if (x.can_edit) libBtn(acts, T("lib.classify", "Classer…"), () => { LIB.edit = LIB.edit === x.ref ? null : x.ref; LIB.share = null; render(); });
    if (libXCan(x, (LIB.data || {}).can_build))
      libBtn(acts, T("lib.x_export_one", "Exporter"), () => libDownload(libXUrl(LIB.kind, "export", x.origin, [x.id])),
        "", fmt(T("lib.x_export_one_t", "Exporter « {n} » dans un fichier"), { n: x.name || x.id }));
    if (LIB.kind === "tool_memory" && (x.can_share || x.can_unshare_all))
      libBtn(acts, T("lib.share", "Partager…"), () => { LIB.share = LIB.share === x.ref ? null : x.ref; LIB.edit = null; if (!LIB.recips) libRecips(); render(); });
    if (LIB.edit === x.ref) libEditForm(card, x);
    if (LIB.share === x.ref) libSharePanel(card, x);
  }
  function libEditForm(host, x) {
    const f = div("ac-scn-form", host);
    const e = { folder: x.folder || "", tags: (x.tags || []).join(", ") };
    const l1 = div("ac-scn-field", f);
    div("ac-scn-flab", l1, esc(T("lib.folder", "Dossier")));
    const i1 = document.createElement("input");
    i1.type = "text"; i1.className = "ac-zinput ac-lib-in"; i1.value = e.folder; i1.maxLength = 60; i1.setAttribute("aria-label", T("lib.folder", "Dossier"));
    const dl = document.createElement("datalist"); dl.id = "ac-lib-folders-" + VMID;
    ((LIB.data || {}).folders || []).forEach((fo) => { const o = document.createElement("option"); o.value = fo; dl.appendChild(o); });
    i1.setAttribute("list", dl.id);
    i1.addEventListener("input", () => { e.folder = i1.value; });
    l1.appendChild(i1); l1.appendChild(dl);
    const l2 = div("ac-scn-field", f);
    div("ac-scn-flab", l2, esc(T("lib.tags", "Étiquettes (séparées par des virgules)")));
    const i2 = document.createElement("input");
    i2.type = "text"; i2.className = "ac-zinput ac-lib-in"; i2.value = e.tags; i2.maxLength = 400; i2.setAttribute("aria-label", T("lib.tags", "Étiquettes (séparées par des virgules)"));
    i2.addEventListener("input", () => { e.tags = i2.value; });
    l2.appendChild(i2);
    const a = div("ac-shw-acts", f);
    libBtn(a, T("lib.save", "Enregistrer"), async () => {
      const r = await libFetch(libUrl("/" + VMID + "/" + LIB.kind + "/meta"), "PUT",
        { ref: x.ref, folder: e.folder.trim(), tags: e.tags.split(",").map((t) => t.trim()).filter(Boolean) });
      if (!r.ok) { toastErr(libErrText(r.body)); return; }
      LIB.edit = null;
      if (LIB.kind === "tool_memory") TM.lists = {};
      libReload();
    }, "ok");
    libBtn(a, T("cancel", "Annuler"), () => { LIB.edit = null; render(); });
  }
  async function libRecips() {
    const r = await libFetch(libUrl("/recipients"));
    LIB.recips = r.ok ? r.body : { users: [], groups: [] };
    libRerender();
  }
  async function libShare(x, method, body) {
    const r = await libFetch("/api/console-tools/memories/" + x.id + "/share", method, body);
    if (!r.ok) { toastErr(libErrText(r.body)); return; }
    TM.lists = {};
    libReload();
  }
  function libSharePanel(host, x) {
    const f = div("ac-scn-form ac-lib-share", host);
    if (x.origin === "shared") {
      div("ac-zones-note", f, esc(T("lib.common_note", "Mémoire commune : tous les opérateurs la voient.")));
      if (x.can_unshare_all) libBtn(div("ac-shw-acts", f), T("lib.unshare_all", "Retirer de la commune (rendre à son auteur)"), () => libShare(x, "DELETE", { to: "all" }), "danger");
      return;
    }
    if (x.can_share_all) {
      const a = div("ac-shw-acts", f);
      libBtn(a, T("lib.share_all", "Partager à tous (passe dans la commune)"), () => libShare(x, "POST", { to: "all" }), "warn");
    } else div("ac-zones-note", f, esc(T("lib.share_all_admin", "Partager à tous (bibliothèque commune) demande le droit de configurer la console.")));
    div("ac-scn-flab", f, esc(T("lib.share_to", "Partager avec des utilisateurs ou des groupes")));
    const R = LIB.recips;
    if (!R) { div("ac-scn-note", f, esc(T("tm.loading", "Chargement…"))); return; }
    const opts = [["", T("lib.pick", "Choisir…")]].concat((R.groups || []).map((g) => ["group:" + g.id, "👥 " + g.label]), (R.users || []).map((u) => ["user:" + u.id, u.label]));
    const row = div("ac-shw-row", f);
    libSelect(row, T("lib.recipient", "Destinataire"), LIB.pick, opts, (v) => { LIB.pick = v; });
    libBtn(row, T("lib.add_share", "Partager"), () => {
      const [k, id] = (LIB.pick || "").split(":");
      if (!id) return;
      LIB.pick = "";
      libShare(x, "POST", k === "group" ? { groups: [Number(id)] } : { users: [Number(id)] });
    }, "ok");
    const cur = x.shares || [];
    if (!cur.length) div("ac-scn-note", f, esc(T("lib.no_share", "Partagée avec personne.")));
    cur.forEach((s) => {
      const r = div("ac-shw-row", f);
      div("ac-lib-share-who", r, esc((s.subject_kind === "group" ? "👥 " : "") + s.label));
      libBtn(r, T("lib.unshare", "Retirer"), () => libShare(x, "DELETE", { subject_kind: s.subject_kind, subject_id: s.subject_id }), "danger",
        fmt(T("lib.unshare_t", "Retirer le partage avec {who}"), { who: s.label }));
    });
  }
  function renderLibrariesTab(host) {
    const sec = div("ac-mon-sec", host);
    div("ac-sec", sec, esc(T("lib.title", "Bibliothèques")));
    div("ac-scn-note", sec, esc(T("lib.note", "Tout ce que la console garde, au même endroit : favoris (les vôtres, remontés en tête partout), étiquettes, dossiers, tri, export et partage. Le rappel, lui, se fait depuis l'outil, la conduite des scènes ou la barre.")));
    if (PUBLIC) return;
    const kinds = div("ac-tm-only", sec);
    kinds.setAttribute("role", "tablist");
    kinds.setAttribute("aria-label", T("lib.kind", "Genre"));
    LIB_KINDS().forEach(([k, lab]) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ac-tm-chip"; b.textContent = lab; b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", LIB.kind === k ? "true" : "false");
      b.addEventListener("click", () => { if (LIB.kind === k) return; LIB.kind = k; LIB.data = null; LIB.tag = ""; LIB.folder = "*"; LIB.edit = null; LIB.share = null; render(); });
      kinds.appendChild(b);
    });
    if (!LIB.data && !LIB.err) { if (!LIB.busy) { LIB.busy = true; libLoad().then(() => { LIB.busy = false; libRerender(); }); } div("ac-scn-note", sec, esc(T("tm.loading", "Chargement…"))); return; }
    if (LIB.err) { div("ac-shw-bad", sec, esc(LIB.err)); libBtn(sec, T("lib.retry", "Réessayer"), () => { LIB.err = null; render(); }); return; }
    const d = LIB.data;
    const fl = div("ac-lib-filters", sec);
    const q = document.createElement("input");
    q.type = "search"; q.className = "ac-zinput ac-tm-search"; q.value = LIB.q; q.maxLength = 60;
    q.placeholder = T("lib.search", "Rechercher"); q.setAttribute("aria-label", T("lib.search", "Rechercher"));
    let tmr = null;
    q.addEventListener("input", () => { LIB.q = q.value; clearTimeout(tmr); tmr = setTimeout(libReload, 300); });
    fl.appendChild(q);
    libSelect(fl, T("lib.sort", "Tri"), LIB.sort, LIB_SORTS(), (v) => { LIB.sort = v; LIB.desc = ""; libReload(); });
    libSelect(fl, T("lib.order", "Ordre"), LIB.desc, [["", T("lib.order_def", "Par défaut")], ["0", T("lib.order_asc", "Croissant")], ["1", T("lib.order_desc", "Décroissant")]],
      (v) => { LIB.desc = v; libReload(); });
    libSelect(fl, T("lib.tag", "Étiquette"), LIB.tag, [["", T("lib.all", "Toutes")]].concat((d.tags || []).map((t) => [t, "#" + t])), (v) => { LIB.tag = v; libReload(); });
    libSelect(fl, T("lib.folder", "Dossier"), LIB.folder, [["*", T("lib.all_folders", "Tous")], ["", T("lib.no_folder", "Sans dossier")]].concat((d.folders || []).map((f) => [f, f])),
      (v) => { LIB.folder = v; libReload(); });
    const fv = document.createElement("button");
    fv.type = "button"; fv.className = "ac-tm-chip"; fv.textContent = "★ " + T("lib.fav_only", "Favoris seulement");
    fv.setAttribute("aria-pressed", LIB.fav ? "true" : "false");
    fv.addEventListener("click", () => { LIB.fav = !LIB.fav; libReload(); });
    fl.appendChild(fv);
    libExchange(sec);
    const list = div("ac-shw-list", host);
    const items = d.items || [];
    if (!items.length) div("ac-scn-note", list, esc(T("lib.empty", "Rien à montrer avec ces filtres.")));
    const groups = LIB.kind === "tool_memory" ? ["mine", "shared_with_me", "shared"] : [null];
    groups.forEach((g) => {
      const part = g ? items.filter((x) => x.origin === g) : items;
      if (!part.length) return;
      if (g) div("ac-fsec-k", list, esc(g === "mine" ? T("tm.mine", "Les miennes (me suivent sur toutes les consoles)") : g === "shared" ? T("tm.shared", "Commune (toutes les consoles)")
        : T("lib.with_me", "Partagées avec moi")));
      part.forEach((x) => libRow(list, x));
    });
  }
  // ═══ end LIBRARIES ════════════════════════════════════════════════════════════════════════════════
  // ═══ SOURCES OF THE STRIPS — cart machine phase 2 (docs/chantiers/CARTOUCHIER.md « Intégration dans la console ») ═══
  // Three things, all orchestrator-side and all skipped on a public page (orch() is null there):
  //   1. per strip, what its source is PLAYING: a producer that declares `control.flow_status` publishes, per flow,
  //      {title, remaining_ms, intro_ms, outro_ms, state…}; the orchestrator joins port ↔ flow ↔ producer and serves
  //      /sources (one read per producer, cached). Read at ~1 Hz, ONLY if a port has such a producer; the countdown
  //      is interpolated between two reads while playing / fading (never while paused);
  //   2. the one-step FADER START link of a strip (Tranches et bus → strip card): triggers with a direct action,
  //      written by the orchestrator (app/console_fader_links.py) — the triggers' rights apply;
  //   3. the CART PANEL (top bar): mounts the cart's own UI (window.MXLPlugins.<type>.mount) through the page's
  //      plugin-UI loader (window.MXLPluginUI, templates/plugin_section.html) — nothing of the cart is copied here.
  ICON.cart = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="2.5" y="2.5" width="6.5" height="6.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="11" y="2.5" width="6.5" height="6.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="2.5" y="11" width="6.5" height="6.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12.5 11.5v6l5-3z" fill="currentColor"/></svg>';
  ICON.close = '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 5l10 10M15 5 5 15" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
  const SRC = { prods: null, ports: {}, data: {}, recv: 0, pollT: null, tickT: null, sig: null, loading: false, lastProdAt: 0,
    links: null, linksLoading: false, fsAdd: {}, players: {}, open: false, sel: null, mounted: null, ctls: [], seq: 0 };
  let CREL = null, CRBTN = null;
  const SRC_POLL_MS = 1000, SRC_TICK_MS = 100, SRC_PROD_REFRESH_MS = 30000, SRC_ALERT_S = 10;
  const srcHasPorts = () => Object.keys(SRC.ports).length > 0;
  const srcLive = (e) => !!e && (e.state === "playing" || e.state === "fading");

  async function srcLoadProducers() {
    const u = orch("/sources/producers");
    if (!u || SRC.loading) return;
    SRC.loading = true;
    const had = srcHasPorts();
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (r.ok) { const j = await r.json(); SRC.prods = j; SRC.ports = j.ports || {}; }
    } catch (e) { /* orchestrator unreachable: keep what we had */ }
    SRC.loading = false; SRC.lastProdAt = Date.now();
    if (!alive) return;
    srcArm(); cartBtnSync();
    if (had !== srcHasPorts() && VIEW === "console") render();        // the « source » row appears / goes away
  }
  // Called after every render: re-reads who produces what when the input ports change (or every 30 s), then paints.
  function srcCheck() {
    if (PUBLIC || WIN || !DOC) return;
    const sg = JSON.stringify((DOC.inputs || []).map((i) => [i.id, i.flow]));
    if (sg !== SRC.sig || Date.now() - SRC.lastProdAt > SRC_PROD_REFRESH_MS) { SRC.sig = sg; srcLoadProducers(); }
    srcPaint();
  }
  function srcArm() {
    if (srcHasPorts() && alive) { if (!SRC.pollT) { SRC.pollT = setInterval(srcPoll, SRC_POLL_MS); srcPoll(); } return; }
    if (SRC.pollT) { clearInterval(SRC.pollT); SRC.pollT = null; }
    SRC.data = {}; srcPaint();
  }
  async function srcPoll() {
    const u = orch("/sources");
    if (!u || !alive || document.hidden) return;
    try {
      const r = await fetch(u, { cache: "no-store" });
      if (!r.ok) return;
      SRC.data = await r.json(); SRC.recv = performance.now();
    } catch (e) { return; }
    srcPaint();
  }
  function srcStop() {
    if (SRC.pollT) clearInterval(SRC.pollT);
    if (SRC.tickT) clearInterval(SRC.tickT);
    SRC.pollT = SRC.tickT = null; SRC.data = {}; SRC.prods = null; SRC.ports = {}; SRC.sig = null; SRC.links = null; SRC.fsAdd = {}; SRC.players = {};
  }
  // The port feeding a strip right now: its active input (A, or B when B is in service), by port id, else by flow.
  function srcPortOf(o) {
    const inp = o && (o.input_active === "b" ? o.input_b : o.input);
    if (!inp || inp.kind === "generator") return null;
    if (inp.src) return inp.src;
    const p = inp.flow ? (DOC.inputs || []).find((i) => i.flow === inp.flow) : null;
    return p ? p.id : null;
  }
  function srcNow(e) {
    const dt = srcLive(e) ? (performance.now() - SRC.recv) + (e.age_ms || 0) : 0;
    return { el: (e.elapsed_ms || 0) + dt, rem: Math.max(0, (e.remaining_ms || 0) - dt) };
  }
  function srcClock(ms) {                                   // to the tenth: 7.8 · 1:12.3
    const t = Math.max(0, Math.floor(ms / 100)), s = Math.floor(t / 10), d = t % 10;
    return s >= 60 ? Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") + "." + d : s + "." + d;
  }
  // SOURCE (2026-10-18) : quatre boutons exclusifs — A, B (entrée active), GÉN (le signal réglé de la tranche, 1 kHz par
  // défaut ; appui long ou clic droit : 1 kHz / bruit rose), TEXTE (annonce vocale). Retoucher GÉN ou TEXTE actif coupe
  // le générateur : la tranche revient sur son entrée. Réglages à chaud (/set), droits de la tranche.
  function srcSelCell(c, o, base) {
    const row = div("ac-srcsel", c);
    const gp = base + ".gen", st = () => { const g = getAt(DOC, gp) || {}, sig = g.sig || "tone";
      return g.on ? (sig === "voice" ? "text" : "gen") : (getAt(DOC, base + ".input_active") || "a"); };
    const setGen = (on, sig) => { if (sig) { setAt(DOC, gp + ".sig", sig); sendSet(gp + ".sig", sig); }
      setAt(DOC, gp + ".on", on); sendSet(gp + ".on", on); };
    const dis = PUBLIC || CURDIS;
    const mkb = (key, label, fn) => { const b = document.createElement("button"); b.type = "button"; b.className = "ac-srcsel-b ac-srcsel-b--" + key;
      b.textContent = label; b.disabled = dis; b.dataset.k = key; b.addEventListener("click", () => { if (!PUBLIC && !CURDIS) fn(b); }); row.appendChild(b); return b; };
    mkb("a", "A", () => { if (o.gen) setGen(false); setAt(DOC, base + ".input_active", "a"); sendSet(base + ".input_active", "a"); syncAll(); });
    mkb("b", "B", () => { if (o.gen) setGen(false); setAt(DOC, base + ".input_active", "b"); sendSet(base + ".input_active", "b"); syncAll(); });
    if (o.gen) {
      const gb = mkb("gen", T("gen.short", "GÉN"), () => { const g = getAt(DOC, gp) || {};
        if (st() === "gen") setGen(false); else setGen(true, g.sig === "pink" ? "pink" : "tone"); syncAll(); });
      const choose = (ev) => { if (ev) ev.preventDefault(); if (dis) return;
        popMenu(gb, (o.label || o.id) + " · " + T("gen.title", "Générateur"), [
          { label: T("gen.tone", "1 kHz"), fn: () => { setGen(true, "tone"); syncAll(); } },
          { label: T("gen.pink", "Bruit rose"), fn: () => { setGen(true, "pink"); syncAll(); } }]); };
      gb.addEventListener("contextmenu", choose);
      let lp = null;
      gb.addEventListener("pointerdown", (e) => { if (e.pointerType === "mouse") return; lp = setTimeout(() => { lp = "fired"; choose(); }, 550); });
      ["pointerup", "pointercancel", "pointerleave"].forEach((t) => gb.addEventListener(t, () => { if (lp && lp !== "fired") clearTimeout(lp); }));
      gb.addEventListener("click", (e) => { if (lp === "fired") { e.stopImmediatePropagation(); lp = null; } }, true);
      const tb = mkb("text", T("src.text", "TEXTE"), () => {
        if (st() === "text") { setGen(false); syncAll(); return; }
        if (TTS_OK === false) { toastErr(T("ident.err_tts_not_installed", "Synthèse vocale non installée") + " — " + T("ident.install_hint", "Réglages → Synthèse vocale")); return; }
        setGen(true, "voice"); identPush(o.id); syncAll(); });
      tb.title = T("src.text_hint", "Annonce vocale (nom ou texte réglé dans la fiche)");
    }
    const paint = () => { const k = st(); row.querySelectorAll(".ac-srcsel-b").forEach((b) => {
      const on = b.dataset.k === k; b.classList.toggle("on", on); const ap = on ? "true" : "false"; if (b.getAttribute("aria-pressed") !== ap) b.setAttribute("aria-pressed", ap); }); };
    paint(); SYNC.push(paint);
  }
  function srcCell(c, o) {
    const box = div("ac-src ac-src--none", c);
    box.dataset.id = o.id;
    div("ac-src-t", box); div("ac-src-r", box); div("ac-src-m", box);
  }
  function srcPaint() {
    if (!ELV) return;
    let live = false;
    ELV.querySelectorAll(".ac-src[data-id]").forEach((box) => {
      const o = (DOC.strips || []).find((s) => s.id === box.dataset.id);
      const pid = o ? srcPortOf(o) : null, e = pid ? SRC.data[pid] : null;
      const [t, r, m] = box.children;
      if (!e) { box.className = "ac-src ac-src--none"; t.textContent = r.textContent = m.textContent = ""; box.title = ""; return; }
      const now = srcNow(e), isLive = srcLive(e);
      live = live || isLive;
      const alertMs = (e.alert_s != null ? Number(e.alert_s) : SRC_ALERT_S) * 1000;
      box.className = "ac-src ac-src--" + e.state + (isLive && now.rem < alertMs ? " ac-src--alert" : "");
      t.textContent = e.title || (e.state === "idle" ? T("src.empty", "Connecté, pas de média chargé") : "—");
      r.textContent = e.state === "idle" ? "" : (e.state === "cued" ? srcClock(e.duration_ms || 0) : "-" + srcClock(now.rem));
      const marks = [];
      if (e.state !== "idle") {
        if (e.intro_ms > 0 && now.el < e.intro_ms) marks.push(T("src.intro", "INTRO") + " " + srcClock(e.intro_ms - now.el));
        if (e.outro_ms > 0 && now.el < e.outro_ms) marks.push(T("src.outro", "FIN") + " " + srcClock(e.outro_ms - now.el));
      }
      m.textContent = marks.join(" · ");
      box.title = (e.title || "") + (e.title ? " · " : "") + T("src.state." + e.state, e.state);
    });
    (SRC.after || []).forEach((f) => f());          // other views painting the same data (synoptic « source » lines)
    if (live && !SRC.tickT) SRC.tickT = setInterval(srcPaint, SRC_TICK_MS);
    else if (!live && SRC.tickT) { clearInterval(SRC.tickT); SRC.tickT = null; }
  }

  // ── fader start link (strip card) ──
  async function fsLoad() {
    const u = orch("/fader-links");
    if (!u || SRC.linksLoading) return;
    SRC.linksLoading = true;
    try { const r = await fetch(u, { cache: "no-store" }); SRC.links = r.ok ? await r.json() : { links: {}, targets: [], can_edit: false }; }
    catch (e) { SRC.links = { links: {}, targets: [], can_edit: false }; }
    SRC.linksLoading = false;
    if (alive) render();
  }
  function fsLinks() { if (!SRC.links && !PUBLIC) fsLoad(); return SRC.links; }
  const FS_CLOSE = () => [{ value: "stop", label: T("fs.close_stop", "arrêt") }, { value: "pause", label: T("fs.close_pause", "pause") },
    { value: "none", label: T("fs.close_none", "rien") }];
  // `reason` refines a refusal: « forbidden » of an INSTALLATION link (no project) asks for console.build, not a project role
  function fsErr(code, reason) {
    const g = T("fs.err." + code, T("fs.err.generic", "Lien fader start refusé"));
    toastErr(code === "forbidden" && reason === "console_build_required" ? T("fs.err.forbidden_install", g) : g);
  }
  // The link's rule (2026-10-18): a project holding both, OR neither in any project (installation link). The API says
  // why nothing can be linked (`no_target`) and which right edits the link (`scope`) — read here, not in the caller,
  // so every place that draws fsRow(host, s) tells the same thing.
  function fsNoTarget(L) {
    const k = L.no_target;
    if (k === "console_in_project") return T("fs.no_target.console_in_project", "Cette console est dans un projet, mais aucun lecteur n'y est : ajoutez le cartouchier (ou le player) au projet de la console, page Projets.");
    if (k === "players_in_project") return T("fs.no_target.players_in_project", "Cette console n'est dans aucun projet, mais les lecteurs le sont : ajoutez la console au projet du cartouchier (ou du player), page Projets.");
    if (k === "no_player") return T("fs.no_target.no_player", "Aucun lecteur déployé (cartouchier, player) à lier à ce fader.");
    return T("fs.no_target", "Aucun lecteur à lier : la console et le cartouchier (ou le player) doivent être dans un même projet, ou tous deux hors de tout projet.");
  }
  function fsReadOnly(L) {
    return L.scope === "installation"
      ? T("fs.read_only_install", "Modifiable avec le droit de construire la console (lien d'installation, hors projet).")
      : T("fs.read_only", "Modifiable par un éditeur du projet (déclencheurs).");
  }
  // The producer's own live list of players (the macro editor's `options_endpoint`, read through the plugin proxy).
  function fsPlayers(t) {
    if (SRC.players[t.vmid]) return SRC.players[t.vmid];
    SRC.players[t.vmid] = [];
    if (t.players_endpoint) {
      fetch("/api/containers/" + t.vmid + "/plugin" + t.players_endpoint, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null)).then((j) => {
          const l = j && (Array.isArray(j) ? j : (j.items || j.options));
          if (Array.isArray(l) && l.length) { SRC.players[t.vmid] = l.map((x) => ({ value: String(x.value), label: String(x.label != null ? x.label : x.value) })); if (alive) render(); }
        }).catch(() => { /* producer unreachable: numbers only */ });
    }
    return SRC.players[t.vmid];
  }
  function fsChip(host, o) {                       // console view: the strip SHOWS it has a fader start
    const l = SRC.links && SRC.links.links && SRC.links.links[o.id];
    if (!l) return;
    const ch = div("ac-vca-chip ac-fs-chip", host, esc(T("fs.chip", "FS")));
    ch.title = fmt(T("fs.current", "Fader start → {p} · lecteur {n}"), { p: l.target_label || "?", n: l.player }) + " · "
      + T("fs.on_close", "À la fermeture") + " : " + (FS_CLOSE().find((x) => x.value === l.on_close) || {}).label;
  }
  function fsRow(host, s) {
    if (PUBLIC || !orch("")) return;
    const L = fsLinks();
    if (!L) return;
    const cur = (L.links || {})[s.id], add = SRC.fsAdd[s.id];
    const box = div("ac-fs", host);
    const top = div("ac-fs-top", box);
    div("ac-sec", top, esc(T("fs.title", "Fader start")));
    // RIEN À LIER : on le DIT (2026-10-18 — le bouton disparaissait sans un mot quand la console et le lecteur n'étaient
    // pas dans un même projet ; l'exploitant cherchait « Lier à un lecteur… » sans le trouver)
    // — et sans aucun projet nulle part, il y a désormais quelque chose à lier (lien d'installation) : la phrase ne sort plus
    // que si l'un est dans un projet et pas l'autre, ou s'il n'y a aucun lecteur (`no_target`, calculé par l'API)
    if (!cur && !add && !(L.targets || []).length) {
      div("ac-out-sub", box, esc(fsNoTarget(L)));
      return;
    }
    if (!cur && !add && !L.can_edit) {
      div("ac-out-sub", box, esc(fsReadOnly(L)));
      return;
    }
    if (cur) {
      div("ac-fs-cur", box, esc(fmt(T("fs.current", "Fader start → {p} · lecteur {n}"), { p: cur.target_label || "?", n: cur.player })
        + " · " + T("fs.on_close", "À la fermeture") + " : " + ((FS_CLOSE().find((x) => x.value === cur.on_close) || {}).label || cur.on_close)));
      if (L.can_edit) cfgBtn(box, T("fs.remove", "Retirer le lien"), () => fsRemove(s.id), "danger");
      else div("ac-out-sub", box, esc(fsReadOnly(L)));
      return;
    }
    if (!add) { cfgBtn(top, T("fs.add", "Lier à un lecteur…"), () => { SRC.fsAdd[s.id] = { target: L.targets[0].instance_uuid, player: "1", on_close: "stop" }; render(); }); return; }
    const t = L.targets.find((x) => x.instance_uuid === add.target) || L.targets[0];
    const r = div("ac-fs-add", box);
    const ps = mk("select", div("", r), { label: T("fs.producer", "Producteur"), value: t.instance_uuid,
      options: L.targets.map((x) => ({ value: x.instance_uuid, label: x.hostname + " · " + x.label })) });
    ps.on("change", (v) => { add.target = v; add.player = "1"; render(); });
    const pl = fsPlayers(t);
    const opts = pl.length ? pl : Array.from({ length: 8 }, (_, k) => ({ value: String(k + 1), label: fmt(T("fs.player_n", "Lecteur {n}"), { n: k + 1 }) }));
    const pp = mk("select", div("", r), { label: T("fs.player", "Lecteur"), value: String(add.player), options: opts });
    pp.on("change", (v) => { add.player = v; });
    const oc = mk("buttons", div("", r), { label: T("fs.on_close", "À la fermeture"), value: add.on_close, options: FS_CLOSE() });
    oc.on("change", (v) => { if (v) add.on_close = v; });
    const f = div("ac-fs-btns", box);
    cfgBtn(f, T("fs.create", "Créer le lien"), () => fsSave(s.id), "ok");
    cfgBtn(f, T("fs.cancel", "Annuler"), () => { delete SRC.fsAdd[s.id]; render(); });
  }
  async function fsSave(sid) {
    const a = SRC.fsAdd[sid];
    if (!a) return;
    const r = await fetch(orch("/fader-links/" + encodeURIComponent(sid)), { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: a.target, player: Number(a.player) || 1, on_close: a.on_close }) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    if (!r || !r.ok) { fsErr(j.error_code || j.error || "generic", j.reason); return; }
    delete SRC.fsAdd[sid]; SRC.links = null; fsLoad();
  }
  async function fsRemove(sid) {
    const r = await fetch(orch("/fader-links/" + encodeURIComponent(sid)), { method: "DELETE" }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : {};
    if (!r || !r.ok) { fsErr(j.error_code || j.error || "generic", j.reason); return; }
    SRC.links = null; fsLoad();
  }

  // ── cart panel (top bar) ──
  const cartList = () => (SRC.prods && SRC.prods.panel) || [];
  function cartBtnSync() {
    if (!CRBTN) return;
    CRBTN.hidden = !cartList().length || !window.MXLPluginUI;
    if (CRBTN.hidden && SRC.open) cartClose();
  }
  function cartCtlsDrop() { SRC.ctls.forEach((c) => { try { c.destroy(); } catch (e) { /* gone */ } }); SRC.ctls = []; }
  function cartUnmount() {
    const m = SRC.mounted;
    SRC.mounted = null;
    if (m && m.api && typeof m.api.unmount === "function") { try { m.api.unmount(); } catch (e) { /* already gone */ } }
  }
  function cartClose() {
    SRC.seq++; cartUnmount(); cartCtlsDrop(); SRC.open = false;
    if (CREL) { CREL.innerHTML = ""; CREL.hidden = true; }
    if (CRBTN) CRBTN.setAttribute("aria-pressed", "false");
  }
  // The panel host lives OUTSIDE the view (render() never touches it): the mounted cart keeps its own polling and
  // state across console renders. Rebuilt only when it opens or the chosen cart changes.
  async function cartOpen() {
    const list = cartList(), L = window.MXLPluginUI;
    if (!list.length || !CREL || !L) return;
    cartUnmount(); cartCtlsDrop();
    const seq = ++SRC.seq;
    SRC.open = true; CRBTN.setAttribute("aria-pressed", "true");
    const p = list.find((x) => x.vmid === SRC.sel) || list[0];
    SRC.sel = p.vmid;
    CREL.innerHTML = ""; CREL.hidden = false;
    const box = div("ac-cart", CREL), hd = div("ac-cart-head", box);
    div("ac-scn-title", hd, esc(T("cart.title", "Cartouchier")));
    if (list.length > 1) {
      const sel = BC().create("select", div("", hd), { label: T("cart.pick", "Cartouchier affiché"), value: String(p.vmid),
        options: list.map((x) => ({ value: String(x.vmid), label: x.hostname || x.label })) });
      sel.on("change", (v) => { if (Number(v) !== SRC.sel) { SRC.sel = Number(v); cartOpen(); } });
      SRC.ctls.push(sel);
    } else div("ac-cart-name", hd, esc(p.hostname || p.label));
    div("ac-top-sp", hd);
    const x = document.createElement("button");
    x.type = "button"; x.className = "ac-ib"; x.innerHTML = ICON.close;
    x.setAttribute("aria-label", T("cart.close", "Fermer le panneau")); x.title = T("cart.close", "Fermer le panneau");
    x.addEventListener("click", cartClose); hd.appendChild(x);
    const host = div("ac-cart-body", box);
    div("ac-scn-note", host, esc(T("cart.loading", "Chargement…")));
    let html;
    try { html = await L.load(p.type, p.vmid, p.version); } catch (e) { html = null; }
    if (seq !== SRC.seq || !alive) return;                     // closed or another cart chosen meanwhile
    const api = window.MXLPlugins && window.MXLPlugins[p.type];
    if (html == null || !api || typeof api.mount !== "function") { host.innerHTML = ""; div("ac-scn-note", host, esc(T("cart.no_ui", "Interface du cartouchier indisponible."))); return; }
    host.innerHTML = html;
    try { api.mount(host, p.vmid, { toast: TOAST, type: p.type, instance: p, embedded: true }); SRC.mounted = { api }; }
    catch (e) { host.innerHTML = ""; div("ac-scn-note", host, esc(T("cart.no_ui", "Interface du cartouchier indisponible."))); }
  }
  function cartToggle() { if (SRC.open) cartClose(); else cartOpen(); }
  // Réglages → Cartouchier: carts offered in the panel even when none feeds a port (shared, console.build).
  function renderCartSettings(host) {
    const sec = div("ac-mon-sec", host);
    div("ac-zones-title", sec, esc(T("cart.set_title", "Panneau cartouchier")));
    div("ac-zones-note", sec, esc(T("cart.set_note", "Le bouton Cartouchier de la barre du haut apparaît dès qu'un cartouchier alimente une prise de la console. Cochez ici ceux à proposer en plus, même s'ils n'alimentent aucune prise.")));
    const P = SRC.prods;
    if (!P) { div("ac-zones-note", sec, esc(T("cart.loading", "Chargement…"))); srcLoadProducers(); return; }
    const cands = P.candidates || [];
    if (!cands.length) { div("ac-zones-note", sec, esc(T("cart.none", "Aucun cartouchier accessible."))); return; }
    const feeding = new Set((P.producers || []).map((x) => x.vmid));
    cands.forEach((p) => {
      const r = div("ac-mon-row", sec);
      const on = (P.pinned || []).indexOf(p.instance_uuid) >= 0;
      const tg = mk("toggle", div("", r), { label: p.hostname || p.label, size: "small", value: on });
      if (!P.can_pin) tg.setDisabled(true);
      tg.on("change", (v) => cartPin(p.instance_uuid, v));
      if (feeding.has(p.vmid)) div("ac-zones-note", r, esc(T("cart.feeding", "alimente une prise : toujours proposé")));
    });
    if (!P.can_pin) div("ac-zones-note", sec, esc(T("cart.pin_ro", "Réservé aux personnes qui construisent la console.")));
  }
  async function cartPin(uuid, on) {
    const P = SRC.prods || {};
    const l = (P.pinned || []).filter((u) => u !== uuid);
    if (on) l.push(uuid);
    const r = await fetch(orch("/sources/panel"), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinned: l }) }).catch(() => null);
    if (!r || !r.ok) toastErr(T("cart.pin_err", "Choix non enregistré"));
    await srcLoadProducers();
    if (alive) render();
  }

  function mount(el, vmid, ctx) {
    EL = el; VMID = vmid; BASE = (ctx && ctx.base) || null; PUBLIC = !!BASE;
    WIN = (ctx && ctx.window) || null;
    TOAST = (ctx && ctx.toast) || (() => {});
    DOC = null; STATE = null; SEL = null; CUR = null; alive = true; polling = false; docBusy = false;
    try { const v = localStorage.getItem("ac_view2"); if (v === "console" || v === "detail" || v === "chain" || v === "config" || v === "io" || v === "synoptic") VIEW = v; } catch (e) { /* ignored */ }
    el.classList.add("ac-mounted");
    ME = { restricted: false, zones: [] }; ZUI.open = false; ZUI.grants = null; LBL.names = null;
    SCN.open = false; SCN.data = null; SCN.form = null; SCN.edit = null; SCN.report = null; SCN.sig = "";
    SRC.open = false; SRC.sel = null; CRBTN = null; CREL = null;      // SOURCES / CART PANEL
    showsReset();                                   // SHOWS
    tmAllClose(true); TM.open = null; TM.report = null; TM.clip = undefined; TM.lists = {}; TM.loading = {};       // TOOL MEMORIES / CLIPBOARD
    LIB.data = null; LIB.edit = null; LIB.share = null;                              // LIBRARIES
    shell();
    fetchMe();
    ttsCheck();
    loadLayouts().then(() => { if (alive) render(); });
    ARR.edit = null; ARE.on = false; ARE.sel = []; ARE.arm = null; ARR.page = 0; ARR.monAdmin = null; ARR.users = null; MONLOCAL = false;
    loadArrangements().then(() => { if (alive && activeArrangement()) render(); });
    loadSelections().then(() => { if (alive && MULTI.on) render(); });
    // plugin NAMES on the strips come from the catalogue: read it at mount (the console keeps it cached), not only when
    // the picker opens — or the strips show URI fragments (« CHORUS_… », « EARLY ») until then (2026-10-18)
    if (!PUBLIC) loadCatalog(false).then((r) => { if (alive && r && (r.plugins || []).length) render(); });
    window.addEventListener("resize", onResize);
    fwOpen();
    poll();
    if (SELSH.timer) clearTimeout(SELSH.timer);
    SELSH.id = null; SELSH.seq = null; SELSH.timer = null;
    selPoll();
    listenAutoResume();
  }
  // « auto » layout: a new screen width can pick another layout (debounced, never during a drag)
  let resizeT = null, lastLayId = null;
  function onResize() {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (!alive || VIEW !== "console" || document.querySelector(".ctl-dragging")) return;
      const id = activeLayout().id; if (id !== lastLayId) { lastLayId = id; render(); } }, 300);
  }
  function unmount() {
    cartClose(); srcStop();                         // the mounted cart UI goes with the console
    ngClose(); NG.avail = null;                     // NATIVE INTERFACE: nothing stays open without its console page
    alive = false;
    window.removeEventListener("resize", onResize);
    fwClose();
    listenStop(); micDisarm();
    if (window.BobiListen && VMID) window.BobiListen.clear("audio_console:" + VMID);
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (SELSH.timer) { clearTimeout(SELSH.timer); SELSH.timer = null; }
    resetRegistries();
    if (EL) EL.innerHTML = "";
    EL = null; VMID = null; BASE = null; PUBLIC = false; DOC = null; STATE = null; ELV = null;
  }

  window.MXLPlugins = window.MXLPlugins || {};
  window.MXLPlugins[TYPE] = { mount, unmount };
})();
