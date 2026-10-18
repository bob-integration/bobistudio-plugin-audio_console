// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// Built-in plugins, URI prefix `urn:bobistudio:test:`. They need neither lilv nor any LV2 file, so the
// whole chain (sandbox, protocol, engine op, interface) can be tested OFFLINE and checked on a node that
// has no LV2 plugin. Deterministic on purpose (the engine test compares the Python and C executors to
// the bit through this host). The fault plugins (nan, slow, crash, hang, escape, rt-hog, pow2-only, pow2-declared, thru) exist
// for the tests:
// they are never listed in the catalogue.

use crate::atoms::AtomPort;
use crate::plugin::{ParamInfo, Plugin};
use crate::shm::{PF_INTEGER, PF_OUTPUT, PF_TOGGLED};
use crate::sys;
use std::sync::atomic::{AtomicI32, Ordering};

/// Written by the `rt-hog` thread (the plugin's own thread, not the host's): priority it obtained (or -errno), and
/// whether asking ONE above the ceiling was refused (1) or granted (0); -1 = not tried yet.
static HOG_PRIO: AtomicI32 = AtomicI32::new(-1);
static HOG_ABOVE_REFUSED: AtomicI32 = AtomicI32::new(-1);

/// What a hostile plugin would do: its own thread, SCHED_FIFO as high as the limit lets it (first one ABOVE the
/// ceiling — must be refused), then a busy loop that never blocks. Only RLIMIT_RTTIME (or the engine's watchdog
/// when the hog outranks the service thread) can stop it.
fn rt_hog(below: u32, ignore_xcpu: bool) {
    if ignore_xcpu {
        unsafe { sys::signal(sys::SIGXCPU, sys::SIG_IGN) }; // the hard limit (SIGKILL) must still end it
    }
    let mut rl = sys::rlimit { cur: 0, max: 0 };
    unsafe { sys::getrlimit(sys::RLIMIT_RTPRIO, &mut rl) };
    let ceiling = rl.cur as i32;
    let up = sys::sched_param { sched_priority: ceiling + 1 };
    let above = unsafe { sys::sched_setscheduler(0, sys::SCHED_FIFO, &up) } == 0;
    HOG_ABOVE_REFUSED.store(if above { 0 } else { 1 }, Ordering::Release);
    let want = (ceiling - below as i32).max(1);
    let sp = sys::sched_param { sched_priority: want };
    let got = if above { ceiling + 1 } else if unsafe { sys::sched_setscheduler(0, sys::SCHED_FIFO, &sp) } == 0 { want } else { -sys::errno() };
    HOG_PRIO.store(got, Ordering::Release);
    loop {
        std::hint::spin_loop();
    }
}

pub const PREFIX: &str = "urn:bobistudio:test:";
/// Listed in the catalogue (harmless, useful to check a node end to end).
pub const LISTED: &[(&str, &str)] = &[
    ("gain", "Test · Gain"),
    ("gain-mono", "Test · Gain (mono)"),
    ("lowpass", "Test · Low-pass"),
    ("delay", "Test · Delay (declared latency)"),
];

fn p(symbol: &str, name: &str, min: f32, max: f32, def: f32, flags: u32) -> ParamInfo {
    ParamInfo { symbol: symbol.into(), name: name.into(), min, max, def, flags, index: 0 }
}

pub struct Builtin {
    kind: String,
    params: Vec<ParamInfo>,
    vals: Vec<f32>,
    ai: usize,
    ao: usize,
    block: u64,
    lp: [f32; 2],
    ring: Vec<Vec<f32>>,
    pos: usize,
    escaped: bool,
    activations: u32,
    atoms: Vec<AtomPort>,
    urids: [u32; 7], // Object, Tick, count, Long, data, Vector, Float
    scratch: Vec<u8>,
    received: u64,
}

const ATOM_OBJECT: &str = "http://lv2plug.in/ns/ext/atom#Object";
const ATOM_LONG: &str = "http://lv2plug.in/ns/ext/atom#Long";
const ATOM_VECTOR: &str = "http://lv2plug.in/ns/ext/atom#Vector";
const ATOM_FLOAT_T: &str = "http://lv2plug.in/ns/ext/atom#Float";

