// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// LV2 plugins through liblilv (ISC), dlopen()ed at run time: no LV2 headers at build time, and a node
// without lilv still runs the built-in plugins. Loaded AFTER the sandbox, like the plugin code itself.
//
// Host features PROVIDED: urid:map, urid:unmap, options:options (min / max / nominal block length, sample
// rate), buf-size:boundedBlockLength, buf-size:fixedBlockLength, lv2:isLive, and buf-size:powerOf2BlockLength when the
// host runs the plugin through its block adapter (plugin.rs, Reblock). A plugin REQUIRING anything else is refused
// with PLUG_ST_ERR_FEATURE and the missing URIs — never instantiated with a feature it would dereference.
// Ports: control in / out, audio in / out (<= MAX_AUDIO each), CV (silence in, scratch out), atom (buffer of
// rsz:minimumSize bytes, 8 KiB at least, 1 MiB at most: sequence in with the native interface's messages staged
// between blocks, chunk out whose events are copied to the interface while one is subscribed — atoms.rs). State: control values, plus — when the plugin offers the LV2 state interface
// (state:interface: plugins with internal data) — its PLAIN-DATA properties (LV2_STATE_IS_POD), kept by URI so
// they survive another URID table. A property that is not plain data is refused at save (BAD_FLAGS): the state
// must be storable in the console's document and restorable on another node.
#![allow(non_camel_case_types)]

use crate::atoms::AtomPort;
use crate::plugin::{ParamInfo, Plugin, MAX_AUDIO};
use crate::shm::*;
use crate::sys;
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::sync::Mutex;

type P = *mut c_void;

const LV2_CORE: &str = "http://lv2plug.in/ns/lv2core#";
const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const URID_MAP: &str = "http://lv2plug.in/ns/ext/urid#map";
const URID_UNMAP: &str = "http://lv2plug.in/ns/ext/urid#unmap";
const OPTIONS: &str = "http://lv2plug.in/ns/ext/options#options";
const BOUNDED: &str = "http://lv2plug.in/ns/ext/buf-size#boundedBlockLength";
const FIXED: &str = "http://lv2plug.in/ns/ext/buf-size#fixedBlockLength";
/// The plugin wants blocks whose length is a power of two (zita-convolver: partitions of 2^k samples). Provided by the
/// block adapter (host.rs): the console's block (240) is regrouped into the next power of two (256).
const POW2: &str = "http://lv2plug.in/ns/ext/buf-size#powerOf2BlockLength";
/// "the plugin must run in real time": a promise about the host, no data — the console is live.
const IS_LIVE: &str = "http://lv2plug.in/ns/lv2core#isLive";
const ATOM_PORT: &str = "http://lv2plug.in/ns/ext/atom#AtomPort";
const ATOM_INT: &str = "http://lv2plug.in/ns/ext/atom#Int";
const ATOM_FLOAT: &str = "http://lv2plug.in/ns/ext/atom#Float";
const BS_MIN: &str = "http://lv2plug.in/ns/ext/buf-size#minBlockLength";
const BS_MAX: &str = "http://lv2plug.in/ns/ext/buf-size#maxBlockLength";
const BS_NOMINAL: &str = "http://lv2plug.in/ns/ext/buf-size#nominalBlockLength";
const PARAM_RATE: &str = "http://lv2plug.in/ns/ext/parameters#sampleRate";
const PP_LOG: &str = "http://lv2plug.in/ns/ext/port-props#logarithmic";
const STATE_IFACE: &str = "http://lv2plug.in/ns/ext/state#interface";
const STATE_MAGIC_V1: &str = "bobistudio-lv2-controls-1";
const STATE_MAGIC_V2: &str = "bobistudio-lv2-state-2";
const STATE_PROPS: &str = "--props";
// LV2_State_Status / LV2_State_Flags (state.h)
const LV2_STATE_SUCCESS: u32 = 0;
const LV2_STATE_ERR_BAD_FLAGS: u32 = 3;
const LV2_STATE_ERR_NO_SPACE: u32 = 6;
const LV2_STATE_IS_POD: u32 = 1;
const LV2_STATE_IS_PORTABLE: u32 = 2;
const ATOM_BUF: usize = 8192;
/// rsz:minimumSize honoured up to this (LSP asks 200 KiB for its DSP -> UI port, 20 KiB the other way).
const ATOM_BUF_MAX: usize = 1 << 20;
const RSZ_MIN: &str = "http://lv2plug.in/ns/ext/resize-port#minimumSize";
const PROVIDED: &[&str] = &[URID_MAP, URID_UNMAP, OPTIONS, BOUNDED, FIXED, IS_LIVE];
/// Not missing either: provided by running the plugin through the block adapter.
const ADAPTABLE: &[&str] = &[POW2];

