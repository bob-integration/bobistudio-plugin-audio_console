// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// What the host needs from a plugin, whatever its format: LV2 (lv2.rs), CLAP (clap.rs), VST3 (vst3.rs) and the
// built-in test plugins (builtin.rs) implement the same trait. Parameters are addressed by a dense index k into
// `params()`; their STABLE id is the symbol — the LV2 port symbol, `p<id>` for a CLAP parameter id or a VST3
// ParamID — never the position.
//
// Which backend serves a URI is decided HERE (`make`, `format_of`), from its scheme:
//   urn:bobistudio:test:<kind>        built-in test plugin
//   clap:<file>#<plugin id>           CLAP: <file> = the .clap file, relative to a directory of CLAP_PATH
//   vst3:<bundle>#<class id, 32 hex>  VST3: <bundle> = the .vst3 bundle, relative to a directory of VST3_PATH
//   anything else                     LV2 URI (lilv)
// The file is part of the URI so that a run loads ONE binary — never every plugin installed to find an id.

pub const MAX_AUDIO: usize = 8;

#[derive(Clone, Debug)]
pub struct ParamInfo {
    pub symbol: String,
    pub name: String,
    pub min: f32,
    pub max: f32,
    pub def: f32,
    pub flags: u32, // crate::shm::PF_*
    pub index: u32, // port index inside the plugin
}

impl ParamInfo {
    pub fn is_output(&self) -> bool {
        self.flags & crate::shm::PF_OUTPUT != 0
    }
    pub fn clamp(&self, v: f32) -> f32 {
        if !v.is_finite() {
            return self.def;
        }
        let (lo, hi) = if self.min <= self.max { (self.min, self.max) } else { (self.max, self.min) };
        let mut v = v.max(lo).min(hi);
        // an ENUMERATION is not an integer by itself: its scale points may be 0, 0.333, 0.667, 1 (mda MultiBand)
        if self.flags & crate::shm::PF_INTEGER != 0 {
            v = v.round();
        }
        if self.flags & crate::shm::PF_TOGGLED != 0 {
            v = if v > 0.5 * (lo + hi) { hi } else { lo };
        }
        v
    }
}

pub trait Plugin {
    /// Control ports (inputs and outputs; `is_output` tells).
    fn params(&self) -> &[ParamInfo];
    fn set_param(&mut self, k: usize, v: f32);
    fn get_param(&self, k: usize) -> f32;
    /// Latency DECLARED by the plugin (samples), valid after one run().
    fn latency(&self) -> i32;
    /// Audio inputs / outputs of ONE instance (capped at MAX_AUDIO by the format wrapper).
    fn audio_io(&self) -> (usize, usize);
    fn activate(&mut self);
    fn deactivate(&mut self);
    /// Processes n samples: ins[k] / outs[k] point to n floats, one per audio port of audio_io().
    /// Called with buffers that stay valid for the call only. No allocation here on our side.
    fn run(&mut self, ins: &[*const f32], outs: &[*mut f32], n: usize);
    fn save_state(&mut self) -> Result<Vec<u8>, String>;
    fn restore_state(&mut self, s: &[u8]) -> Result<(), String>;
    /// Atom ports (index, output, buffer bytes, symbol), in SLOT order: the slot is what the rings carry.
    fn atom_ports(&self) -> Vec<(u32, bool, usize, String)> {
        Vec::new()
    }
    /// One atom for the input port of `slot`, read at the next run(): see atoms::AtomPort::stage.
    fn stage_atom(&mut self, _slot: usize, _atom: &[u8]) -> Result<bool, ()> {
        Err(())
    }
    /// The atoms the plugin wrote at its last run, once, with their slot. No allocation.
    fn drain_atoms(&mut self, _f: &mut dyn FnMut(usize, &[u8])) {}
    /// Called on the host's main thread between blocks (after the block is returned) and while idle: what a
    /// format asks the host to do « later, on the main thread » (CLAP request_callback / request_restart /
    /// latency changed, VST3 restartComponent) is done here — never inside run().
    fn idle(&mut self) {}
}

