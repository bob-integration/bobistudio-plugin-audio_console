// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// Sandbox of the plugin host — applied to ITSELF before any third-party code is loaded.
//
// Measured on 2026-10-17 in a default Docker container (docs/chantiers/CONSOLE_PLUGINS_TIERS.md):
// namespaces are refused (EPERM), Landlock (ABI 6) and seccomp filters are available. So the sandbox
// is built WITHOUT namespaces:
//   descriptors closed (but the segment) -> rlimits -> dedicated uid/gid -> no_new_privs ->
//   Landlock (read-only allow-list of paths, no TCP, signals and abstract sockets scoped) ->
//   seccomp (deny-list: socket, exec, ptrace, mount, bpf, keyctl, io_uring, namespaces…).
// Real time (2026-10-18): the console's audio thread runs SCHED_FIFO at `rt_priority`; the host serves at the
// priority just below (the CEILING, given by the engine) and the plugin may create its own real-time threads up to
// it, never above the audio thread. Both are granted by RLIMIT_RTPRIO = ceiling, set with the other rlimits BEFORE
// the uid change: lowering a limit needs no privilege, raising one needs CAP_SYS_RESOURCE, which the dedicated uid
// does not have — the plugin can never lift it. The kernel lets an unprivileged task switch to SCHED_FIFO up to
// RLIMIT_RTPRIO, so the host takes it itself once qualified (host.rs), under seccomp (sched_setscheduler /
// sched_setattr are not in the deny-list) and no_new_privs (no effect on scheduling).
// The guard is RLIMIT_RTTIME: a real-time thread that runs RT_TIME_SOFT_US of CPU without blocking gets SIGXCPU
// (default action: the process dies), RT_TIME_HARD_US gets SIGKILL (for a plugin that ignores SIGXCPU). Why 200 ms:
// a host thread blocks on the futex every block (5 ms) and its budget is 2 ms, so a legitimate thread never comes
// near it (100 budgets); and it must stay far below what the kernel's fair server (6.12: CFS gets 50 ms per 1 s
// when real-time tasks starve it, by preempting ALL of them, the audio thread included) waits before acting —
// a hog dies long before the fair server would take the core from the audio thread. Measured at the bench.
// The environment is emptied by re-exec in main.rs (clearenv() would leave the original strings on the
// initial stack, where third-party code can still read them).
//
// A MANDATORY layer that cannot be set makes `apply` fail: the host then refuses to load the plugin and
// says so (PLUG_ST_ERR_SANDBOX + text), never runs it with a weaker sandbox in silence.
#![allow(dead_code)]

use crate::sys::*;
use std::os::raw::{c_int, c_ulong, c_void};

pub const SB_ENV: u32 = 1;
pub const SB_FDS: u32 = 2;
pub const SB_RLIMIT: u32 = 4;
pub const SB_UID: u32 = 8;
pub const SB_NNP: u32 = 16;
pub const SB_LANDLOCK_FS: u32 = 32;
pub const SB_LANDLOCK_NET: u32 = 64;
pub const SB_SECCOMP: u32 = 128;
pub const SB_LANDLOCK_SCOPE: u32 = 1024;

/// Layers without which no plugin is loaded. UID is added when the host starts as root.
pub const SB_MANDATORY: u32 = SB_ENV | SB_FDS | SB_RLIMIT | SB_NNP | SB_LANDLOCK_FS | SB_SECCOMP;

/// Dedicated identity of the host when started as root (no name in /etc/passwd needed).
pub const HOST_UID: u32 = 64_990;
pub const HOST_GID: u32 = 64_990;

/// Read-only paths every host needs (dynamic loader, libraries, lilv, plugin bundles' dependencies).
pub const BASE_PATHS: &[&str] = &[
    "/usr/lib", "/usr/local/lib", "/lib", "/lib64", "/usr/share/zoneinfo",
    "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/dev/null", "/dev/urandom",
    "/proc/self/exe", "/sys/devices/system/cpu",
];

