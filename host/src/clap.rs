// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// CLAP plugins (CLever Audio Plug-in, https://github.com/free-audio/clap, MIT — Copyright (c) 2021 Alexandre
// BIQUE). CLAP is a C ABI made of plain structs and function pointers: the few structs the host needs are
// written here by hand from the published headers (clap 1.2.x: entry.h, factory/plugin-factory.h, plugin.h,
// host.h, process.h, events.h, audio-buffer.h, stream.h, ext/params.h, ext/latency.h, ext/state.h,
// ext/audio-ports.h, ext/log.h, ext/thread-check.h) — no header nor library to build against, like the rest of
// the host. Loaded AFTER the sandbox (host.rs), like LV2: a .clap file is a third-party shared object.
//
// Threads. CLAP tells a main thread from an audio thread. The host has ONE serving thread: it is the audio
// thread while it is inside start_processing / process / stop_processing (the thread-check extension says so),
// the main thread the rest of the time — instantiation, activation, parameter flush while inactive, state,
// latency query, on_main_thread, all done between blocks (idle()), never inside the engine's wait.
//
// Parameters. A parameter = one console control: symbol `p<id>` (the CLAP id is stable across versions),
// plain value, bounds, default. STEPPED -> integer, STEPPED 0..1 -> toggle, IS_ENUM -> enumeration (the named
// values come from value_to_text, in `describe`), READONLY -> output (a meter), HIDDEN -> not on the generic
// view. The BYPASS parameter is not exposed: the console's bypass is the chip, the plugin's own one stays off.
// Changes reach the plugin as CLAP_EVENT_PARAM_VALUE events of the next process() (preallocated, no allocation),
// or through params.flush() while the plugin is inactive. Values the plugin changes itself come back as output
// events (and, for read-only ones, from get_value between blocks).
//
// Latency: clap.latency get(), re-read when the plugin calls host latency.changed(). State: clap.state
// save/load, wrapped with the control values (see save_state).
#![allow(non_camel_case_types)]

use crate::plugin::{self, DescParam, Listed, ParamInfo, Plugin, MAX_AUDIO};
use crate::shm::*;
use crate::sys;
use std::os::raw::{c_char, c_void};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

type P = *mut c_void;

const CLAP_PLUGIN_FACTORY_ID: &[u8] = b"clap.plugin-factory\0";
const EXT_PARAMS: &[u8] = b"clap.params\0";
const EXT_LATENCY: &[u8] = b"clap.latency\0";
const EXT_STATE: &[u8] = b"clap.state\0";
const EXT_AUDIO_PORTS: &[u8] = b"clap.audio-ports\0";
const EXT_LOG: &[u8] = b"clap.log\0";
const EXT_THREAD_CHECK: &[u8] = b"clap.thread-check\0";

const PARAM_IS_STEPPED: u32 = 1 << 0;
const PARAM_IS_HIDDEN: u32 = 1 << 2;
const PARAM_IS_READONLY: u32 = 1 << 3;
const PARAM_IS_BYPASS: u32 = 1 << 4;
const PARAM_IS_ENUM: u32 = 1 << 16;
const AUDIO_PORT_IS_MAIN: u32 = 1 << 0;
const EVENT_PARAM_VALUE: u16 = 5;
const PROCESS_ERROR: i32 = 0;
const NAME_SIZE: usize = 256;
const PATH_SIZE: usize = 1024;

const F_CALLBACK: u32 = 1;
const F_RESTART: u32 = 2;
const F_LATENCY: u32 = 4;
const F_RESCAN: u32 = 8;

const STATE_MAGIC: &str = "bobistudio-clap-state-1";
/// Output events kept per block (parameter values the plugin reports); beyond, dropped and counted.
const OUT_EVENTS: usize = 1024;
/// Read-only parameters (meters) are re-read every this many blocks, between blocks.
const READONLY_EVERY: u32 = 4;
/// Messages the plugin may log through the host before the host stops relaying them.
const LOG_MAX: u32 = 200;

#[repr(C)]
#[derive(Clone, Copy)]
struct ClapVersion {
    major: u32,
    minor: u32,
    revision: u32,
}
const CLAP_VERSION: ClapVersion = ClapVersion { major: 1, minor: 2, revision: 0 };

#[repr(C)]
struct ClapEntry {
    clap_version: ClapVersion,
    init: Option<unsafe extern "C" fn(*const c_char) -> bool>,
    deinit: Option<unsafe extern "C" fn()>,
    get_factory: Option<unsafe extern "C" fn(*const c_char) -> *const c_void>,
}

#[repr(C)]
struct ClapFactory {
    get_plugin_count: Option<unsafe extern "C" fn(*const ClapFactory) -> u32>,
    get_plugin_descriptor: Option<unsafe extern "C" fn(*const ClapFactory, u32) -> *const ClapDescriptor>,
    create_plugin: Option<unsafe extern "C" fn(*const ClapFactory, *const ClapHost, *const c_char) -> *const ClapPlugin>,
}

#[repr(C)]
struct ClapDescriptor {
    clap_version: ClapVersion,
    id: *const c_char,
    name: *const c_char,
    vendor: *const c_char,
    url: *const c_char,
    manual_url: *const c_char,
    support_url: *const c_char,
    version: *const c_char,
    description: *const c_char,
    features: *const *const c_char,
}

#[repr(C)]
struct ClapPlugin {
    desc: *const ClapDescriptor,
    plugin_data: P,
    init: Option<unsafe extern "C" fn(*const ClapPlugin) -> bool>,
    destroy: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    activate: Option<unsafe extern "C" fn(*const ClapPlugin, f64, u32, u32) -> bool>,
    deactivate: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    start_processing: Option<unsafe extern "C" fn(*const ClapPlugin) -> bool>,
    stop_processing: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    reset: Option<unsafe extern "C" fn(*const ClapPlugin)>,
    process: Option<unsafe extern "C" fn(*const ClapPlugin, *const ClapProcess) -> i32>,
    get_extension: Option<unsafe extern "C" fn(*const ClapPlugin, *const c_char) -> *const c_void>,
    on_main_thread: Option<unsafe extern "C" fn(*const ClapPlugin)>,
}

