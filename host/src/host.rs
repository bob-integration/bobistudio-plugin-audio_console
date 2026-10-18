// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// Service loop of the host: one plugin, one shared segment (protocol in tools/plugin_shm.h).
//   check the segment -> sandbox -> instantiate -> describe the ports -> qualify (run() timings, latency
//   measured by impulse) -> host_ready = gen -> serve blocks and commands until the engine kills us.
// The engine trusts NOTHING written here (see the trust rule of plugin_shm.h): this loop only has to be
// correct, not to defend the engine.
use crate::plugin::{self, Mapped, Plugin};
use crate::shm::*;
use std::sync::atomic::Ordering;
use crate::{atoms, builtin, lv2, sandbox, sys};
use std::os::raw::c_void;

/// Blocks run at load to qualify the plugin (timings) — silence, then an impulse for the latency.
const QUAL_BLOCKS: usize = 400;
/// First blocks of the qualification, run but not timed: the cold first calls (page faults, lazy allocations of the
/// plugin, caches) are not what a served block costs. Measured 2026-10-18: with 400 timed blocks the « p999 » IS the
/// maximum (index 399), i.e. the first cold call — Dragonfly Early Reflections 475 µs « p999 » for 83 µs served.
const QUAL_WARMUP: usize = 16;
/// Longest latency the impulse measurement looks for (samples): 1 s at 48 kHz.
const LAT_SEARCH: usize = 48_000;
/// Idle wait on `req`, so that commands and parameters are served without a block.
const IDLE_WAIT_NS: u64 = 20_000_000;
/// Noise blocks of the pass-through probe (block-size detection): 0.2 s at 240 / 48 kHz.
const PROBE_BLOCKS: usize = 40;
/// How long the host waits for the engine's values once its ports are described.
const DESCRIBED_WAIT_NS: u64 = 2_000_000_000;

fn fail(shm: &Shm, status: u32, msg: &str) -> i32 {
    sys::elog(msg);
    shm.set_error(msg);
    shm.put32(O_STATUS, status);
    status as i32
}

fn make_plugin(uri: &str, rate: f64, block: usize) -> Result<Box<dyn Plugin>, (u32, String)> {
    plugin::make(uri, rate, block)
}

/// Does the plugin say it wants power-of-two blocks (LV2 buf-size:powerOf2BlockLength, required or optional)?
/// CLAP and VST3 have no such declaration (any block up to the maximum given at activation): only the exception
/// list and the pass-through detection can put them through the adapter.
fn declares_pow2(uri: &str) -> bool {
    match plugin::format_of(uri) {
        plugin::Format::Builtin => builtin::wants_pow2(uri),
        plugin::Format::Lv2 => lv2::wants_pow2(uri),
        plugin::Format::Clap | plugin::Format::Vst3 => false,
    }
}

/// Blocks of deterministic noise through the plugin (n samples each, without the adapter): true when EVERY output
/// sample is bit-identical to its input — the plugin did nothing. Used with the plugin's DEFAULT values (a reverb's
/// default mix is not 0: the ZamVerb's is 50 %).
fn passes_through(m: &mut Mapped, nch: usize, n: usize) -> bool {
    let mut inp = vec![vec![0.0f32; n]; 2];
    let mut out = vec![vec![0.0f32; n]; 2];
    let mut x: u32 = 0x1234_5678;
    for _ in 0..PROBE_BLOCKS {
        for c in 0..2 {
            for v in inp[c].iter_mut() {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                *v = ((x >> 8) as f32 / 16_777_216.0 - 0.5) * 0.5;
            }
        }
        let ip = [inp[0].as_ptr(), inp[1].as_ptr()];
        let op = [out[0].as_mut_ptr(), out[1].as_mut_ptr()];
        m.process_direct(&ip, &op, n);
        for c in 0..nch {
            if inp[c].iter().zip(out[c].iter()).any(|(a, b)| a.to_bits() != b.to_bits()) {
                return false;
            }
        }
    }
    true
}