// --- liblilv entry points (resolved by dlsym) ---
struct Lilv {
    world_new: unsafe extern "C" fn() -> P,
    world_load_all: unsafe extern "C" fn(P),
    new_uri: unsafe extern "C" fn(P, *const c_char) -> P,
    node_free: unsafe extern "C" fn(P),
    node_as_string: unsafe extern "C" fn(P) -> *const c_char,
    get_all_plugins: unsafe extern "C" fn(P) -> P,
    plugins_get_by_uri: unsafe extern "C" fn(P, P) -> P,
    num_ports: unsafe extern "C" fn(P) -> u32,
    port_by_index: unsafe extern "C" fn(P, u32) -> P,
    port_is_a: unsafe extern "C" fn(P, P, P) -> bool,
    port_has_property: unsafe extern "C" fn(P, P, P) -> bool,
    port_get_symbol: unsafe extern "C" fn(P, P) -> P,
    port_get_name: unsafe extern "C" fn(P, P) -> P,
    port_ranges_float: unsafe extern "C" fn(P, *mut f32, *mut f32, *mut f32),
    required_features: unsafe extern "C" fn(P) -> P,
    nodes_begin: unsafe extern "C" fn(P) -> P,
    nodes_is_end: unsafe extern "C" fn(P, P) -> bool,
    nodes_get: unsafe extern "C" fn(P, P) -> P,
    nodes_next: unsafe extern "C" fn(P, P) -> P,
    nodes_free: unsafe extern "C" fn(P),
    has_latency: unsafe extern "C" fn(P) -> bool,
    optional_features: unsafe extern "C" fn(P) -> P,
    latency_port_index: unsafe extern "C" fn(P) -> u32,
    instantiate: unsafe extern "C" fn(P, f64, *const *const Feature) -> *mut Instance,
    instance_free: unsafe extern "C" fn(*mut Instance),
    plugins_begin: unsafe extern "C" fn(P) -> P,
    plugins_is_end: unsafe extern "C" fn(P, P) -> bool,
    plugins_get: unsafe extern "C" fn(P, P) -> P,
    plugins_next: unsafe extern "C" fn(P, P) -> P,
    plugin_get_uri: unsafe extern "C" fn(P) -> P,
    plugin_get_name: unsafe extern "C" fn(P) -> P,
    plugin_get_class: unsafe extern "C" fn(P) -> P,
    class_get_label: unsafe extern "C" fn(P) -> P,
    // port metadata (`describe`): read in the sandbox, like the rest of the Turtle
    port_get_scale_points: unsafe extern "C" fn(P, P) -> P,
    scale_points_begin: unsafe extern "C" fn(P) -> P,
    scale_points_is_end: unsafe extern "C" fn(P, P) -> bool,
    scale_points_get: unsafe extern "C" fn(P, P) -> P,
    scale_points_next: unsafe extern "C" fn(P, P) -> P,
    scale_points_free: unsafe extern "C" fn(P),
    scale_point_get_label: unsafe extern "C" fn(P) -> P,
    scale_point_get_value: unsafe extern "C" fn(P) -> P,
    node_as_float: unsafe extern "C" fn(P) -> f32,
    node_as_int: unsafe extern "C" fn(P) -> i32,
    node_is_int: unsafe extern "C" fn(P) -> bool,
    node_is_uri: unsafe extern "C" fn(P) -> bool,
    port_get: unsafe extern "C" fn(P, P, P) -> P,
    port_get_properties: unsafe extern "C" fn(P, P) -> P,
    world_get: unsafe extern "C" fn(P, P, P, P) -> P,
    plugin_get_value: unsafe extern "C" fn(P, P) -> P,
    plugin_get_library_uri: unsafe extern "C" fn(P) -> P,
}

#[repr(C)]
pub struct Feature {
    uri: *const c_char,
    data: P,
}

/// struct LilvInstanceImpl (lilv.h: the lilv_instance_* accessors are static inline over it).
#[repr(C)]
struct Instance {
    desc: *const Descriptor,
    handle: P,
    pimpl: P,
}

#[repr(C)]
struct Descriptor {
    uri: *const c_char,
    instantiate: P,
    connect_port: unsafe extern "C" fn(P, u32, P),
    activate: Option<unsafe extern "C" fn(P)>,
    run: unsafe extern "C" fn(P, u32),
    deactivate: Option<unsafe extern "C" fn(P)>,
    cleanup: P,
    extension_data: Option<unsafe extern "C" fn(*const c_char) -> *const c_void>,
}

type StoreFn = unsafe extern "C" fn(P, u32, *const c_void, usize, u32, u32) -> u32;
type RetrieveFn = unsafe extern "C" fn(P, u32, *mut usize, *mut u32, *mut u32) -> *const c_void;

/// LV2_State_Interface (state.h).
#[repr(C)]
struct StateInterface {
    save: unsafe extern "C" fn(P, StoreFn, P, u32, *const *const Feature) -> u32,
    restore: unsafe extern "C" fn(P, RetrieveFn, P, u32, *const *const Feature) -> u32,
}

/// A saved property: key and type by URI (a URID is only meaningful inside one host process).
struct Prop {
    key: String,
    ty: String,
    flags: u32,
    value: Vec<u8>,
}

struct SaveCtx {
    props: Vec<Prop>,
    bytes: usize,
    refused: Vec<String>,
}

fn unmap_str(id: u32) -> Option<String> {
    let p = unsafe { urid_unmap(std::ptr::null_mut(), id) };
    if p.is_null() { None } else { Some(unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned()) }
}

unsafe extern "C" fn state_store(h: P, key: u32, value: *const c_void, size: usize, ty: u32, flags: u32) -> u32 {
    let ctx = &mut *(h as *mut SaveCtx);
    let (k, t) = match (unmap_str(key), unmap_str(ty)) {
        (Some(k), Some(t)) => (k, t),
        _ => return LV2_STATE_ERR_BAD_FLAGS,
    };
    if flags & LV2_STATE_IS_POD == 0 {
        ctx.refused.push(k);
        return LV2_STATE_ERR_BAD_FLAGS;
    }
    if (value.is_null() && size > 0) || ctx.bytes + size > crate::shm::STATE_MAX {
        return LV2_STATE_ERR_NO_SPACE;
    }
    let v = if size == 0 { Vec::new() } else { std::slice::from_raw_parts(value as *const u8, size).to_vec() };
    ctx.bytes += size + k.len() + t.len();
    ctx.props.retain(|p| p.key != k); // a key stored twice: the last value wins
    ctx.props.push(Prop { key: k, ty: t, flags: flags & (LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE), value: v });
    LV2_STATE_SUCCESS
}

struct RestoreCtx {
    props: Vec<(u32, u32, u32, Vec<u8>)>, // (key urid, type urid, flags, value)
}