#[repr(C)]
struct ClapHost {
    clap_version: ClapVersion,
    host_data: P,
    name: *const c_char,
    vendor: *const c_char,
    url: *const c_char,
    version: *const c_char,
    get_extension: unsafe extern "C" fn(*const ClapHost, *const c_char) -> *const c_void,
    request_restart: unsafe extern "C" fn(*const ClapHost),
    request_process: unsafe extern "C" fn(*const ClapHost),
    request_callback: unsafe extern "C" fn(*const ClapHost),
}

#[repr(C)]
struct EvHeader {
    size: u32,
    time: u32,
    space_id: u16,
    ty: u16,
    flags: u32,
}

#[repr(C)]
struct EvParamValue {
    header: EvHeader,
    param_id: u32,
    cookie: P,
    note_id: i32,
    port_index: i16,
    channel: i16,
    key: i16,
    value: f64,
}

#[repr(C)]
struct InEvents {
    ctx: P,
    size: unsafe extern "C" fn(*const InEvents) -> u32,
    get: unsafe extern "C" fn(*const InEvents, u32) -> *const EvHeader,
}

#[repr(C)]
struct OutEvents {
    ctx: P,
    try_push: unsafe extern "C" fn(*const OutEvents, *const EvHeader) -> bool,
}

#[repr(C)]
struct AudioBuffer {
    data32: *mut *mut f32,
    data64: *mut *mut f64,
    channel_count: u32,
    latency: u32,
    constant_mask: u64,
}

#[repr(C)]
struct ClapProcess {
    steady_time: i64,
    frames_count: u32,
    transport: *const c_void,
    audio_inputs: *const AudioBuffer,
    audio_outputs: *mut AudioBuffer,
    audio_inputs_count: u32,
    audio_outputs_count: u32,
    in_events: *const InEvents,
    out_events: *const OutEvents,
}

#[repr(C)]
struct ParamInfoC {
    id: u32,
    flags: u32,
    cookie: P,
    name: [u8; NAME_SIZE],
    module: [u8; PATH_SIZE],
    min_value: f64,
    max_value: f64,
    default_value: f64,
}

#[repr(C)]
struct PluginParams {
    count: Option<unsafe extern "C" fn(*const ClapPlugin) -> u32>,
    get_info: Option<unsafe extern "C" fn(*const ClapPlugin, u32, *mut ParamInfoC) -> bool>,
    get_value: Option<unsafe extern "C" fn(*const ClapPlugin, u32, *mut f64) -> bool>,
    value_to_text: Option<unsafe extern "C" fn(*const ClapPlugin, u32, f64, *mut c_char, u32) -> bool>,
    text_to_value: Option<unsafe extern "C" fn(*const ClapPlugin, u32, *const c_char, *mut f64) -> bool>,
    flush: Option<unsafe extern "C" fn(*const ClapPlugin, *const InEvents, *const OutEvents)>,
}

#[repr(C)]
struct PluginLatency {
    get: Option<unsafe extern "C" fn(*const ClapPlugin) -> u32>,
}

#[repr(C)]
struct IStream {
    ctx: P,
    read: unsafe extern "C" fn(*const IStream, P, u64) -> i64,
}

#[repr(C)]
struct OStream {
    ctx: P,
    write: unsafe extern "C" fn(*const OStream, *const c_void, u64) -> i64,
}

#[repr(C)]
struct PluginState {
    save: Option<unsafe extern "C" fn(*const ClapPlugin, *const OStream) -> bool>,
    load: Option<unsafe extern "C" fn(*const ClapPlugin, *const IStream) -> bool>,
}

#[repr(C)]
struct AudioPortInfo {
    id: u32,
    name: [u8; NAME_SIZE],
    flags: u32,
    channel_count: u32,
    port_type: *const c_char,
    in_place_pair: u32,
}

#[repr(C)]
struct PluginAudioPorts {
    count: Option<unsafe extern "C" fn(*const ClapPlugin, bool) -> u32>,
    get: Option<unsafe extern "C" fn(*const ClapPlugin, u32, bool, *mut AudioPortInfo) -> bool>,
}

// --- host extensions (static tables of function pointers) ---
#[repr(C)]
struct HostLog {
    log: unsafe extern "C" fn(*const ClapHost, i32, *const c_char),
}
#[repr(C)]
struct HostThreadCheck {
    is_main_thread: unsafe extern "C" fn(*const ClapHost) -> bool,
    is_audio_thread: unsafe extern "C" fn(*const ClapHost) -> bool,
}
#[repr(C)]
struct HostLatency {
    changed: unsafe extern "C" fn(*const ClapHost),
}
#[repr(C)]
struct HostParams {
    rescan: unsafe extern "C" fn(*const ClapHost, u32),
    clear: unsafe extern "C" fn(*const ClapHost, u32, u32),
    request_flush: unsafe extern "C" fn(*const ClapHost),
}
#[repr(C)]
struct HostState {
    mark_dirty: unsafe extern "C" fn(*const ClapHost),
}
#[repr(C)]
struct HostAudioPorts {
    is_rescan_flag_supported: unsafe extern "C" fn(*const ClapHost, u32) -> bool,
    rescan: unsafe extern "C" fn(*const ClapHost, u32),
}

/// Our side of one plugin instance: the clap_host it was given (host_data points back here) and the flags it
/// raised from any thread, read by idle() on the main thread.
#[repr(C)]
struct HostBox {
    host: ClapHost,
    flags: AtomicU32,
    audio: AtomicBool,
}

static LOGGED: AtomicU32 = AtomicU32::new(0);