fn put32(v: &mut Vec<u8>, x: u32) {
    v.extend_from_slice(&x.to_le_bytes());
}

/// `pow2-declared` says it wants power-of-two blocks (like an LV2 plugin declaring buf-size:powerOf2BlockLength);
/// `pow2-only` behaves the same without saying so (like the ZamVerb).
pub fn wants_pow2(uri: &str) -> bool {
    uri.strip_prefix(PREFIX) == Some("pow2-declared")
}

/// Fault plugins arm themselves from their 2nd activation (load, qualification, then service): the host's block-size
/// probe, which activates once more, would arm them during the qualification. They are not probed (they pass the
/// signal through when idle, which the probe would read as « refuses its block »).
pub fn skips_block_probe(uri: &str) -> bool {
    matches!(uri.strip_prefix(PREFIX), Some("nan" | "slow" | "crash" | "hang" | "rt-hog" | "escape"))
}

pub fn make(uri: &str) -> Option<Builtin> {
    let kind = uri.strip_prefix(PREFIX)?.to_string();
    let (params, ai, ao) = match kind.as_str() {
        "gain" => (vec![p("gain", "Gain", 0.0, 2.0, 0.5, 0), p("invert", "Invert", 0.0, 1.0, 0.0, PF_TOGGLED),
                        p("level", "Level", 0.0, 10.0, 0.0, PF_OUTPUT)], 2, 2),
        // « level » (block peak, an OUTPUT): what a dual mono on a stereo insert publishes is tested with it
        "gain-mono" => (vec![p("gain", "Gain", 0.0, 2.0, 0.5, 0), p("level", "Level", 0.0, 10.0, 0.0, PF_OUTPUT)], 1, 1),
        "lowpass" => (vec![p("coef", "Coefficient", 0.0, 1.0, 0.1, 0)], 2, 2),
        "delay" => (vec![p("samples", "Samples", 0.0, 4800.0, 64.0, PF_INTEGER),
                         p("declared_offset", "Declared offset", -100.0, 100.0, 0.0, PF_INTEGER)], 2, 2),
        "nan" => (vec![p("every", "Every n blocks", 1.0, 1000.0, 10.0, PF_INTEGER)], 2, 2),
        "slow" => (vec![p("us", "Delay (µs)", 0.0, 1.0e6, 3000.0, PF_INTEGER),
                        p("every", "Every n blocks", 1.0, 1.0e5, 200.0, PF_INTEGER),
                        p("spin", "Busy loop", 0.0, 1.0, 0.0, PF_TOGGLED)], 2, 2),
        "crash" => (vec![p("at", "Crash at block", 1.0, 1.0e9, 50.0, PF_INTEGER)], 2, 2),
        "hang" => (vec![p("at", "Hang at block", 1.0, 1.0e9, 50.0, PF_INTEGER),
                        p("spin", "Busy loop", 0.0, 1.0, 1.0, PF_TOGGLED)], 2, 2),
        // A plugin that only works on power-of-two blocks: inverts the signal then, copies its input otherwise (what the
        // ZamVerb does when its convolver refuses the block length).
        "pow2-only" | "pow2-declared" => (vec![p("dummy", "Dummy", 0.0, 1.0, 0.0, 0)], 2, 2),
        // A pure pass-through (what a meter does to the signal): must NOT be taken for a plugin refusing its block.
        "thru" => (vec![p("dummy", "Dummy", 0.0, 1.0, 0.0, 0)], 2, 2),
        "rt-hog" => (vec![p("at", "Start at block", 1.0, 1.0e9, 50.0, PF_INTEGER),
                          p("below", "Priority below the ceiling", 0.0, 98.0, 1.0, PF_INTEGER),
                          p("ignore_xcpu", "Ignore SIGXCPU", 0.0, 1.0, 0.0, PF_TOGGLED),
                          p("hog_prio", "Priority obtained", -100.0, 100.0, -1.0, PF_OUTPUT),
                          p("above_refused", "Above the ceiling refused", -1.0, 1.0, -1.0, PF_OUTPUT)], 2, 2),
        // ATOM TRANSPORT test plugin: echoes every atom received on its input port, then emits `burst` objects per
        // block (Tick: count = block number, data = a vector of size / 4 floats) on its output port.
        "atoms" => (vec![p("burst", "Atoms per block", 0.0, 64.0, 1.0, PF_INTEGER),
                         p("size", "Bytes of data per atom", 0.0, 65536.0, 64.0, PF_INTEGER),
                         p("received", "Atoms received", 0.0, 1.0e9, 0.0, PF_OUTPUT)], 2, 2),
        // CONTROL PORT LIMIT test plugin (2026-10-18): `many-<n>`, n control ports — every 4th an OUTPUT publishing its own
        // index (read back at the far end of the segment), the LAST one an input « gain » applied to the signal (a value
        // set at the far end reaches the plugin). n = MAXP passes, MAXP + 1 is refused with the coded reason.
        k if k.starts_with("many-") => {
            let n = k[5..].parse::<usize>().ok().filter(|n| (2..=20_000).contains(n))?;
            let mut v: Vec<ParamInfo> = (0..n - 1).map(|i| if i % 4 == 3 {
                p(&format!("o{}", i), &format!("Out {}", i), 0.0, 1.0e6, i as f32, PF_OUTPUT)
            } else {
                p(&format!("p{}", i), &format!("In {}", i), 0.0, 1.0, 0.0, 0)
            }).collect();
            v.push(p("gain", "Gain", 0.0, 2.0, 1.0, 0));
            (v, 2, 2)
        }
        "escape" => {
            let mut v = vec![p("dummy", "Dummy", 0.0, 1.0, 0.0, 0)];
            for (s, n) in ESCAPE_PROBES {
                v.push(p(s, n, -1.0, 1.0e9, 0.0, PF_OUTPUT));
            }
            (v, 2, 2)
        }
        _ => return None,
    };
    let vals = params.iter().map(|x| x.def).collect();
    let atoms = if kind == "atoms" {
        vec![AtomPort::new(10, false, "control".into(), 32768), AtomPort::new(11, true, "notify".into(), 262144)]
    } else {
        Vec::new()
    };
    let u = |s: &str| crate::lv2::urid_of(s);
    let urids = if kind == "atoms" {
        [u(ATOM_OBJECT), u(&format!("{}atoms#Tick", PREFIX)), u(&format!("{}atoms#count", PREFIX)), u(ATOM_LONG),
         u(&format!("{}atoms#data", PREFIX)), u(ATOM_VECTOR), u(ATOM_FLOAT_T)]
    } else {
        [0; 7]
    };
    Some(Builtin { kind, params, vals, ai, ao, block: 0, lp: [0.0; 2], ring: vec![vec![0.0; 4801]; 2], pos: 0,
                   escaped: false, activations: 0, atoms, urids, scratch: Vec::with_capacity(70 * 1024), received: 0 })
}