unsafe extern "C" fn state_retrieve(h: P, key: u32, size: *mut usize, ty: *mut u32, flags: *mut u32) -> *const c_void {
    let ctx = &*(h as *const RestoreCtx);
    match ctx.props.iter().find(|p| p.0 == key) {
        Some(p) => {
            if !size.is_null() { *size = p.3.len(); }
            if !ty.is_null() { *ty = p.1; }
            if !flags.is_null() { *flags = p.2; }
            p.3.as_ptr() as *const c_void
        }
        None => std::ptr::null(),
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(d: &[u8]) -> String {
    let mut o = String::with_capacity((d.len() + 2) / 3 * 4);
    for c in d.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            o.push(if i <= c.len() { B64[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    o
}

fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let s = s.trim_end_matches('=').as_bytes();
    let mut o = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &ch in s {
        let v = B64.iter().position(|&x| x == ch)? as u32;
        acc = acc << 6 | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            o.push((acc >> bits & 0xff) as u8);
        }
    }
    Some(o)
}

#[repr(C)]
struct UridMap {
    handle: P,
    map: unsafe extern "C" fn(P, *const c_char) -> u32,
}

#[repr(C)]
struct UridUnmap {
    handle: P,
    unmap: unsafe extern "C" fn(P, u32) -> *const c_char,
}

#[repr(C)]
struct OptionEntry {
    context: u32,
    subject: u32,
    key: u32,
    size: u32,
    ty: u32,
    value: *const c_void,
}

// --- URID table: one per host process (one plugin per host), never shrinks (unmap pointers stay valid) ---
static URIDS: Mutex<Vec<CString>> = Mutex::new(Vec::new());

pub fn urid_of(uri: &str) -> u32 {
    let mut t = URIDS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(i) = t.iter().position(|c| c.to_bytes() == uri.as_bytes()) {
        return i as u32 + 1;
    }
    t.push(sys::cstr(uri));
    crate::atoms::publish_urid(t.len() as u32, uri.as_bytes()); // the engine translates atoms with it
    t.len() as u32
}

/// From now on the URID table is published in the segment (atom transport), the URIDs mapped so far at once.
pub fn publish_urids(shm: &Shm) {
    let t = URIDS.lock().unwrap_or_else(|e| e.into_inner());
    let v: Vec<&[u8]> = t.iter().map(|c| c.to_bytes()).collect();
    crate::atoms::publish_urids(shm, &v);
}

unsafe extern "C" fn urid_map(_h: P, uri: *const c_char) -> u32 {
    if uri.is_null() {
        return 0;
    }
    urid_of(&CStr::from_ptr(uri).to_string_lossy())
}

unsafe extern "C" fn urid_unmap(_h: P, id: u32) -> *const c_char {
    let t = URIDS.lock().unwrap_or_else(|e| e.into_inner());
    match t.get((id as usize).wrapping_sub(1)) {
        Some(c) => c.as_ptr(),
        None => std::ptr::null(),
    }
}

// --- the world: loaded once per process ---
struct World {
    l: Lilv,
    world: P,
}

// The world is only touched by the host's single control thread (load, instantiate); lilv itself is not
// thread-safe and is never called from two threads.
unsafe impl Send for World {}
unsafe impl Sync for World {}

static WORLD: Mutex<Option<&'static World>> = Mutex::new(None);

fn sym<T>(h: P, name: &str) -> Result<T, String> {
    let c = sys::cstr(name);
    let p = unsafe { sys::dlsym(h, c.as_ptr()) };
    if p.is_null() {
        return Err(format!("liblilv: symbol {} missing", name));
    }
    Ok(unsafe { std::mem::transmute_copy(&p) })
}

fn world() -> Result<&'static World, (u32, String)> {
    let mut g = WORLD.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(w) = *g {
        return Ok(w);
    }
    let h = unsafe { sys::dlopen(sys::cstr("liblilv-0.so.0").as_ptr(), sys::RTLD_NOW | sys::RTLD_LOCAL) };
    if h.is_null() {
        let e = unsafe { sys::dlerror() };
        let msg = if e.is_null() { "unknown".into() } else { unsafe { CStr::from_ptr(e) }.to_string_lossy().into_owned() };
        return Err((ST_ERR_LILV, format!("liblilv-0.so.0 not loadable: {}", msg)));
    }
    let l = (|| -> Result<Lilv, String> {
        Ok(Lilv {
            world_new: sym(h, "lilv_world_new")?,
            world_load_all: sym(h, "lilv_world_load_all")?,
            new_uri: sym(h, "lilv_new_uri")?,
            node_free: sym(h, "lilv_node_free")?,
            node_as_string: sym(h, "lilv_node_as_string")?,
            get_all_plugins: sym(h, "lilv_world_get_all_plugins")?,
            plugins_get_by_uri: sym(h, "lilv_plugins_get_by_uri")?,
            num_ports: sym(h, "lilv_plugin_get_num_ports")?,
            port_by_index: sym(h, "lilv_plugin_get_port_by_index")?,
            port_is_a: sym(h, "lilv_port_is_a")?,
            port_has_property: sym(h, "lilv_port_has_property")?,
            port_get_symbol: sym(h, "lilv_port_get_symbol")?,
            port_get_name: sym(h, "lilv_port_get_name")?,
            port_ranges_float: sym(h, "lilv_plugin_get_port_ranges_float")?,
            required_features: sym(h, "lilv_plugin_get_required_features")?,
            nodes_begin: sym(h, "lilv_nodes_begin")?,
            nodes_is_end: sym(h, "lilv_nodes_is_end")?,
            nodes_get: sym(h, "lilv_nodes_get")?,
            nodes_next: sym(h, "lilv_nodes_next")?,
            nodes_free: sym(h, "lilv_nodes_free")?,
            has_latency: sym(h, "lilv_plugin_has_latency")?,
            optional_features: sym(h, "lilv_plugin_get_optional_features")?,
            latency_port_index: sym(h, "lilv_plugin_get_latency_port_index")?,
            instantiate: sym(h, "lilv_plugin_instantiate")?,
            instance_free: sym(h, "lilv_instance_free")?,
            plugins_begin: sym(h, "lilv_plugins_begin")?,
            plugins_is_end: sym(h, "lilv_plugins_is_end")?,
            plugins_get: sym(h, "lilv_plugins_get")?,
            plugins_next: sym(h, "lilv_plugins_next")?,
            plugin_get_uri: sym(h, "lilv_plugin_get_uri")?,
            plugin_get_name: sym(h, "lilv_plugin_get_name")?,
            plugin_get_class: sym(h, "lilv_plugin_get_class")?,
            class_get_label: sym(h, "lilv_plugin_class_get_label")?,
            port_get_scale_points: sym(h, "lilv_port_get_scale_points")?,
            scale_points_begin: sym(h, "lilv_scale_points_begin")?,
            scale_points_is_end: sym(h, "lilv_scale_points_is_end")?,
            scale_points_get: sym(h, "lilv_scale_points_get")?,
            scale_points_next: sym(h, "lilv_scale_points_next")?,
            scale_points_free: sym(h, "lilv_scale_points_free")?,
            scale_point_get_label: sym(h, "lilv_scale_point_get_label")?,
            scale_point_get_value: sym(h, "lilv_scale_point_get_value")?,
            node_as_float: sym(h, "lilv_node_as_float")?,
            node_as_int: sym(h, "lilv_node_as_int")?,
            node_is_int: sym(h, "lilv_node_is_int")?,
            node_is_uri: sym(h, "lilv_node_is_uri")?,
            port_get: sym(h, "lilv_port_get")?,
            port_get_properties: sym(h, "lilv_port_get_properties")?,
            world_get: sym(h, "lilv_world_get")?,
            plugin_get_value: sym(h, "lilv_plugin_get_value")?,
            plugin_get_library_uri: sym(h, "lilv_plugin_get_library_uri")?,
        })
    })().map_err(|e| (ST_ERR_LILV, e))?;
    let world = unsafe { (l.world_new)() };
    if world.is_null() {
        return Err((ST_ERR_LILV, "lilv_world_new failed".into()));
    }
    unsafe { (l.world_load_all)(world) }; // bundles under LV2_PATH (read-only to us, see the sandbox)
    let w: &'static World = Box::leak(Box::new(World { l, world }));
    *g = Some(w);
    Ok(w)
}

impl World {
    fn uri(&self, s: &str) -> Node<'_> {
        Node(unsafe { (self.l.new_uri)(self.world, sys::cstr(s).as_ptr()) }, self)
    }
    fn s(&self, n: P) -> String {
        if n.is_null() {
            return String::new();
        }
        let p = unsafe { (self.l.node_as_string)(n) };
        if p.is_null() { String::new() } else { unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned() }
    }
}

/// Owned lilv node, freed on drop.
struct Node<'a>(P, &'a World);