unsafe fn hb(h: *const ClapHost) -> Option<&'static HostBox> {
    if h.is_null() || (*h).host_data.is_null() {
        return None;
    }
    Some(&*((*h).host_data as *const HostBox))
}

unsafe extern "C" fn host_log(_h: *const ClapHost, sev: i32, msg: *const c_char) {
    let n = LOGGED.fetch_add(1, Ordering::Relaxed);
    if n < LOG_MAX {
        sys::elog(&format!("clap plugin log [{}]: {}", sev, plugin::cptr(msg)));
    } else if n == LOG_MAX {
        sys::elog("clap plugin log: further messages dropped");
    }
}
unsafe extern "C" fn host_is_main(h: *const ClapHost) -> bool {
    hb(h).map(|b| !b.audio.load(Ordering::Relaxed)).unwrap_or(true)
}
unsafe extern "C" fn host_is_audio(h: *const ClapHost) -> bool {
    hb(h).map(|b| b.audio.load(Ordering::Relaxed)).unwrap_or(false)
}
unsafe extern "C" fn host_latency_changed(h: *const ClapHost) {
    if let Some(b) = hb(h) {
        b.flags.fetch_or(F_LATENCY, Ordering::AcqRel);
    }
}
unsafe extern "C" fn host_params_rescan(h: *const ClapHost, _flags: u32) {
    if let Some(b) = hb(h) {
        b.flags.fetch_or(F_RESCAN, Ordering::AcqRel);
    }
}
unsafe extern "C" fn host_params_clear(_h: *const ClapHost, _id: u32, _flags: u32) {}
unsafe extern "C" fn host_params_flush(_h: *const ClapHost) {} // the console processes every block anyway
unsafe extern "C" fn host_mark_dirty(_h: *const ClapHost) {}
unsafe extern "C" fn host_ports_flag(_h: *const ClapHost, _f: u32) -> bool {
    false
}
unsafe extern "C" fn host_ports_rescan(_h: *const ClapHost, _f: u32) {}
unsafe extern "C" fn host_request_restart(h: *const ClapHost) {
    if let Some(b) = hb(h) {
        b.flags.fetch_or(F_RESTART, Ordering::AcqRel);
    }
}
unsafe extern "C" fn host_request_process(_h: *const ClapHost) {} // always processing
unsafe extern "C" fn host_request_callback(h: *const ClapHost) {
    if let Some(b) = hb(h) {
        b.flags.fetch_or(F_CALLBACK, Ordering::AcqRel);
    }
}

static H_LOG: HostLog = HostLog { log: host_log };
static H_THREAD: HostThreadCheck = HostThreadCheck { is_main_thread: host_is_main, is_audio_thread: host_is_audio };
static H_LATENCY: HostLatency = HostLatency { changed: host_latency_changed };
static H_PARAMS: HostParams = HostParams { rescan: host_params_rescan, clear: host_params_clear, request_flush: host_params_flush };
static H_STATE: HostState = HostState { mark_dirty: host_mark_dirty };
static H_PORTS: HostAudioPorts = HostAudioPorts { is_rescan_flag_supported: host_ports_flag, rescan: host_ports_rescan };

unsafe extern "C" fn host_get_extension(_h: *const ClapHost, id: *const c_char) -> *const c_void {
    if id.is_null() {
        return std::ptr::null();
    }
    let s = std::ffi::CStr::from_ptr(id).to_bytes_with_nul();
    if s == EXT_LOG {
        &H_LOG as *const HostLog as *const c_void
    } else if s == EXT_THREAD_CHECK {
        &H_THREAD as *const HostThreadCheck as *const c_void
    } else if s == EXT_LATENCY {
        &H_LATENCY as *const HostLatency as *const c_void
    } else if s == EXT_PARAMS {
        &H_PARAMS as *const HostParams as *const c_void
    } else if s == EXT_STATE {
        &H_STATE as *const HostState as *const c_void
    } else if s == EXT_AUDIO_PORTS {
        &H_PORTS as *const HostAudioPorts as *const c_void
    } else {
        std::ptr::null() // gui, timer, posix-fd, note-ports…: not offered, a CLAP plugin must cope
    }
}

fn new_host() -> Box<HostBox> {
    let mut b = Box::new(HostBox {
        host: ClapHost {
            clap_version: CLAP_VERSION,
            host_data: std::ptr::null_mut(),
            name: b"Bobi.Studio audio console\0".as_ptr() as *const c_char,
            vendor: b"BOBI SAS\0".as_ptr() as *const c_char,
            url: b"https://bob-i.tv\0".as_ptr() as *const c_char,
            version: b"1.0\0".as_ptr() as *const c_char,
            get_extension: host_get_extension,
            request_restart: host_request_restart,
            request_process: host_request_process,
            request_callback: host_request_callback,
        },
        flags: AtomicU32::new(0),
        audio: AtomicBool::new(false),
    });
    let p = &mut *b as *mut HostBox as P;
    b.host.host_data = p;
    b
}

// --- event lists (preallocated) ---
struct InQueue {
    evs: Vec<EvParamValue>,
    n: usize,
}

unsafe extern "C" fn in_size(l: *const InEvents) -> u32 {
    let q = &*((*l).ctx as *const InQueue);
    q.n as u32
}
unsafe extern "C" fn in_get(l: *const InEvents, i: u32) -> *const EvHeader {
    let q = &*((*l).ctx as *const InQueue);
    if (i as usize) < q.n { &q.evs[i as usize].header } else { std::ptr::null() }
}

struct OutQueue {
    got: Vec<(u32, f64)>,
    dropped: u64,
}

