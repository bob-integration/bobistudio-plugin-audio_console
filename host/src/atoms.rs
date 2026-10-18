// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// ATOM TRANSPORT (2026-10-18): the LV2 messages a plugin exchanges with its NATIVE interface (plugin_gui), carried
// through the shared segment (layout in tools/plugin_shm.h, « atom transport »).
//
//   plugin -> interface   after the block is RETURNED to the engine (done + FUTEX_WAKE), the events of every atom
//                         output port are copied, one record per atom, into the OUTPUT ring — only while the engine
//                         says an interface is subscribed (sub_until, CLOCK_MONOTONIC): without one, nothing is copied.
//   interface -> plugin   records of the INPUT ring (written by the engine) are appended as events at frame 0 to the
//                         plugin's atom input port, between two blocks; the plugin reads them at its next run().
//
// Never inside the block path (between req and done), no allocation, no lock: rings are single producer / single
// consumer with free-running byte counters; a full ring DROPS (counted), never waits. Atoms carry THIS process's
// URIDs; the URID table is published in the segment (append-only) so the engine translates them to URIs — every
// field of the segment being writable by third-party code, the engine trusts none of it (sizes checked, URIs
// sanitised, structure walked again there).
use crate::shm::*;
use std::sync::atomic::{AtomicPtr, Ordering};

const ATOM_SEQUENCE: &str = "http://lv2plug.in/ns/ext/atom#Sequence";
const ATOM_CHUNK: &str = "http://lv2plug.in/ns/ext/atom#Chunk";

fn pad8(n: usize) -> usize {
    (n + 7) & !7
}

/// One atom port of a plugin instance: its buffer (u64-aligned, connected once) and how it is used.
pub struct AtomPort {
    pub index: u32,
    pub output: bool,
    pub symbol: String,
    pub buf: Box<[u64]>,
    fresh: bool,
    seq: u32,
    chunk: u32,
}

impl AtomPort {
    pub fn new(index: u32, output: bool, symbol: String, size: usize) -> AtomPort {
        let words = pad8(size.max(64)) / 8;
        let mut p = AtomPort { index, output, symbol, buf: vec![0u64; words].into_boxed_slice(), fresh: false,
                               seq: crate::lv2::urid_of(ATOM_SEQUENCE), chunk: crate::lv2::urid_of(ATOM_CHUNK) };
        p.reset_in();
        p.reset_out();
        p
    }
    pub fn cap(&self) -> usize {
        self.buf.len() * 8
    }
    fn bytes(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.buf.as_mut_ptr() as *mut u8, self.buf.len() * 8) }
    }
    fn w32(&mut self, off: usize, v: u32) {
        self.bytes()[off..off + 4].copy_from_slice(&v.to_le_bytes());
    }
    fn r32(&mut self, off: usize) -> u32 {
        let b = self.bytes();
        u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
    }
    /// Output: a chunk of the whole capacity (the plugin writes its sequence into it). Before every run().
    pub fn reset_out(&mut self) {
        if self.output {
            let (c, ch) = (self.cap(), self.chunk);
            self.w32(0, (c - 8) as u32);
            self.w32(4, ch);
        }
    }
    /// Input: an empty sequence. After every run() (the staged events have been read by it).
    pub fn reset_in(&mut self) {
        if !self.output {
            let s = self.seq;
            self.w32(0, 8);
            self.w32(4, s);
            self.w32(8, 0);
            self.w32(12, 0);
        }
    }
    /// The plugin ran: what it wrote in this output port may be drained once.
    pub fn ran(&mut self) {
        if self.output {
            self.fresh = true;
        }
    }
    /// Appends one atom (header + body, THIS process's URIDs) as an event at frame 0. Ok(false): no room before the
    /// next run() (kept by the caller for later); Err: never acceptable here (not an input, malformed, larger than
    /// the port).
    pub fn stage(&mut self, atom: &[u8]) -> Result<bool, ()> {
        if self.output || atom.len() < 8 {
            return Err(());
        }
        let asize = u32::from_le_bytes([atom[0], atom[1], atom[2], atom[3]]) as usize;
        if asize + 8 != atom.len() || 16 + pad8(8 + atom.len()) > self.cap() {
            return Err(());
        }
        let used = self.r32(0) as usize; // body of the sequence so far (unit + pad + events), ours
        let at = 8 + pad8(used);
        let ev = 8 + atom.len();
        if used < 8 || at + pad8(ev) > self.cap() {
            return Ok(false);
        }
        let b = self.bytes();
        b[at..at + 8].copy_from_slice(&0i64.to_le_bytes());
        b[at + 8..at + ev].copy_from_slice(atom);
        b[at + ev..at + pad8(ev)].fill(0);
        let nu = (at - 8 + pad8(ev)) as u32;
        self.w32(0, nu);
        Ok(true)
    }
    /// Built-in test plugins: the events staged in an INPUT port (what an LV2 plugin reads itself).
    pub fn for_each_input(&mut self, f: &mut dyn FnMut(&[u8])) {
        if self.output {
            return;
        }
        let end = 8 + self.r32(0) as usize;
        let cap = self.cap();
        let b = unsafe { std::slice::from_raw_parts(self.buf.as_ptr() as *const u8, cap) };
        let mut off = 16;
        while off + 16 <= end.min(cap) {
            let asz = u32::from_le_bytes([b[off + 8], b[off + 9], b[off + 10], b[off + 11]]) as usize;
            if off + 16 + asz > end.min(cap) {
                break;
            }
            f(&b[off + 8..off + 16 + asz]);
            off += pad8(16 + asz);
        }
    }
    /// Built-in test plugins: starts an empty output sequence (what an LV2 plugin does in its run()).
    pub fn out_begin(&mut self) {
        let s = self.seq;
        self.w32(0, 8);
        self.w32(4, s);
        self.w32(8, 0);
        self.w32(12, 0);
    }
    /// Built-in test plugins: appends one event (frame 0) to the output sequence; false when it does not fit.
    pub fn out_append(&mut self, atom: &[u8]) -> bool {
        let used = self.r32(0) as usize;
        let at = 8 + pad8(used);
        let ev = 8 + atom.len();
        if at + pad8(ev) > self.cap() {
            return false;
        }
        let b = self.bytes();
        b[at..at + 8].fill(0);
        b[at + 8..at + ev].copy_from_slice(atom);
        b[at + ev..at + pad8(ev)].fill(0);
        self.w32(0, (at - 8 + pad8(ev)) as u32);
        true
    }
    /// Every event atom of the sequence the plugin wrote at its last run (once). The plugin wrote this buffer:
    /// type and every size are checked against the capacity, a bad event ends the walk.
    pub fn drain(&mut self, f: &mut dyn FnMut(&[u8])) {
        if !self.output || !self.fresh {
            return;
        }
        self.fresh = false;
        let (size, ty, seq) = (self.r32(0) as usize, self.r32(4), self.seq);
        let cap = self.cap();
        if ty != seq || size < 8 || size > cap - 8 {
            return;
        }
        let end = 8 + size;
        let mut off = 16;
        let b = unsafe { std::slice::from_raw_parts(self.buf.as_ptr() as *const u8, cap) };
        while off + 16 <= end {
            let asz = u32::from_le_bytes([b[off + 8], b[off + 9], b[off + 10], b[off + 11]]) as usize;
            let total = 16 + asz;
            if asz > end || off + total > end {
                break;
            }
            f(&b[off + 8..off + total]);
            off += pad8(total);
        }
    }
}