impl Drop for Node<'_> {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { (self.1.l.node_free)(self.0) };
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    ControlIn,
    ControlOut,
    AudioIn,
    AudioOut,
    CvIn,
    CvOut,
    AtomIn,
    AtomOut,
}

pub struct Lv2 {
    w: &'static World,
    inst: *mut Instance,
    kinds: Vec<Kind>,
    params: Vec<ParamInfo>,
    param_port: Vec<u32>,
    ctl: Box<[f32]>,                 // one float per port, control ports are connected here for good
    audio_in: Vec<u32>,
    audio_out: Vec<u32>,
    latency_port: Option<u32>,
    zero: Box<[f32]>,
    scratch: Vec<Box<[f32]>>,
    atoms: Vec<AtomPort>, // slot order = port order

    active: bool,
    state: *const StateInterface,    // null: the plugin has no state interface (control values only)
    // keep the features and what they point to alive as long as the instance
    _features: Vec<Box<Feature>>,
    _feature_ptrs: Vec<*const Feature>,
    _map: Box<UridMap>,
    _unmap: Box<UridUnmap>,
    _options: Vec<OptionEntry>,
    _option_vals: Box<[i32; 3]>,
    _rate: Box<f32>,
}

impl Drop for Lv2 {
    fn drop(&mut self) {
        if self.active {
            self.deactivate();
        }
        if !self.inst.is_null() {
            unsafe { (self.w.l.instance_free)(self.inst) };
        }
    }
}

/// Does the plugin declare (required OR optional) that it wants power-of-two blocks? Then the host runs it through
/// the block adapter. fixedBlockLength / coarseBlockLength are NOT in this test: the console's block is already fixed
/// and never split (240 samples every time), so they are satisfied as they are — the adapter would only add latency.
pub fn wants_pow2(uri: &str) -> bool {
    let w = match world() {
        Ok(w) => w,
        Err(_) => return false,
    };
    let l = &w.l;
    let un = w.uri(uri);
    let plugin = unsafe { (l.plugins_get_by_uri)((l.get_all_plugins)(w.world), un.0) };
    if plugin.is_null() {
        return false;
    }
    let mut found = false;
    for get in [l.required_features, l.optional_features] {
        let nodes = unsafe { get(plugin) };
        if nodes.is_null() {
            continue;
        }
        let mut it = unsafe { (l.nodes_begin)(nodes) };
        while !unsafe { (l.nodes_is_end)(nodes, it) } {
            if w.s(unsafe { (l.nodes_get)(nodes, it) }) == POW2 {
                found = true;
            }
            it = unsafe { (l.nodes_next)(nodes, it) };
        }
        unsafe { (l.nodes_free)(nodes) };
    }
    found
}