/// The engine's values -> the plugin. The first call (`full`) hands every input; then only the ports the engine
/// FLAGGED (values_set[k], plugin_shm.h): the flag is cleared BEFORE the value is read, so a value written meanwhile
/// re-flags its port and is applied at the next bump, never lost. PER-GESTURE COST (2026-10-18, MAXP 256 -> 4096):
/// every params_gen bump (one per gesture) used to call the plugin for EVERY port (measured +24 µs per gesture at 4096
/// ports, +9.5 µs with a compare per port); now one 8-byte load per 8 ports and a call per changed port.
fn apply_values(shm: &Shm, m: &mut Mapped, full: &mut bool) {
    let np = m.params().len().min(MAXP);
    let vals = shm.f32s(O_VALUES, np);
    if *full {
        *full = false;
        for k in 0..np {
            shm.a8(O_VALUES_SET + k).store(0, Ordering::Relaxed);
        }
        std::sync::atomic::fence(Ordering::SeqCst);
        for k in 0..np {
            if !m.params()[k].is_output() {
                let v = m.params()[k].clamp(vals[k]);
                m.set_param(k, v);
            }
        }
        return;
    }
    for w in 0..(np + 7) / 8 {
        let word = shm.a64(O_VALUES_SET + w * 8).load(Ordering::Acquire);
        if word == 0 {
            continue;
        }
        for b in 0..8 {
            let k = w * 8 + b;
            if k >= np || (word >> (8 * b)) & 0xff == 0 {
                continue;
            }
            shm.a8(O_VALUES_SET + k).store(0, Ordering::Relaxed);
            std::sync::atomic::fence(Ordering::SeqCst); // the flag is cleared before the value is read
            if !m.params()[k].is_output() {
                let v = m.params()[k].clamp(vals[k]);
                m.set_param(k, v);
            }
        }
    }
}

/// Every current value -> the segment (load, qualification).
fn publish_params(shm: &Shm, m: &Mapped) {
    let np = m.params().len().min(MAXP);
    let out = shm.f32s(O_PARAM_OUT, np);
    for k in 0..np {
        out[k] = m.get_param(k);
    }
}

/// Current values published after each block: every port when the plugin has at most PUBLISH_PER_BLOCK (unchanged
/// behaviour: the old limit, so no plugin costs more per block than the largest one did before), otherwise a window of
/// PUBLISH_PER_BLOCK ports sweeping them round-robin — a value is then at most ceil(n / PUBLISH_PER_BLOCK) blocks old
/// (16 blocks, 80 ms, at 4096 ports; 6 blocks for LSP's x8 plugins; the interface reads them at 25 Hz at most).
/// Measured 2026-10-18 with `many-4096` (host's own work, PO_HOST_WORK): every port every block +28 µs per block
/// (round trip), a 512-port window +2.7 µs.
const PUBLISH_PER_BLOCK: usize = 256;
fn publish_some(shm: &Shm, m: &Mapped, cursor: &mut usize) {
    let np = m.params().len().min(MAXP);
    if np <= PUBLISH_PER_BLOCK {
        return publish_params(shm, m);
    }
    let out = shm.f32s(O_PARAM_OUT, np);
    let mut k = if *cursor < np { *cursor } else { 0 };
    for _ in 0..PUBLISH_PER_BLOCK {
        out[k] = m.get_param(k);
        k += 1;
        if k == np {
            k = 0;
        }
    }
    *cursor = k;
}

/// After each qualification block, sleep as long as it ran (20 µs at least): the qualification runs in real time (its
/// timings are then those of the service, not of the contention with the console's normal threads — measured
/// 2026-10-18: LSP Chorus 904 µs p999 contended, 230 µs served), and a blocking sleep resets RLIMIT_RTTIME and leaves
/// half of the core to the others while it lasts.
fn rest(dt_ns: u64) {
    std::thread::sleep(std::time::Duration::from_nanos(dt_ns.max(20_000)));
}

/// Impulse response latency: first sample whose magnitude exceeds half of the response peak, -1 when the
/// response stays silent (a gate, a plugin at mute) — inconclusive, never a guess.
fn measure_latency(m: &mut Mapped, nch: usize, b: usize) -> i32 {
    let mut inp = vec![vec![0.0f32; b]; 2];
    let mut out = vec![vec![0.0f32; b]; 2];
    let mut resp: Vec<f32> = Vec::with_capacity(LAT_SEARCH + b);
    let blocks = (LAT_SEARCH + b - 1) / b;
    for blk in 0..blocks {
        for c in 0..2 {
            inp[c].fill(0.0);
        }
        if blk == 0 {
            for c in 0..nch {
                inp[c][0] = 1.0;
            }
        }
        let ip = [inp[0].as_ptr(), inp[1].as_ptr()];
        let op = [out[0].as_mut_ptr(), out[1].as_mut_ptr()];
        let t0 = sys::now_ns();
        m.process(&ip, &op, b);
        rest(sys::now_ns() - t0);
        resp.extend(out[0].iter().map(|x| if x.is_finite() { x.abs() } else { 0.0 }));
    }
    let peak = resp.iter().cloned().fold(0.0f32, f32::max);
    if peak < 1e-6 {
        return -1;
    }
    resp.iter().position(|&x| x >= 0.5 * peak).map(|i| i as i32).unwrap_or(-1)
}