/// Maps the exchanged channels (1 or 2) onto plugin instances.
///  - stereo plugin (2 in / 2 out): one instance; a mono insert feeds both inputs and takes the left output;
///  - mono plugin (1 in / 1 out) on a stereo insert: TWO instances (dual mono), parameters applied to both;
///  - 1 in / N out on a stereo insert (mono -> stereo, e.g. a reverb): input = (L + R) / 2;
///  - N in / 1 out on a stereo insert: the single output goes to both channels.
/// Extra audio inputs (sidechain) read silence; extra outputs go to scratch.
pub struct Mapped {
    pub inst: Vec<Box<dyn Plugin>>,
    pub nch: usize,
    zero: Vec<f32>,
    scratch: Vec<Vec<f32>>,
    mix: Vec<f32>,
    rb: Option<Reblock>,
}

/// BLOCK ADAPTER (2026-10-18): for a plugin that needs blocks of `p` samples (a power of two) while the console sends
/// `b` (240). Inside ONE call, synchronously: the b input samples are queued; as soon as p are there, the plugin runs on
/// them and its p outputs are queued; the b oldest outputs are returned. The output queue starts with `lat` samples of
/// silence, the smallest amount that never runs dry: after k calls, k·b were asked and p·floor(k·b / p) produced, the
/// gap is (k·b) mod p, whose maximum is p - gcd(b, p) — 240 for 240 / 256. That is the latency added, a constant,
/// declared with the plugin's own (so the console's compensation applies). Never a block of delay more: b < p, so
/// each call runs the plugin zero or one time, inside the call.
pub struct Reblock {
    pub b: usize,
    pub p: usize,
    pub lat: usize,
    inq: [Vec<f32>; 2],
    n_in: usize,
    outq: [Vec<f32>; 2],
    n_out: usize,
    tmp: [Vec<f32>; 2],
    pub underruns: u64,
}

fn gcd(a: usize, b: usize) -> usize {
    if b == 0 { a } else { gcd(b, a % b) }
}

impl Reblock {
    pub fn new(b: usize, p: usize) -> Reblock {
        let lat = p - gcd(b, p);
        let mut r = Reblock { b, p, lat, inq: [vec![0.0; p + b], vec![0.0; p + b]], n_in: 0,
                              outq: [vec![0.0; lat + p + b], vec![0.0; lat + p + b]], n_out: 0,
                              tmp: [vec![0.0; p], vec![0.0; p]], underruns: 0 };
        r.reset();
        r
    }
    pub fn reset(&mut self) {
        self.n_in = 0;
        for c in 0..2 {
            self.inq[c].fill(0.0);
            self.outq[c].fill(0.0);
        }
        self.n_out = self.lat;
    }
}

impl Mapped {
    pub fn new(make: &mut dyn FnMut() -> Result<Box<dyn Plugin>, (u32, String)>, nch: usize, maxb: usize)
               -> Result<Mapped, (u32, String)> {
        let first = make()?;
        let (ai, ao) = first.audio_io();
        if ai < 1 || ao < 1 {
            return Err((crate::shm::ST_ERR_PORTS, format!("plugin has {} audio input(s), {} output(s)", ai, ao)));
        }
        let mut inst = vec![first];
        if nch == 2 && ai == 1 && ao == 1 {
            inst.push(make()?);
        }
        Ok(Mapped { inst, nch, zero: vec![0.0; maxb], scratch: vec![vec![0.0; maxb]; MAX_AUDIO], mix: vec![0.0; maxb],
                    rb: None })
    }

    /// Runs the plugin through the block adapter (console block `b`, plugin block `p`, made with that block length).
    pub fn set_reblock(&mut self, b: usize, p: usize) {
        self.rb = if p != b { Some(Reblock::new(b, p)) } else { None };
    }
    pub fn reblock(&self) -> Option<&Reblock> {
        self.rb.as_ref()
    }