pub fn make(uri: &str, rate: f64, block: usize) -> Result<Lv2, (u32, String)> {
    let w = world()?;
    let l = &w.l;
    let un = w.uri(uri);
    let plugin = unsafe { (l.plugins_get_by_uri)((l.get_all_plugins)(w.world), un.0) };
    if plugin.is_null() {
        // Name the LV2_PATH directories the host user cannot read: "not installed" would be a lie there.
        let unreadable: Vec<String> = std::env::var("LV2_PATH").unwrap_or_default().split(':')
            .filter(|d| !d.is_empty() && unsafe { sys::access(sys::cstr(d).as_ptr(), 5) } != 0) // R_OK | X_OK
            .map(|d| d.to_string()).collect();
        if !unreadable.is_empty() {
            return Err((ST_ERR_NOT_FOUND, format!("LV2 plugin not found: {} (directories not readable by the host user: {})",
                                                  uri, unreadable.join(" "))));
        }
        return Err((ST_ERR_NOT_FOUND, format!("LV2 plugin not installed: {}", uri)));
    }
    // Required features: refuse BEFORE instantiate, naming what is missing.
    let req = unsafe { (l.required_features)(plugin) };
    let mut missing: Vec<String> = Vec::new();
    if !req.is_null() {
        let mut it = unsafe { (l.nodes_begin)(req) };
        while !unsafe { (l.nodes_is_end)(req, it) } {
            let f = w.s(unsafe { (l.nodes_get)(req, it) });
            if !PROVIDED.contains(&f.as_str()) && !(f == POW2 && block.is_power_of_two()) {
                missing.push(f);
            }
            it = unsafe { (l.nodes_next)(req, it) };
        }
        unsafe { (l.nodes_free)(req) };
    }
    if !missing.is_empty() {
        return Err((ST_ERR_FEATURE, format!("plugin requires unsupported host feature(s): {}", missing.join(" "))));
    }
    // Ports.
    let n = unsafe { (l.num_ports)(plugin) } as usize;
    let mut mins = vec![f32::NAN; n];
    let mut maxs = vec![f32::NAN; n];
    let mut defs = vec![f32::NAN; n];
    unsafe { (l.port_ranges_float)(plugin, mins.as_mut_ptr(), maxs.as_mut_ptr(), defs.as_mut_ptr()) };
    let c = |s: &str| w.uri(&format!("{}{}", LV2_CORE, s));
    let (c_in, c_out, c_ctl, c_audio, c_cv) = (c("InputPort"), c("OutputPort"), c("ControlPort"), c("AudioPort"), c("CVPort"));
    let (p_opt, p_tog, p_int, p_enum) = (c("connectionOptional"), c("toggled"), c("integer"), c("enumeration"));
    let c_atom = w.uri(ATOM_PORT);
    let rsz_min = w.uri(RSZ_MIN);
    let p_log = w.uri(PP_LOG);
    let latency_port = if unsafe { (l.has_latency)(plugin) } { Some(unsafe { (l.latency_port_index)(plugin) }) } else { None };
    let mut kinds = Vec::with_capacity(n);
    let mut params = Vec::new();
    let mut param_port = Vec::new();
    let mut ctl = vec![0.0f32; n].into_boxed_slice();
    let (mut audio_in, mut audio_out) = (Vec::new(), Vec::new());
    let mut atoms = Vec::new();
    for i in 0..n {
        let port = unsafe { (l.port_by_index)(plugin, i as u32) };
        let is = |cls: &Node| unsafe { (l.port_is_a)(plugin, port, cls.0) };
        let has = |pr: &Node| unsafe { (l.port_has_property)(plugin, port, pr.0) };
        let input = is(&c_in);
        let kind = if is(&c_ctl) {
            if input { Kind::ControlIn } else { Kind::ControlOut }
        } else if is(&c_audio) {
            if input { Kind::AudioIn } else { Kind::AudioOut }
        } else if is(&c_cv) {
            if input { Kind::CvIn } else { Kind::CvOut }
        } else if is(&c_atom) {
            if input { Kind::AtomIn } else { Kind::AtomOut }
        } else if has(&p_opt) {
            Kind::CvIn // unknown but optional: connected to silence, never read back
        } else {
            return Err((ST_ERR_PORTS, format!("port {} has an unsupported type", i)));
        };
        if !input && !is(&c_out) && kind != Kind::CvIn {
            return Err((ST_ERR_PORTS, format!("port {} is neither input nor output", i)));
        }
        match kind {
            Kind::ControlIn | Kind::ControlOut => {
                let symbol = w.s(unsafe { (l.port_get_symbol)(plugin, port) });
                let name_node = Node(unsafe { (l.port_get_name)(plugin, port) }, w);
                let name = w.s(name_node.0);
                let (lo, hi) = (if mins[i].is_finite() { mins[i] } else { 0.0 }, if maxs[i].is_finite() { maxs[i] } else { 1.0 });
                let def = if defs[i].is_finite() { defs[i] } else { lo };
                let mut flags = 0;
                if kind == Kind::ControlOut { flags |= PF_OUTPUT; }
                if has(&p_tog) { flags |= PF_TOGGLED; }
                if has(&p_int) { flags |= PF_INTEGER; }
                if has(&p_enum) { flags |= PF_ENUM; }
                if has(&p_log) { flags |= PF_LOG; }
                ctl[i] = def;
                params.push(ParamInfo { symbol, name, min: lo, max: hi, def, flags, index: i as u32 });
                param_port.push(i as u32);
            }
            Kind::AudioIn => audio_in.push(i as u32),
            Kind::AudioOut => audio_out.push(i as u32),
            Kind::AtomIn | Kind::AtomOut => {
                // rsz:minimumSize: the plugin writes that much (LSP: meshes of its curves), bounded here
                let ms = Node(unsafe { (l.port_get)(plugin, port, rsz_min.0) }, w);
                let want = if !ms.0.is_null() && unsafe { (l.node_is_int)(ms.0) } { unsafe { (l.node_as_int)(ms.0) }.max(0) as usize } else { 0 };
                let symbol = w.s(unsafe { (l.port_get_symbol)(plugin, port) });
                atoms.push(AtomPort::new(i as u32, kind == Kind::AtomOut, symbol, want.max(ATOM_BUF).min(ATOM_BUF_MAX)));
            }
            _ => {}
        }
        kinds.push(kind);
    }
    if audio_in.len() > MAX_AUDIO || audio_out.len() > MAX_AUDIO {
        return Err((ST_ERR_PORTS, format!("{} audio inputs / {} outputs, at most {} each", audio_in.len(), audio_out.len(), MAX_AUDIO)));
    }
    // Features.
    let mut map = Box::new(UridMap { handle: std::ptr::null_mut(), map: urid_map });
    let mut unmap = Box::new(UridUnmap { handle: std::ptr::null_mut(), unmap: urid_unmap });
    let ov = Box::new([block as i32, block as i32, block as i32]);
    let rate_f = Box::new(rate as f32);
    let (t_int, t_float) = (urid_of(ATOM_INT), urid_of(ATOM_FLOAT));
    let opt = |key: &str, ty: u32, size: u32, value: *const c_void| OptionEntry { context: 0, subject: 0, key: urid_of(key), size, ty, value };
    let options = vec![
        opt(BS_MIN, t_int, 4, &ov[0] as *const i32 as *const c_void),
        opt(BS_MAX, t_int, 4, &ov[1] as *const i32 as *const c_void),
        opt(BS_NOMINAL, t_int, 4, &ov[2] as *const i32 as *const c_void),
        opt(PARAM_RATE, t_float, 4, &*rate_f as *const f32 as *const c_void),
        OptionEntry { context: 0, subject: 0, key: 0, size: 0, ty: 0, value: std::ptr::null() },
    ];
    let mut names: Vec<&'static str> = vec![URID_MAP, URID_UNMAP, OPTIONS, BOUNDED, FIXED, IS_LIVE];
    let mut datas: Vec<P> = vec![&mut *map as *mut UridMap as P, &mut *unmap as *mut UridUnmap as P,
                                 options.as_ptr() as P, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()];
    if block.is_power_of_two() {
        names.push(POW2);
        datas.push(std::ptr::null_mut());
    }
    let features: Vec<Box<Feature>> = names.iter().zip(datas)
        .map(|(u, d)| Box::new(Feature { uri: Box::leak(sys::cstr(u).into_boxed_c_str()).as_ptr(), data: d }))
        .collect();
    let mut fptrs: Vec<*const Feature> = features.iter().map(|f| &**f as *const Feature).collect();
    fptrs.push(std::ptr::null());
    let inst = unsafe { (l.instantiate)(plugin, rate, fptrs.as_ptr()) };
    if inst.is_null() {
        return Err((ST_ERR_INSTANTIATE, format!("instantiate failed: {}", uri)));
    }
    let mut me = Lv2 {
        w, inst, kinds, params, param_port, ctl, audio_in, audio_out, latency_port,
        zero: vec![0.0f32; MAXB].into_boxed_slice(),
        scratch: (0..n).map(|_| vec![0.0f32; MAXB].into_boxed_slice()).collect(),
        atoms, active: false,
        state: std::ptr::null(),
        _features: features, _feature_ptrs: fptrs, _map: map, _unmap: unmap, _options: options,
        _option_vals: ov, _rate: rate_f,
    };
    if let Some(ext) = me.desc().extension_data {
        let c = sys::cstr(STATE_IFACE);
        me.state = unsafe { ext(c.as_ptr()) } as *const StateInterface;
    }
    // Control and atom ports are connected once (their buffers never move); audio and CV at every run().
    for i in 0..n {
        match me.kinds[i] {
            Kind::ControlIn | Kind::ControlOut => {
                let p = &mut me.ctl[i] as *mut f32 as P;
                me.connect(i as u32, p);
            }
            Kind::CvIn => {
                let p = me.zero.as_ptr() as P;
                me.connect(i as u32, p);
            }
            Kind::CvOut => {
                let p = me.scratch[i].as_mut_ptr() as P;
                me.connect(i as u32, p);
            }
            _ => {}
        }
    }
    for k in 0..me.atoms.len() {
        let (port, p) = (me.atoms[k].index, me.atoms[k].buf.as_mut_ptr() as P);
        me.connect(port, p);
    }
    Ok(me)
}