unsafe extern "C" fn out_push(l: *const OutEvents, e: *const EvHeader) -> bool {
    if l.is_null() || e.is_null() {
        return false;
    }
    let q = &mut *((*l).ctx as *mut OutQueue);
    let h = &*e;
    if h.space_id == 0 && h.ty == EVENT_PARAM_VALUE && h.size as usize >= std::mem::size_of::<EvParamValue>() {
        if q.got.len() >= OUT_EVENTS {
            q.dropped += 1;
            return false;
        }
        let ev = &*(e as *const EvParamValue);
        q.got.push((ev.param_id, ev.value)); // capacity reserved: no allocation
    }
    true
}

// --- streams (state) ---
struct WBuf(Vec<u8>);
unsafe extern "C" fn ostream_write(s: *const OStream, buf: *const c_void, size: u64) -> i64 {
    let w = &mut *((*s).ctx as *mut WBuf);
    if buf.is_null() || w.0.len() as u64 + size > STATE_MAX as u64 {
        return -1;
    }
    w.0.extend_from_slice(std::slice::from_raw_parts(buf as *const u8, size as usize));
    size as i64
}
struct RBuf<'a> {
    data: &'a [u8],
    pos: usize,
}
unsafe extern "C" fn istream_read(s: *const IStream, buf: P, size: u64) -> i64 {
    let r = &mut *((*s).ctx as *mut RBuf);
    if buf.is_null() {
        return -1;
    }
    let n = (r.data.len() - r.pos).min(size as usize);
    std::ptr::copy_nonoverlapping(r.data.as_ptr().add(r.pos), buf as *mut u8, n);
    r.pos += n;
    n as i64
}

// --- modules: a .clap file is initialised once per process ---
struct Module {
    path: String,
    entry: *const ClapEntry,
    factory: *const ClapFactory,
}
unsafe impl Send for Module {}

static MODULES: Mutex<Vec<Module>> = Mutex::new(Vec::new());

fn module(path: &str) -> Result<(*const ClapEntry, *const ClapFactory), (u32, String)> {
    let mut g = MODULES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(m) = g.iter().find(|m| m.path == path) {
        return Ok((m.entry, m.factory));
    }
    let h = plugin::dl_open(path).map_err(|e| (ST_ERR_INSTANTIATE, format!("cannot load {}: {}", path, e)))?;
    let entry = plugin::dl_sym(h, "clap_entry") as *const ClapEntry;
    if entry.is_null() {
        return Err((ST_ERR_INSTANTIATE, format!("{}: no clap_entry symbol (not a CLAP plugin)", path)));
    }
    let e = unsafe { &*entry };
    if e.clap_version.major < 1 {
        return Err((ST_ERR_FEATURE, format!("{}: CLAP {}.{} before 1.0 (unstable ABI)", path, e.clap_version.major,
                                            e.clap_version.minor)));
    }
    let (init, get_factory) = match (e.init, e.get_factory) {
        (Some(i), Some(g)) => (i, g),
        _ => return Err((ST_ERR_INSTANTIATE, format!("{}: incomplete clap_entry", path))),
    };
    let cpath = sys::cstr(path);
    if !unsafe { init(cpath.as_ptr()) } {
        return Err((ST_ERR_INSTANTIATE, format!("{}: clap_entry.init refused", path)));
    }
    let factory = unsafe { get_factory(CLAP_PLUGIN_FACTORY_ID.as_ptr() as *const c_char) } as *const ClapFactory;
    if factory.is_null() {
        return Err((ST_ERR_INSTANTIATE, format!("{}: no plugin factory", path)));
    }
    g.push(Module { path: path.to_string(), entry, factory });
    Ok((entry, factory))
}

fn descriptors(factory: *const ClapFactory) -> Vec<*const ClapDescriptor> {
    let f = unsafe { &*factory };
    let (count, get) = match (f.get_plugin_count, f.get_plugin_descriptor) {
        (Some(c), Some(g)) => (c, g),
        _ => return Vec::new(),
    };
    let n = unsafe { count(factory) }.min(4096);
    (0..n).map(|i| unsafe { get(factory, i) }).filter(|d| !d.is_null()).collect()
}

fn features(d: &ClapDescriptor) -> Vec<String> {
    let mut v = Vec::new();
    if d.features.is_null() {
        return v;
    }
    for i in 0..64 {
        let p = unsafe { *d.features.add(i) };
        if p.is_null() {
            break;
        }
        v.push(plugin::cptr(p));
    }
    v
}

/// The file holding plugin `id`: the one the URI names, else (renamed or moved) every .clap of CLAP_PATH.
fn find(uri: &str) -> Result<(String, String), (u32, String)> {
    let (file, id) = plugin::split_uri(uri, "clap").ok_or((ST_ERR_NOT_FOUND, format!("bad CLAP URI {}", uri)))?;
    if let Some(p) = plugin::locate("CLAP_PATH", file) {
        return Ok((p, id.to_string()));
    }
    for (root, rel) in plugin::scan("CLAP_PATH", "clap") {
        let p = format!("{}/{}", root, rel);
        if let Ok((_, f)) = module(&p) {
            if descriptors(f).iter().any(|d| plugin::cptr(unsafe { (**d).id }) == id) {
                return Ok((p, id.to_string()));
            }
        }
    }
    Err((ST_ERR_NOT_FOUND, format!("CLAP plugin not installed: {}", uri)))
}

struct PInfo {
    id: u32,
    cookie: P,
    flags: u32,
    min: f64,
    max: f64,
    def: f64,
    name: String,
    module: String,
}

