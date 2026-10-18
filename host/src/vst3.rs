// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// VST3 plugins (Linux). The VST 3 API is defined by Steinberg's pluginterfaces, under the MIT licence since
// VST SDK 3.8.0 (2025-10; « Copyright (c) 2025, Steinberg Media Technologies GmbH », see THIRD-PARTY-NOTICES.md).
// VST is a trademark of Steinberg Media Technologies GmbH; the console only NAMES the format.
//
// WHY NO C++ HERE. VST3 interfaces are C++ abstract classes, but their binary form is COM-like and designed to be
// compiler independent: an object is a pointer to a table of function pointers, in declaration order, FUnknown's
// three first (queryInterface / addRef / release), no virtual destructor, no exception across the boundary, and on
// Linux x86_64 a member function is a plain C function taking `this` first. Interface ids are 16 bytes
// (INLINE_UID, non-COM byte order on Linux). Everything the host CALLS (factory, component, audio processor, edit
// controller, connection point, unit info) is therefore a #[repr(C)] table below, and everything it PROVIDES
// (IHostApplication, IComponentHandler, IBStream, IParameterChanges / IParamValueQueue, IEventList, IMessage /
// IAttributeList) is a Rust object whose first field points to a static table — the same technique as vst3-sys,
// written out for the dozen interfaces needed, like the rest of the host (no crate, no header at build time).
// What this does NOT reuse from the SDK: its C++ hosting helpers (PlugProvider, HostProcessData, ParameterChanges,
// the module loader) — re-implemented here in their minimal form; VSTGUI / IPlugView (editors) are out of scope.
// Struct layouts: falignpush.h packs to 16 on Linux 64-bit, i.e. NATURAL alignment — what #[repr(C)] gives.
//
// Life cycle (one serving thread, see clap.rs for the main / audio thread rule):
//   dlopen -> ModuleEntry(handle) -> GetPluginFactory -> createInstance(class, IComponent) -> initialize(host)
//   -> edit controller: the component itself, or createInstance(getControllerClassId) + initialize -> the two
//   connected through IConnectionPoint (directly, messages created by our IHostApplication::createInstance)
//   -> setBusArrangements (stereo main buses) -> activateBus -> setupProcessing (realtime, 32-bit, 1024 max)
//   -> setActive(true) -> setProcessing(true) -> process() per block.
// Parameters: symbol `p<ParamID>`, console value in the PLAIN domain (normalizedParamToPlain), except a stepped
// parameter whose plain values are not the integers 0..stepCount: then the console value is the STEP index and
// its labels come from getParamStringByValue. Changes reach the processor through IParameterChanges of the next
// process() (preallocated queues) and the controller through setParamNormalized; values the processor reports
// (outputParameterChanges: meters, linked parameters) are converted between blocks (idle()).
// Latency: getLatencySamples(), re-read on restartComponent(kLatencyChanged). State: IComponent getState /
// setState + IEditController setComponentState / getState / setState, both kept (see save_state).
#![allow(non_camel_case_types, non_snake_case, dead_code)]

use crate::plugin::{self, DescParam, Listed, ParamInfo, Plugin, MAX_AUDIO};
use crate::shm::*;
use crate::sys;
use std::os::raw::{c_char, c_void};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

type P = *mut c_void;
type TResult = i32;
type TUID = [u8; 16];

const K_OK: TResult = 0;
const K_FALSE: TResult = 1;
const K_NO_INTERFACE: TResult = -1;
const K_INVALID: TResult = 2;
const K_NOT_IMPL: TResult = 3;

const fn uid(l1: u32, l2: u32, l3: u32, l4: u32) -> TUID {
    let a = l1.to_be_bytes();
    let b = l2.to_be_bytes();
    let c = l3.to_be_bytes();
    let d = l4.to_be_bytes();
    [a[0], a[1], a[2], a[3], b[0], b[1], b[2], b[3], c[0], c[1], c[2], c[3], d[0], d[1], d[2], d[3]]
}

const IID_FUNKNOWN: TUID = uid(0x00000000, 0x00000000, 0xC0000000, 0x00000046);
const IID_PLUGIN_FACTORY: TUID = uid(0x7A4D811C, 0x52114A1F, 0xAED9D2EE, 0x0B43BF9F);
const IID_PLUGIN_FACTORY2: TUID = uid(0x0007B650, 0xF24B4C0B, 0xA464EDB9, 0xF00B2ABB);
const IID_PLUGIN_BASE: TUID = uid(0x22888DDB, 0x156E45AE, 0x8358B348, 0x08190625);
const IID_COMPONENT: TUID = uid(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802);
const IID_AUDIO_PROCESSOR: TUID = uid(0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D);
const IID_EDIT_CONTROLLER: TUID = uid(0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E);
const IID_CONNECTION_POINT: TUID = uid(0x70A4156F, 0x6E6E4026, 0x989148BF, 0xAA60D8D1);
const IID_UNIT_INFO: TUID = uid(0x3D4BD6B5, 0x913A4FD2, 0xA886E768, 0xA5EB92C1);
const IID_HOST_APPLICATION: TUID = uid(0x58E595CC, 0xDB2D4969, 0x8B6AAF8C, 0x36A664E5);
const IID_COMPONENT_HANDLER: TUID = uid(0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6);
const IID_BSTREAM: TUID = uid(0xC3BF6EA2, 0x30994752, 0x9B6BF990, 0x1EE33E9B);
const IID_PARAMETER_CHANGES: TUID = uid(0xA4779663, 0x0BB64A56, 0xB44384A8, 0x466FEB9D);
const IID_PARAM_VALUE_QUEUE: TUID = uid(0x01263A18, 0xED074F6F, 0x98C9D356, 0x4686F9BA);
const IID_EVENT_LIST: TUID = uid(0x3A2C4214, 0x346349FE, 0xB2C4F397, 0xB9695A44);
const IID_MESSAGE: TUID = uid(0x936F033B, 0xC6C047DB, 0xBB0882F8, 0x13C1E613);
const IID_ATTRIBUTE_LIST: TUID = uid(0x1E5F0AEB, 0xCC7F4533, 0xA2544011, 0x38AD5EE4);

const AUDIO_MODULE_CLASS: &str = "Audio Module Class";
const K_AUDIO: i32 = 0;
const K_INPUT: i32 = 0;
const K_OUTPUT: i32 = 1;
const K_MAIN: i32 = 0;
const SPEAKER_MONO: u64 = 1 << 19;
const SPEAKER_STEREO: u64 = 3;
const K_REALTIME: i32 = 0;
const K_SAMPLE32: i32 = 0;

const PF_V_READ_ONLY: i32 = 1 << 1;
const PF_V_LIST: i32 = 1 << 3;
const PF_V_HIDDEN: i32 = 1 << 4;
const PF_V_PROGRAM_CHANGE: i32 = 1 << 15;
const PF_V_BYPASS: i32 = 1 << 16;

const RESTART_PARAM_VALUES: i32 = 1 << 2;
const RESTART_LATENCY: i32 = 1 << 3;

const STATE_MAGIC: &str = "bobistudio-vst3-state-1";
/// Points a parameter queue can hold in one block (inputs: one per change; outputs: what the plugin reports).
const QUEUE_POINTS: usize = 16;
/// Queues per block, inputs and outputs: one per parameter of the plugin (sized once its parameters are read — sized
/// on MAXP, 4096 since 2026-10-18, they would have cost 8192 boxed queues per instance for 13 parameters).
const QUEUES_BEFORE_PARAMS: usize = 1;

unsafe fn same(a: *const u8, b: &TUID) -> bool {
    !a.is_null() && std::slice::from_raw_parts(a, 16) == b
}

fn hex(u: &TUID) -> String {
    u.iter().map(|b| format!("{:02X}", b)).collect()
}