    pub fn params(&self) -> &[ParamInfo] {
        self.inst[0].params()
    }
    pub fn set_param(&mut self, k: usize, v: f32) {
        for i in self.inst.iter_mut() {
            i.set_param(k, v);
        }
    }
    /// An INPUT is the same on both halves of a dual mono (set_param writes both). An OUTPUT (a meter, a gain
    /// reduction, an analyser band) is what the BUSIER half publishes: the one farther from the port's rest value.
    /// Reading the first instance only showed the left channel alone — measured 2026-10-18: x42 1/3-octave spectrum
    /// (mono) on a stereo insert, a 1 kHz tone on the right channel read −100 dB in every band.
    pub fn get_param(&self, k: usize) -> f32 {
        let v0 = self.inst[0].get_param(k);
        if self.inst.len() < 2 {
            return v0;
        }
        let p = match self.inst[0].params().get(k) {
            Some(p) if p.is_output() => p,
            _ => return v0,
        };
        let v1 = self.inst[1].get_param(k);
        if !v1.is_finite() {
            return v0;
        }
        if !v0.is_finite() || (v1 - p.def).abs() > (v0 - p.def).abs() { v1 } else { v0 }
    }
    /// The plugin's own latency, plus the adapter's when there is one.
    pub fn latency(&self) -> i32 {
        self.inst[0].latency() + self.rb.as_ref().map(|r| r.lat as i32).unwrap_or(0)
    }
    pub fn audio_io(&self) -> (usize, usize) {
        self.inst[0].audio_io()
    }
    pub fn activate(&mut self) {
        for i in self.inst.iter_mut() {
            i.activate();
        }
        if let Some(r) = self.rb.as_mut() {
            r.reset();
        }
    }
    pub fn deactivate(&mut self) {
        for i in self.inst.iter_mut() {
            i.deactivate();
        }
    }
    pub fn save_state(&mut self) -> Result<Vec<u8>, String> {
        self.inst[0].save_state()
    }
    pub fn restore_state(&mut self, s: &[u8]) -> Result<(), String> {
        for i in self.inst.iter_mut() {
            i.restore_state(s)?;
        }
        Ok(())
    }
    pub fn atom_ports(&self) -> Vec<(u32, bool, usize, String)> {
        self.inst[0].atom_ports()
    }
    /// An interface message reaches EVERY instance (dual mono: both halves get the same patch:Set). The instances
    /// are staged and run together, so their room is the same: the first one's answer decides.
    pub fn stage_atom(&mut self, slot: usize, atom: &[u8]) -> Result<bool, ()> {
        let r = self.inst[0].stage_atom(slot, atom);
        if r == Ok(true) {
            for i in self.inst.iter_mut().skip(1) {
                let _ = i.stage_atom(slot, atom);
            }
        }
        r
    }
    pub fn idle(&mut self) {
        for i in self.inst.iter_mut() {
            i.idle();
        }
    }
    /// Messages to the interface come from the first instance only (the second of a dual mono says the same).
    pub fn drain_atoms(&mut self, f: &mut dyn FnMut(usize, &[u8])) {
        self.inst[0].drain_atoms(f);
        for i in self.inst.iter_mut().skip(1) {
            i.drain_atoms(&mut |_, _| {});
        }
    }

    /// inp[c] / out[c] : channel c of the insert (n floats each, c < nch). No allocation. Through the block adapter
    /// when there is one.
    pub fn process(&mut self, inp: &[*const f32; 2], out: &[*mut f32; 2], n: usize) {
        let mut rb = match self.rb.take() {
            None => return self.process_direct(inp, out, n),
            Some(r) => r,
        };
        let p = rb.p;
        let n = n.min(rb.inq[0].len() - rb.n_in);
        for c in 0..2 {
            let src = unsafe { std::slice::from_raw_parts(inp[c.min(self.nch - 1)], n) };
            rb.inq[c][rb.n_in..rb.n_in + n].copy_from_slice(src);
        }
        rb.n_in += n;
        while rb.n_in >= p {
            let ip = [rb.inq[0].as_ptr(), rb.inq[1].as_ptr()];
            let op = [rb.tmp[0].as_mut_ptr(), rb.tmp[1].as_mut_ptr()];
            self.process_direct(&ip, &op, p);
            for c in 0..2 {
                let o = rb.n_out;
                rb.outq[c][o..o + p].copy_from_slice(&rb.tmp[c][..p]);
                rb.inq[c].copy_within(p..rb.n_in, 0);
            }
            rb.n_out += p;
            rb.n_in -= p;
        }
        let k = rb.n_out.min(n);
        if k < n {
            rb.underruns += 1; // never by construction (lat = p - gcd): counted, not hidden
        }
        for c in 0..self.nch {
            let dst = unsafe { std::slice::from_raw_parts_mut(out[c], n) };
            dst[..k].copy_from_slice(&rb.outq[c][..k]);
            dst[k..].fill(0.0);
        }
        for c in 0..2 {
            rb.outq[c].copy_within(k..rb.n_out, 0);
        }
        rb.n_out -= k;
        self.rb = Some(rb);
    }