/// RLIMIT_RTTIME (µs of real-time CPU without a blocking call): SIGXCPU at the soft limit, SIGKILL at the hard one.
pub const RT_TIME_SOFT_US: u64 = 200_000;
pub const RT_TIME_HARD_US: u64 = 300_000;

pub struct Report {
    pub layers: u32,
    /// RLIMIT_RTPRIO actually set: the highest SCHED_FIFO priority the host and its plugin may take (0 = none).
    pub rt_ceiling: u32,
    pub landlock_abi: i32,
    pub errors: Vec<String>,
}

// --- Landlock (uapi/linux/landlock.h) ---
const LL_CREATE_RULESET_VERSION: u32 = 1;
const LL_RULE_PATH_BENEATH: c_int = 1;
const FS_EXECUTE: u64 = 1;
const FS_WRITE_FILE: u64 = 1 << 1;
const FS_READ_FILE: u64 = 1 << 2;
const FS_READ_DIR: u64 = 1 << 3;
const FS_ALL_V1: u64 = (1 << 13) - 1;
const FS_REFER: u64 = 1 << 13;      // ABI 2
const FS_TRUNCATE: u64 = 1 << 14;   // ABI 3
const FS_IOCTL_DEV: u64 = 1 << 15;  // ABI 5
const NET_BIND_TCP: u64 = 1;        // ABI 4
const NET_CONNECT_TCP: u64 = 2;
const SCOPE_ABSTRACT_UNIX: u64 = 1; // ABI 6
const SCOPE_SIGNAL: u64 = 2;

#[repr(C)]
struct RulesetAttr {
    fs: u64,
    net: u64,
    scoped: u64,
}

#[repr(C, packed)]
struct PathBeneath {
    allowed: u64,
    parent_fd: i32,
}

pub fn landlock_abi() -> i32 {
    unsafe { syscall(SYS_LANDLOCK_CREATE_RULESET, 0usize, 0usize, LL_CREATE_RULESET_VERSION) as i32 }
}

fn landlock(abi: i32, read_paths: &[String], rep: &mut Report) -> Result<(), String> {
    if abi < 1 {
        return Err(format!("landlock unavailable (errno {})", errno()));
    }
    let mut fs = FS_ALL_V1;
    if abi >= 2 { fs |= FS_REFER; }
    if abi >= 3 { fs |= FS_TRUNCATE; }
    if abi >= 5 { fs |= FS_IOCTL_DEV; }
    let net = if abi >= 4 { NET_BIND_TCP | NET_CONNECT_TCP } else { 0 };
    let scoped = if abi >= 6 { SCOPE_ABSTRACT_UNIX | SCOPE_SIGNAL } else { 0 };
    let attr = RulesetAttr { fs, net, scoped };
    let size: usize = if abi >= 6 { 24 } else if abi >= 4 { 16 } else { 8 };
    let rs = unsafe { syscall(SYS_LANDLOCK_CREATE_RULESET, &attr as *const RulesetAttr, size, 0u32) } as c_int;
    if rs < 0 {
        return Err(format!("landlock_create_ruleset errno {}", errno()));
    }
    for p in read_paths {
        let fd = unsafe { open(cstr(p).as_ptr(), O_PATH | O_CLOEXEC) };
        if fd < 0 {
            continue; // absent path: nothing to allow
        }
        let mut st = [0u8; 144];
        unsafe { fstat(fd, st.as_mut_ptr() as *mut c_void) };
        let mode = u32::from_ne_bytes([st[24], st[25], st[26], st[27]]); // st_mode, x86_64 struct stat
        let is_dir = mode & 0o170000 == 0o040000;
        // A file rule may only carry file rights (else EINVAL).
        let allowed = if is_dir { FS_EXECUTE | FS_READ_FILE | FS_READ_DIR } else { FS_EXECUTE | FS_READ_FILE };
        let allowed = if p == "/dev/null" { allowed | FS_WRITE_FILE } else { allowed };
        let pb = PathBeneath { allowed, parent_fd: fd };
        let r = unsafe { syscall(SYS_LANDLOCK_ADD_RULE, rs, LL_RULE_PATH_BENEATH, &pb as *const PathBeneath, 0u32) };
        unsafe { close(fd) };
        if r < 0 {
            unsafe { close(rs) };
            return Err(format!("landlock_add_rule {} errno {}", p, errno()));
        }
    }
    let r = unsafe { syscall(SYS_LANDLOCK_RESTRICT_SELF, rs, 0u32) };
    unsafe { close(rs) };
    if r < 0 {
        return Err(format!("landlock_restrict_self errno {}", errno()));
    }
    rep.layers |= SB_LANDLOCK_FS;
    if net != 0 { rep.layers |= SB_LANDLOCK_NET; }
    if scoped != 0 { rep.layers |= SB_LANDLOCK_SCOPE; }
    Ok(())
}