fn unhex(s: &str) -> Option<TUID> {
    if s.len() != 32 {
        return None;
    }
    let mut u = [0u8; 16];
    for i in 0..16 {
        u[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(u)
}

fn utf16(b: &[u16]) -> String {
    let n = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf16_lossy(&b[..n])
}

// ------------------------------------------------------------------------------------- plugin-side tables
#[repr(C)]
struct UnkVtbl {
    query_interface: unsafe extern "C" fn(P, *const u8, *mut P) -> TResult,
    add_ref: unsafe extern "C" fn(P) -> u32,
    release: unsafe extern "C" fn(P) -> u32,
}

#[repr(C)]
struct PFactoryInfo {
    vendor: [u8; 64],
    url: [u8; 256],
    email: [u8; 128],
    flags: i32,
}

#[repr(C)]
struct PClassInfo {
    cid: TUID,
    cardinality: i32,
    category: [u8; 32],
    name: [u8; 64],
}

#[repr(C)]
struct PClassInfo2 {
    cid: TUID,
    cardinality: i32,
    category: [u8; 32],
    name: [u8; 64],
    class_flags: u32,
    sub_categories: [u8; 128],
    vendor: [u8; 64],
    version: [u8; 64],
    sdk_version: [u8; 64],
}

#[repr(C)]
struct FactoryVtbl {
    unk: UnkVtbl,
    get_factory_info: unsafe extern "C" fn(P, *mut PFactoryInfo) -> TResult,
    count_classes: unsafe extern "C" fn(P) -> i32,
    get_class_info: unsafe extern "C" fn(P, i32, *mut PClassInfo) -> TResult,
    create_instance: unsafe extern "C" fn(P, *const u8, *const u8, *mut P) -> TResult,
}

#[repr(C)]
struct Factory2Vtbl {
    f: FactoryVtbl,
    get_class_info2: unsafe extern "C" fn(P, i32, *mut PClassInfo2) -> TResult,
}

#[repr(C)]
struct BusInfo {
    media_type: i32,
    direction: i32,
    channel_count: i32,
    name: [u16; 128],
    bus_type: i32,
    flags: u32,
}

#[repr(C)]
struct ComponentVtbl {
    unk: UnkVtbl,
    initialize: unsafe extern "C" fn(P, P) -> TResult,
    terminate: unsafe extern "C" fn(P) -> TResult,
    get_controller_class_id: unsafe extern "C" fn(P, *mut u8) -> TResult,
    set_io_mode: unsafe extern "C" fn(P, i32) -> TResult,
    get_bus_count: unsafe extern "C" fn(P, i32, i32) -> i32,
    get_bus_info: unsafe extern "C" fn(P, i32, i32, i32, *mut BusInfo) -> TResult,
    get_routing_info: unsafe extern "C" fn(P, P, P) -> TResult,
    activate_bus: unsafe extern "C" fn(P, i32, i32, i32, u8) -> TResult,
    set_active: unsafe extern "C" fn(P, u8) -> TResult,
    set_state: unsafe extern "C" fn(P, P) -> TResult,
    get_state: unsafe extern "C" fn(P, P) -> TResult,
}

#[repr(C)]
struct ProcessSetup {
    process_mode: i32,
    symbolic_sample_size: i32,
    max_samples_per_block: i32,
    sample_rate: f64,
}

#[repr(C)]
struct AudioBusBuffers {
    num_channels: i32,
    silence_flags: u64,
    channel_buffers32: *mut *mut f32,
}

#[repr(C)]
struct ProcessData {
    process_mode: i32,
    symbolic_sample_size: i32,
    num_samples: i32,
    num_inputs: i32,
    num_outputs: i32,
    inputs: *mut AudioBusBuffers,
    outputs: *mut AudioBusBuffers,
    input_parameter_changes: P,
    output_parameter_changes: P,
    input_events: P,
    output_events: P,
    process_context: *mut ProcessContext,
}

#[repr(C)]
struct ProcessContext {
    state: u32,
    sample_rate: f64,
    project_time_samples: i64,
    system_time: i64,
    continous_time_samples: i64,
    project_time_music: f64,
    bar_position_music: f64,
    cycle_start_music: f64,
    cycle_end_music: f64,
    tempo: f64,
    time_sig_numerator: i32,
    time_sig_denominator: i32,
    chord: [u8; 4],
    smpte_offset_subframes: i32,
    frame_rate: [u32; 2],
    samples_to_next_clock: i32,
}
const CTX_CONT_TIME_VALID: u32 = 1 << 17;
const CTX_TEMPO_VALID: u32 = 1 << 10;
const CTX_TIME_SIG_VALID: u32 = 1 << 13;

#[repr(C)]
struct ProcessorVtbl {
    unk: UnkVtbl,
    set_bus_arrangements: unsafe extern "C" fn(P, *mut u64, i32, *mut u64, i32) -> TResult,
    get_bus_arrangement: unsafe extern "C" fn(P, i32, i32, *mut u64) -> TResult,
    can_process_sample_size: unsafe extern "C" fn(P, i32) -> TResult,
    get_latency_samples: unsafe extern "C" fn(P) -> u32,
    setup_processing: unsafe extern "C" fn(P, *mut ProcessSetup) -> TResult,
    set_processing: unsafe extern "C" fn(P, u8) -> TResult,
    process: unsafe extern "C" fn(P, *mut ProcessData) -> TResult,
    get_tail_samples: unsafe extern "C" fn(P) -> u32,
}

#[repr(C)]
struct ParameterInfo {
    id: u32,
    title: [u16; 128],
    short_title: [u16; 128],
    units: [u16; 128],
    step_count: i32,
    default_normalized_value: f64,
    unit_id: i32,
    flags: i32,
}

#[repr(C)]
struct ControllerVtbl {
    unk: UnkVtbl,
    initialize: unsafe extern "C" fn(P, P) -> TResult,
    terminate: unsafe extern "C" fn(P) -> TResult,
    set_component_state: unsafe extern "C" fn(P, P) -> TResult,
    set_state: unsafe extern "C" fn(P, P) -> TResult,
    get_state: unsafe extern "C" fn(P, P) -> TResult,
    get_parameter_count: unsafe extern "C" fn(P) -> i32,
    get_parameter_info: unsafe extern "C" fn(P, i32, *mut ParameterInfo) -> TResult,
    get_param_string_by_value: unsafe extern "C" fn(P, u32, f64, *mut u16) -> TResult,
    get_param_value_by_string: unsafe extern "C" fn(P, u32, *const u16, *mut f64) -> TResult,
    normalized_param_to_plain: unsafe extern "C" fn(P, u32, f64) -> f64,
    plain_param_to_normalized: unsafe extern "C" fn(P, u32, f64) -> f64,
    get_param_normalized: unsafe extern "C" fn(P, u32) -> f64,
    set_param_normalized: unsafe extern "C" fn(P, u32, f64) -> TResult,
    set_component_handler: unsafe extern "C" fn(P, P) -> TResult,
    create_view: unsafe extern "C" fn(P, *const c_char) -> P,
}

#[repr(C)]
struct ConnectionPointVtbl {
    unk: UnkVtbl,
    connect: unsafe extern "C" fn(P, P) -> TResult,
    disconnect: unsafe extern "C" fn(P, P) -> TResult,
    notify: unsafe extern "C" fn(P, P) -> TResult,
}

#[repr(C)]
struct UnitInfoS {
    id: i32,
    parent_unit_id: i32,
    name: [u16; 128],
    program_list_id: i32,
}

#[repr(C)]
struct UnitInfoVtbl {
    unk: UnkVtbl,
    get_unit_count: unsafe extern "C" fn(P) -> i32,
    get_unit_info: unsafe extern "C" fn(P, i32, *mut UnitInfoS) -> TResult,
}

unsafe fn vt<T>(obj: P) -> &'static T {
    &**(obj as *const *const T)
}

unsafe fn query(obj: P, iid: &TUID) -> P {
    if obj.is_null() {
        return std::ptr::null_mut();
    }
    let mut out: P = std::ptr::null_mut();
    if (vt::<UnkVtbl>(obj).query_interface)(obj, iid.as_ptr(), &mut out) == K_OK { out } else { std::ptr::null_mut() }
}

unsafe fn release(obj: P) {
    if !obj.is_null() {
        (vt::<UnkVtbl>(obj).release)(obj);
    }
}

// ------------------------------------------------------------------------------------- host-side objects
/// Every object the host provides starts with its table pointer and a reference count; `iids` = the interfaces
/// it answers to (FUnknown always). `owned` objects are freed when the count reaches 0; the others live as long
/// as the instance that holds them (the plugin may keep a reference until terminate()).
#[repr(C)]
struct Obj<T> {
    vtbl: *const c_void,
    refs: AtomicU32,
    iid: TUID,
    owned: bool,
    data: T,
}

unsafe extern "C" fn obj_query<T>(this: P, iid: *const u8, out: *mut P) -> TResult {
    let o = &*(this as *const Obj<T>);
    if out.is_null() {
        return K_INVALID;
    }
    if same(iid, &IID_FUNKNOWN) || same(iid, &o.iid) {
        o.refs.fetch_add(1, Ordering::AcqRel);
        *out = this;
        return K_OK;
    }
    *out = std::ptr::null_mut();
    K_NO_INTERFACE
}
unsafe extern "C" fn obj_add_ref<T>(this: P) -> u32 {
    (*(this as *const Obj<T>)).refs.fetch_add(1, Ordering::AcqRel) + 1
}
unsafe extern "C" fn obj_release<T>(this: P) -> u32 {
    let o = &*(this as *const Obj<T>);
    let n = o.refs.fetch_sub(1, Ordering::AcqRel).saturating_sub(1);
    if n == 0 && o.owned {
        drop(Box::from_raw(this as *mut Obj<T>));
    }
    n
}

fn new_obj<T>(vtbl: *const c_void, iid: TUID, owned: bool, data: T) -> Box<Obj<T>> {
    Box::new(Obj { vtbl, refs: AtomicU32::new(1), iid, owned, data })
}

macro_rules! unk {
    ($t:ty) => {
        UnkVtbl { query_interface: obj_query::<$t>, add_ref: obj_add_ref::<$t>, release: obj_release::<$t> }
    };
}

// --- IHostApplication ---
#[repr(C)]
struct HostAppVtbl {
    unk: UnkVtbl,
    get_name: unsafe extern "C" fn(P, *mut u16) -> TResult,
    create_instance: unsafe extern "C" fn(P, *const u8, *const u8, *mut P) -> TResult,
}
unsafe extern "C" fn host_get_name(_t: P, name: *mut u16) -> TResult {
    if name.is_null() {
        return K_INVALID;
    }
    let s: Vec<u16> = "Bobi.Studio audio console".encode_utf16().collect();
    let n = s.len().min(127);
    std::ptr::copy_nonoverlapping(s.as_ptr(), name, n);
    *name.add(n) = 0;
    K_OK
}
unsafe extern "C" fn host_create_instance(_t: P, cid: *const u8, iid: *const u8, out: *mut P) -> TResult {
    if out.is_null() {
        return K_INVALID;
    }
    *out = std::ptr::null_mut();
    if same(cid, &IID_MESSAGE) && (same(iid, &IID_MESSAGE) || same(iid, &IID_FUNKNOWN)) {
        *out = Box::into_raw(new_message()) as P;
        return K_OK;
    }
    if same(cid, &IID_ATTRIBUTE_LIST) && (same(iid, &IID_ATTRIBUTE_LIST) || same(iid, &IID_FUNKNOWN)) {
        *out = Box::into_raw(new_attrs(true)) as P;
        return K_OK;
    }
    K_FALSE
}
static HOST_APP_VTBL: HostAppVtbl = HostAppVtbl { unk: unk!(()), get_name: host_get_name, create_instance: host_create_instance };

struct SyncPtr(P);
unsafe impl Send for SyncPtr {}
static HOST_APP: Mutex<Option<SyncPtr>> = Mutex::new(None);

/// One IHostApplication per process, never freed.
fn host_app() -> P {
    let mut g = HOST_APP.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = g.as_ref() {
        return p.0;
    }
    let o = new_obj(&HOST_APP_VTBL as *const HostAppVtbl as *const c_void, IID_HOST_APPLICATION, false, ());
    let p = Box::into_raw(o) as P;
    *g = Some(SyncPtr(p));
    p
}

// --- IAttributeList / IMessage (what plugins send each other through IConnectionPoint) ---
enum Attr {
    Int(i64),
    Float(f64),
    Str(Vec<u16>),
    Bin(Vec<u8>),
}
struct Attrs(Vec<(Vec<u8>, Attr)>);

#[repr(C)]
struct AttrVtbl {
    unk: UnkVtbl,
    set_int: unsafe extern "C" fn(P, *const c_char, i64) -> TResult,
    get_int: unsafe extern "C" fn(P, *const c_char, *mut i64) -> TResult,
    set_float: unsafe extern "C" fn(P, *const c_char, f64) -> TResult,
    get_float: unsafe extern "C" fn(P, *const c_char, *mut f64) -> TResult,
    set_string: unsafe extern "C" fn(P, *const c_char, *const u16) -> TResult,
    get_string: unsafe extern "C" fn(P, *const c_char, *mut u16, u32) -> TResult,
    set_binary: unsafe extern "C" fn(P, *const c_char, *const c_void, u32) -> TResult,
    get_binary: unsafe extern "C" fn(P, *const c_char, *mut *const c_void, *mut u32) -> TResult,
}

unsafe fn attrs<'a>(t: P) -> &'a mut Attrs {
    &mut (*(t as *mut Obj<Attrs>)).data
}
unsafe fn key(id: *const c_char) -> Option<Vec<u8>> {
    if id.is_null() { None } else { Some(std::ffi::CStr::from_ptr(id).to_bytes().to_vec()) }
}
unsafe fn put(t: P, id: *const c_char, a: Attr) -> TResult {
    let k = match key(id) {
        Some(k) => k,
        None => return K_INVALID,
    };
    let l = attrs(t);
    l.0.retain(|(x, _)| *x != k);
    l.0.push((k, a));
    K_OK
}
unsafe fn find_attr<'a>(t: P, id: *const c_char) -> Option<&'a Attr> {
    let k = key(id)?;
    attrs(t).0.iter().find(|(x, _)| *x == k).map(|(_, a)| a)
}
unsafe extern "C" fn a_set_int(t: P, id: *const c_char, v: i64) -> TResult {
    put(t, id, Attr::Int(v))
}
unsafe extern "C" fn a_get_int(t: P, id: *const c_char, v: *mut i64) -> TResult {
    match find_attr(t, id) {
        Some(Attr::Int(x)) if !v.is_null() => {
            *v = *x;
            K_OK
        }
        _ => K_FALSE,
    }
}
unsafe extern "C" fn a_set_float(t: P, id: *const c_char, v: f64) -> TResult {
    put(t, id, Attr::Float(v))
}
unsafe extern "C" fn a_get_float(t: P, id: *const c_char, v: *mut f64) -> TResult {
    match find_attr(t, id) {
        Some(Attr::Float(x)) if !v.is_null() => {
            *v = *x;
            K_OK
        }
        _ => K_FALSE,
    }
}
unsafe extern "C" fn a_set_string(t: P, id: *const c_char, s: *const u16) -> TResult {
    if s.is_null() {
        return K_INVALID;
    }
    let mut v = Vec::new();
    let mut i = 0;
    while *s.add(i) != 0 && i < 1 << 20 {
        v.push(*s.add(i));
        i += 1;
    }
    put(t, id, Attr::Str(v))
}
unsafe extern "C" fn a_get_string(t: P, id: *const c_char, s: *mut u16, size_bytes: u32) -> TResult {
    match find_attr(t, id) {
        Some(Attr::Str(x)) if !s.is_null() && size_bytes >= 2 => {
            let n = x.len().min(size_bytes as usize / 2 - 1);
            std::ptr::copy_nonoverlapping(x.as_ptr(), s, n);
            *s.add(n) = 0;
            K_OK
        }
        _ => K_FALSE,
    }
}
unsafe extern "C" fn a_set_binary(t: P, id: *const c_char, d: *const c_void, n: u32) -> TResult {
    if d.is_null() && n > 0 {
        return K_INVALID;
    }
    let v = if n == 0 { Vec::new() } else { std::slice::from_raw_parts(d as *const u8, n as usize).to_vec() };
    put(t, id, Attr::Bin(v))
}
unsafe extern "C" fn a_get_binary(t: P, id: *const c_char, d: *mut *const c_void, n: *mut u32) -> TResult {
    match find_attr(t, id) {
        Some(Attr::Bin(x)) if !d.is_null() && !n.is_null() => {
            *d = x.as_ptr() as *const c_void;
            *n = x.len() as u32;
            K_OK
        }
        _ => K_FALSE,
    }
}
static ATTR_VTBL: AttrVtbl = AttrVtbl {
    unk: unk!(Attrs), set_int: a_set_int, get_int: a_get_int, set_float: a_set_float, get_float: a_get_float,
    set_string: a_set_string, get_string: a_get_string, set_binary: a_set_binary, get_binary: a_get_binary,
};
fn new_attrs(owned: bool) -> Box<Obj<Attrs>> {
    new_obj(&ATTR_VTBL as *const AttrVtbl as *const c_void, IID_ATTRIBUTE_LIST, owned, Attrs(Vec::new()))
}

struct Msg {
    id: std::ffi::CString,
    attrs: *mut Obj<Attrs>,
}
impl Drop for Msg {
    fn drop(&mut self) {
        unsafe { obj_release::<Attrs>(self.attrs as P) };
    }
}
#[repr(C)]
struct MsgVtbl {
    unk: UnkVtbl,
    get_message_id: unsafe extern "C" fn(P) -> *const c_char,
    set_message_id: unsafe extern "C" fn(P, *const c_char),
    get_attributes: unsafe extern "C" fn(P) -> P,
}
unsafe extern "C" fn m_get_id(t: P) -> *const c_char {
    (*(t as *const Obj<Msg>)).data.id.as_ptr()
}
unsafe extern "C" fn m_set_id(t: P, id: *const c_char) {
    let s = if id.is_null() { Vec::new() } else { std::ffi::CStr::from_ptr(id).to_bytes().to_vec() };
    (*(t as *mut Obj<Msg>)).data.id = std::ffi::CString::new(s).unwrap_or_default();
}
unsafe extern "C" fn m_get_attrs(t: P) -> P {
    (*(t as *const Obj<Msg>)).data.attrs as P // not add-ref'd: the message owns it (SDK HostMessage does the same)
}
static MSG_VTBL: MsgVtbl = MsgVtbl { unk: unk!(Msg), get_message_id: m_get_id, set_message_id: m_set_id, get_attributes: m_get_attrs };
fn new_message() -> Box<Obj<Msg>> {
    let a = Box::into_raw(new_attrs(true));
    new_obj(&MSG_VTBL as *const MsgVtbl as *const c_void, IID_MESSAGE, true, Msg { id: Default::default(), attrs: a })
}

// --- IComponentHandler (the controller tells the host) ---
struct Handler {
    restart: AtomicU32,
    edits: Mutex<Vec<(u32, f64)>>,
}
#[repr(C)]
struct HandlerVtbl {
    unk: UnkVtbl,
    begin_edit: unsafe extern "C" fn(P, u32) -> TResult,
    perform_edit: unsafe extern "C" fn(P, u32, f64) -> TResult,
    end_edit: unsafe extern "C" fn(P, u32) -> TResult,
    restart_component: unsafe extern "C" fn(P, i32) -> TResult,
}
unsafe extern "C" fn h_begin(_t: P, _id: u32) -> TResult {
    K_OK
}
unsafe extern "C" fn h_perform(t: P, id: u32, v: f64) -> TResult {
    let h = &(*(t as *const Obj<Handler>)).data;
    if let Ok(mut e) = h.edits.try_lock() {
        if e.len() < 4096 {
            e.push((id, v));
        }
    }
    K_OK
}
unsafe extern "C" fn h_end(_t: P, _id: u32) -> TResult {
    K_OK
}
unsafe extern "C" fn h_restart(t: P, flags: i32) -> TResult {
    (*(t as *const Obj<Handler>)).data.restart.fetch_or(flags as u32, Ordering::AcqRel);
    K_OK
}
static HANDLER_VTBL: HandlerVtbl = HandlerVtbl { unk: unk!(Handler), begin_edit: h_begin, perform_edit: h_perform,
                                                 end_edit: h_end, restart_component: h_restart };

// --- IBStream (memory) ---
struct Mem {
    data: Vec<u8>,
    pos: usize,
}
#[repr(C)]
struct StreamVtbl {
    unk: UnkVtbl,
    read: unsafe extern "C" fn(P, P, i32, *mut i32) -> TResult,
    write: unsafe extern "C" fn(P, *const c_void, i32, *mut i32) -> TResult,
    seek: unsafe extern "C" fn(P, i64, i32, *mut i64) -> TResult,
    tell: unsafe extern "C" fn(P, *mut i64) -> TResult,
}
unsafe fn mem<'a>(t: P) -> &'a mut Mem {
    &mut (*(t as *mut Obj<Mem>)).data
}
unsafe extern "C" fn s_read(t: P, buf: P, n: i32, got: *mut i32) -> TResult {
    let m = mem(t);
    if buf.is_null() || n < 0 {
        return K_INVALID;
    }
    let k = (m.data.len().saturating_sub(m.pos)).min(n as usize);
    std::ptr::copy_nonoverlapping(m.data.as_ptr().add(m.pos), buf as *mut u8, k);
    m.pos += k;
    if !got.is_null() {
        *got = k as i32;
    }
    if k == 0 && n > 0 { K_FALSE } else { K_OK }
}
unsafe extern "C" fn s_write(t: P, buf: *const c_void, n: i32, put_n: *mut i32) -> TResult {
    let m = mem(t);
    if buf.is_null() || n < 0 || m.pos + n as usize > STATE_MAX {
        return K_INVALID;
    }
    let src = std::slice::from_raw_parts(buf as *const u8, n as usize);
    if m.pos + src.len() > m.data.len() {
        m.data.resize(m.pos + src.len(), 0);
    }
    m.data[m.pos..m.pos + src.len()].copy_from_slice(src);
    m.pos += src.len();
    if !put_n.is_null() {
        *put_n = n;
    }
    K_OK
}
unsafe extern "C" fn s_seek(t: P, pos: i64, mode: i32, res: *mut i64) -> TResult {
    let m = mem(t);
    let base = match mode {
        0 => 0i64,
        1 => m.pos as i64,
        2 => m.data.len() as i64,
        _ => return K_INVALID,
    };
    let np = base + pos;
    if np < 0 || np as usize > STATE_MAX {
        return K_INVALID;
    }
    m.pos = np as usize;
    if !res.is_null() {
        *res = np;
    }
    K_OK
}
unsafe extern "C" fn s_tell(t: P, pos: *mut i64) -> TResult {
    if pos.is_null() {
        return K_INVALID;
    }
    *pos = mem(t).pos as i64;
    K_OK
}
static STREAM_VTBL: StreamVtbl = StreamVtbl { unk: unk!(Mem), read: s_read, write: s_write, seek: s_seek, tell: s_tell };

/// Runs `f` with a memory stream holding `data`; returns what the stream holds afterwards. The stream is freed
/// only if the plugin did not keep a reference to it (then it is leaked: never a dangling pointer for the plugin).
fn with_stream(data: Vec<u8>, f: &mut dyn FnMut(P) -> TResult) -> (TResult, Vec<u8>) {
    let o = Box::into_raw(new_obj(&STREAM_VTBL as *const StreamVtbl as *const c_void, IID_BSTREAM, false, Mem { data, pos: 0 }));
    let r = f(o as P);
    let out = unsafe { std::mem::take(&mut (*o).data.data) };
    if unsafe { (*o).refs.load(Ordering::Acquire) } <= 1 {
        drop(unsafe { Box::from_raw(o) });
    }
    (r, out)
}

// --- IParameterChanges / IParamValueQueue (preallocated, no allocation in process) ---
#[repr(C)]
struct QueueVtbl {
    unk: UnkVtbl,
    get_parameter_id: unsafe extern "C" fn(P) -> u32,
    get_point_count: unsafe extern "C" fn(P) -> i32,
    get_point: unsafe extern "C" fn(P, i32, *mut i32, *mut f64) -> TResult,
    add_point: unsafe extern "C" fn(P, i32, f64, *mut i32) -> TResult,
}
struct Queue {
    id: u32,
    n: usize,
    pts: [(i32, f64); QUEUE_POINTS],
}
unsafe fn q<'a>(t: P) -> &'a mut Queue {
    &mut (*(t as *mut Obj<Queue>)).data
}
unsafe extern "C" fn q_id(t: P) -> u32 {
    q(t).id
}
unsafe extern "C" fn q_count(t: P) -> i32 {
    q(t).n as i32
}
unsafe extern "C" fn q_get(t: P, i: i32, off: *mut i32, v: *mut f64) -> TResult {
    let x = q(t);
    if i < 0 || i as usize >= x.n || off.is_null() || v.is_null() {
        return K_INVALID;
    }
    *off = x.pts[i as usize].0;
    *v = x.pts[i as usize].1;
    K_OK
}
unsafe extern "C" fn q_add(t: P, off: i32, v: f64, idx: *mut i32) -> TResult {
    let x = q(t);
    // same offset: replace (points are ordered by offset; a later write at the same place wins)
    if x.n > 0 && x.pts[x.n - 1].0 == off {
        x.pts[x.n - 1].1 = v;
        if !idx.is_null() {
            *idx = (x.n - 1) as i32;
        }
        return K_OK;
    }
    if x.n >= QUEUE_POINTS {
        x.pts[QUEUE_POINTS - 1] = (off, v); // full: the last value is what counts for a control
        if !idx.is_null() {
            *idx = (QUEUE_POINTS - 1) as i32;
        }
        return K_OK;
    }
    x.pts[x.n] = (off, v);
    if !idx.is_null() {
        *idx = x.n as i32;
    }
    x.n += 1;
    K_OK
}
static QUEUE_VTBL: QueueVtbl = QueueVtbl { unk: unk!(Queue), get_parameter_id: q_id, get_point_count: q_count, get_point: q_get, add_point: q_add };

#[repr(C)]
struct ChangesVtbl {
    unk: UnkVtbl,
    get_parameter_count: unsafe extern "C" fn(P) -> i32,
    get_parameter_data: unsafe extern "C" fn(P, i32) -> P,
    add_parameter_data: unsafe extern "C" fn(P, *const u32, *mut i32) -> P,
}
struct Changes {
    queues: Vec<Box<Obj<Queue>>>,
    n: usize,
}
unsafe fn ch<'a>(t: P) -> &'a mut Changes {
    &mut (*(t as *mut Obj<Changes>)).data
}
unsafe extern "C" fn c_count(t: P) -> i32 {
    ch(t).n as i32
}
unsafe extern "C" fn c_data(t: P, i: i32) -> P {
    let c = ch(t);
    if i < 0 || i as usize >= c.n {
        return std::ptr::null_mut();
    }
    &mut *c.queues[i as usize] as *mut Obj<Queue> as P
}
unsafe extern "C" fn c_add(t: P, id: *const u32, idx: *mut i32) -> P {
    let c = ch(t);
    if id.is_null() {
        return std::ptr::null_mut();
    }
    for i in 0..c.n {
        if c.queues[i].data.id == *id {
            if !idx.is_null() {
                *idx = i as i32;
            }
            return &mut *c.queues[i] as *mut Obj<Queue> as P;
        }
    }
    if c.n >= c.queues.len() {
        return std::ptr::null_mut();
    }
    let i = c.n;
    c.n += 1;
    c.queues[i].data.id = *id;
    c.queues[i].data.n = 0;
    if !idx.is_null() {
        *idx = i as i32;
    }
    &mut *c.queues[i] as *mut Obj<Queue> as P
}
static CHANGES_VTBL: ChangesVtbl = ChangesVtbl { unk: unk!(Changes), get_parameter_count: c_count, get_parameter_data: c_data,
                                                 add_parameter_data: c_add };
fn new_changes(n: usize) -> Box<Obj<Changes>> {
    let queues = (0..n.max(1)).map(|_| new_obj(&QUEUE_VTBL as *const QueueVtbl as *const c_void, IID_PARAM_VALUE_QUEUE, false,
                                                Queue { id: 0, n: 0, pts: [(0, 0.0); QUEUE_POINTS] })).collect();
    new_obj(&CHANGES_VTBL as *const ChangesVtbl as *const c_void, IID_PARAMETER_CHANGES, false, Changes { queues, n: 0 })
}

// --- IEventList (empty: an effect insert receives no notes) ---
#[repr(C)]
struct EventsVtbl {
    unk: UnkVtbl,
    get_event_count: unsafe extern "C" fn(P) -> i32,
    get_event: unsafe extern "C" fn(P, i32, P) -> TResult,
    add_event: unsafe extern "C" fn(P, P) -> TResult,
}
unsafe extern "C" fn e_count(_t: P) -> i32 {
    0
}
unsafe extern "C" fn e_get(_t: P, _i: i32, _e: P) -> TResult {
    K_INVALID
}
unsafe extern "C" fn e_add(_t: P, _e: P) -> TResult {
    K_OK // output events (notes) are ignored
}
static EVENTS_VTBL: EventsVtbl = EventsVtbl { unk: unk!(()), get_event_count: e_count, get_event: e_get, add_event: e_add };

// ------------------------------------------------------------------------------------- modules
struct Module {
    path: String,
    factory: P,
}
unsafe impl Send for Module {}
static MODULES: Mutex<Vec<Module>> = Mutex::new(Vec::new());

/// The shared object of a bundle: <bundle>/Contents/x86_64-linux/<name>.so (or the only .so there); a plain file
/// is taken as it is (old single-file layout).
fn binary_of(bundle: &str) -> Result<String, (u32, String)> {
    let b = bundle.trim_end_matches('/');
    let md = std::fs::metadata(b).map_err(|_| (ST_ERR_NOT_FOUND, format!("VST3 bundle not found: {}", b)))?;
    if md.is_file() {
        return Ok(b.to_string());
    }
    let dir = format!("{}/Contents/x86_64-linux", b);
    let stem = b.rsplit('/').next().unwrap_or(b).trim_end_matches(".vst3").to_string();
    let want = format!("{}/{}.so", dir, stem);
    if std::path::Path::new(&want).is_file() {
        return Ok(want);
    }
    let mut sos: Vec<String> = std::fs::read_dir(&dir).map(|it| it.filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".so")).collect()).unwrap_or_default();
    sos.sort();
    sos.first().map(|n| format!("{}/{}", dir, n))
        .ok_or((ST_ERR_NOT_FOUND, format!("VST3 bundle without x86_64-linux binary: {}", b)))
}