/// Description of the atom ports, written once after instantiation (index, direction, buffer size, symbol).
pub fn describe(shm: &Shm, ports: &[(u32, bool, usize, String)]) {
    let n = ports.len().min(MAX_ATOM_PORTS);
    for (k, (index, output, size, sym)) in ports.iter().take(n).enumerate() {
        let off = A_PORTS + k * ATOM_PORT_SIZE;
        let b = shm.bytes(off, ATOM_PORT_SIZE);
        b.fill(0);
        b[0..4].copy_from_slice(&index.to_le_bytes());
        b[4..8].copy_from_slice(&(*output as u32).to_le_bytes());
        b[8..12].copy_from_slice(&(*size as u32).to_le_bytes());
        let s = sym.as_bytes();
        let m = s.len().min(SYM - 1);
        b[16..16 + m].copy_from_slice(&s[..m]);
    }
    shm.put32(A_NPORTS, n as u32);
}

// ---------------------------------------------------------------- the URID table, published in the segment
static TABLE: AtomicPtr<u8> = AtomicPtr::new(std::ptr::null_mut());

/// From now on every new URID is published (and those mapped before are, at once).
pub fn publish_urids(shm: &Shm, existing: &[&[u8]]) {
    shm.put32(A_URID_N, 0);
    shm.put32(A_URID_USED, 0);
    TABLE.store(shm.base, Ordering::Release);
    for (k, u) in existing.iter().enumerate() {
        publish_urid(k as u32 + 1, u);
    }
}

/// Entry `id` (= previous entries + 1): u16 length, then the URI's bytes. A URI longer than URI_MAX is published
/// EMPTY (unknown to the engine: a message carrying it is dropped there); a full table stops publishing for good
/// (entries must stay aligned on URIDs). Called under the URID map's lock (lv2.rs), never in the block path.
pub fn publish_urid(id: u32, uri: &[u8]) {
    let base = TABLE.load(Ordering::Acquire);
    if base.is_null() {
        return;
    }
    let shm = Shm { base };
    let n = shm.get32(A_URID_N);
    if n + 1 != id {
        return; // a gap (table full earlier): never publish out of step
    }
    let used = shm.get32(A_URID_USED) as usize;
    let len = if uri.len() <= URI_MAX { uri.len() } else { 0 };
    if used + 2 + len > URIDS_SIZE {
        return;
    }
    let b = shm.bytes(O_URIDS + used, 2 + len);
    b[0..2].copy_from_slice(&(len as u16).to_le_bytes());
    b[2..].copy_from_slice(&uri[..len]);
    shm.put32(A_URID_USED, (used + 2 + len) as u32);
    shm.put32(A_URID_N, id);
}