fn qualify(shm: &Shm, m: &mut Mapped, nch: usize, b: usize) {
    let inp = vec![vec![0.0f32; b]; 2];
    let mut out = vec![vec![0.0f32; b]; 2];
    let mut t: Vec<u64> = Vec::with_capacity(QUAL_BLOCKS + QUAL_WARMUP);
    for _ in 0..QUAL_BLOCKS + QUAL_WARMUP {
        let ip = [inp[0].as_ptr(), inp[1].as_ptr()];
        let op = [out[0].as_mut_ptr(), out[1].as_mut_ptr()];
        let t0 = sys::now_ns();
        m.process(&ip, &op, b);
        let dt = sys::now_ns() - t0;
        t.push(dt);
        rest(dt);
    }
    t.drain(0..QUAL_WARMUP);
    t.sort_unstable();
    let p999 = t[((t.len() * 999) / 1000).min(t.len() - 1)];
    shm.put64(O_QUAL_P999, p999);
    shm.put64(O_QUAL_MAX, *t.last().unwrap_or(&0));
    let lat = measure_latency(m, nch, b);
    shm.a32(O_LAT_MEAS).store(lat as u32, std::sync::atomic::Ordering::Release);
    // Back to a clean state: the qualification must not leave its impulse in a delay line or a reverb tail.
    m.deactivate();
    m.activate();
}

fn serve_command(shm: &Shm, m: &mut Mapped, seen: &mut u32) {
    let seq = shm.get32(O_CMD_SEQ);
    if seq == *seen {
        return;
    }
    *seen = seq;
    let rc: i32 = match shm.get32(O_CMD) {
        CMD_SAVE_STATE => match m.save_state() {
            Ok(s) if s.len() <= STATE_MAX => {
                shm.bytes(O_STATE, s.len()).copy_from_slice(&s);
                shm.put32(O_STATE_LEN, s.len() as u32);
                0
            }
            Ok(_) => {
                shm.set_error("state larger than the exchange area");
                -2
            }
            Err(e) => {
                shm.set_error(&format!("save_state: {}", e));
                -1
            }
        },
        _ => -38,
    };
    shm.put32(O_CMD_RC, rc as u32);
    shm.put32(O_CMD_ACK, seq);
}