fn module(bundle: &str) -> Result<P, (u32, String)> {
    let path = binary_of(bundle)?;
    let mut g = MODULES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(m) = g.iter().find(|m| m.path == path) {
        return Ok(m.factory);
    }
    let h = plugin::dl_open(&path).map_err(|e| (ST_ERR_INSTANTIATE, format!("cannot load {}: {}", path, e)))?;
    let entry = plugin::dl_sym(h, "ModuleEntry");
    if !entry.is_null() {
        let f: unsafe extern "C" fn(P) -> bool = unsafe { std::mem::transmute(entry) };
        if !unsafe { f(h) } {
            return Err((ST_ERR_INSTANTIATE, format!("{}: ModuleEntry refused", path)));
        }
    }
    let gf = plugin::dl_sym(h, "GetPluginFactory");
    if gf.is_null() {
        return Err((ST_ERR_INSTANTIATE, format!("{}: no GetPluginFactory (not a VST3 plugin)", path)));
    }
    let gf: unsafe extern "C" fn() -> P = unsafe { std::mem::transmute(gf) };
    let factory = unsafe { gf() };
    if factory.is_null() {
        return Err((ST_ERR_INSTANTIATE, format!("{}: GetPluginFactory returned nothing", path)));
    }
    g.push(Module { path, factory });
    Ok(factory)
}