// --- seccomp (classic BPF) ---
#[repr(C)]
struct SockFilter {
    code: u16,
    jt: u8,
    jf: u8,
    k: u32,
}

#[repr(C)]
struct SockFprog {
    len: u16,
    filter: *const SockFilter,
}

const BPF_LD_W_ABS: u16 = 0x20;
const BPF_JEQ_K: u16 = 0x15;
const BPF_JGE_K: u16 = 0x35;
const BPF_RET_K: u16 = 0x06;
const BPF_JSET_K: u16 = 0x45;
const NR_CLONE: u32 = 56;
const NR_CLONE3: u32 = 435;
const AUDIT_ARCH_X86_64: u32 = 0xC000_003E;
const RET_ALLOW: u32 = 0x7fff_0000;
const RET_KILL_PROCESS: u32 = 0x8000_0000;
const RET_ERRNO: u32 = 0x0005_0000;
const PR_SET_SECCOMP: c_int = 22;
const SECCOMP_MODE_FILTER: c_ulong = 2;

/// System calls a plugin never needs (x86_64 numbers; clone / clone3 are handled apart, see `seccomp`). Denied with EPERM, not killed: a plugin probing
/// for a facility gets an error it can handle; the console keeps a host that answers.
pub const DENIED: &[(u32, &str)] = &[
    (41, "socket"), (53, "socketpair"), (42, "connect"), (49, "bind"),
    (59, "execve"), (322, "execveat"), (57, "fork"), (58, "vfork"),
    (101, "ptrace"), (310, "process_vm_readv"), (311, "process_vm_writev"), (312, "kcmp"),
    (165, "mount"), (166, "umount2"), (155, "pivot_root"), (161, "chroot"),
    (428, "open_tree"), (429, "move_mount"), (430, "fsopen"), (431, "fsconfig"), (432, "fsmount"),
    (272, "unshare"), (308, "setns"),
    (321, "bpf"), (298, "perf_event_open"), (323, "userfaultfd"),
    (248, "add_key"), (249, "request_key"), (250, "keyctl"),
    (425, "io_uring_setup"), (426, "io_uring_enter"), (427, "io_uring_register"),
    (175, "init_module"), (313, "finit_module"), (176, "delete_module"),
    (246, "kexec_load"), (320, "kexec_file_load"), (169, "reboot"),
    (303, "name_to_handle_at"), (304, "open_by_handle_at"),
    (163, "acct"), (167, "swapon"), (168, "swapoff"), (139, "sysfs"), (156, "_sysctl"),
    (134, "uselib"), (135, "personality"), (172, "iopl"), (173, "ioperm"),
    (105, "setuid"), (106, "setgid"), (117, "setresuid"), (119, "setresgid"), (116, "setgroups"),
    // the host pins itself to its core (dedicated plugin cores) BEFORE the sandbox: the plugin may not leave it
    (203, "sched_setaffinity"),
];