pub fn run(fd: i32, uri: &str, env_clean: bool, rt_prio: u32, cpu: i32, force_pow2: bool) -> i32 {
    // The segment: size checked BEFORE mapping (a short memfd would SIGBUS us on the first write).
    let mut st = [0u8; 144];
    if unsafe { sys::fstat(fd, st.as_mut_ptr() as *mut c_void) } != 0 {
        sys::elog("segment descriptor invalid");
        return ST_ERR_SHM as i32;
    }
    let size = i64::from_ne_bytes(st[48..56].try_into().unwrap()) as usize; // st_size, x86_64
    if size != SHM_SIZE {
        sys::elog(&format!("segment size {} != {}", size, SHM_SIZE));
        return ST_ERR_SHM as i32;
    }
    let base = unsafe { sys::mmap(std::ptr::null_mut(), SHM_SIZE, sys::PROT_READ | sys::PROT_WRITE, sys::MAP_SHARED, fd, 0) };
    if base == sys::MAP_FAILED {
        sys::elog("mmap of the segment failed");
        return ST_ERR_SHM as i32;
    }
    let shm = Shm { base: base as *mut u8 };
    let gen = shm.get32(O_GEN);
    let b = shm.get32(O_BLOCK) as usize;
    let nch = shm.get32(O_NCH) as usize;
    let rate = shm.get32(O_RATE) as f64;
    if shm.get32(O_MAGIC) != MAGIC || shm.get32(O_PROTO) != PROTO || shm.get32(O_SIZE) as usize != SHM_SIZE
        || b == 0 || b > MAXB || !(1..=MAXCH).contains(&nch) || !(8000.0..=384000.0).contains(&rate) {
        return fail(&shm, ST_ERR_SHM, "segment header invalid (magic, protocol, size, block, channels or rate)");
    }
    // Sandbox BEFORE any third-party code. Plugin directories come from LV2_PATH, CLAP_PATH and VST3_PATH (read-only).
    let dirs: Vec<String> = plugin::all_roots();
    // Dedicated plugin core: pinned BEFORE the plugin exists (its threads inherit it) and before the sandbox, which
    // then denies sched_setaffinity. Refused: logged, the host serves where it is (the engine reads the real affinity).
    if cpu >= 0 {
        let e = sandbox::pin_cpu(cpu as u32);
        if e != 0 {
            sys::elog(&format!("pin to CPU {} refused (errno {})", cpu, e));
        }
    }
    let rep = sandbox::apply(fd, &dirs, env_clean, rt_prio);
    shm.put32(O_SANDBOX, rep.layers);
    if !rep.ok() {
        return fail(&shm, ST_ERR_SANDBOX, &format!("sandbox incomplete (missing layers {:#x}): {}", rep.missing(),
                                                     rep.errors.join("; ")));
    }
    // BLOCK SIZE (2026-10-18). A plugin that needs power-of-two blocks runs at the next power of two (256 for 240) through
    // the block adapter (plugin.rs, Reblock), its latency declared. Three ways in: it says so (powerOf2BlockLength), the
    // console's exception list says so (`force_pow2`, src/lv2_categories.json « block_pow2 »), or it shows it: with its
    // default values it lets noise through bit for bit at 240 (the ZamVerb: its convolver refuses 240 and the plugin then
    // copies its input) but not at 256. A plugin identical at both (a meter) is a pass-through by nature and stays at 240.
    // Every URID the plugin maps from here on is published in the segment (the engine translates atoms with it).
    lv2::publish_urids(&shm);
    let p2 = b.next_power_of_two();
    let declared = p2 != b && (force_pow2 || declares_pow2(uri));
    let pb = if declared { p2 } else { b };
    let mut m = match Mapped::new(&mut || make_plugin(uri, rate, pb), nch, MAXB) {
        Ok(m) => m,
        Err((st, msg)) => return fail(&shm, st, &msg),
    };
    let mut why = if declared { if force_pow2 { "exception list" } else { "declared" } } else { "" };
    if !declared && p2 != b && !builtin::skips_block_probe(uri) {
        m.activate();
        let through = passes_through(&mut m, nch, b);
        m.deactivate();
        if through {
            if let Ok(mut m2) = Mapped::new(&mut || make_plugin(uri, rate, p2), nch, MAXB) {
                m2.activate();
                let works = !passes_through(&mut m2, nch, p2);
                m2.deactivate();
                if works {
                    m = m2;                      // the first instance is dropped (its plugin cleaned up)
                    why = "detected";
                }
            }
        }
    }
    if !why.is_empty() {
        m.set_reblock(b, p2);
        let lat = m.reblock().map(|r| r.lat).unwrap_or(0);
        sys::elog(&format!("block adapter on ({}): plugin runs at {} samples for a console block of {}, +{} samples of \
                           latency (declared)", why, p2, b, lat));
        shm.put32(O_PLUG_BLOCK, p2 as u32);
        shm.put32(O_REBLOCK_LAT, lat as u32);
    } else {
        shm.put32(O_PLUG_BLOCK, b as u32);
        shm.put32(O_REBLOCK_LAT, 0);
    }
    let np = m.params().len();
    if np > MAXP {
        // CODED (2026-10-18): the console translates `@code k=v`, never shows the host's words for our own refusals
        return fail(&shm, ST_ERR_PORTS, &format!("@too_many_controls n={} max={}", np, MAXP));
    }
    for (k, p) in m.params().iter().enumerate() {
        shm.write_info(k, p);
    }
    shm.put32(O_NPARAMS, np as u32);
    atoms::describe(&shm, &m.atom_ports());
    let (ai, ao) = m.audio_io();
    shm.put32(O_PLUG_AIN, ai as u32);
    shm.put32(O_PLUG_AOUT, ao as u32);
    let sl = shm.get32(O_STATE_LEN) as usize;
    if sl > 0 {
        if sl > STATE_MAX {
            return fail(&shm, ST_ERR_STATE, "state length out of range");
        }
        let s = shm.bytes(O_STATE, sl).to_vec();
        if let Err(e) = m.restore_state(&s) {
            return fail(&shm, ST_ERR_STATE, &format!("restore_state: {}", e));
        }
    }
    // Two phases: ports described -> the engine writes its values (it addresses them by SYMBOL, so it needs the
    // description first) and bumps params_gen -> qualification runs with the values the insert will use
    // (a delay's latency depends on them). No answer within DESCRIBED_WAIT_NS: defaults / restored state.
    publish_params(&shm, &m); // current values (defaults or restored state): the engine starts from these
    let pg0 = shm.get32(O_PARAMS_GEN);
    shm.put32(O_STATUS, ST_DESCRIBED);
    let t_end = sys::now_ns() + DESCRIBED_WAIT_NS;
    while shm.get32(O_PARAMS_GEN) == pg0 && sys::now_ns() < t_end {
        sys::futex_wait(shm.a32(O_PARAMS_GEN).as_ptr(), pg0, 5_000_000);
    }
    let mut full = true; // the first apply hands every input
    if shm.get32(O_PARAMS_GEN) != pg0 {
        apply_values(&shm, &mut m, &mut full);
    }
    // Real time BEFORE the qualification (which rests between its blocks, see `rest`): its timings are those of the
    // service. The plugin's own threads, created at instantiation, keep the policy THEY chose, within RLIMIT_RTPRIO.
    // Refused (no ceiling granted, kernel policy): the host still serves, at normal priority — the engine reads the
    // REAL policy in /proc, never what we would claim here.
    if rep.rt_ceiling > 0 {
        let e = sandbox::go_fifo(rep.rt_ceiling);
        if e != 0 {
            sys::elog(&format!("SCHED_FIFO {} refused (errno {}): serving at normal priority", rep.rt_ceiling, e));
        }
    }
    m.activate();
    qualify(&shm, &mut m, nch, b);
    m.idle(); // what the qualification made the plugin report (meters, latency change) is read before publishing
    shm.put32(O_PARAMS_ACK, shm.get32(O_PARAMS_GEN));
    publish_params(&shm, &m);
    shm.a32(O_LATENCY).store(m.latency() as u32, std::sync::atomic::Ordering::Release);
    let mut last = shm.get32(O_REQ);
    let mut cmd_seen = shm.get32(O_CMD_SEQ);
    shm.put32(O_STATUS, ST_READY);
    shm.put32(O_HOST_READY, gen);
    let mut blocks: u64 = 0;
    let mut cursor: usize = 0;
    let mut work: u64 = 0;
    loop {
        let req = shm.get32(O_REQ);
        if req == last {
            serve_command(&shm, &mut m, &mut cmd_seen);
            let pg = shm.get32(O_PARAMS_GEN);
            if pg != shm.get32(O_PARAMS_ACK) {
                apply_values(&shm, &mut m, &mut full);
                shm.put32(O_PARAMS_ACK, pg);
            }
            m.idle();
            sys::futex_wait(shm.a32(O_REQ).as_ptr(), last, IDLE_WAIT_NS);
            continue;
        }
        last = req;
        let ta = sys::now_ns(); // the host's OWN work (apply + publish) is measured: O_HOST_WORK
        // Parameters written for this block are applied before it (the engine bumps params_gen first).
        let pg = shm.get32(O_PARAMS_GEN);
        if pg != shm.get32(O_PARAMS_ACK) {
            apply_values(&shm, &mut m, &mut full);
            shm.put32(O_PARAMS_ACK, pg);
        }
        let ip = [shm.input(0, b).as_ptr(), shm.input(1, b).as_ptr()];
        let op = [shm.output(0, b).as_mut_ptr(), shm.output(1, b).as_mut_ptr()];
        let t0 = sys::now_ns();
        m.process(&ip, &op, b);
        let dt = sys::now_ns() - t0;
        blocks += 1;
        shm.put64(O_PROC_LAST, dt);
        if dt > shm.get64(O_PROC_MAX) {
            shm.put64(O_PROC_MAX, dt);
        }
        shm.put64(O_BLOCKS, blocks);
        publish_some(&shm, &m, &mut cursor);
        work += (t0 - ta) + (sys::now_ns() - t0 - dt);
        shm.put64(O_HOST_WORK, work);
        shm.a32(O_LATENCY).store(m.latency() as u32, std::sync::atomic::Ordering::Release);
        shm.put32(O_OUT_SEQ, req);
        shm.put32(O_DONE, req);
        sys::futex_wake(shm.a32(O_DONE).as_ptr());
        // Atom transport, AFTER the block is returned (never in the engine's wait): interface messages staged for
        // the next run, the plugin's messages copied out while an interface is subscribed (atoms.rs).
        atoms::after_block(&shm, &mut m, sys::now_ns());
        // What the plugin asked for « on the main thread » (CLAP callbacks, latency change, VST3 restart, values it
        // reported), AFTER the block is returned: never in the engine's wait.
        m.idle();
    }
}
