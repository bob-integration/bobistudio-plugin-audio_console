// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// Minimal glibc / Linux x86_64 bindings — written by hand to keep the crate dependency-free.
#![allow(non_camel_case_types, dead_code)]

use std::os::raw::{c_char, c_int, c_long, c_uint, c_ulong, c_void};

pub type size_t = usize;
pub type pid_t = i32;
pub type uid_t = u32;
pub type gid_t = u32;

#[repr(C)]
pub struct timespec {
    pub tv_sec: i64,
    pub tv_nsec: i64,
}

#[repr(C)]
pub struct sched_param {
    pub sched_priority: c_int,
}

#[repr(C)]
pub struct rlimit {
    pub cur: u64,
    pub max: u64,
}

extern "C" {
    pub fn syscall(n: c_long, ...) -> c_long;
    pub fn mmap(addr: *mut c_void, len: size_t, prot: c_int, flags: c_int, fd: c_int, off: i64) -> *mut c_void;
    pub fn close(fd: c_int) -> c_int;
    pub fn getpid() -> pid_t;
    pub fn getppid() -> pid_t;
    pub fn getuid() -> uid_t;
    pub fn geteuid() -> uid_t;
    pub fn getgid() -> gid_t;
    pub fn setresuid(r: uid_t, e: uid_t, s: uid_t) -> c_int;
    pub fn setresgid(r: gid_t, e: gid_t, s: gid_t) -> c_int;
    pub fn setgroups(n: size_t, list: *const gid_t) -> c_int;
    pub fn prctl(op: c_int, ...) -> c_int;
    pub fn setrlimit(res: c_int, rl: *const rlimit) -> c_int;
    pub fn getrlimit(res: c_int, rl: *mut rlimit) -> c_int;
    pub fn sched_setscheduler(pid: pid_t, policy: c_int, param: *const sched_param) -> c_int;
    pub fn sched_getscheduler(pid: pid_t) -> c_int;
    pub fn sched_getparam(pid: pid_t, param: *mut sched_param) -> c_int;
    pub fn signal(sig: c_int, handler: usize) -> usize;
    pub fn sched_setaffinity(pid: pid_t, size: size_t, mask: *const u64) -> c_int;
    pub fn dlopen(name: *const c_char, flags: c_int) -> *mut c_void;
    pub fn dlsym(h: *mut c_void, name: *const c_char) -> *mut c_void;
    pub fn dlerror() -> *const c_char;
    pub fn clock_gettime(clk: c_int, ts: *mut timespec) -> c_int;
    pub fn unshare(flags: c_int) -> c_int;
    pub fn mount(src: *const c_char, target: *const c_char, fstype: *const c_char, flags: c_ulong,
                 data: *const c_void) -> c_int;
    pub fn open(path: *const c_char, flags: c_int, ...) -> c_int;
    pub fn socket(domain: c_int, ty: c_int, proto: c_int) -> c_int;
    pub fn kill(pid: pid_t, sig: c_int) -> c_int;
    pub fn raise(sig: c_int) -> c_int;
    pub fn fork() -> pid_t;
    pub fn access(path: *const c_char, mode: c_int) -> c_int;
    pub fn waitpid(pid: pid_t, status: *mut c_int, opts: c_int) -> pid_t;
    pub fn execve(path: *const c_char, argv: *const *const c_char, envp: *const *const c_char) -> c_int;
    pub fn fstat(fd: c_int, st: *mut c_void) -> c_int;
    pub fn lseek(fd: c_int, off: i64, whence: c_int) -> i64;
    pub fn clearenv() -> c_int;
    pub fn setenv(name: *const c_char, value: *const c_char, overwrite: c_int) -> c_int;
    pub fn __errno_location() -> *mut c_int;
    pub fn write(fd: c_int, buf: *const c_void, n: size_t) -> isize;
    pub fn _exit(code: c_int) -> !;
}

pub fn errno() -> i32 {
    unsafe { *__errno_location() }
}

// --- syscall numbers (x86_64) ---
pub const SYS_FUTEX: c_long = 202;
pub const SYS_SECCOMP: c_long = 317;
pub const SYS_CLOSE_RANGE: c_long = 436;
pub const SYS_LANDLOCK_CREATE_RULESET: c_long = 444;
pub const SYS_LANDLOCK_ADD_RULE: c_long = 445;
pub const SYS_LANDLOCK_RESTRICT_SELF: c_long = 446;