    /// The plugin itself, on n samples (no adapter).
    pub fn process_direct(&mut self, inp: &[*const f32; 2], out: &[*mut f32; 2], n: usize) {
        let (ai, ao) = self.inst[0].audio_io();
        let nch = self.nch;
        if self.inst.len() == 2 {
            for c in 0..2 {
                self.inst[c].run(&[inp[c]], &[out[c]], n);
            }
            return;
        }
        let mut ins = [self.zero.as_ptr(); MAX_AUDIO];
        let mut outs = [std::ptr::null_mut::<f32>(); MAX_AUDIO];
        for k in 0..ai {
            ins[k] = match k {
                0 if ai == 1 && nch == 2 => {
                    // mono-input plugin on a stereo insert: (L + R) / 2
                    let (l, r) = unsafe { (std::slice::from_raw_parts(inp[0], n), std::slice::from_raw_parts(inp[1], n)) };
                    for i in 0..n {
                        self.mix[i] = 0.5 * (l[i] + r[i]);
                    }
                    self.mix.as_ptr()
                }
                0 => inp[0],
                1 => if nch == 2 { inp[1] } else { inp[0] },
                _ => self.zero.as_ptr(),
            };
        }
        for k in 0..ao {
            outs[k] = match k {
                0 => out[0],
                1 if nch == 2 => out[1],
                _ => self.scratch[k].as_mut_ptr(),
            };
        }
        self.inst[0].run(&ins[..ai], &outs[..ao], n);
        if nch == 2 && ao == 1 {
            unsafe { std::ptr::copy_nonoverlapping(out[0], out[1], n) };
        }
    }
}

// ---------------------------------------------------------------------------------------------- formats

/// One installed plugin, as the catalogue shows it (`list`, `list-file`). `usable` = the host can run it as a
/// console insert; otherwise `reason` says why (a code, translated by the interface).
pub struct Listed {
    pub uri: String,
    pub name: String,
    pub class: String,
    /// What the plugin declares about its kind: every LV2 rdf:type (full URIs), CLAP features as `clap:<feature>`,
    /// VST3 sub-categories as `vst3:<word>`. The console turns it into a family (src/plugin_catalog.py).
    pub classes: Vec<String>,
    /// The binary as a file URI: the console checks its shared-library dependencies (missing_library).
    pub library: String,
    pub audio_in: usize,
    pub audio_out: usize,
    pub controls: usize,
    pub usable: bool,
    pub reason: &'static str,
    pub missing: Vec<String>,
    pub format: &'static str,
    pub vendor: String,
}

