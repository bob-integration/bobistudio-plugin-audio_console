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
        Ok(Mapped { inst, nch, zero: vec![0.0; maxb], scratch: vec![vec![0.0; maxb]; MAX_AUDIO], mix: vec![0.0; maxb] })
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
    pub fn latency(&self) -> i32 {
        self.inst[0].latency()
    }
    pub fn audio_io(&self) -> (usize, usize) {
        self.inst[0].audio_io()
    }
    pub fn activate(&mut self) {
        for i in self.inst.iter_mut() {
            i.activate();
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

    /// inp[c] / out[c] : channel c of the insert (n floats each, c < nch). No allocation.
    pub fn process(&mut self, inp: &[*const f32; 2], out: &[*mut f32; 2], n: usize) {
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