struct ClassRow {
    cid: TUID,
    name: String,
    subcats: String,
    vendor: String,
}

fn classes(factory: P) -> Vec<ClassRow> {
    let f = unsafe { vt::<FactoryVtbl>(factory) };
    let f2 = unsafe { query(factory, &IID_PLUGIN_FACTORY2) };
    let mut fi: PFactoryInfo = unsafe { std::mem::zeroed() };
    unsafe { (f.get_factory_info)(factory, &mut fi) };
    let fvendor = plugin::cfield(&fi.vendor);
    let n = unsafe { (f.count_classes)(factory) }.clamp(0, 4096);
    let mut out = Vec::new();
    for i in 0..n {
        let mut ci: PClassInfo = unsafe { std::mem::zeroed() };
        if unsafe { (f.get_class_info)(factory, i, &mut ci) } != K_OK || plugin::cfield(&ci.category) != AUDIO_MODULE_CLASS {
            continue;
        }
        let mut row = ClassRow { cid: ci.cid, name: plugin::cfield(&ci.name), subcats: String::new(), vendor: fvendor.clone() };
        if !f2.is_null() {
            let mut c2: PClassInfo2 = unsafe { std::mem::zeroed() };
            if unsafe { (vt::<Factory2Vtbl>(f2).get_class_info2)(f2, i, &mut c2) } == K_OK {
                row.subcats = plugin::cfield(&c2.sub_categories);
                let v = plugin::cfield(&c2.vendor);
                if !v.is_empty() {
                    row.vendor = v;
                }
            }
        }
        out.push(row);
    }
    unsafe { release(f2) };
    out
}

