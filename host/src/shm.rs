// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// Mirror of tools/plugin_shm.h (the C header is the source of truth; `bobi_plugin_host layout`
// prints these offsets and tests/verif_console_plugins_tiers.py compares them to offsetof()).
#![allow(dead_code)]

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

pub const MAGIC: u32 = 0x3148_5042;
pub const PROTO: u32 = 3;
pub const MAXB: usize = 1024;
pub const MAXCH: usize = 2;
// CONTROL PORTS (protocol 3, 2026-10-18): 4096 described / settable. 256 refused LSP's x8 plugins (293 ports for the
// Sidechain Multiband Expander Stereo x8, inputs + outputs); the largest of the installed library measured 2026-10-18 is
// LSP Multi-Sampler x48 (VST3, 2334 parameters). The four areas sized by it (values, descriptions, current values,
// values-set flags) weigh 137 bytes per port: 548 KiB of the segment, touched only for the ports the plugin has. The
// per-block work never walks MAXP: values applied = the FLAGGED ports only, values published = all when the plugin has
// at most 256 (the old limit), else a sweeping window of 256 (host.rs). Above MAXP: refused, with a coded reason the
// console translates (`@too_many_controls n=… max=…`).
pub const MAXP: usize = 4096;
pub const SYM: usize = 48;
pub const STATE_MAX: usize = 1 << 20;
pub const ERR: usize = 256;

pub const O_MAGIC: usize = 0;
pub const O_PROTO: usize = 4;
pub const O_SIZE: usize = 8;
pub const O_BLOCK: usize = 12;
pub const O_NCH: usize = 16;
pub const O_RATE: usize = 20;
pub const O_GEN: usize = 24;
pub const O_REQ: usize = 64;
pub const O_DONE: usize = 128;
pub const O_OUT_SEQ: usize = 132;
pub const O_HOST_READY: usize = 136;
pub const O_LATENCY: usize = 140;
pub const O_STATUS: usize = 144;
pub const O_NPARAMS: usize = 148;
pub const O_PROC_LAST: usize = 152;
pub const O_PROC_MAX: usize = 160;
pub const O_QUAL_P999: usize = 168;
pub const O_QUAL_MAX: usize = 176;
pub const O_CMD_SEQ: usize = 184;
pub const O_CMD: usize = 188;
pub const O_CMD_ACK: usize = 192;
pub const O_CMD_RC: usize = 196;
pub const O_PARAMS_GEN: usize = 200;
pub const O_PARAMS_ACK: usize = 204;
pub const O_STATE_LEN: usize = 208;
pub const O_SANDBOX: usize = 212;
pub const O_BLOCKS: usize = 216;
pub const O_LAT_MEAS: usize = 224;
pub const O_PLUG_AIN: usize = 228;
pub const O_PLUG_AOUT: usize = 232;
pub const O_PLUG_BLOCK: usize = 236;
pub const O_REBLOCK_LAT: usize = 240;
pub const O_HOST_WORK: usize = 248; // u64 host: ns of the host's own per-block work (apply + publish), summed (2026-10-18)
pub const O_ERRMSG: usize = 256;
pub const O_IN: usize = 512;
pub const O_OUT: usize = O_IN + MAXCH * MAXB * 4;
pub const O_VALUES: usize = O_OUT + MAXCH * MAXB * 4;
pub const O_INFO: usize = O_VALUES + MAXP * 4;
pub const INFO_SIZE: usize = 128;
pub const O_PARAM_OUT: usize = O_INFO + MAXP * INFO_SIZE;
// engine: values[k] written, then values_set[k] = 1; host: clears it, then reads the value (plugin_shm.h)
pub const O_VALUES_SET: usize = O_PARAM_OUT + MAXP * 4;
pub const O_STATE: usize = O_VALUES_SET + MAXP;
// ATOM TRANSPORT (protocol 2, 2026-10-18): plugin <-> native interface messages, see plugin_shm.h.
pub const O_ATOM: usize = O_STATE + STATE_MAX;
pub const ATOM_HDR: usize = 1024;
pub const A_SUB_UNTIL: usize = O_ATOM; // u64 engine: CLOCK_MONOTONIC ns; outputs copied while now < it
pub const A_OUT_W: usize = O_ATOM + 8; // u32 host: bytes written in the output ring (free running)
pub const A_OUT_DROP: usize = O_ATOM + 12; // u32 host: output atoms dropped (ring full, too big, block cap)
pub const A_OUT_R: usize = O_ATOM + 16; // u32 engine: bytes consumed from the output ring
pub const A_IN_W: usize = O_ATOM + 20; // u32 engine: bytes written in the input ring
pub const A_IN_R: usize = O_ATOM + 24; // u32 host: bytes consumed from the input ring
pub const A_IN_BAD: usize = O_ATOM + 28; // u32 host: input records refused
pub const A_URID_N: usize = O_ATOM + 32; // u32 host: URID table entries published (entry k = URID k + 1)
pub const A_URID_USED: usize = O_ATOM + 36; // u32 host: bytes used in the URID table
pub const A_NPORTS: usize = O_ATOM + 40; // u32 host: atom ports described
pub const A_OUT_COPIED: usize = O_ATOM + 44; // u32 host: output atoms copied
pub const A_PORTS: usize = O_ATOM + 64; // struct plug_atom_port[MAX_ATOM_PORTS]
pub const ATOM_PORT_SIZE: usize = 64;
pub const MAX_ATOM_PORTS: usize = 8;
pub const O_ATOM_OUT: usize = O_ATOM + ATOM_HDR;
pub const ATOM_OUT_RING: usize = 512 * 1024;
pub const O_ATOM_IN: usize = O_ATOM_OUT + ATOM_OUT_RING;
pub const ATOM_IN_RING: usize = 64 * 1024;
pub const O_URIDS: usize = O_ATOM_IN + ATOM_IN_RING;
pub const URIDS_SIZE: usize = 64 * 1024;
pub const ATOM_REC_MAX_OUT: usize = 128 * 1024; // one output atom (header included), bytes
pub const ATOM_REC_MAX_IN: usize = 16 * 1024; // one input atom
pub const ATOM_OUT_BLOCK_MAX: usize = 64 * 1024; // output bytes copied per block at most
pub const URI_MAX: usize = 1024;
pub const REC_WRAP: u32 = 0xFFFF_FFFF;
pub const SHM_SIZE: usize = ((O_URIDS + URIDS_SIZE) + 4095) & !4095;