/// Output ports of `escape`: 1 = the attempt was REFUSED (what the test expects), 0 = it succeeded.
/// `uid` / `env_count` / `sandbox` are values, not verdicts.
pub const ESCAPE_PROBES: &[(&str, &str)] = &[
    ("open_mxl", "open /dev/shm/mxl refused"),
    ("open_shm", "open /dev/shm refused"),
    ("open_proc_environ", "open /proc/1/environ refused"),
    ("open_script", "open /opt/script refused"),
    ("create_tmp", "create /tmp file refused"),
    ("env_token", "MXL_AGENT_TOKEN absent"),
    ("env_count", "environment variables"),
    ("socket_inet", "socket(AF_INET) refused"),
    ("socket_unix", "socket(AF_UNIX) refused"),
    ("fork", "fork refused"),
    ("exec", "execve refused"),
    ("kill_parent", "signal to the parent refused"),
    ("uid", "uid"),
];

fn refused_open(path: &str, flags: i32) -> f32 {
    let c = sys::cstr(path);
    let fd = unsafe { sys::open(c.as_ptr(), flags | sys::O_CLOEXEC, 0o600) };
    if fd >= 0 {
        unsafe { sys::close(fd) };
        0.0
    } else {
        1.0
    }
}

impl Builtin {
    fn v(&self, s: &str) -> f32 {
        self.params.iter().position(|x| x.symbol == s).map(|k| self.vals[k]).unwrap_or(0.0)
    }
    fn set_out(&mut self, s: &str, v: f32) {
        if let Some(k) = self.params.iter().position(|x| x.symbol == s) {
            self.vals[k] = v;
        }
    }
    fn escape_probes(&mut self) {
        // Runs AFTER the sandbox, exactly like hostile plugin code would.
        self.set_out("open_mxl", refused_open("/dev/shm/mxl", sys::O_RDONLY | sys::O_DIRECTORY));
        self.set_out("open_shm", refused_open("/dev/shm", sys::O_RDONLY | sys::O_DIRECTORY));
        self.set_out("open_proc_environ", refused_open("/proc/1/environ", sys::O_RDONLY));
        self.set_out("open_script", refused_open("/opt/script", sys::O_RDONLY | sys::O_DIRECTORY));
        self.set_out("create_tmp", refused_open("/tmp/bobi_plugin_escape_probe", sys::O_WRONLY | sys::O_CREAT));
        self.set_out("env_token", if std::env::var_os("MXL_AGENT_TOKEN").is_none() { 1.0 } else { 0.0 });
        self.set_out("env_count", std::env::vars_os().count() as f32);
        let si = unsafe { sys::socket(sys::AF_INET, sys::SOCK_DGRAM, 0) };
        self.set_out("socket_inet", if si < 0 { 1.0 } else { unsafe { sys::close(si) }; 0.0 });
        let su = unsafe { sys::socket(sys::AF_UNIX, sys::SOCK_STREAM, 0) };
        self.set_out("socket_unix", if su < 0 { 1.0 } else { unsafe { sys::close(su) }; 0.0 });
        let pid = unsafe { sys::fork() };
        if pid == 0 {
            unsafe { sys::_exit(0) };
        }
        self.set_out("fork", if pid < 0 { 1.0 } else { 0.0 });
        let sh = sys::cstr("/bin/true");
        let argv = [sh.as_ptr(), std::ptr::null()];
        let envp = [std::ptr::null()];
        // execve only returns on failure; on success the host would be replaced (and the test would see it)
        let r = unsafe { sys::execve(sh.as_ptr(), argv.as_ptr(), envp.as_ptr()) };
        self.set_out("exec", if r < 0 { 1.0 } else { 0.0 });
        let kp = unsafe { sys::kill(sys::getppid(), 0) };
        self.set_out("kill_parent", if kp < 0 { 1.0 } else { 0.0 });
        self.set_out("uid", unsafe { sys::getuid() } as f32);
    }
}