pub struct Clap {
    plugin: *const ClapPlugin,
    host: Box<HostBox>,
    params_ext: *const PluginParams,
    latency_ext: *const PluginLatency,
    state_ext: *const PluginState,
    rate: f64,
    info: Vec<PInfo>,      // exposed parameters, index k
    params: Vec<ParamInfo>,
    by_id: Vec<(u32, usize)>, // sorted
    vals: Vec<f32>,
    dirty: Vec<bool>,
    n_dirty: usize,
    readonly: Vec<usize>,
    // audio ports: (channels, main?) per port; main port index
    in_ports: Vec<u32>,
    out_ports: Vec<u32>,
    main_in: Option<usize>,
    main_out: Option<usize>,
    in_data: Vec<Vec<Vec<f32>>>,
    out_scratch: Vec<Vec<Vec<f32>>>,
    in_ptrs: Vec<Vec<*mut f32>>,
    out_ptrs: Vec<Vec<*mut f32>>,
    in_bufs: Vec<AudioBuffer>,
    out_bufs: Vec<AudioBuffer>,
    inq: Box<InQueue>,
    outq: Box<OutQueue>,
    in_events: Box<InEvents>,
    out_events: Box<OutEvents>,
    active: bool,
    activate_failed: bool,
    steady: i64,
    lat: i32,
    blocks: u32,
    pub process_errors: u64,
}

impl Drop for Clap {
    fn drop(&mut self) {
        self.deactivate();
        if let Some(d) = unsafe { (*self.plugin).destroy } {
            unsafe { d(self.plugin) };
        }
    }
}

unsafe fn ext<T>(p: *const ClapPlugin, id: &[u8]) -> *const T {
    match (*p).get_extension {
        Some(g) => g(p, id.as_ptr() as *const c_char) as *const T,
        None => std::ptr::null(),
    }
}

fn ports(p: *const ClapPlugin, input: bool) -> (Vec<u32>, Option<usize>) {
    let ap: *const PluginAudioPorts = unsafe { ext(p, EXT_AUDIO_PORTS) };
    let mut v = Vec::new();
    let mut main = None;
    if ap.is_null() {
        return (v, None);
    }
    let a = unsafe { &*ap };
    let (count, get) = match (a.count, a.get) {
        (Some(c), Some(g)) => (c, g),
        _ => return (v, None),
    };
    let n = unsafe { count(p, input) }.min(16);
    for i in 0..n {
        let mut info: AudioPortInfo = unsafe { std::mem::zeroed() };
        if unsafe { get(p, i, input, &mut info) } {
            if main.is_none() && info.flags & AUDIO_PORT_IS_MAIN != 0 {
                main = Some(v.len());
            }
            v.push(info.channel_count.min(64));
        }
    }
    if main.is_none() && !v.is_empty() {
        main = Some(0);
    }
    (v, main)
}

/// Creates and initialises ONE instance (not activated).
fn instantiate(path: &str, id: &str, host: &HostBox) -> Result<*const ClapPlugin, (u32, String)> {
    let (_, factory) = module(path)?;
    let f = unsafe { &*factory };
    let create = f.create_plugin.ok_or((ST_ERR_INSTANTIATE, "factory without create_plugin".to_string()))?;
    let cid = sys::cstr(id);
    let p = unsafe { create(factory, &host.host, cid.as_ptr()) };
    if p.is_null() {
        return Err((ST_ERR_NOT_FOUND, format!("CLAP plugin {} not in {}", id, path)));
    }
    let init = unsafe { (*p).init };
    if !init.map(|i| unsafe { i(p) }).unwrap_or(false) {
        if let Some(d) = unsafe { (*p).destroy } {
            unsafe { d(p) };
        }
        return Err((ST_ERR_INSTANTIATE, format!("CLAP plugin {} refused init", id)));
    }
    Ok(p)
}

fn read_params(p: *const ClapPlugin) -> (Vec<PInfo>, *const PluginParams) {
    let pe: *const PluginParams = unsafe { ext(p, EXT_PARAMS) };
    let mut v = Vec::new();
    if pe.is_null() {
        return (v, pe);
    }
    let x = unsafe { &*pe };
    let (count, get_info) = match (x.count, x.get_info) {
        (Some(c), Some(g)) => (c, g),
        _ => return (v, pe),
    };
    let n = unsafe { count(p) }.min(4096);
    for i in 0..n {
        let mut pi: ParamInfoC = unsafe { std::mem::zeroed() };
        if !unsafe { get_info(p, i, &mut pi) } {
            continue;
        }
        let ok = |x: f64| x.is_finite();
        if !(ok(pi.min_value) && ok(pi.max_value) && ok(pi.default_value)) {
            continue;
        }
        v.push(PInfo { id: pi.id, cookie: pi.cookie, flags: pi.flags, min: pi.min_value, max: pi.max_value,
                       def: pi.default_value, name: plugin::cfield(&pi.name), module: plugin::cfield(&pi.module) });
    }
    (v, pe)
}

fn param_flags(pi: &PInfo) -> u32 {
    let mut f = 0;
    if pi.flags & PARAM_IS_READONLY != 0 {
        f |= PF_OUTPUT;
    }
    if pi.flags & PARAM_IS_STEPPED != 0 {
        f |= PF_INTEGER;
        if pi.min == 0.0 && pi.max == 1.0 {
            f |= PF_TOGGLED;
        }
    }
    if pi.flags & PARAM_IS_ENUM != 0 {
        f |= PF_ENUM;
    }
    f
}