fn find(uri: &str) -> Result<(String, TUID), (u32, String)> {
    let (file, id) = plugin::split_uri(uri, "vst3").ok_or((ST_ERR_NOT_FOUND, format!("bad VST3 URI {}", uri)))?;
    let cid = unhex(id).ok_or((ST_ERR_NOT_FOUND, format!("bad VST3 class id in {}", uri)))?;
    if let Some(p) = plugin::locate("VST3_PATH", file) {
        return Ok((p, cid));
    }
    for (root, rel) in plugin::scan("VST3_PATH", "vst3") {
        let p = format!("{}/{}", root, rel);
        if let Ok(f) = module(&p) {
            if classes(f).iter().any(|c| c.cid == cid) {
                return Ok((p, cid));
            }
        }
    }
    Err((ST_ERR_NOT_FOUND, format!("VST3 plugin not installed: {}", uri)))
}

// ------------------------------------------------------------------------------------- the instance
#[derive(Clone, Copy, PartialEq)]
enum Map {
    Plain,
    Steps(i32),
}

struct PInfo {
    id: u32,
    flags: i32,
    steps: i32,
    unit_id: i32,
    map: Map,
    name: String,
    units: String,
    def_norm: f64,
}

pub struct Vst3 {
    comp: P,
    proc_: P,
    ctrl: P,
    ctrl_separate: bool,
    cp_comp: P,
    cp_ctrl: P,
    handler: Box<Obj<Handler>>,
    rate: f64,
    info: Vec<PInfo>,
    params: Vec<ParamInfo>,
    by_id: Vec<(u32, usize)>,
    vals: Vec<f32>,
    pend: Vec<Option<f64>>, // normalized value waiting for the next process()
    n_pend: usize,
    out_pend: Vec<Option<f64>>, // normalized value the processor reported, converted in idle()
    n_out_pend: usize,          // entries of out_pend set: idle() walks them only when some are (per block, 2026-10-18)
    in_buses: Vec<i32>,
    out_buses: Vec<i32>,
    main_in: Option<usize>,
    main_out: Option<usize>,
    in_data: Vec<Vec<Vec<f32>>>,
    out_scratch: Vec<Vec<Vec<f32>>>,
    in_ptrs: Vec<Vec<*mut f32>>,
    out_ptrs: Vec<Vec<*mut f32>>,
    in_bufs: Vec<AudioBusBuffers>,
    out_bufs: Vec<AudioBusBuffers>,
    in_changes: Box<Obj<Changes>>,
    out_changes: Box<Obj<Changes>>,
    events: Box<Obj<()>>,
    ctx: Box<ProcessContext>,
    active: bool,
    lat: i32,
    pub process_errors: u64,
}

impl Drop for Vst3 {
    fn drop(&mut self) {
        self.deactivate();
        unsafe {
            if !self.cp_comp.is_null() && !self.cp_ctrl.is_null() {
                (vt::<ConnectionPointVtbl>(self.cp_comp).disconnect)(self.cp_comp, self.cp_ctrl);
                (vt::<ConnectionPointVtbl>(self.cp_ctrl).disconnect)(self.cp_ctrl, self.cp_comp);
            }
            release(self.cp_comp);
            release(self.cp_ctrl);
            if !self.ctrl.is_null() {
                (vt::<ControllerVtbl>(self.ctrl).set_component_handler)(self.ctrl, std::ptr::null_mut());
                if self.ctrl_separate {
                    (vt::<ControllerVtbl>(self.ctrl).terminate)(self.ctrl);
                }
                release(self.ctrl);
            }
            release(self.proc_);
            if !self.comp.is_null() {
                (vt::<ComponentVtbl>(self.comp).terminate)(self.comp);
                release(self.comp);
            }
        }
    }
}

fn buses(comp: P, dir: i32) -> (Vec<i32>, Option<usize>) {
    let c = unsafe { vt::<ComponentVtbl>(comp) };
    let n = unsafe { (c.get_bus_count)(comp, K_AUDIO, dir) }.clamp(0, 16);
    let mut v = Vec::new();
    let mut main = None;
    for i in 0..n {
        let mut bi: BusInfo = unsafe { std::mem::zeroed() };
        if unsafe { (c.get_bus_info)(comp, K_AUDIO, dir, i, &mut bi) } != K_OK {
            v.push(0);
            continue;
        }
        if main.is_none() && bi.bus_type == K_MAIN {
            main = Some(i as usize);
        }
        v.push(bi.channel_count.clamp(0, 64));
    }
    (v, main)
}

/// Component + controller of class `cid`, initialised and connected (not active). Returns (component, controller,
/// separate controller?, component connection point, controller connection point).
fn instantiate(bundle: &str, cid: &TUID) -> Result<(P, P, bool, P, P), (u32, String)> {
    let factory = module(bundle)?;
    let f = unsafe { vt::<FactoryVtbl>(factory) };
    let mut comp: P = std::ptr::null_mut();
    if unsafe { (f.create_instance)(factory, cid.as_ptr(), IID_COMPONENT.as_ptr(), &mut comp) } != K_OK || comp.is_null() {
        return Err((ST_ERR_NOT_FOUND, format!("VST3 class {} not in {}", hex(cid), bundle)));
    }
    let c = unsafe { vt::<ComponentVtbl>(comp) };
    if unsafe { (c.initialize)(comp, host_app()) } != K_OK {
        unsafe { release(comp) };
        return Err((ST_ERR_INSTANTIATE, format!("VST3 component {} refused initialize", hex(cid))));
    }
    let mut ctrl = unsafe { query(comp, &IID_EDIT_CONTROLLER) };
    let mut separate = false;
    if ctrl.is_null() {
        let mut ccid: TUID = [0; 16];
        if unsafe { (c.get_controller_class_id)(comp, ccid.as_mut_ptr()) } == K_OK && ccid != [0; 16] {
            let mut x: P = std::ptr::null_mut();
            if unsafe { (f.create_instance)(factory, ccid.as_ptr(), IID_EDIT_CONTROLLER.as_ptr(), &mut x) } == K_OK && !x.is_null() {
                if unsafe { (vt::<ControllerVtbl>(x).initialize)(x, host_app()) } == K_OK {
                    ctrl = x;
                    separate = true;
                } else {
                    unsafe { release(x) };
                }
            }
        }
    }
    let (mut cp_comp, mut cp_ctrl) = (std::ptr::null_mut(), std::ptr::null_mut());
    if separate {
        cp_comp = unsafe { query(comp, &IID_CONNECTION_POINT) };
        cp_ctrl = unsafe { query(ctrl, &IID_CONNECTION_POINT) };
        if !cp_comp.is_null() && !cp_ctrl.is_null() {
            unsafe {
                (vt::<ConnectionPointVtbl>(cp_comp).connect)(cp_comp, cp_ctrl);
                (vt::<ConnectionPointVtbl>(cp_ctrl).connect)(cp_ctrl, cp_comp);
            }
        }
        // the controller starts from the component's state (SDK hosts do this right after connecting)
        let mut st = Vec::new();
        let (r, data) = with_stream(Vec::new(), &mut |s| unsafe { (c.get_state)(comp, s) });
        if r == K_OK {
            st = data;
        }
        if !st.is_empty() {
            with_stream(st, &mut |s| unsafe { (vt::<ControllerVtbl>(ctrl).set_component_state)(ctrl, s) });
        }
    }
    Ok((comp, ctrl, separate, cp_comp, cp_ctrl))
}