impl Listed {
    /// The reason a plugin cannot be an insert, from what it declares ("" = usable).
    pub fn judge(&mut self) {
        self.reason = if self.audio_in == 0 || self.audio_out == 0 {
            "no_audio_io"
        } else if self.audio_in > MAX_AUDIO || self.audio_out > MAX_AUDIO {
            "too_many_audio_ports"
        } else if !self.missing.is_empty() {
            "missing_feature"
        } else if self.controls > crate::shm::MAXP {
            "too_many_controls"
        } else {
            ""
        };
        self.usable = self.reason.is_empty();
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Format {
    Builtin,
    Lv2,
    Clap,
    Vst3,
}

pub fn format_of(uri: &str) -> Format {
    if uri.starts_with(crate::builtin::PREFIX) {
        Format::Builtin
    } else if uri.starts_with("clap:") {
        Format::Clap
    } else if uri.starts_with("vst3:") {
        Format::Vst3
    } else {
        Format::Lv2
    }
}

/// The backend for `uri` (see the head of this file). Called AFTER the sandbox, like everything that reads or
/// runs third-party files.
pub fn make(uri: &str, rate: f64, block: usize) -> Result<Box<dyn Plugin>, (u32, String)> {
    match format_of(uri) {
        Format::Builtin => match crate::builtin::make(uri) {
            Some(b) => Ok(Box::new(b)),
            None => Err((crate::shm::ST_ERR_NOT_FOUND, format!("unknown built-in plugin {}", uri))),
        },
        Format::Clap => Ok(Box::new(crate::clap::make(uri, rate, block)?)),
        Format::Vst3 => Ok(Box::new(crate::vst3::make(uri, rate, block)?)),
        Format::Lv2 => Ok(Box::new(crate::lv2::make(uri, rate, block)?)),
    }
}

/// `describe <uri>` for any format: one JSON object.
pub fn describe(uri: &str) -> Result<String, (u32, String)> {
    match format_of(uri) {
        Format::Clap => crate::clap::describe(uri),
        Format::Vst3 => crate::vst3::describe(uri),
        _ => crate::lv2::describe(uri),
    }
}

/// `list-file <path>`: the plugins ONE CLAP file or VST3 bundle holds.
pub fn list_file(path: &str) -> Result<Vec<Listed>, (u32, String)> {
    let p = path.trim_end_matches('/');
    if p.ends_with(".clap") {
        crate::clap::list_file(p)
    } else if p.ends_with(".vst3") {
        crate::vst3::list_file(p)
    } else {
        Err((crate::shm::ST_ERR_NOT_FOUND, format!("not a .clap file nor a .vst3 bundle: {}", path)))
    }
}

/// Plugin directories given to the host (read-only for the sandbox): LV2_PATH, CLAP_PATH, VST3_PATH.
pub const PATH_VARS: &[&str] = &["LV2_PATH", "CLAP_PATH", "VST3_PATH"];

pub fn roots(var: &str) -> Vec<String> {
    std::env::var(var).unwrap_or_default().split(':').filter(|d| d.starts_with('/')).map(|d| d.to_string()).collect()
}

pub fn all_roots() -> Vec<String> {
    let mut v = Vec::new();
    for var in PATH_VARS {
        for r in roots(var) {
            if !v.contains(&r) {
                v.push(r);
            }
        }
    }
    v
}

/// `clap:<file>#<id>` -> (file, id). The file may hold sub-folders, never `..`.
pub fn split_uri<'a>(uri: &'a str, scheme: &str) -> Option<(&'a str, &'a str)> {
    let rest = uri.strip_prefix(scheme)?.strip_prefix(':')?;
    let (file, id) = rest.split_once('#')?;
    if file.is_empty() || id.is_empty() || file.starts_with('/') || file.split('/').any(|p| p == ".." || p.is_empty()) {
        return None;
    }
    Some((file, id))
}

/// Absolute path of `file` under the first directory of `var` that has it.
pub fn locate(var: &str, file: &str) -> Option<String> {
    roots(var).into_iter().map(|r| format!("{}/{}", r, file)).find(|p| std::path::Path::new(p).exists())
}

/// Entries named `*.<ext>` under the directories of `var` (files for CLAP, bundle folders for VST3), searched
/// recursively a few levels down (a vendor folder), hidden entries skipped: (root, path relative to it).
/// Used only when the file named by a URI is gone (renamed, moved): the id is then looked for everywhere.
pub fn scan(var: &str, ext: &str) -> Vec<(String, String)> {
    fn walk(root: &str, rel: &str, ext: &str, depth: u32, out: &mut Vec<(String, String)>) {
        let dir = if rel.is_empty() { root.to_string() } else { format!("{}/{}", root, rel) };
        let mut names: Vec<String> = match std::fs::read_dir(&dir) {
            Ok(it) => it.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect(),
            Err(_) => return,
        };
        names.sort();
        for n in names {
            if n.starts_with('.') {
                continue;
            }
            let r = if rel.is_empty() { n.clone() } else { format!("{}/{}", rel, n) };
            if n.len() > ext.len() + 1 && n.ends_with(ext) && n.as_bytes()[n.len() - ext.len() - 1] == b'.' {
                out.push((root.to_string(), r));
            } else if depth > 0 && std::path::Path::new(&format!("{}/{}", root, r)).is_dir() {
                walk(root, &r, ext, depth - 1, out);
            }
        }
    }
    let mut out = Vec::new();
    for root in roots(var) {
        walk(&root, "", ext, 3, &mut out);
    }
    out
}

/// The path relative to the root of `var` it lies under (what a URI carries).
pub fn rel_to_root(var: &str, path: &str) -> String {
    for r in roots(var) {
        let r = r.trim_end_matches('/').to_string();
        if let Some(rest) = path.strip_prefix(&format!("{}/", r)) {
            return rest.to_string();
        }
    }
    path.rsplit('/').next().unwrap_or(path).to_string()
}

/// A file path as the file URI the console resolves (percent-encoded where needed).
pub fn file_uri(path: &str) -> String {
    let mut s = String::from("file://");
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' | b'+' => s.push(b as char),
            _ => s.push_str(&format!("%{:02X}", b)),
        }
    }
    s
}