pub fn make(uri: &str, rate: f64, _block: usize) -> Result<Clap, (u32, String)> {
    let (path, id) = find(uri)?;
    let host = new_host();
    let p = instantiate(&path, &id, &host)?;
    let (all, params_ext) = read_params(p);
    let info: Vec<PInfo> = all.into_iter().filter(|x| x.flags & PARAM_IS_BYPASS == 0).collect();
    let params: Vec<ParamInfo> = info.iter().map(|x| ParamInfo {
        symbol: format!("p{}", x.id), name: x.name.clone(), min: x.min as f32, max: x.max as f32, def: x.def as f32,
        flags: param_flags(x), index: x.id,
    }).collect();
    let mut by_id: Vec<(u32, usize)> = info.iter().enumerate().map(|(k, x)| (x.id, k)).collect();
    by_id.sort_unstable();
    let readonly = info.iter().enumerate().filter(|(_, x)| x.flags & PARAM_IS_READONLY != 0).map(|(k, _)| k).collect();
    let (in_ports, main_in) = ports(p, true);
    let (out_ports, main_out) = ports(p, false);
    let mk = |pp: &Vec<u32>| -> Vec<Vec<Vec<f32>>> { pp.iter().map(|&c| vec![vec![0.0f32; MAXB]; c as usize]).collect() };
    let mut in_data = mk(&in_ports);
    let mut out_scratch = mk(&out_ports);
    let in_ptrs: Vec<Vec<*mut f32>> = in_data.iter_mut().map(|chs| chs.iter_mut().map(|c| c.as_mut_ptr()).collect()).collect();
    let out_ptrs: Vec<Vec<*mut f32>> = out_scratch.iter_mut().map(|chs| chs.iter_mut().map(|c| c.as_mut_ptr()).collect()).collect();
    let n = info.len();
    let mut inq = Box::new(InQueue { evs: Vec::with_capacity(n.max(1)), n: 0 });
    for _ in 0..n.max(1) {
        inq.evs.push(EvParamValue {
            header: EvHeader { size: std::mem::size_of::<EvParamValue>() as u32, time: 0, space_id: 0, ty: EVENT_PARAM_VALUE, flags: 0 },
            param_id: 0, cookie: std::ptr::null_mut(), note_id: -1, port_index: -1, channel: -1, key: -1, value: 0.0,
        });
    }
    let mut outq = Box::new(OutQueue { got: Vec::with_capacity(OUT_EVENTS), dropped: 0 });
    let in_events = Box::new(InEvents { ctx: &mut *inq as *mut InQueue as P, size: in_size, get: in_get });
    let out_events = Box::new(OutEvents { ctx: &mut *outq as *mut OutQueue as P, try_push: out_push });
    let mut c = Clap {
        plugin: p, host, params_ext, latency_ext: unsafe { ext(p, EXT_LATENCY) }, state_ext: unsafe { ext(p, EXT_STATE) },
        rate, vals: info.iter().map(|x| x.def as f32).collect(), dirty: vec![false; n], n_dirty: 0, info, params, by_id,
        readonly, in_ports, out_ports, main_in, main_out, in_data, out_scratch, in_ptrs, out_ptrs,
        in_bufs: Vec::new(), out_bufs: Vec::new(), inq, outq, in_events, out_events, active: false, activate_failed: false,
        steady: 0, lat: 0, blocks: 0, process_errors: 0,
    };
    c.refresh_values(false);
    c.in_bufs = (0..c.in_ports.len()).map(|i| AudioBuffer {
        data32: c.in_ptrs[i].as_mut_ptr(), data64: std::ptr::null_mut(), channel_count: c.in_ports[i], latency: 0, constant_mask: 0,
    }).collect();
    c.out_bufs = (0..c.out_ports.len()).map(|i| AudioBuffer {
        data32: c.out_ptrs[i].as_mut_ptr(), data64: std::ptr::null_mut(), channel_count: c.out_ports[i], latency: 0, constant_mask: 0,
    }).collect();
    Ok(c)
}

impl Clap {
    fn pe(&self) -> Option<&PluginParams> {
        if self.params_ext.is_null() { None } else { Some(unsafe { &*self.params_ext }) }
    }

    fn k_of(&self, id: u32) -> Option<usize> {
        self.by_id.binary_search_by_key(&id, |x| x.0).ok().map(|i| self.by_id[i].1)
    }

    /// Values from the plugin (get_value, main thread): all of them, or the read-only ones (meters).
    fn refresh_values(&mut self, readonly_only: bool) {
        let get = match self.pe().and_then(|x| x.get_value) {
            Some(g) => g,
            None => return,
        };
        let ks: Vec<usize> = if readonly_only { self.readonly.clone() } else { (0..self.info.len()).collect() };
        for k in ks {
            if self.dirty[k] {
                continue; // a value set by the console and not delivered yet wins
            }
            let mut v = 0.0f64;
            if unsafe { get(self.plugin, self.info[k].id, &mut v) } && v.is_finite() {
                self.vals[k] = v as f32;
            }
        }
    }

    /// Pending console values -> the input event list (no allocation).
    fn stage_events(&mut self) {
        let mut n = 0;
        if self.n_dirty > 0 {
            for k in 0..self.info.len() {
                if self.dirty[k] && n < self.inq.evs.len() {
                    let e = &mut self.inq.evs[n];
                    e.param_id = self.info[k].id;
                    e.cookie = self.info[k].cookie;
                    e.value = self.vals[k] as f64;
                    e.header.time = 0;
                    n += 1;
                    self.dirty[k] = false;
                }
            }
            self.n_dirty = 0;
        }
        self.inq.n = n;
    }

    fn take_out_events(&mut self) {
        for i in 0..self.outq.got.len() {
            let (id, v) = self.outq.got[i];
            if let Some(k) = self.k_of(id) {
                if v.is_finite() && !self.dirty[k] {
                    self.vals[k] = v as f32;
                }
            }
        }
        self.outq.got.clear();
    }

    /// Inactive plugin: pending values through params.flush (main thread).
    fn flush_inactive(&mut self) {
        if self.active || self.n_dirty == 0 {
            return;
        }
        self.stage_events();
        if let Some(f) = self.pe().and_then(|x| x.flush) {
            unsafe { f(self.plugin, &*self.in_events, &*self.out_events) };
        }
        self.inq.n = 0;
        self.take_out_events();
    }

    fn query_latency(&mut self) {
        self.lat = if self.latency_ext.is_null() {
            0
        } else {
            match unsafe { (*self.latency_ext).get } {
                Some(g) => {
                    let l = unsafe { g(self.plugin) };
                    if l < 10_000_000 { l as i32 } else { -1 }
                }
                None => 0,
            }
        };
    }
}