// plug_param fields
pub const I_SYMBOL: usize = 0;
pub const I_NAME: usize = SYM;
pub const I_MIN: usize = 2 * SYM;
pub const I_MAX: usize = 2 * SYM + 4;
pub const I_DEF: usize = 2 * SYM + 8;
pub const I_FLAGS: usize = 2 * SYM + 12;
pub const I_INDEX: usize = 2 * SYM + 16;

pub const PF_OUTPUT: u32 = 1;
pub const PF_TOGGLED: u32 = 2;
pub const PF_INTEGER: u32 = 4;
pub const PF_ENUM: u32 = 8;
pub const PF_LOG: u32 = 16;

pub const ST_DESCRIBED: u32 = 2; // host side only : ports described, waiting for the engine's values
pub const ST_READY: u32 = 1;
pub const ST_ERR_SANDBOX: u32 = 100;
pub const ST_ERR_LILV: u32 = 101;
pub const ST_ERR_NOT_FOUND: u32 = 102;
pub const ST_ERR_FEATURE: u32 = 103;
pub const ST_ERR_INSTANTIATE: u32 = 104;
pub const ST_ERR_PORTS: u32 = 105;
pub const ST_ERR_STATE: u32 = 106;
pub const ST_ERR_SHM: u32 = 107;

pub const CMD_SAVE_STATE: u32 = 1;