/// One control parameter as `describe` prints it for CLAP / VST3 (the LV2 backend prints its own, from Turtle).
pub struct DescParam {
    pub index: u32,
    pub symbol: String,
    pub name: String,
    pub min: f32,
    pub max: f32,
    pub def: f32,
    pub output: bool,
    pub props: Vec<&'static str>,
    pub group: String,
    pub unit_symbol: String,
    pub scale: Vec<(f32, String)>,
}

/// The JSON of `describe` — same shape as the LV2 one (src/plugin_host.py:sanitize_meta reads both).
pub fn describe_json(uri: &str, params: &[DescParam]) -> String {
    let jesc = crate::jesc;
    let num = |v: f32| if v.is_finite() { format!("{}", v) } else { "null".to_string() };
    let mut groups: Vec<String> = Vec::new();
    let mut gbody: Vec<String> = Vec::new();
    let mut ports = Vec::new();
    for p in params {
        if !p.group.is_empty() && !groups.contains(&p.group) {
            groups.push(p.group.clone());
            let label = p.group.rsplit('/').next().unwrap_or(&p.group).to_string();
            gbody.push(format!("\"{}\":{{\"label\":\"{}\",\"symbol\":\"\",\"side_chain_of\":\"\"}}", jesc(&p.group), jesc(&label)));
        }
        let props: Vec<String> = p.props.iter().map(|x| format!("\"{}\"", x)).collect();
        let scale: Vec<String> = p.scale.iter().filter(|(v, _)| v.is_finite())
            .map(|(v, l)| format!("[{},\"{}\"]", v, jesc(l))).collect();
        ports.push(format!("{{\"index\":{},\"symbol\":\"{}\",\"name\":\"{}\",\"min\":{},\"max\":{},\"default\":{},\"output\":{},\
                            \"props\":[{}],\"designation\":\"\",\"group\":\"{}\",\"unit\":\"\",\"unit_symbol\":\"{}\",\
                            \"unit_label\":\"\",\"scale\":[{}]}}",
                           p.index, jesc(&p.symbol), jesc(&p.name), num(p.min), num(p.max), num(p.def), p.output,
                           props.join(","), jesc(&p.group), jesc(&p.unit_symbol), scale.join(",")));
    }
    format!("{{\"uri\":\"{}\",\"main_input\":[],\"groups\":{{{}}},\"ports\":[{}]}}", jesc(uri), gbody.join(","), ports.join(","))
}

/// Unit read from a value's text when the format has no unit field (CLAP): "-12.0 dB" -> "dB". Empty when the
/// text is not « number, space, short word ».
pub fn unit_from_text(t: &str) -> String {
    let t = t.trim();
    if let Some((num, unit)) = t.rsplit_once(' ') {
        if num.trim().parse::<f64>().is_ok() && !unit.is_empty() && unit.chars().count() <= 6
            && unit.chars().all(|c| c.is_alphabetic() || c == '%' || c == '/') {
            return unit.to_string();
        }
    }
    if let Some(stripped) = t.strip_suffix('%') {
        if stripped.trim().parse::<f64>().is_ok() {
            return "%".into();
        }
    }
    String::new()
}