impl Lv2 {
    fn desc(&self) -> &Descriptor {
        unsafe { &*(*self.inst).desc }
    }
    fn connect(&mut self, port: u32, data: P) {
        unsafe { (self.desc().connect_port)((*self.inst).handle, port, data) };
    }
}

impl Plugin for Lv2 {
    fn params(&self) -> &[ParamInfo] {
        &self.params
    }
    fn set_param(&mut self, k: usize, v: f32) {
        if let Some(&port) = self.param_port.get(k) {
            if self.kinds[port as usize] == Kind::ControlIn {
                self.ctl[port as usize] = v;
            }
        }
    }
    fn get_param(&self, k: usize) -> f32 {
        self.param_port.get(k).map(|&p| self.ctl[p as usize]).unwrap_or(0.0)
    }
    fn latency(&self) -> i32 {
        match self.latency_port {
            Some(p) if (p as usize) < self.ctl.len() => {
                let v = self.ctl[p as usize];
                if v.is_finite() && v >= 0.0 && v < 1.0e7 { v as i32 } else { -1 }
            }
            _ => 0,
        }
    }
    fn audio_io(&self) -> (usize, usize) {
        (self.audio_in.len(), self.audio_out.len())
    }
    fn activate(&mut self) {
        if !self.active {
            if let Some(f) = self.desc().activate {
                unsafe { f((*self.inst).handle) };
            }
            self.active = true;
        }
    }
    fn deactivate(&mut self) {
        if self.active {
            if let Some(f) = self.desc().deactivate {
                unsafe { f((*self.inst).handle) };
            }
            self.active = false;
        }
    }
    fn run(&mut self, ins: &[*const f32], outs: &[*mut f32], n: usize) {
        // No allocation here: indices, not iterators over a cloned list.
        for k in 0..self.audio_in.len() {
            let port = self.audio_in[k];
            let p = ins.get(k).copied().unwrap_or(self.zero.as_ptr()) as P;
            self.connect(port, p);
        }
        for k in 0..self.audio_out.len() {
            let port = self.audio_out[k];
            let p = match outs.get(k) {
                Some(&o) if !o.is_null() => o as P,
                _ => self.scratch[port as usize].as_mut_ptr() as P,
            };
            self.connect(port, p);
        }
        // Atom outputs: a chunk of the whole capacity (the plugin writes its sequence into it). Atom inputs keep what
        // was staged since the last run (interface messages, atoms.rs) and are emptied once it has been read.
        for a in self.atoms.iter_mut() {
            a.reset_out();
        }
        unsafe { (self.desc().run)((*self.inst).handle, n as u32) };
        for a in self.atoms.iter_mut() {
            a.ran();
            a.reset_in();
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
        let mut s = String::from(STATE_MAGIC_V2);
        s.push('\n');
        for (k, p) in self.params.iter().enumerate() {
            if !p.is_output() {
                s.push_str(&format!("{}={}\n", p.symbol, self.get_param(k)));
            }
        }
        if !self.state.is_null() {
            let mut ctx = SaveCtx { props: Vec::new(), bytes: 0, refused: Vec::new() };
            let st = unsafe {
                ((*self.state).save)((*self.inst).handle, state_store, &mut ctx as *mut SaveCtx as P,
                                     LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE, self._feature_ptrs.as_ptr())
            };
            if st != LV2_STATE_SUCCESS {
                return Err(match ctx.refused.first() {
                    Some(k) => format!("plugin state property is not plain data: {}", k),
                    None => format!("plugin state save failed (status {})", st),
                });
            }
            s.push_str(STATE_PROPS);
            s.push('\n');
            for p in &ctx.props {
                if p.key.contains(['\t', '\n']) || p.ty.contains(['\t', '\n']) {
                    return Err("plugin state key or type URI with a tab or newline".into());
                }
                s.push_str(&format!("{}\t{}\t{}\t{}\n", p.key, p.ty, p.flags, b64_encode(&p.value)));
            }
        }
        Ok(s.into_bytes())
    }
    fn restore_state(&mut self, s: &[u8]) -> Result<(), String> {
        let t = std::str::from_utf8(s).map_err(|_| "state is not UTF-8".to_string())?;
        let mut lines = t.lines();
        match lines.next() {
            Some(STATE_MAGIC_V1) | Some(STATE_MAGIC_V2) => {}
            _ => return Err("unknown state format".into()),
        }
        let mut props: Option<RestoreCtx> = None;
        for line in lines {
            if line == STATE_PROPS {
                props = Some(RestoreCtx { props: Vec::new() });
                continue;
            }
            if let Some(ctx) = props.as_mut() {
                let f: Vec<&str> = line.splitn(4, '\t').collect();
                if f.len() != 4 {
                    return Err("bad state property line".into());
                }
                let flags: u32 = f[2].parse().map_err(|_| "bad state property flags".to_string())?;
                let v = b64_decode(f[3]).ok_or_else(|| "bad state property value".to_string())?;
                ctx.props.push((urid_of(f[0]), urid_of(f[1]), flags & (LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE), v));
                continue;
            }
            if let Some((k, v)) = line.split_once('=') {
                let v: f32 = v.parse().map_err(|_| format!("bad value for {}", k))?;
                if let Some(i) = self.params.iter().position(|x| x.symbol == k && !x.is_output()) {
                    let v = self.params[i].clamp(v);
                    self.set_param(i, v);
                }
            }
        }
        // Properties saved from a plugin with a state interface. The same plugin without it any more (another
        // version): its control values are restored, its internal data cannot be — not an error.
        if let (Some(ctx), false) = (props.as_ref(), self.state.is_null()) {
            let st = unsafe {
                ((*self.state).restore)((*self.inst).handle, state_retrieve, ctx as *const RestoreCtx as P,
                                        LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE, self._feature_ptrs.as_ptr())
            };
            if st != LV2_STATE_SUCCESS {
                return Err(format!("plugin state restore failed (status {})", st));
            }
        }
        Ok(())
    }
}

/// One installed plugin, as the catalogue shows it. `usable` = the host can run it as a console insert;
/// otherwise `reason` says why (a code, translated by the interface).
pub struct Listed {
    pub uri: String,
    pub name: String,
    pub class: String,
    /// EVERY rdf:type the plugin declares (full URIs, in lilv's order). `class` alone is useless for sorting:
    /// lilv only resolves a class it has the hierarchy of (lv2core's own bundle), absent from LV2_PATH, so every
    /// plugin comes back as plain "Plugin" — the console classifies from this list (src/plugin_catalog.py).
    pub classes: Vec<String>,
    /// lv2:binary as a file URI: the console checks its shared-library dependencies (missing_library).
    pub library: String,
    pub audio_in: usize,
    pub audio_out: usize,
    pub controls: usize,
    pub usable: bool,
    pub reason: &'static str,
    pub missing: Vec<String>,
}

/// Installed LV2 plugins (bundles under LV2_PATH). Runs INSIDE the sandbox, like a load: listing reads
/// third-party Turtle files, and lilv's parser is code we do not want to trust with the container either.
pub fn list() -> Result<Vec<Listed>, (u32, String)> {
    let w = world()?;
    let l = &w.l;
    let all = unsafe { (l.get_all_plugins)(w.world) };
    let c = |s: &str| w.uri(&format!("{}{}", LV2_CORE, s));
    let (c_in, c_ctl, c_audio) = (c("InputPort"), c("ControlPort"), c("AudioPort"));
    let rdf_type = w.uri(RDF_TYPE);
    let mut out = Vec::new();
    let mut it = unsafe { (l.plugins_begin)(all) };
    while !unsafe { (l.plugins_is_end)(all, it) } {
        let plugin = unsafe { (l.plugins_get)(all, it) };
        it = unsafe { (l.plugins_next)(all, it) };
        let uri = w.s(unsafe { (l.plugin_get_uri)(plugin) });
        let name_node = Node(unsafe { (l.plugin_get_name)(plugin) }, w);
        let name = w.s(name_node.0);
        let cls = unsafe { (l.plugin_get_class)(plugin) };
        let class = if cls.is_null() { String::new() } else { w.s(unsafe { (l.class_get_label)(cls) }) };
        let mut classes = Vec::new();
        let types = unsafe { (l.plugin_get_value)(plugin, rdf_type.0) };   // owned: freed below
        if !types.is_null() {
            let mut ti = unsafe { (l.nodes_begin)(types) };
            while !unsafe { (l.nodes_is_end)(types, ti) } && classes.len() < 32 {
                let t = w.s(unsafe { (l.nodes_get)(types, ti) });
                if !t.is_empty() && !classes.contains(&t) {
                    classes.push(t);
                }
                ti = unsafe { (l.nodes_next)(types, ti) };
            }
            unsafe { (l.nodes_free)(types) };
        }
        let library = w.s(unsafe { (l.plugin_get_library_uri)(plugin) });  // not owned (lilv.h)
        let n = unsafe { (l.num_ports)(plugin) };
        let (mut ai, mut ao, mut ctl) = (0usize, 0usize, 0usize);
        for i in 0..n {
            let port = unsafe { (l.port_by_index)(plugin, i) };
            let is = |cls: &Node| unsafe { (l.port_is_a)(plugin, port, cls.0) };
            if is(&c_audio) {
                if is(&c_in) { ai += 1 } else { ao += 1 }
            } else if is(&c_ctl) && is(&c_in) {
                ctl += 1;
            }
        }
        let mut missing = Vec::new();
        let req = unsafe { (l.required_features)(plugin) };
        if !req.is_null() {
            let mut fi = unsafe { (l.nodes_begin)(req) };
            while !unsafe { (l.nodes_is_end)(req, fi) } {
                let f = w.s(unsafe { (l.nodes_get)(req, fi) });
                if !PROVIDED.contains(&f.as_str()) && !ADAPTABLE.contains(&f.as_str()) {
                    missing.push(f);
                }
                fi = unsafe { (l.nodes_next)(req, fi) };
            }
            unsafe { (l.nodes_free)(req) };
        }
        let reason = if ai == 0 || ao == 0 {
            "no_audio_io"
        } else if ai > MAX_AUDIO || ao > MAX_AUDIO {
            "too_many_audio_ports"
        } else if !missing.is_empty() {
            "missing_feature"
        } else if ctl > MAXP {
            "too_many_controls"
        } else {
            ""
        };
        out.push(Listed { uri, name, class, classes, library, audio_in: ai, audio_out: ao, controls: ctl, usable: reason.is_empty(),
                          reason, missing });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

const NS_UNITS: &str = "http://lv2plug.in/ns/extensions/units#";
const NS_PG: &str = "http://lv2plug.in/ns/ext/port-groups#";
const RDFS_LABEL: &str = "http://www.w3.org/2000/01/rdf-schema#label";
/// Namespaces shortened in the output (a property / designation is sent as "lv2:toggled", "pprops:logarithmic"…).
const SHORT: &[(&str, &str)] = &[
    ("http://lv2plug.in/ns/lv2core#", "lv2:"), ("http://lv2plug.in/ns/ext/port-props#", "pprops:"),
    ("http://lv2plug.in/ns/ext/port-groups#", "pg:"), ("http://lv2plug.in/ns/extensions/units#", "units:"),
    ("http://lv2plug.in/ns/ext/parameters#", "param:"),
];

fn short(u: &str) -> String {
    for (ns, p) in SHORT {
        if let Some(rest) = u.strip_prefix(ns) {
            return format!("{}{}", p, rest);
        }
    }
    u.to_string()
}

/// `describe`: what the plugin declares about its CONTROL ports beyond what the shared segment carries —
/// properties (toggled, integer, enumeration, logarithmic, notOnGUI, expensive…), scale points (named values),
/// unit, port group, designation (lv2:enabled = bypass…). One JSON object, read INSIDE the sandbox (third-party
/// Turtle, like `list`). Display only: bounds and values stay those of the segment (checked by engine and host).
pub fn describe(uri: &str) -> Result<String, (u32, String)> {
    let w = world()?;
    let l = &w.l;
    let un = w.uri(uri);
    let plugin = unsafe { (l.plugins_get_by_uri)((l.get_all_plugins)(w.world), un.0) };
    if plugin.is_null() {
        return Err((ST_ERR_NOT_FOUND, format!("LV2 plugin not installed: {}", uri)));
    }
    let jesc = crate::jesc;
    let c = |s: &str| w.uri(&format!("{}{}", LV2_CORE, s));
    let (c_in, c_ctl) = (c("InputPort"), c("ControlPort"));
    let (p_desig, p_symbol) = (c("designation"), c("symbol"));
    let p_unit = w.uri(&format!("{}unit", NS_UNITS));
    let p_usym = w.uri(&format!("{}symbol", NS_UNITS));
    let p_group = w.uri(&format!("{}group", NS_PG));
    let p_sco = w.uri(&format!("{}sideChainOf", NS_PG));
    let p_main = w.uri(&format!("{}mainInput", NS_PG));
    let p_label = w.uri(RDFS_LABEL);
    // a LilvNodes collection -> strings (the collection is freed)
    let nodes_str = |ns: P| -> Vec<String> {
        let mut v = Vec::new();
        if ns.is_null() {
            return v;
        }
        let mut it = unsafe { (l.nodes_begin)(ns) };
        while !unsafe { (l.nodes_is_end)(ns, it) } {
            v.push(w.s(unsafe { (l.nodes_get)(ns, it) }));
            it = unsafe { (l.nodes_next)(ns, it) };
        }
        unsafe { (l.nodes_free)(ns) };
        v
    };
    let get1 = |subj: P, pred: &Node| -> String {
        if subj.is_null() {
            return String::new();
        }
        let n = Node(unsafe { (l.world_get)(w.world, subj, pred.0, std::ptr::null_mut()) }, w);
        w.s(n.0)
    };
    let mut groups: Vec<(String, String)> = Vec::new();
    let mut ports: Vec<String> = Vec::new();
    let n = unsafe { (l.num_ports)(plugin) };
    let (mut mins, mut maxs, mut defs) = (vec![f32::NAN; n as usize], vec![f32::NAN; n as usize], vec![f32::NAN; n as usize]);
    unsafe { (l.port_ranges_float)(plugin, mins.as_mut_ptr(), maxs.as_mut_ptr(), defs.as_mut_ptr()) };
    let num = |v: f32| if v.is_finite() { format!("{}", v) } else { "null".to_string() };
    for i in 0..n {
        let port = unsafe { (l.port_by_index)(plugin, i) };
        if !unsafe { (l.port_is_a)(plugin, port, c_ctl.0) } {
            continue;
        }
        let input = unsafe { (l.port_is_a)(plugin, port, c_in.0) };
        let symbol = w.s(unsafe { (l.port_get_symbol)(plugin, port) });
        let name_node = Node(unsafe { (l.port_get_name)(plugin, port) }, w);
        let name = w.s(name_node.0);
        let props: Vec<String> = nodes_str(unsafe { (l.port_get_properties)(plugin, port) })
            .iter().take(32).map(|u| format!("\"{}\"", jesc(&short(u)))).collect();
        let desig = Node(unsafe { (l.port_get)(plugin, port, p_desig.0) }, w);
        let group = Node(unsafe { (l.port_get)(plugin, port, p_group.0) }, w);
        let unit = Node(unsafe { (l.port_get)(plugin, port, p_unit.0) }, w);
        let (unit_id, unit_sym, unit_label) = if unit.0.is_null() {
            (String::new(), String::new(), String::new())
        } else {
            let id = if unsafe { (l.node_is_uri)(unit.0) } { short(&w.s(unit.0)) } else { String::new() };
            (id, get1(unit.0, &p_usym), get1(unit.0, &p_label))
        };
        let mut scale = Vec::new();
        let sps = unsafe { (l.port_get_scale_points)(plugin, port) };
        if !sps.is_null() {
            let mut it = unsafe { (l.scale_points_begin)(sps) };
            while !unsafe { (l.scale_points_is_end)(sps, it) } && scale.len() < 128 {
                let sp = unsafe { (l.scale_points_get)(sps, it) };
                let v = unsafe { (l.node_as_float)((l.scale_point_get_value)(sp)) };
                let lab = w.s(unsafe { (l.scale_point_get_label)(sp) });
                if v.is_finite() {
                    scale.push(format!("[{},\"{}\"]", v, jesc(&lab)));
                }
                it = unsafe { (l.scale_points_next)(sps, it) };
            }
            unsafe { (l.scale_points_free)(sps) };
        }
        let g = w.s(group.0);
        if !g.is_empty() && !groups.iter().any(|(k, _)| *k == g) {
            let body = format!("\"{}\":{{\"label\":\"{}\",\"symbol\":\"{}\",\"side_chain_of\":\"{}\"}}", jesc(&g),
                               jesc(&get1(group.0, &p_label)), jesc(&get1(group.0, &p_symbol)), jesc(&get1(group.0, &p_sco)));
            groups.push((g.clone(), body));
        }
        let k = i as usize;
        ports.push(format!("{{\"index\":{},\"symbol\":\"{}\",\"name\":\"{}\",\"min\":{},\"max\":{},\"default\":{},\"output\":{},\
                            \"props\":[{}],\"designation\":\"{}\",\"group\":\"{}\",\"unit\":\"{}\",\"unit_symbol\":\"{}\",\
                            \"unit_label\":\"{}\",\"scale\":[{}]}}",
                           i, jesc(&symbol), jesc(&name), num(mins[k]), num(maxs[k]), num(defs[k]), !input, props.join(","),
                           jesc(&short(&w.s(desig.0))), jesc(&g),
                           jesc(&unit_id), jesc(&unit_sym), jesc(&unit_label), scale.join(",")));
    }
    let mains: Vec<String> = nodes_str(unsafe { (l.plugin_get_value)(plugin, p_main.0) })
        .iter().map(|m| format!("\"{}\"", jesc(m))).collect();
    let gs: Vec<String> = groups.into_iter().map(|(_, b)| b).collect();
    Ok(format!("{{\"uri\":\"{}\",\"main_input\":[{}],\"groups\":{{{}}},\"ports\":[{}]}}", jesc(uri), mains.join(","),
               gs.join(","), ports.join(",")))
}