pub const SB_ENV: u32 = 1;
pub const SB_FDS: u32 = 2;
pub const SB_RLIMIT: u32 = 4;
pub const SB_UID: u32 = 8;
pub const SB_NNP: u32 = 16;
pub const SB_LANDLOCK_FS: u32 = 32;
pub const SB_LANDLOCK_NET: u32 = 64;
pub const SB_SECCOMP: u32 = 128;
pub const SB_NETNS: u32 = 256;
pub const SB_MNTNS: u32 = 512;
pub const SB_LANDLOCK_SCOPE: u32 = 1024;

/// The mapped segment. All accesses go through raw pointers: the engine writes concurrently.
pub struct Shm {
    pub base: *mut u8,
}

unsafe impl Send for Shm {}
unsafe impl Sync for Shm {}

impl Shm {
    pub fn a32(&self, off: usize) -> &AtomicU32 {
        unsafe { &*(self.base.add(off) as *const AtomicU32) }
    }
    pub fn a64(&self, off: usize) -> &AtomicU64 {
        unsafe { &*(self.base.add(off) as *const AtomicU64) }
    }
    pub fn get32(&self, off: usize) -> u32 {
        self.a32(off).load(Ordering::Acquire)
    }
    pub fn put32(&self, off: usize, v: u32) {
        self.a32(off).store(v, Ordering::Release)
    }
    pub fn put64(&self, off: usize, v: u64) {
        self.a64(off).store(v, Ordering::Release)
    }
    pub fn a8(&self, off: usize) -> &std::sync::atomic::AtomicU8 {
        unsafe { &*(self.base.add(off) as *const std::sync::atomic::AtomicU8) }
    }
    pub fn get64(&self, off: usize) -> u64 {
        self.a64(off).load(Ordering::Acquire)
    }
    pub fn f32s(&self, off: usize, n: usize) -> &mut [f32] {
        unsafe { std::slice::from_raw_parts_mut(self.base.add(off) as *mut f32, n) }
    }
    pub fn bytes(&self, off: usize, n: usize) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.base.add(off), n) }
    }
    pub fn input(&self, c: usize, n: usize) -> &[f32] {
        self.f32s(O_IN + c * MAXB * 4, n)
    }
    pub fn output(&self, c: usize, n: usize) -> &mut [f32] {
        self.f32s(O_OUT + c * MAXB * 4, n)
    }
    pub fn set_error(&self, msg: &str) {
        let b = self.bytes(O_ERRMSG, ERR);
        b.fill(0);
        let m = msg.as_bytes();
        let n = m.len().min(ERR - 1);
        b[..n].copy_from_slice(&m[..n]);
    }
    pub fn write_info(&self, k: usize, p: &crate::plugin::ParamInfo) {
        let off = O_INFO + k * INFO_SIZE;
        let b = self.bytes(off, INFO_SIZE);
        b.fill(0);
        let put_str = |b: &mut [u8], at: usize, s: &str| {
            let s = s.as_bytes();
            let n = s.len().min(SYM - 1);
            b[at..at + n].copy_from_slice(&s[..n]);
        };
        put_str(b, I_SYMBOL, &p.symbol);
        put_str(b, I_NAME, &p.name);
        b[I_MIN..I_MIN + 4].copy_from_slice(&p.min.to_le_bytes());
        b[I_MAX..I_MAX + 4].copy_from_slice(&p.max.to_le_bytes());
        b[I_DEF..I_DEF + 4].copy_from_slice(&p.def.to_le_bytes());
        b[I_FLAGS..I_FLAGS + 4].copy_from_slice(&p.flags.to_le_bytes());
        b[I_INDEX..I_INDEX + 4].copy_from_slice(&p.index.to_le_bytes());
    }
}

