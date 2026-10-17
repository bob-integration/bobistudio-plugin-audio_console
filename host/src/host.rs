// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// Service loop of the host: one plugin, one shared segment (protocol in tools/plugin_shm.h).
//   check the segment -> sandbox -> instantiate -> describe the ports -> qualify (run() timings, latency
//   measured by impulse) -> host_ready = gen -> serve blocks and commands until the engine kills us.
// The engine trusts NOTHING written here (see the trust rule of plugin_shm.h): this loop only has to be
// correct, not to defend the engine.
use crate::plugin::{Mapped, Plugin};
use crate::shm::*;
use crate::{builtin, lv2, sandbox, sys};
use std::os::raw::c_void;

/// Blocks run at load to qualify the plugin (timings) — silence, then an impulse for the latency.
const QUAL_BLOCKS: usize = 400;
/// Longest latency the impulse measurement looks for (samples): 1 s at 48 kHz.
const LAT_SEARCH: usize = 48_000;
/// Idle wait on `req`, so that commands and parameters are served without a block.
const IDLE_WAIT_NS: u64 = 20_000_000;
/// How long the host waits for the engine's values once its ports are described.
const DESCRIBED_WAIT_NS: u64 = 2_000_000_000;

fn fail(shm: &Shm, status: u32, msg: &str) -> i32 {
    sys::elog(msg);
    shm.set_error(msg);
    shm.put32(O_STATUS, status);
    status as i32
}

fn make_plugin(uri: &str, rate: f64, block: usize) -> Result<Box<dyn Plugin>, (u32, String)> {
    if let Some(b) = builtin::make(uri) {
        return Ok(Box::new(b));
    }
    if uri.starts_with(builtin::PREFIX) {
        return Err((ST_ERR_NOT_FOUND, format!("unknown built-in plugin {}", uri)));
    }
    Ok(Box::new(lv2::make(uri, rate, block)?))
}

fn apply_values(shm: &Shm, m: &mut Mapped) {
    let np = m.params().len().min(MAXP);
    let vals = shm.f32s(O_VALUES, MAXP);
    for k in 0..np {
        let p = &m.params()[k];
        if p.is_output() {
            continue;
        }
        let v = p.clamp(vals[k]);
        m.set_param(k, v);
    }
}

fn publish_params(shm: &Shm, m: &Mapped) {
    let np = m.params().len().min(MAXP);
    let out = shm.f32s(O_PARAM_OUT, MAXP);
    for k in 0..np {
        out[k] = m.get_param(k);
    }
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
        m.process(&ip, &op, b);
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
    let mut t: Vec<u64> = Vec::with_capacity(QUAL_BLOCKS);
    for _ in 0..QUAL_BLOCKS {
        let ip = [inp[0].as_ptr(), inp[1].as_ptr()];
        let op = [out[0].as_mut_ptr(), out[1].as_mut_ptr()];
        let t0 = sys::now_ns();
        m.process(&ip, &op, b);
        t.push(sys::now_ns() - t0);
    }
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

pub fn run(fd: i32, uri: &str, env_clean: bool) -> i32 {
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
    // Sandbox BEFORE any third-party code. Plugin directories come from LV2_PATH (read-only).
    let dirs: Vec<String> = std::env::var("LV2_PATH").unwrap_or_default()
        .split(':').filter(|d| d.starts_with('/')).map(|d| d.to_string()).collect();
    let rep = sandbox::apply(fd, &dirs, env_clean);
    shm.put32(O_SANDBOX, rep.layers);
    if !rep.ok() {
        return fail(&shm, ST_ERR_SANDBOX, &format!("sandbox incomplete (missing layers {:#x}): {}", rep.missing(),
                                                     rep.errors.join("; ")));
    }
    let mut m = match Mapped::new(&mut || make_plugin(uri, rate, b), nch, MAXB) {
        Ok(m) => m,
        Err((st, msg)) => return fail(&shm, st, &msg),
    };
    let np = m.params().len();
    if np > MAXP {
        return fail(&shm, ST_ERR_PORTS, &format!("{} control ports, at most {}", np, MAXP));
    }
    for (k, p) in m.params().iter().enumerate() {
        shm.write_info(k, p);
    }
    shm.put32(O_NPARAMS, np as u32);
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
    if shm.get32(O_PARAMS_GEN) != pg0 {
        apply_values(&shm, &mut m);
    }
    m.activate();
    qualify(&shm, &mut m, nch, b);
    shm.put32(O_PARAMS_ACK, shm.get32(O_PARAMS_GEN));
    publish_params(&shm, &m);
    shm.a32(O_LATENCY).store(m.latency() as u32, std::sync::atomic::Ordering::Release);
    let mut last = shm.get32(O_REQ);
    let mut cmd_seen = shm.get32(O_CMD_SEQ);
    shm.put32(O_STATUS, ST_READY);
    shm.put32(O_HOST_READY, gen);
    let mut blocks: u64 = 0;
    loop {
        let req = shm.get32(O_REQ);
        if req == last {
            serve_command(&shm, &mut m, &mut cmd_seen);
            let pg = shm.get32(O_PARAMS_GEN);
            if pg != shm.get32(O_PARAMS_ACK) {
                apply_values(&shm, &mut m);
                shm.put32(O_PARAMS_ACK, pg);
            }
            sys::futex_wait(shm.a32(O_REQ).as_ptr(), last, IDLE_WAIT_NS);
            continue;
        }
        last = req;
        // Parameters written for this block are applied before it (the engine bumps params_gen first).
        let pg = shm.get32(O_PARAMS_GEN);
        if pg != shm.get32(O_PARAMS_ACK) {
            apply_values(&shm, &mut m);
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
        publish_params(&shm, &m);
        shm.a32(O_LATENCY).store(m.latency() as u32, std::sync::atomic::Ordering::Release);
        shm.put32(O_OUT_SEQ, req);
        shm.put32(O_DONE, req);
        sys::futex_wake(shm.a32(O_DONE).as_ptr());
    }
}