fn seccomp(rep: &mut Report) -> Result<(), String> {
    let mut f: Vec<SockFilter> = Vec::new();
    let ins = |code, jt, jf, k| SockFilter { code, jt, jf, k };
    let n = DENIED.len();
    // Labels (instruction indices), the program is laid out as:
    //   0-5 arch / x32 checks, 6 clone?, 7 clone3?, 8.. deny-list, then the returns and the clone block.
    let l_allow = 8 + n;
    let l_errno = l_allow + 1;
    let l_enosys = l_allow + 2;
    let l_clone = l_allow + 3;
    let jt = |from: usize, to: usize| (to - from - 1) as u8;
    // Wrong architecture (i386 / x32 entry points) -> kill: the lists below only know x86_64 numbers.
    f.push(ins(BPF_LD_W_ABS, 0, 0, 4));                     // seccomp_data.arch
    f.push(ins(BPF_JEQ_K, 1, 0, AUDIT_ARCH_X86_64));
    f.push(ins(BPF_RET_K, 0, 0, RET_KILL_PROCESS));
    f.push(ins(BPF_LD_W_ABS, 0, 0, 0));                     // seccomp_data.nr
    f.push(ins(BPF_JGE_K, 0, 1, 0x4000_0000));              // x32 ABI bit
    f.push(ins(BPF_RET_K, 0, 0, RET_KILL_PROCESS));
    f.push(ins(BPF_JEQ_K, jt(6, l_clone), 0, NR_CLONE));
    f.push(ins(BPF_JEQ_K, jt(7, l_enosys), 0, NR_CLONE3));
    for (i, (nr, _)) in DENIED.iter().enumerate() {
        f.push(ins(BPF_JEQ_K, jt(8 + i, l_errno), 0, *nr));
    }
    f.push(ins(BPF_RET_K, 0, 0, RET_ALLOW));
    f.push(ins(BPF_RET_K, 0, 0, RET_ERRNO | EPERM));
    // clone3 hides its flags in a struct seccomp cannot read: ENOSYS makes glibc fall back to clone().
    f.push(ins(BPF_RET_K, 0, 0, RET_ERRNO | ENOSYS));
    // clone(): threads (CLONE_THREAD) allowed, a new process refused — no fork bomb, no helper process.
    f.push(ins(BPF_LD_W_ABS, 0, 0, 16));                    // seccomp_data.args[0], low 32 bits (flags)
    f.push(ins(BPF_JSET_K, 0, 1, CLONE_THREAD));
    f.push(ins(BPF_RET_K, 0, 0, RET_ALLOW));
    f.push(ins(BPF_RET_K, 0, 0, RET_ERRNO | EPERM));
    let prog = SockFprog { len: f.len() as u16, filter: f.as_ptr() };
    let r = unsafe { prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog as *const SockFprog, 0 as c_ulong, 0 as c_ulong) };
    if r != 0 {
        return Err(format!("seccomp filter errno {}", errno()));
    }
    rep.layers |= SB_SECCOMP;
    Ok(())
}

fn rlimits(rep: &mut Report, rt_prio: u32) -> Result<(), String> {
    let set = |res: c_int, cur: u64, max: u64| -> bool {
        let rl = rlimit { cur, max };
        unsafe { setrlimit(res, &rl) == 0 }
    };
    const RLIMIT_AS: c_int = 9;
    // Never ABOVE the inherited hard limit (raising it would need CAP_SYS_RESOURCE): the ceiling actually granted is
    // what the host will use, and what it reports.
    let mut cur = rlimit { cur: 0, max: 0 };
    let hard = if unsafe { getrlimit(RLIMIT_RTPRIO, &mut cur) } == 0 { cur.max } else { 0 };
    let ceiling = (rt_prio as u64).min(hard).min(99);
    let ok = set(RLIMIT_CORE, 0, 0)
        && set(RLIMIT_FSIZE, 0, 0)
        && set(RLIMIT_NOFILE, 64, 64)
        && set(RLIMIT_AS, 4 << 30, 4 << 30)
        && set(RLIMIT_RTPRIO, ceiling, ceiling)
        && set(RLIMIT_RTTIME, RT_TIME_SOFT_US, RT_TIME_HARD_US);
    if !ok {
        return Err(format!("setrlimit errno {}", errno()));
    }
    rep.rt_ceiling = ceiling as u32;
    rep.layers |= SB_RLIMIT;
    Ok(())
}