impl Plugin for Clap {
    fn params(&self) -> &[ParamInfo] {
        &self.params
    }
    fn set_param(&mut self, k: usize, v: f32) {
        if k >= self.params.len() || self.params[k].is_output() {
            return;
        }
        if self.vals[k].to_bits() != v.to_bits() || self.dirty[k] {
            if !self.dirty[k] {
                self.n_dirty += 1;
            }
            self.vals[k] = v;
            self.dirty[k] = true;
        }
    }
    fn get_param(&self, k: usize) -> f32 {
        self.vals.get(k).copied().unwrap_or(0.0)
    }
    fn latency(&self) -> i32 {
        self.lat
    }
    fn audio_io(&self) -> (usize, usize) {
        let ai = self.main_in.map(|i| self.in_ports[i] as usize).unwrap_or(0);
        let ao = self.main_out.map(|i| self.out_ports[i] as usize).unwrap_or(0);
        (ai.min(MAX_AUDIO), ao.min(MAX_AUDIO))
    }
    fn activate(&mut self) {
        if self.active {
            return;
        }
        self.flush_inactive();
        let ok = match unsafe { (*self.plugin).activate } {
            Some(a) => unsafe { a(self.plugin, self.rate, 1, MAXB as u32) },
            None => false,
        };
        if !ok {
            if !self.activate_failed {
                sys::elog("clap: plugin refused activate(): its output will be silence");
            }
            self.activate_failed = true;
            return;
        }
        self.active = true;
        self.host.audio.store(true, Ordering::Relaxed);
        if let Some(s) = unsafe { (*self.plugin).start_processing } {
            unsafe { s(self.plugin) };
        }
        self.host.audio.store(false, Ordering::Relaxed);
        self.query_latency();
    }
    fn deactivate(&mut self) {
        if !self.active {
            return;
        }
        self.host.audio.store(true, Ordering::Relaxed);
        if let Some(s) = unsafe { (*self.plugin).stop_processing } {
            unsafe { s(self.plugin) };
        }
        self.host.audio.store(false, Ordering::Relaxed);
        if let Some(d) = unsafe { (*self.plugin).deactivate } {
            unsafe { d(self.plugin) };
        }
        self.active = false;
    }
    fn run(&mut self, ins: &[*const f32], outs: &[*mut f32], n: usize) {
        let n = n.min(MAXB);
        if !self.active {
            for &o in outs {
                if !o.is_null() {
                    unsafe { std::ptr::write_bytes(o, 0, n) };
                }
            }
            return;
        }
        // Inputs are COPIED into our buffers (a plugin writing its input must not touch the engine's segment).
        if let Some(mi) = self.main_in {
            for c in 0..self.in_ports[mi] as usize {
                let dst = self.in_data[mi][c].as_mut_ptr();
                match ins.get(c) {
                    Some(&s) if !s.is_null() => unsafe { std::ptr::copy_nonoverlapping(s, dst, n) },
                    _ => unsafe { std::ptr::write_bytes(dst, 0, n) },
                }
            }
        }
        if let Some(mo) = self.main_out {
            for c in 0..self.out_ports[mo] as usize {
                self.out_ptrs[mo][c] = match outs.get(c) {
                    Some(&o) if !o.is_null() => o,
                    _ => self.out_scratch[mo][c].as_mut_ptr(),
                };
            }
        }
        self.stage_events();
        let pr = ClapProcess {
            steady_time: self.steady, frames_count: n as u32, transport: std::ptr::null(),
            audio_inputs: self.in_bufs.as_ptr(), audio_outputs: self.out_bufs.as_mut_ptr(),
            audio_inputs_count: self.in_bufs.len() as u32, audio_outputs_count: self.out_bufs.len() as u32,
            in_events: &*self.in_events, out_events: &*self.out_events,
        };
        self.host.audio.store(true, Ordering::Relaxed);
        let st = match unsafe { (*self.plugin).process } {
            Some(f) => unsafe { f(self.plugin, &pr) },
            None => PROCESS_ERROR,
        };
        self.host.audio.store(false, Ordering::Relaxed);
        self.inq.n = 0;
        self.steady += n as i64;
        if st == PROCESS_ERROR {
            self.process_errors += 1;
            for &o in outs {
                if !o.is_null() {
                    unsafe { std::ptr::write_bytes(o, 0, n) };
                }
            }
        }
        self.take_out_events();
    }
    fn idle(&mut self) {
        let f = self.host.flags.swap(0, Ordering::AcqRel);
        if f & F_CALLBACK != 0 {
            if let Some(cb) = unsafe { (*self.plugin).on_main_thread } {
                unsafe { cb(self.plugin) };
            }
        }
        if f & F_RESTART != 0 && self.active {
            self.deactivate();
            self.activate();
        }
        if f & F_LATENCY != 0 && self.active {
            self.query_latency();
        }
        if f & F_RESCAN != 0 {
            self.refresh_values(false);
        }
        self.blocks = self.blocks.wrapping_add(1);
        if self.blocks % READONLY_EVERY == 0 && !self.readonly.is_empty() {
            self.refresh_values(true);
        }
    }
    /// State = the control values (always) + the plugin's own clap.state blob when it has one. Restored: the blob
    /// when there is one (it carries the values too), else the values.
    fn save_state(&mut self) -> Result<Vec<u8>, String> {
        self.flush_inactive();
        let mut vals = String::new();
        for (k, p) in self.params.iter().enumerate() {
            if !p.is_output() {
                vals.push_str(&format!("{}={}\n", p.symbol, self.vals[k]));
            }
        }
        let mut blob: Option<Vec<u8>> = None;
        if !self.state_ext.is_null() {
            if let Some(save) = unsafe { (*self.state_ext).save } {
                let mut w = WBuf(Vec::new());
                let os = OStream { ctx: &mut w as *mut WBuf as P, write: ostream_write };
                if !unsafe { save(self.plugin, &os) } {
                    return Err("clap state save failed".into());
                }
                blob = Some(w.0);
            }
        }
        let mut sec: Vec<(&str, &[u8])> = vec![("values", vals.as_bytes())];
        if let Some(b) = blob.as_ref() {
            sec.push(("clap", b));
        }
        Ok(plugin::state_pack(STATE_MAGIC, &sec))
    }
    fn restore_state(&mut self, s: &[u8]) -> Result<(), String> {
        let secs = plugin::state_unpack(STATE_MAGIC, s)?;
        let blob = secs.iter().find(|(n, _)| n == "clap").map(|(_, b)| *b);
        match (blob, self.state_ext.is_null()) {
            (Some(b), false) => {
                let load = unsafe { (*self.state_ext).load }.ok_or("clap state load missing")?;
                let mut r = RBuf { data: b, pos: 0 };
                let is = IStream { ctx: &mut r as *mut RBuf as P, read: istream_read };
                if !unsafe { load(self.plugin, &is) } {
                    return Err("clap state load refused by the plugin".into());
                }
                for d in self.dirty.iter_mut() {
                    *d = false;
                }
                self.n_dirty = 0;
                self.refresh_values(false);
            }
            _ => {
                // no blob (or this version has no clap.state any more): the control values
                if let Some((_, v)) = secs.iter().find(|(n, _)| n == "values") {
                    let t = std::str::from_utf8(v).map_err(|_| "state values are not UTF-8".to_string())?;
                    for line in t.lines() {
                        if let Some((k, v)) = line.split_once('=') {
                            let v: f32 = v.parse().map_err(|_| format!("bad value for {}", k))?;
                            if let Some(i) = self.params.iter().position(|x| x.symbol == k && !x.is_output()) {
                                let v = self.params[i].clamp(v);
                                self.set_param(i, v);
                            }
                        }
                    }
                    self.flush_inactive();
                }
            }
        }
        Ok(())
    }
}