/// JSON of the layout (test: compared with offsetof() of the C header and plugin_host.py).
pub fn layout_json() -> String {
    let pairs: &[(&str, usize)] = &[
        ("PO_MAGIC", O_MAGIC), ("PO_PROTO", O_PROTO), ("PO_SIZE", O_SIZE), ("PO_BLOCK", O_BLOCK),
        ("PO_NCH", O_NCH), ("PO_RATE", O_RATE), ("PO_GEN", O_GEN), ("PO_REQ", O_REQ), ("PO_DONE", O_DONE),
        ("PO_OUT_SEQ", O_OUT_SEQ), ("PO_HOST_READY", O_HOST_READY), ("PO_LATENCY", O_LATENCY),
        ("PO_STATUS", O_STATUS), ("PO_NPARAMS", O_NPARAMS), ("PO_PROC_LAST", O_PROC_LAST),
        ("PO_PROC_MAX", O_PROC_MAX), ("PO_QUAL_P999", O_QUAL_P999), ("PO_QUAL_MAX", O_QUAL_MAX),
        ("PO_CMD_SEQ", O_CMD_SEQ), ("PO_CMD", O_CMD), ("PO_CMD_ACK", O_CMD_ACK), ("PO_CMD_RC", O_CMD_RC),
        ("PO_PARAMS_GEN", O_PARAMS_GEN), ("PO_PARAMS_ACK", O_PARAMS_ACK), ("PO_STATE_LEN", O_STATE_LEN),
        ("PO_SANDBOX", O_SANDBOX), ("PO_BLOCKS", O_BLOCKS), ("PO_LAT_MEAS", O_LAT_MEAS),
        ("PO_PLUG_AIN", O_PLUG_AIN), ("PO_PLUG_AOUT", O_PLUG_AOUT), ("PO_PLUG_BLOCK", O_PLUG_BLOCK),
        ("PO_REBLOCK_LAT", O_REBLOCK_LAT), ("PO_HOST_WORK", O_HOST_WORK), ("PO_ERRMSG", O_ERRMSG),
        ("PO_ATOM", O_ATOM), ("PO_A_SUB_UNTIL", A_SUB_UNTIL), ("PO_A_OUT_W", A_OUT_W), ("PO_A_OUT_DROP", A_OUT_DROP),
        ("PO_A_OUT_R", A_OUT_R), ("PO_A_IN_W", A_IN_W), ("PO_A_IN_R", A_IN_R), ("PO_A_IN_BAD", A_IN_BAD),
        ("PO_A_URID_N", A_URID_N), ("PO_A_URID_USED", A_URID_USED), ("PO_A_NPORTS", A_NPORTS), ("PO_A_OUT_COPIED", A_OUT_COPIED),
        ("PO_A_PORTS", A_PORTS), ("PLUG_ATOM_PORT_SIZE", ATOM_PORT_SIZE), ("PLUG_MAX_ATOM_PORTS", MAX_ATOM_PORTS),
        ("PO_ATOM_OUT", O_ATOM_OUT), ("PLUG_ATOM_OUT_RING", ATOM_OUT_RING), ("PO_ATOM_IN", O_ATOM_IN),
        ("PLUG_ATOM_IN_RING", ATOM_IN_RING), ("PO_URIDS", O_URIDS), ("PLUG_URIDS_SIZE", URIDS_SIZE),
        ("PLUG_ATOM_REC_MAX_OUT", ATOM_REC_MAX_OUT), ("PLUG_ATOM_REC_MAX_IN", ATOM_REC_MAX_IN),
        ("PLUG_ATOM_OUT_BLOCK_MAX", ATOM_OUT_BLOCK_MAX), ("PLUG_URI_MAX", URI_MAX),
        ("PO_IN", O_IN), ("PO_OUT", O_OUT), ("PO_VALUES", O_VALUES), ("PO_INFO", O_INFO),
        ("PLUG_INFO_SIZE", INFO_SIZE), ("PO_PARAM_OUT", O_PARAM_OUT), ("PO_VALUES_SET", O_VALUES_SET), ("PO_STATE", O_STATE),
        ("PLUG_SHM_SIZE", SHM_SIZE), ("PLUG_MAXB", MAXB), ("PLUG_MAXCH", MAXCH), ("PLUG_MAXP", MAXP),
        ("PLUG_SYM", SYM), ("PLUG_STATE_MAX", STATE_MAX), ("PLUG_MAGIC", MAGIC as usize),
    ];
    let body: Vec<String> = pairs.iter().map(|(k, v)| format!("\"{}\": {}", k, v)).collect();
    format!("{{{}}}", body.join(", "))
}