/// Apply every layer. `keep_fd` is the shared segment (already mapped; Landlock does not restrict a
/// descriptor opened before it). `read_paths` are added to BASE_PATHS (plugin directories). `rt_prio` = the
/// real-time ceiling asked by the engine (0 = the console is not real time: no plugin thread may be either).
pub fn apply(keep_fd: c_int, read_paths: &[String], env_clean: bool, rt_prio: u32) -> Report {
    let mut rep = Report { layers: 0, rt_ceiling: 0, landlock_abi: landlock_abi(), errors: Vec::new() };
    if env_clean {
        rep.layers |= SB_ENV;
    } else {
        rep.errors.push("environment not emptied".into());
    }
    // Descriptors: keep 0-2 (stderr is the host's log) and the segment.
    let r = if keep_fd > 3 {
        unsafe {
            syscall(SYS_CLOSE_RANGE, 3u32, (keep_fd - 1) as u32, 0u32) | syscall(SYS_CLOSE_RANGE, (keep_fd + 1) as u32, !0u32, 0u32)
        }
    } else {
        unsafe { syscall(SYS_CLOSE_RANGE, (keep_fd.max(2) + 1) as u32, !0u32, 0u32) }
    };
    if r == 0 { rep.layers |= SB_FDS; } else { rep.errors.push(format!("close_range errno {}", errno())); }
    if let Err(e) = rlimits(&mut rep, rt_prio) { rep.errors.push(e); }
    // Identity: from root to a dedicated uid with no supplementary group (groups first, uid last).
    let root = unsafe { geteuid() } == 0;
    if root {
        let ok = unsafe { setgroups(0, std::ptr::null()) == 0 && setresgid(HOST_GID, HOST_GID, HOST_GID) == 0
            && setresuid(HOST_UID, HOST_UID, HOST_UID) == 0 };
        if ok && unsafe { geteuid() } == HOST_UID {
            rep.layers |= SB_UID;
        } else {
            rep.errors.push(format!("setresuid errno {}", errno()));
        }
    } else {
        rep.layers |= SB_UID; // already unprivileged
    }
    // Credentials change clears these two: set them after.
    unsafe {
        prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong, 0 as c_ulong, 0 as c_ulong, 0 as c_ulong);
        prctl(PR_SET_DUMPABLE, 0 as c_ulong, 0 as c_ulong, 0 as c_ulong, 0 as c_ulong);
    }
    if unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1 as c_ulong, 0 as c_ulong, 0 as c_ulong, 0 as c_ulong) } == 0 {
        rep.layers |= SB_NNP;
    } else {
        rep.errors.push(format!("no_new_privs errno {}", errno()));
    }
    let mut paths: Vec<String> = BASE_PATHS.iter().map(|s| s.to_string()).collect();
    paths.extend(read_paths.iter().cloned());
    if let Err(e) = landlock(rep.landlock_abi, &paths, &mut rep) { rep.errors.push(e); }
    if let Err(e) = seccomp(&mut rep) { rep.errors.push(e); }
    rep
}

/// Pins the calling thread — and every thread it creates afterwards — to `cpu`. errno, 0 when done.
pub fn pin_cpu(cpu: u32) -> i32 {
    let mut mask = [0u64; 16];
    if cpu as usize >= mask.len() * 64 {
        return 22; // EINVAL
    }
    mask[cpu as usize / 64] |= 1u64 << (cpu % 64);
    if unsafe { sched_setaffinity(0, std::mem::size_of_val(&mask), mask.as_ptr()) } == 0 { 0 } else { errno() }
}

/// SCHED_FIFO at `prio` for the CALLING thread (Linux: pid 0 = the caller). errno, 0 when granted.
pub fn go_fifo(prio: u32) -> i32 {
    let sp = sched_param { sched_priority: prio as c_int };
    if unsafe { sched_setscheduler(0, SCHED_FIFO, &sp) } == 0 { 0 } else { errno() }
}

impl Report {
    pub fn mandatory(&self) -> u32 {
        SB_MANDATORY | SB_UID
    }
    pub fn missing(&self) -> u32 {
        self.mandatory() & !self.layers
    }
    pub fn ok(&self) -> bool {
        self.missing() == 0
    }
}
