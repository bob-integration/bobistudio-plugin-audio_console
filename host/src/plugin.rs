// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// What the host needs from a plugin, whatever its format (LV2 today; CLAP / VST3 later implement
// the same trait). Parameters are addressed by a dense index k into `params()`; their STABLE id
// is the symbol (LV2 port symbol), never the position.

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
    pub fn get_param(&self, k: usize) -> f32 {
        self.inst[0].get_param(k)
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