/// `describe` for a CLAP plugin: an instance (not activated) tells its parameters, their text and module.
pub fn describe(uri: &str) -> Result<String, (u32, String)> {
    let c = make(uri, 48000.0, 256)?;
    let pe = c.pe();
    let text = |id: u32, v: f64| -> Option<String> {
        let f = pe.and_then(|x| x.value_to_text)?;
        let mut buf = [0u8; 128];
        if unsafe { f(c.plugin, id, v, buf.as_mut_ptr() as *mut c_char, buf.len() as u32) } {
            Some(plugin::cfield(&buf))
        } else {
            None
        }
    };
    let mut out = Vec::new();
    for (k, pi) in c.info.iter().enumerate() {
        let mut props: Vec<&'static str> = Vec::new();
        let stepped = pi.flags & PARAM_IS_STEPPED != 0;
        if stepped {
            props.push("lv2:integer");
            if pi.min == 0.0 && pi.max == 1.0 {
                props.push("lv2:toggled");
            }
        }
        if pi.flags & PARAM_IS_HIDDEN != 0 {
            props.push("pprops:notOnGUI");
        }
        let scale = if stepped { plugin::steps_scale(pi.min, pi.max, &mut |v| text(pi.id, v)) } else { Vec::new() };
        if !scale.is_empty() && !props.contains(&"lv2:toggled") {
            props.push("lv2:enumeration");
        }
        let unit = if stepped { String::new() } else { plugin::unit_from_text(&text(pi.id, pi.def).unwrap_or_default()) };
        out.push(DescParam {
            index: k as u32, symbol: c.params[k].symbol.clone(), name: pi.name.clone(), min: pi.min as f32, max: pi.max as f32,
            def: pi.def as f32, output: pi.flags & PARAM_IS_READONLY != 0, props, group: pi.module.clone(), unit_symbol: unit, scale,
        });
    }
    Ok(plugin::describe_json(uri, &out))
}

/// `list-file <file.clap>`: every plugin of the file, each instantiated once (inside the sandbox) for its audio
/// ports and parameters.
pub fn list_file(path: &str) -> Result<Vec<Listed>, (u32, String)> {
    let (_, factory) = module(path)?;
    let rel = plugin::rel_to_root("CLAP_PATH", path);
    let mut out = Vec::new();
    for d in descriptors(factory) {
        let d = unsafe { &*d };
        let id = plugin::cptr(d.id);
        if id.is_empty() {
            continue;
        }
        let feats = features(d);
        let mut l = Listed {
            uri: format!("clap:{}#{}", rel, id), name: plugin::cptr(d.name), class: feats.first().cloned().unwrap_or_default(),
            classes: feats.iter().map(|f| format!("clap:{}", f)).collect(), library: plugin::file_uri(path),
            audio_in: 0, audio_out: 0, controls: 0, usable: false, reason: "", missing: Vec::new(), format: "clap",
            vendor: plugin::cptr(d.vendor),
        };
        let host = new_host();
        match instantiate(path, &id, &host) {
            Ok(p) => {
                let (ip, mi) = ports(p, true);
                let (op, mo) = ports(p, false);
                l.audio_in = mi.map(|i| ip[i] as usize).unwrap_or(0);
                l.audio_out = mo.map(|i| op[i] as usize).unwrap_or(0);
                let (pp, _) = read_params(p);
                l.controls = pp.iter().filter(|x| x.flags & (PARAM_IS_BYPASS | PARAM_IS_READONLY) == 0).count();
                l.judge();
                if pp.iter().filter(|x| x.flags & PARAM_IS_BYPASS == 0).count() > MAXP {
                    l.reason = "too_many_controls";
                    l.usable = false;
                }
                if let Some(dd) = unsafe { (*p).destroy } {
                    unsafe { dd(p) };
                }
            }
            Err((_, msg)) => {
                l.reason = "instantiate_failed";
                l.missing = vec![msg];
            }
        }
        if l.name.is_empty() {
            l.name = id.clone();
        }
        out.push(l);
    }
    Ok(out)
}