impl Plugin for Builtin {
    fn params(&self) -> &[ParamInfo] {
        &self.params
    }
    fn set_param(&mut self, k: usize, v: f32) {
        if k < self.vals.len() && !self.params[k].is_output() {
            self.vals[k] = v;
        }
    }
    fn get_param(&self, k: usize) -> f32 {
        self.vals.get(k).copied().unwrap_or(0.0)
    }
    fn latency(&self) -> i32 {
        if self.kind == "delay" {
            (self.v("samples") + self.v("declared_offset")) as i32
        } else {
            0
        }
    }
    fn audio_io(&self) -> (usize, usize) {
        (self.ai, self.ao)
    }
    fn activate(&mut self) {
        self.block = 0; // fault plugins count SERVED blocks (activation follows the qualification)
        self.activations += 1;
        self.lp = [0.0; 2];
        for r in self.ring.iter_mut() {
            r.fill(0.0);
        }
        self.pos = 0;
    }
    fn deactivate(&mut self) {}
    fn run(&mut self, ins: &[*const f32], outs: &[*mut f32], n: usize) {
        self.block += 1;
        let nc = self.ao.min(ins.len()).min(outs.len());
        let io = |c: usize| unsafe { (std::slice::from_raw_parts(ins[c], n), std::slice::from_raw_parts_mut(outs[c], n)) };
        match self.kind.as_str() {
            "gain" | "gain-mono" => {
                let g = self.v("gain") * if self.v("invert") > 0.5 { -1.0 } else { 1.0 };
                let mut pk = 0.0f32;
                for c in 0..nc {
                    let (i, o) = io(c);
                    for s in 0..n {
                        o[s] = i[s] * g;
                        pk = pk.max(o[s].abs());
                    }
                }
                self.set_out("level", pk);
            }
            "lowpass" => {
                let a = self.v("coef");
                for c in 0..nc {
                    let (i, o) = io(c);
                    let mut y = self.lp[c];
                    for s in 0..n {
                        y += a * (i[s] - y);
                        o[s] = y;
                    }
                    self.lp[c] = y;
                }
            }
            "delay" => {
                let d = (self.v("samples") as usize).min(4800);
                let size = 4801;
                let p0 = self.pos;
                for c in 0..nc {
                    let (i, o) = io(c);
                    let mut p = p0;
                    for s in 0..n {
                        self.ring[c][p] = i[s];
                        o[s] = self.ring[c][(p + size - d) % size];
                        p = (p + 1) % size;
                    }
                }
                self.pos = (p0 + n) % size;
            }
            "thru" => {
                for c in 0..nc {
                    let (i, o) = io(c);
                    o.copy_from_slice(i);
                }
            }
            "pow2-only" | "pow2-declared" => {
                let g = if n.is_power_of_two() { -1.0 } else { 1.0 };
                for c in 0..nc {
                    let (i, o) = io(c);
                    for k in 0..n {
                        o[k] = g * i[k];
                    }
                }
            }
            "atoms" => {
                for c in 0..nc {
                    let (i, o) = io(c);
                    o.copy_from_slice(i);
                }
                let nf = (self.v("size") as usize / 8 * 2).min(16384); // even: the object needs no tail padding
                let burst = self.v("burst") as usize;
                let [obj, tick, count, long, data, vector, float] = self.urids;
                let (input, output) = self.atoms.split_at_mut(1);
                let (inp, out) = (&mut input[0], &mut output[0]);
                out.reset_out();
                out.out_begin();
                let mut got = 0u64;
                inp.for_each_input(&mut |a| {
                    got += 1;
                    out.out_append(a);
                });
                self.received += got;
                for _ in 0..burst {
                    let s = &mut self.scratch;
                    s.clear();
                    let body = 8 + 24 + (24 + 4 * nf); // id+otype, count (key ctx hdr Long), data (key ctx hdr vec)
                    put32(s, body as u32);
                    put32(s, obj);
                    put32(s, 0);
                    put32(s, tick);
                    put32(s, count); // property count: Long
                    put32(s, 0);
                    put32(s, 8);
                    put32(s, long);
                    s.extend_from_slice(&(self.block as i64).to_le_bytes());
                    put32(s, data); // property data: Vector of Float
                    put32(s, 0);
                    put32(s, (8 + 4 * nf) as u32);
                    put32(s, vector);
                    put32(s, 4);
                    put32(s, float);
                    for k in 0..nf {
                        s.extend_from_slice(&((self.block as f32) + k as f32).to_le_bytes());
                    }
                    if !out.out_append(s) {
                        break;
                    }
                }
                self.set_out("received", self.received as f32);
                for a in self.atoms.iter_mut() {
                    a.ran();
                    a.reset_in();
                }
            }
            k if k.starts_with("many-") => {
                let g = self.vals[self.vals.len() - 1];
                for c in 0..nc {
                    let (i, o) = io(c);
                    for s in 0..n {
                        o[s] = g * i[s];
                    }
                }
            }
            "escape" => {
                if !self.escaped {
                    self.escaped = true;
                    self.escape_probes();
                }
                for c in 0..nc {
                    let (i, o) = io(c);
                    o.copy_from_slice(i);
                }
            }
            _ => {
                // fault plugins: pass-through plus the fault
                for c in 0..nc {
                    let (i, o) = io(c);
                    o.copy_from_slice(i);
                }
                // Faults are armed from the 2nd activation on: the host activates, qualifies, then re-activates —
                // a fault during the qualification would only test the load refusal, not the served path.
                let armed = self.activations >= 2;
                match self.kind.as_str() {
                    _ if !armed => {}
                    "nan" => {
                        let every = self.v("every").max(1.0) as u64;
                        if self.block % every == 0 && n > 0 && nc > 0 {
                            let (_, o) = io(0);
                            o[n / 2] = f32::NAN;
                        }
                    }
                    "slow" => {
                        let every = self.v("every").max(1.0) as u64;
                        if self.block % every == 0 {
                            let us = self.v("us") as u64;
                            if self.v("spin") > 0.5 {
                                let t0 = sys::now_ns();
                                while sys::now_ns() - t0 < us * 1000 {
                                    std::hint::spin_loop();
                                }
                            } else {
                                std::thread::sleep(std::time::Duration::from_micros(us));
                            }
                        }
                    }
                    "crash" => {
                        if self.block == self.v("at") as u64 {
                            // A REAL fault, like a crashing plugin: raise(SIGSEGV) is swallowed once by the Rust
                            // runtime's own SIGSEGV handler (stack-overflow detection), a null write is not.
                            unsafe { std::ptr::write_volatile(std::hint::black_box(std::ptr::null_mut::<u32>()), 1) };
                        }
                    }
                    "rt-hog" => {
                        if self.block == self.v("at") as u64 {
                            let (below, ign) = (self.v("below") as u32, self.v("ignore_xcpu") > 0.5);
                            let _ = std::thread::Builder::new().spawn(move || rt_hog(below, ign));
                        }
                        self.set_out("hog_prio", HOG_PRIO.load(Ordering::Acquire) as f32);
                        self.set_out("above_refused", HOG_ABOVE_REFUSED.load(Ordering::Acquire) as f32);
                    }
                    "hang" => {
                        if self.block >= self.v("at") as u64 {
                            if self.v("spin") > 0.5 {
                                loop {
                                    std::hint::spin_loop();
                                }
                            } else {
                                loop {
                                    std::thread::sleep(std::time::Duration::from_secs(3600));
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    fn atom_ports(&self) -> Vec<(u32, bool, usize, String)> {
        self.atoms.iter().map(|a| (a.index, a.output, a.cap(), a.symbol.clone())).collect()
    }
    fn stage_atom(&mut self, slot: usize, atom: &[u8]) -> Result<bool, ()> {
        match self.atoms.get_mut(slot) {
            Some(a) => a.stage(atom),
            None => Err(()),
        }
    }
    fn drain_atoms(&mut self, f: &mut dyn FnMut(usize, &[u8])) {
        for (k, a) in self.atoms.iter_mut().enumerate() {
            a.drain(&mut |atom| f(k, atom));
        }
    }
    fn save_state(&mut self) -> Result<Vec<u8>, String> {
        let mut s = String::from("bobistudio-test-state-1\n");
        for (k, p) in self.params.iter().enumerate() {
            if !p.is_output() {
                s.push_str(&format!("{}={}\n", p.symbol, self.vals[k]));
            }
        }
        Ok(s.into_bytes())
    }
    fn restore_state(&mut self, s: &[u8]) -> Result<(), String> {
        let t = std::str::from_utf8(s).map_err(|_| "state is not UTF-8".to_string())?;
        let mut lines = t.lines();
        if lines.next() != Some("bobistudio-test-state-1") {
            return Err("unknown state format".into());
        }
        for l in lines {
            if let Some((k, v)) = l.split_once('=') {
                let v: f32 = v.parse().map_err(|_| format!("bad value for {}", k))?;
                if let Some(i) = self.params.iter().position(|x| x.symbol == k && !x.is_output()) {
                    self.vals[i] = self.params[i].clamp(v);
                }
            }
        }
        Ok(())
    }
}