// ---------------------------------------------------------------- rings
/// Output ring, producer side (this host). false = dropped (ring full or record too big) — counted by the caller.
pub fn out_push(shm: &Shm, slot: u16, atom: &[u8]) -> bool {
    let len = atom.len();
    if len < 8 || len > ATOM_REC_MAX_OUT {
        return false;
    }
    let cap = ATOM_OUT_RING as u32;
    let need = (8 + pad8(len)) as u32;
    let mut w = shm.get32(A_OUT_W);
    let r = shm.get32(A_OUT_R);
    let used = w.wrapping_sub(r);
    if used > cap {
        return false; // the consumer's counter is not credible: drop rather than overwrite
    }
    let pos = w % cap;
    let contig = cap - pos;
    if need > contig {
        if used + contig + need > cap {
            return false;
        }
        shm.bytes(O_ATOM_OUT + pos as usize, 4).copy_from_slice(&REC_WRAP.to_le_bytes());
        w = w.wrapping_add(contig);
        shm.put32(A_OUT_W, w); // the marker is consumed on its own
    } else if used + need > cap {
        return false;
    }
    let pos = (w % cap) as usize;
    let b = shm.bytes(O_ATOM_OUT + pos, need as usize);
    b[0..4].copy_from_slice(&(len as u32).to_le_bytes());
    b[4..6].copy_from_slice(&slot.to_le_bytes());
    b[6..8].copy_from_slice(&0u16.to_le_bytes());
    b[8..8 + len].copy_from_slice(atom);
    b[8 + len..].fill(0);
    shm.put32(A_OUT_W, w.wrapping_add(need)); // release: the record is complete before the counter moves
    true
}

/// Input ring, consumer side: hands each record (slot, atom) to `stage`, which answers Ok(true) staged, Ok(false) no
/// room before the next run (the record stays in the ring), Err refused (consumed, counted). A record that does not
/// fit its own header (the engine's writer is ours, but the segment is writable by the plugin) empties the ring.
pub fn in_consume(shm: &Shm, stage: &mut dyn FnMut(u16, &[u8]) -> Result<bool, ()>) {
    let cap = ATOM_IN_RING as u32;
    let w = shm.get32(A_IN_W);
    let mut r = shm.get32(A_IN_R);
    while r != w {
        let avail = w.wrapping_sub(r);
        let pos = r % cap;
        if avail > cap || avail < 8 {
            r = w;
            shm.put32(A_IN_BAD, shm.get32(A_IN_BAD).wrapping_add(1));
            break;
        }
        let hb = shm.bytes(O_ATOM_IN + pos as usize, 8);
        let len = u32::from_le_bytes([hb[0], hb[1], hb[2], hb[3]]);
        let slot = u16::from_le_bytes([hb[4], hb[5]]);
        if len == REC_WRAP {
            r = r.wrapping_add(cap - pos);
            continue;
        }
        let need = 8 + pad8(len as usize) as u32;
        if len < 8 || len as usize > ATOM_REC_MAX_IN || need > avail || pos + need > cap {
            r = w;
            shm.put32(A_IN_BAD, shm.get32(A_IN_BAD).wrapping_add(1));
            break;
        }
        let atom = shm.bytes(O_ATOM_IN + pos as usize + 8, len as usize);
        match stage(slot, atom) {
            Ok(true) => {}
            Ok(false) => break,
            Err(()) => shm.put32(A_IN_BAD, shm.get32(A_IN_BAD).wrapping_add(1)),
        }
        r = r.wrapping_add(need);
    }
    shm.put32(A_IN_R, r);
}

/// After a returned block: copies the plugin's output atoms when an interface is subscribed, consumes the input
/// ring. Bounded: at most ATOM_OUT_BLOCK_MAX bytes copied per block (the rest dropped, counted).
pub fn after_block(shm: &Shm, m: &mut crate::plugin::Mapped, now: u64) {
    if shm.get32(A_IN_W) != shm.get32(A_IN_R) {
        in_consume(shm, &mut |slot, atom| m.stage_atom(slot as usize, atom));
    }
    if now >= shm.get64(A_SUB_UNTIL) {
        return; // nobody reads: nothing copied
    }
    let mut budget = ATOM_OUT_BLOCK_MAX;
    let (mut copied, mut dropped) = (0u32, 0u32);
    m.drain_atoms(&mut |slot, atom| {
        if atom.len() <= budget && out_push(shm, slot as u16, atom) {
            budget -= atom.len();
            copied += 1;
        } else {
            dropped += 1;
        }
    });
    if copied > 0 {
        shm.put32(A_OUT_COPIED, shm.get32(A_OUT_COPIED).wrapping_add(copied));
    }
    if dropped > 0 {
        shm.put32(A_OUT_DROP, shm.get32(A_OUT_DROP).wrapping_add(dropped));
    }
}