pub const FUTEX_WAIT: c_int = 0;
pub const FUTEX_WAKE: c_int = 1;

pub const PROT_READ: c_int = 1;
pub const PROT_WRITE: c_int = 2;
pub const MAP_SHARED: c_int = 1;
pub const MAP_FAILED: *mut c_void = !0usize as *mut c_void;

pub const CLOCK_MONOTONIC: c_int = 1;

pub const RTLD_NOW: c_int = 2;
pub const RTLD_LOCAL: c_int = 0;

pub const PR_SET_PDEATHSIG: c_int = 1;
pub const PR_SET_DUMPABLE: c_int = 4;
pub const PR_SET_NO_NEW_PRIVS: c_int = 38;
pub const PR_GET_NO_NEW_PRIVS: c_int = 39;

pub const RLIMIT_FSIZE: c_int = 1;
pub const RLIMIT_DATA: c_int = 2;
pub const RLIMIT_CORE: c_int = 4;
pub const RLIMIT_NPROC: c_int = 6;
pub const RLIMIT_NOFILE: c_int = 7;
pub const RLIMIT_RTPRIO: c_int = 14;
pub const RLIMIT_RTTIME: c_int = 15;

pub const SCHED_OTHER: c_int = 0;
pub const SCHED_FIFO: c_int = 1;
pub const SIG_IGN: usize = 1;

pub const CLONE_THREAD: u32 = 0x0001_0000;
pub const CLONE_NEWNS: c_int = 0x0002_0000;
pub const CLONE_NEWIPC: c_int = 0x0800_0000;
pub const CLONE_NEWUSER: c_int = 0x1000_0000;
pub const CLONE_NEWNET: c_int = 0x4000_0000;

pub const MS_NOSUID: c_ulong = 2;
pub const MS_NODEV: c_ulong = 4;
pub const MS_NOEXEC: c_ulong = 8;
pub const MS_REC: c_ulong = 16384;
pub const MS_PRIVATE: c_ulong = 1 << 18;

pub const O_RDONLY: c_int = 0;
pub const O_WRONLY: c_int = 1;
pub const O_RDWR: c_int = 2;
pub const O_CREAT: c_int = 0o100;
pub const O_CLOEXEC: c_int = 0o2000000;
pub const O_PATH: c_int = 0o10000000;
pub const O_DIRECTORY: c_int = 0o200000;

pub const AF_UNIX: c_int = 1;
pub const AF_INET: c_int = 2;
pub const SOCK_STREAM: c_int = 1;
pub const SOCK_DGRAM: c_int = 2;

pub const SIGKILL: c_int = 9;
pub const SIGSEGV: c_int = 11;
pub const SIGXCPU: c_int = 24;

pub const EPERM: u32 = 1;
pub const ENOSYS: u32 = 38;

pub fn now_ns() -> u64 {
    let mut t = timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { clock_gettime(CLOCK_MONOTONIC, &mut t) };
    (t.tv_sec as u64) * 1_000_000_000 + t.tv_nsec as u64
}

pub fn futex_wait(addr: *const u32, val: u32, timeout_ns: u64) {
    let ts = timespec { tv_sec: (timeout_ns / 1_000_000_000) as i64, tv_nsec: (timeout_ns % 1_000_000_000) as i64 };
    unsafe { syscall(SYS_FUTEX, addr, FUTEX_WAIT, val as c_uint, &ts as *const timespec, 0usize, 0u32) };
}

pub fn futex_wake(addr: *const u32) {
    unsafe { syscall(SYS_FUTEX, addr, FUTEX_WAKE, 1 as c_int, 0usize, 0usize, 0u32) };
}

pub fn cstr(s: &str) -> std::ffi::CString {
    std::ffi::CString::new(s.replace('\0', "")).unwrap()
}

/// Raw stderr line (no allocation of a std handle, safe after the sandbox).
pub fn elog(msg: &str) {
    let line = format!("bobi_plugin_host: {}\n", msg);
    unsafe { write(2, line.as_ptr() as *const c_void, line.len()) };
}