fn read_params(ctrl: P) -> Vec<PInfo> {
    let mut v = Vec::new();
    if ctrl.is_null() {
        return v;
    }
    let e = unsafe { vt::<ControllerVtbl>(ctrl) };
    let n = unsafe { (e.get_parameter_count)(ctrl) }.clamp(0, 8192);
    for i in 0..n {
        let mut pi: ParameterInfo = unsafe { std::mem::zeroed() };
        if unsafe { (e.get_parameter_info)(ctrl, i, &mut pi) } != K_OK {
            continue;
        }
        let to_plain = |x: f64| unsafe { (e.normalized_param_to_plain)(ctrl, pi.id, x) };
        let (lo, hi) = (to_plain(0.0), to_plain(1.0));
        let map = if pi.step_count > 0 {
            let integral = lo.fract() == 0.0 && hi.fract() == 0.0 && (hi - lo).abs() == pi.step_count as f64;
            if integral { Map::Plain } else { Map::Steps(pi.step_count) }
        } else {
            Map::Plain
        };
        v.push(PInfo { id: pi.id, flags: pi.flags, steps: pi.step_count, unit_id: pi.unit_id, map, name: utf16(&pi.title),
                       units: utf16(&pi.units), def_norm: pi.default_normalized_value.clamp(0.0, 1.0) });
    }
    v
}

fn exposed(pi: &PInfo) -> bool {
    pi.flags & (PF_V_BYPASS | PF_V_PROGRAM_CHANGE) == 0
}

pub fn make(uri: &str, rate: f64, _block: usize) -> Result<Vst3, (u32, String)> {
    let (bundle, cid) = find(uri)?;
    let (comp, ctrl, separate, cp_comp, cp_ctrl) = instantiate(&bundle, &cid)?;
    let proc_ = unsafe { query(comp, &IID_AUDIO_PROCESSOR) };
    let handler = new_obj(&HANDLER_VTBL as *const HandlerVtbl as *const c_void, IID_COMPONENT_HANDLER, false,
                          Handler { restart: AtomicU32::new(0), edits: Mutex::new(Vec::with_capacity(64)) });
    let mut v = Vst3 {
        comp, proc_, ctrl, ctrl_separate: separate, cp_comp, cp_ctrl, handler, rate, info: Vec::new(), params: Vec::new(),
        by_id: Vec::new(), vals: Vec::new(), pend: Vec::new(), n_pend: 0, out_pend: Vec::new(), n_out_pend: 0, in_buses: Vec::new(),
        out_buses: Vec::new(), main_in: None, main_out: None, in_data: Vec::new(), out_scratch: Vec::new(), in_ptrs: Vec::new(),
        out_ptrs: Vec::new(), in_bufs: Vec::new(), out_bufs: Vec::new(), in_changes: new_changes(QUEUES_BEFORE_PARAMS),
        out_changes: new_changes(QUEUES_BEFORE_PARAMS), events: new_obj(&EVENTS_VTBL as *const EventsVtbl as *const c_void, IID_EVENT_LIST, false, ()),
        ctx: Box::new(unsafe { std::mem::zeroed() }), active: false, lat: 0, process_errors: 0,
    };
    if proc_.is_null() {
        return Err((ST_ERR_PORTS, "VST3 component without IAudioProcessor".into()));
    }
    if !ctrl.is_null() {
        let hp = &mut *v.handler as *mut Obj<Handler> as P;
        unsafe { (vt::<ControllerVtbl>(ctrl).set_component_handler)(ctrl, hp) };
    }
    // Buses: stereo main in / out asked; refused -> what the plugin has. Every audio bus is activated (sidechain
    // inputs read silence, extra outputs go to scratch).
    let (ib, _) = buses(comp, K_INPUT);
    let (ob, _) = buses(comp, K_OUTPUT);
    let pr = unsafe { vt::<ProcessorVtbl>(proc_) };
    let arr = |dir: i32, n: usize| -> Vec<u64> {
        (0..n).map(|i| {
            let mut a: u64 = 0;
            unsafe { (pr.get_bus_arrangement)(proc_, dir, i as i32, &mut a) };
            a
        }).collect()
    };
    let (mut ia, mut oa) = (arr(K_INPUT, ib.len()), arr(K_OUTPUT, ob.len()));
    if !ia.is_empty() {
        ia[0] = SPEAKER_STEREO;
    }
    if !oa.is_empty() {
        oa[0] = SPEAKER_STEREO;
    }
    let ok = unsafe { (pr.set_bus_arrangements)(proc_, ia.as_mut_ptr(), ia.len() as i32, oa.as_mut_ptr(), oa.len() as i32) } == K_OK;
    if !ok && !ia.is_empty() && !oa.is_empty() {
        let (mut ia2, mut oa2) = (ia.clone(), oa.clone());
        ia2[0] = SPEAKER_MONO;
        oa2[0] = SPEAKER_MONO;
        unsafe { (pr.set_bus_arrangements)(proc_, ia2.as_mut_ptr(), ia2.len() as i32, oa2.as_mut_ptr(), oa2.len() as i32) };
    }
    let (in_buses, main_in) = buses(comp, K_INPUT);
    let (out_buses, main_out) = buses(comp, K_OUTPUT);
    let c = unsafe { vt::<ComponentVtbl>(comp) };
    for i in 0..in_buses.len() {
        unsafe { (c.activate_bus)(comp, K_AUDIO, K_INPUT, i as i32, 1) };
    }
    for i in 0..out_buses.len() {
        unsafe { (c.activate_bus)(comp, K_AUDIO, K_OUTPUT, i as i32, 1) };
    }
    let mut setup = ProcessSetup { process_mode: K_REALTIME, symbolic_sample_size: K_SAMPLE32, max_samples_per_block: MAXB as i32,
                                   sample_rate: rate };
    if unsafe { (pr.setup_processing)(proc_, &mut setup) } != K_OK {
        return Err((ST_ERR_INSTANTIATE, "VST3 setupProcessing refused (32-bit realtime)".into()));
    }
    let mk = |bb: &Vec<i32>| -> Vec<Vec<Vec<f32>>> { bb.iter().map(|&c| vec![vec![0.0f32; MAXB]; c as usize]).collect() };
    v.in_data = mk(&in_buses);
    v.out_scratch = mk(&out_buses);
    v.in_ptrs = v.in_data.iter_mut().map(|chs| chs.iter_mut().map(|x| x.as_mut_ptr()).collect()).collect();
    v.out_ptrs = v.out_scratch.iter_mut().map(|chs| chs.iter_mut().map(|x| x.as_mut_ptr()).collect()).collect();
    v.in_bufs = (0..in_buses.len()).map(|i| AudioBusBuffers { num_channels: in_buses[i], silence_flags: 0,
                                                              channel_buffers32: v.in_ptrs[i].as_mut_ptr() }).collect();
    v.out_bufs = (0..out_buses.len()).map(|i| AudioBusBuffers { num_channels: out_buses[i], silence_flags: 0,
                                                                channel_buffers32: v.out_ptrs[i].as_mut_ptr() }).collect();
    v.in_buses = in_buses;
    v.out_buses = out_buses;
    v.main_in = main_in;
    v.main_out = main_out;
    v.ctx.sample_rate = rate;
    v.ctx.tempo = 120.0;
    v.ctx.time_sig_numerator = 4;
    v.ctx.time_sig_denominator = 4;
    v.ctx.state = CTX_CONT_TIME_VALID | CTX_TEMPO_VALID | CTX_TIME_SIG_VALID;
    // Parameters
    let all = read_params(ctrl);
    v.info = all.into_iter().filter(exposed).collect();
    let e = if ctrl.is_null() { None } else { Some(unsafe { vt::<ControllerVtbl>(ctrl) }) };
    for pi in v.info.iter() {
        let (min, max, def, mut flags) = match (pi.map, e) {
            (Map::Steps(n), _) => (0.0f32, n as f32, (pi.def_norm * n as f64).round() as f32, PF_INTEGER),
            (Map::Plain, Some(e)) => {
                let tp = |x: f64| unsafe { (e.normalized_param_to_plain)(ctrl, pi.id, x) };
                let (lo, hi, d) = (tp(0.0), tp(1.0), tp(pi.def_norm));
                let mut f = if pi.steps > 0 { PF_INTEGER } else { 0 };
                if pi.steps == 0 && lo > 0.0 && hi / lo > 10.0 {
                    let mid = tp(0.5);
                    let g = (lo * hi).sqrt();
                    if ((mid - g) / g).abs() < 0.05 {
                        f |= PF_LOG;
                    }
                }
                (lo as f32, hi as f32, d as f32, f)
            }
            (Map::Plain, None) => (0.0, 1.0, pi.def_norm as f32, 0),
        };
        if pi.steps == 1 {
            flags |= PF_TOGGLED;
        }
        if pi.flags & PF_V_LIST != 0 {
            flags |= PF_ENUM;
        }
        if pi.flags & PF_V_READ_ONLY != 0 {
            flags |= PF_OUTPUT;
        }
        v.params.push(ParamInfo { symbol: format!("p{}", pi.id), name: pi.name.clone(), min, max, def, flags, index: pi.id });
    }
    v.by_id = v.info.iter().enumerate().map(|(k, x)| (x.id, k)).collect();
    v.by_id.sort_unstable();
    let n = v.info.len();
    v.vals = v.params.iter().map(|p| p.def).collect();
    v.pend = vec![None; n];
    v.out_pend = vec![None; n];
    v.in_changes = new_changes(n.min(MAXP));
    v.out_changes = new_changes(n.min(MAXP));
    v.refresh_values();
    Ok(v)
}