/// Named values of a stepped parameter, from the plugin's own text for each step (at most 64 steps). Empty when
/// every text is just the number (a plain integer, not an enumeration).
pub fn steps_scale(min: f64, max: f64, text: &mut dyn FnMut(f64) -> Option<String>) -> Vec<(f32, String)> {
    let (lo, hi) = (min.min(max), min.max(max));
    if !(hi - lo).is_finite() || hi - lo > 63.0 || hi - lo < 1.0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut named = false;
    let mut v = lo.round();
    while v <= hi + 1e-9 {
        let t = text(v).unwrap_or_default();
        let t = t.trim().to_string();
        let plain = t.parse::<f64>().map(|x| (x - v).abs() < 1e-6).unwrap_or(false);
        if !t.is_empty() && !plain {
            named = true;
        }
        out.push((v as f32, if t.is_empty() { format!("{}", v) } else { t }));
        v += 1.0;
    }
    if named { out } else { Vec::new() }
}

/// A dlopen()ed binary, kept for the life of the process (a format module may be shared by two instances of a
/// dual-mono insert; unloading third-party code under its own threads is never worth the risk).
pub fn dl_open(path: &str) -> Result<*mut std::os::raw::c_void, String> {
    let h = unsafe { crate::sys::dlopen(crate::sys::cstr(path).as_ptr(), crate::sys::RTLD_NOW | crate::sys::RTLD_LOCAL) };
    if h.is_null() {
        let e = unsafe { crate::sys::dlerror() };
        let msg = if e.is_null() { "unknown".into() }
                  else { unsafe { std::ffi::CStr::from_ptr(e) }.to_string_lossy().into_owned() };
        return Err(msg);
    }
    Ok(h)
}

pub fn dl_sym(h: *mut std::os::raw::c_void, name: &str) -> *mut std::os::raw::c_void {
    unsafe { crate::sys::dlsym(h, crate::sys::cstr(name).as_ptr()) }
}

/// Fixed-size C string field -> String (stops at the first NUL, never reads past the field).
pub fn cfield(b: &[u8]) -> String {
    let n = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..n]).into_owned()
}

pub fn cptr(p: *const std::os::raw::c_char) -> String {
    if p.is_null() { String::new() } else { unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().into_owned() }
}

/// Binary state container shared by CLAP and VST3: a magic line, then named sections `--<name> <len>\n<bytes>`.
pub fn state_pack(magic: &str, sections: &[(&str, &[u8])]) -> Vec<u8> {
    let mut v = Vec::with_capacity(64 + sections.iter().map(|s| s.1.len() + 32).sum::<usize>());
    v.extend_from_slice(magic.as_bytes());
    v.push(b'\n');
    for (name, data) in sections {
        v.extend_from_slice(format!("--{} {}\n", name, data.len()).as_bytes());
        v.extend_from_slice(data);
    }
    v
}

pub fn state_unpack<'a>(magic: &str, s: &'a [u8]) -> Result<Vec<(String, &'a [u8])>, String> {
    let m = magic.as_bytes();
    if s.len() < m.len() + 1 || &s[..m.len()] != m || s[m.len()] != b'\n' {
        return Err("unknown state format".into());
    }
    let mut i = m.len() + 1;
    let mut out = Vec::new();
    while i < s.len() {
        let nl = s[i..].iter().position(|&c| c == b'\n').ok_or("bad state section header")? + i;
        let head = std::str::from_utf8(&s[i..nl]).map_err(|_| "bad state section header".to_string())?;
        let (name, len) = head.strip_prefix("--").and_then(|h| h.split_once(' ')).ok_or("bad state section header")?;
        let len: usize = len.parse().map_err(|_| "bad state section length".to_string())?;
        if nl + 1 + len > s.len() {
            return Err("state section past the end".into());
        }
        out.push((name.to_string(), &s[nl + 1..nl + 1 + len]));
        i = nl + 1 + len;
    }
    Ok(out)
}