impl Vst3 {
    fn ec(&self) -> Option<&'static ControllerVtbl> {
        if self.ctrl.is_null() { None } else { Some(unsafe { vt::<ControllerVtbl>(self.ctrl) }) }
    }
    fn k_of(&self, id: u32) -> Option<usize> {
        self.by_id.binary_search_by_key(&id, |x| x.0).ok().map(|i| self.by_id[i].1)
    }
    /// console value -> normalized
    fn to_norm(&self, k: usize, v: f32) -> f64 {
        let pi = &self.info[k];
        match (pi.map, self.ec()) {
            (Map::Steps(n), _) => (v as f64 / n as f64).clamp(0.0, 1.0),
            (Map::Plain, Some(e)) => (unsafe { (e.plain_param_to_normalized)(self.ctrl, pi.id, v as f64) }).clamp(0.0, 1.0),
            (Map::Plain, None) => (v as f64).clamp(0.0, 1.0),
        }
    }
    /// normalized -> console value
    fn from_norm(&self, k: usize, x: f64) -> f32 {
        let pi = &self.info[k];
        match (pi.map, self.ec()) {
            (Map::Steps(n), _) => (x * n as f64).round() as f32,
            (Map::Plain, Some(e)) => (unsafe { (e.normalized_param_to_plain)(self.ctrl, pi.id, x) }) as f32,
            (Map::Plain, None) => x as f32,
        }
    }
    fn refresh_values(&mut self) {
        let e = match self.ec() {
            Some(e) => e,
            None => return,
        };
        for k in 0..self.info.len() {
            if self.pend[k].is_some() {
                continue;
            }
            let x = unsafe { (e.get_param_normalized)(self.ctrl, self.info[k].id) };
            if x.is_finite() {
                self.vals[k] = self.from_norm(k, x);
            }
        }
    }
    fn query_latency(&mut self) {
        let l = unsafe { (vt::<ProcessorVtbl>(self.proc_).get_latency_samples)(self.proc_) };
        self.lat = if l < 10_000_000 { l as i32 } else { -1 };
    }
}

impl Plugin for Vst3 {
    fn params(&self) -> &[ParamInfo] {
        &self.params
    }
    fn set_param(&mut self, k: usize, v: f32) {
        if k >= self.params.len() || self.params[k].is_output() {
            return;
        }
        if self.vals[k].to_bits() == v.to_bits() && self.pend[k].is_none() {
            return;
        }
        let x = self.to_norm(k, v);
        self.vals[k] = v;
        if self.pend[k].is_none() {
            self.n_pend += 1;
        }
        self.pend[k] = Some(x);
        if let Some(e) = self.ec() {
            unsafe { (e.set_param_normalized)(self.ctrl, self.info[k].id, x) };
        }
    }
    fn get_param(&self, k: usize) -> f32 {
        self.vals.get(k).copied().unwrap_or(0.0)
    }
    fn latency(&self) -> i32 {
        self.lat
    }
    fn audio_io(&self) -> (usize, usize) {
        let ai = self.main_in.map(|i| self.in_buses[i] as usize).unwrap_or(0);
        let ao = self.main_out.map(|i| self.out_buses[i] as usize).unwrap_or(0);
        (ai.min(MAX_AUDIO), ao.min(MAX_AUDIO))
    }
    fn activate(&mut self) {
        if self.active {
            return;
        }
        let c = unsafe { vt::<ComponentVtbl>(self.comp) };
        if unsafe { (c.set_active)(self.comp, 1) } != K_OK {
            sys::elog("vst3: setActive(true) refused: output will be silence");
            return;
        }
        unsafe { (vt::<ProcessorVtbl>(self.proc_).set_processing)(self.proc_, 1) };
        self.active = true;
        self.query_latency();
    }
    fn deactivate(&mut self) {
        if !self.active {
            return;
        }
        unsafe {
            (vt::<ProcessorVtbl>(self.proc_).set_processing)(self.proc_, 0);
            (vt::<ComponentVtbl>(self.comp).set_active)(self.comp, 0);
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
        if let Some(mi) = self.main_in {
            for c in 0..self.in_buses[mi] as usize {
                let dst = self.in_data[mi][c].as_mut_ptr();
                match ins.get(c) {
                    Some(&s) if !s.is_null() => unsafe { std::ptr::copy_nonoverlapping(s, dst, n) },
                    _ => unsafe { std::ptr::write_bytes(dst, 0, n) },
                }
            }
        }
        if let Some(mo) = self.main_out {
            for c in 0..self.out_buses[mo] as usize {
                self.out_ptrs[mo][c] = match outs.get(c) {
                    Some(&o) if !o.is_null() => o,
                    _ => self.out_scratch[mo][c].as_mut_ptr(),
                };
            }
        }
        // input parameter changes (no allocation: preallocated queues, one point at offset 0)
        {
            let chg = &mut self.in_changes.data;
            chg.n = 0;
            if self.n_pend > 0 {
                for k in 0..self.info.len() {
                    if let Some(x) = self.pend[k].take() {
                        if chg.n < chg.queues.len() {
                            let qd = &mut chg.queues[chg.n].data;
                            qd.id = self.info[k].id;
                            qd.n = 1;
                            qd.pts[0] = (0, x);
                            chg.n += 1;
                        }
                    }
                }
                self.n_pend = 0;
            }
        }
        self.out_changes.data.n = 0;
        let mut pd = ProcessData {
            process_mode: K_REALTIME, symbolic_sample_size: K_SAMPLE32, num_samples: n as i32,
            num_inputs: self.in_bufs.len() as i32, num_outputs: self.out_bufs.len() as i32,
            inputs: self.in_bufs.as_mut_ptr(), outputs: self.out_bufs.as_mut_ptr(),
            input_parameter_changes: &mut *self.in_changes as *mut Obj<Changes> as P,
            output_parameter_changes: &mut *self.out_changes as *mut Obj<Changes> as P,
            input_events: &mut *self.events as *mut Obj<()> as P, output_events: &mut *self.events as *mut Obj<()> as P,
            process_context: &mut *self.ctx,
        };
        let r = unsafe { (vt::<ProcessorVtbl>(self.proc_).process)(self.proc_, &mut pd) };
        self.ctx.project_time_samples += n as i64;
        self.ctx.continous_time_samples += n as i64;
        if r != K_OK {
            self.process_errors += 1;
            for &o in outs {
                if !o.is_null() {
                    unsafe { std::ptr::write_bytes(o, 0, n) };
                }
            }
        }
        // what the processor reported: kept as normalized, converted between blocks
        let oc = &self.out_changes.data;
        for i in 0..oc.n {
            let qd = &oc.queues[i].data;
            if qd.n > 0 {
                if let Ok(j) = self.by_id.binary_search_by_key(&qd.id, |x| x.0) {
                    let k = self.by_id[j].1;
                    if self.out_pend[k].is_none() {
                        self.n_out_pend += 1;
                    }
                    self.out_pend[k] = Some(qd.pts[qd.n - 1].1);
                }
            }
        }
    }
    fn idle(&mut self) {
        let walk = if self.n_out_pend > 0 { self.out_pend.len() } else { 0 };
        self.n_out_pend = 0;
        for k in 0..walk {
            if let Some(x) = self.out_pend[k].take() {
                // READ-ONLY parameters (meters) only. For a writable one the processor holds what the host sent; a
                // plugin that changes one itself says so through the controller (performEdit, `edits` below). Surge XT
                // Effects (JUCE) reported its OLD effect type right after receiving a new one: adopted, the console
                // showed a wrong value, and echoed to the controller it SET the old type back into the DSP — the
                // values given at insertion were lost (bench 2026-10-18).
                if x.is_finite() && self.pend[k].is_none() && self.params[k].is_output() {
                    self.vals[k] = self.from_norm(k, x);
                    if let Some(e) = self.ec() {
                        unsafe { (e.set_param_normalized)(self.ctrl, self.info[k].id, x) };
                    }
                }
            }
        }
        let edits: Vec<(u32, f64)> = match self.handler.data.edits.try_lock() {
            Ok(mut e) if !e.is_empty() => std::mem::take(&mut *e),
            _ => Vec::new(),
        };
        for (id, x) in edits {
            if let Some(k) = self.k_of(id) {
                if !self.params[k].is_output() && x.is_finite() {
                    let v = self.from_norm(k, x);
                    self.vals[k] = v;
                    if self.pend[k].is_none() {
                        self.n_pend += 1;
                    }
                    self.pend[k] = Some(x.clamp(0.0, 1.0));
                }
            }
        }
        let f = self.handler.data.restart.swap(0, Ordering::AcqRel) as i32;
        if f & RESTART_LATENCY != 0 && self.active {
            self.query_latency();
        }
        if f & RESTART_PARAM_VALUES != 0 {
            self.refresh_values();
        }
    }
    /// State = the component's (processor) state + the controller's, both opaque, packed with their lengths, + the
    /// console values at the time (`values`). Why the values too: a controller is not bound to reflect a component
    /// state at once (JUCE's syncs its parameters later, on its own message thread, which a host without an event loop
    /// never runs) — read back from it, a restored plugin would announce its DEFAULTS, the engine would adopt them and
    /// send them back, undoing the state it had just restored (seen 2026-10-18 with Surge XT Effects).
    fn save_state(&mut self) -> Result<Vec<u8>, String> {
        let c = unsafe { vt::<ComponentVtbl>(self.comp) };
        let comp = self.comp;
        let (r, cs) = with_stream(Vec::new(), &mut |s| unsafe { (c.get_state)(comp, s) });
        if r != K_OK {
            return Err(format!("vst3 component getState failed ({})", r));
        }
        let mut es = Vec::new();
        if let (Some(e), true) = (self.ec(), self.ctrl_separate) {
            let ctrl = self.ctrl;
            let (r2, d) = with_stream(Vec::new(), &mut |s| unsafe { (e.get_state)(ctrl, s) });
            if r2 == K_OK {
                es = d;
            }
        }
        if cs.len() + es.len() + 64 > STATE_MAX {
            return Err("vst3 state larger than the exchange area".into());
        }
        let mut vals = String::new();
        for (k, p) in self.params.iter().enumerate() {
            if !p.is_output() {
                vals.push_str(&format!("{}={}\n", p.symbol, self.vals[k]));
            }
        }
        Ok(plugin::state_pack(STATE_MAGIC, &[("component", &cs), ("controller", &es), ("values", vals.as_bytes())]))
    }
    fn restore_state(&mut self, s: &[u8]) -> Result<(), String> {
        let secs = plugin::state_unpack(STATE_MAGIC, s)?;
        let get = |n: &str| secs.iter().find(|(k, _)| k == n).map(|(_, b)| b.to_vec());
        let comp_st = get("component").ok_or("vst3 state without component section")?;
        let c = unsafe { vt::<ComponentVtbl>(self.comp) };
        let comp = self.comp;
        let (r, _) = with_stream(comp_st.clone(), &mut |s| unsafe { (c.set_state)(comp, s) });
        if r != K_OK {
            return Err(format!("vst3 component setState refused ({})", r));
        }
        if let Some(e) = self.ec() {
            let ctrl = self.ctrl;
            if self.ctrl_separate {
                with_stream(comp_st, &mut |s| unsafe { (e.set_component_state)(ctrl, s) });
                if let Some(cs) = get("controller") {
                    if !cs.is_empty() {
                        with_stream(cs, &mut |s| unsafe { (e.set_state)(ctrl, s) });
                    }
                }
            } else {
                with_stream(comp_st, &mut |s| unsafe { (e.set_component_state)(ctrl, s) });
            }
        }
        for p in self.pend.iter_mut() {
            *p = None;
        }
        // what the processor reported BEFORE the state (block-size probe, an earlier run) is older than the state
        for p in self.out_pend.iter_mut() {
            *p = None;
        }
        self.n_out_pend = 0;
        if let Ok(mut e) = self.handler.data.edits.try_lock() {
            e.clear();
        }
        self.n_pend = 0;
        self.refresh_values();
        // the values saved with the state win over what the controller says now (see save_state). Nobody is TOLD them:
        // the processor has them (its own state), the controller got setComponentState — and setting a value again
        // is not neutral: Surge XT Effects resets the parameters of its effect when its effect type is set, even to
        // the same type; told in port order (type last), the restored parameters went back to the type's defaults
        // (bench 2026-10-18)
        if let Some(v) = get("values") {
            // the « parameter values changed » this restore made the plugin raise must not re-read the controller
            // (still stale, see save_state) over the values below
            self.handler.data.restart.fetch_and(!(RESTART_PARAM_VALUES as u32), Ordering::AcqRel);
            let t = String::from_utf8_lossy(&v).into_owned();
            for line in t.lines() {
                if let Some((sym, x)) = line.split_once('=') {
                    if let (Some(k), Ok(x)) = (self.params.iter().position(|p| p.symbol == sym && !p.is_output()), x.parse::<f32>()) {
                        self.vals[k] = self.params[k].clamp(x);
                    }
                }
            }
        }
        Ok(())
    }
}

/// `describe` for a VST3 class: its parameters with their text (getParamStringByValue), unit and unit group.
pub fn describe(uri: &str) -> Result<String, (u32, String)> {
    let v = make(uri, 48000.0, 256)?;
    let e = v.ec();
    let mut units: Vec<(i32, String)> = Vec::new();
    let ui = unsafe { query(v.ctrl, &IID_UNIT_INFO) };
    if !ui.is_null() {
        let t = unsafe { vt::<UnitInfoVtbl>(ui) };
        let n = unsafe { (t.get_unit_count)(ui) }.clamp(0, 1024);
        for i in 0..n {
            let mut u: UnitInfoS = unsafe { std::mem::zeroed() };
            if unsafe { (t.get_unit_info)(ui, i, &mut u) } == K_OK && u.id != 0 {
                units.push((u.id, utf16(&u.name)));
            }
        }
        unsafe { release(ui) };
    }
    let text = |k: usize, x: f64| -> Option<String> {
        let e = e?;
        let mut buf = [0u16; 128];
        if unsafe { (e.get_param_string_by_value)(v.ctrl, v.info[k].id, x, buf.as_mut_ptr()) } == K_OK {
            Some(utf16(&buf))
        } else {
            None
        }
    };
    let mut out = Vec::new();
    for (k, pi) in v.info.iter().enumerate() {
        let p = &v.params[k];
        let mut props: Vec<&'static str> = Vec::new();
        if p.flags & PF_INTEGER != 0 {
            props.push("lv2:integer");
        }
        if p.flags & PF_TOGGLED != 0 {
            props.push("lv2:toggled");
        }
        if p.flags & PF_LOG != 0 {
            props.push("pprops:logarithmic");
        }
        if pi.flags & PF_V_HIDDEN != 0 {
            props.push("pprops:notOnGUI");
        }
        let scale = if pi.steps > 0 {
            let to_norm = |val: f64| -> f64 {
                match pi.map {
                    Map::Steps(n) => val / n as f64,
                    Map::Plain => e.map(|e| unsafe { (e.plain_param_to_normalized)(v.ctrl, pi.id, val) }).unwrap_or(val),
                }
            };
            let mut s = plugin::steps_scale(p.min as f64, p.max as f64, &mut |val| text(k, to_norm(val)));
            if s.is_empty() && matches!(pi.map, Map::Steps(_)) {
                // step index domain: always name the steps (their index means nothing to the operator)
                s = (0..=pi.steps).map(|i| (i as f32, text(k, i as f64 / pi.steps as f64).unwrap_or_else(|| i.to_string()))).collect();
            }
            s
        } else {
            Vec::new()
        };
        if !scale.is_empty() && p.flags & PF_TOGGLED == 0 {
            props.push("lv2:enumeration");
        }
        let group = units.iter().find(|(id, _)| *id == pi.unit_id).map(|(_, n)| n.clone()).unwrap_or_default();
        out.push(DescParam {
            index: k as u32, symbol: p.symbol.clone(), name: pi.name.clone(), min: p.min, max: p.max, def: p.def,
            output: p.is_output(), props, group, unit_symbol: pi.units.clone(), scale,
        });
    }
    Ok(plugin::describe_json(uri, &out))
}

/// `list-file <bundle.vst3>`: every audio class of the bundle, each instantiated once (inside the sandbox).
pub fn list_file(bundle: &str) -> Result<Vec<Listed>, (u32, String)> {
    let factory = module(bundle)?;
    let rel = plugin::rel_to_root("VST3_PATH", bundle);
    let lib = binary_of(bundle)?;
    let mut out = Vec::new();
    for row in classes(factory) {
        let subs: Vec<String> = row.subcats.split('|').filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
        let mut l = Listed {
            uri: format!("vst3:{}#{}", rel, hex(&row.cid)), name: row.name.clone(), class: subs.first().cloned().unwrap_or_default(),
            classes: subs.iter().map(|s| format!("vst3:{}", s)).collect(), library: plugin::file_uri(&lib), audio_in: 0,
            audio_out: 0, controls: 0, usable: false, reason: "", missing: Vec::new(), format: "vst3", vendor: row.vendor.clone(),
        };
        match make(&l.uri, 48000.0, 256) {
            Ok(v) => {
                let (ai, ao) = (v.main_in.map(|i| v.in_buses[i] as usize).unwrap_or(0),
                                v.main_out.map(|i| v.out_buses[i] as usize).unwrap_or(0));
                l.audio_in = ai;
                l.audio_out = ao;
                l.controls = v.params.iter().filter(|p| !p.is_output()).count();
                l.judge();
                if v.params.len() > MAXP {
                    l.reason = "too_many_controls";
                    l.usable = false;
                }
            }
            Err((_, msg)) => {
                l.reason = "instantiate_failed";
                l.missing = vec![msg];
            }
        }
        out.push(l);
    }
    Ok(out)
}
