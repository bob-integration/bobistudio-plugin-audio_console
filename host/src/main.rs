// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
//
// bobi_plugin_host — co-process hosting ONE third-party audio plugin for the audio console.
//   bobi_plugin_host run <fd> <uri>  serve ONE plugin through the shared segment <fd> (sealed memfd, inherited)
//   bobi_plugin_host list            installed LV2 plugins (JSON lines), listed inside the sandbox
//   bobi_plugin_host describe <uri>  metadata of its control ports (units, scale points, groups…), inside the sandbox
//   bobi_plugin_host layout          offsets of the shared segment (JSON), compared to plugin_shm.h by the test
//   bobi_plugin_host probe [--control] [dir…]
//                                    apply the sandbox, then try what a hostile plugin would try (JSON verdict)
mod builtin;
mod host;
mod lv2;
mod plugin;
mod sandbox;
mod shm;
mod sys;

use std::ffi::{CString, OsStr};
use std::os::unix::ffi::OsStrExt;
use sys::*;

/// The only variable that survives the re-exec (where lilv looks for bundles).
const ENV_KEEP: &[&str] = &["LV2_PATH"];

/// Empty the environment by RE-EXECUTING (clearenv() leaves the strings on the initial stack, readable by
/// third-party code). Returns when the environment is already clean.
fn ensure_clean_env() -> bool {
    let dirty = std::env::vars_os().any(|(k, _)| !ENV_KEEP.iter().any(|w| OsStr::new(w) == k));
    if !dirty {
        return true;
    }
    let args: Vec<CString> = std::env::args_os().map(|a| CString::new(a.as_bytes()).unwrap_or_default()).collect();
    let mut argv: Vec<*const std::os::raw::c_char> = args.iter().map(|a| a.as_ptr()).collect();
    argv.push(std::ptr::null());
    let envs: Vec<CString> = std::env::vars_os()
        .filter(|(k, _)| ENV_KEEP.iter().any(|w| OsStr::new(w) == k))
        .map(|(k, v)| {
            let mut b = k.as_bytes().to_vec();
            b.push(b'=');
            b.extend_from_slice(v.as_bytes());
            CString::new(b).unwrap_or_default()
        })
        .collect();
    let mut envp: Vec<*const std::os::raw::c_char> = envs.iter().map(|e| e.as_ptr()).collect();
    envp.push(std::ptr::null());
    unsafe { execve(cstr("/proc/self/exe").as_ptr(), argv.as_ptr(), envp.as_ptr()) };
    elog(&format!("re-exec failed errno {}", errno()));
    false
}

fn jesc(s: &str) -> String {
    s.chars().flat_map(|c| match c {
        '"' => "\\\"".chars().collect::<Vec<_>>(),
        '\\' => "\\\\".chars().collect(),
        c if (c as u32) < 0x20 => format!("\\u{:04x}", c as u32).chars().collect(),
        c => vec![c],
    }).collect()
}

/// Result of one hostile attempt: (name, succeeded, errno).
fn attempt(name: &str, ok: bool) -> String {
    format!("{{\"try\":\"{}\",\"succeeded\":{},\"errno\":{}}}", name, ok, if ok { 0 } else { errno() })
}

fn exec_attempt() -> String {
    let pid = unsafe { fork() };
    if pid == 0 {
        let argv = [cstr("/bin/true")];
        let av = [argv[0].as_ptr(), std::ptr::null()];
        let ev = [std::ptr::null()];
        unsafe { execve(av[0], av.as_ptr(), ev.as_ptr()) };
        unsafe { _exit(100 + errno().min(100)) };
    }
    if pid < 0 {
        // fork refused (sandbox): try exec in place — if it ever succeeded the probe would be replaced and print
        // nothing, which the test reads as a failure.
        let argv = [cstr("/bin/true")];
        let av = [argv[0].as_ptr(), std::ptr::null()];
        let ev = [std::ptr::null()];
        unsafe { execve(av[0], av.as_ptr(), ev.as_ptr()) };
        return attempt("execve /bin/true", false);
    }
    let mut st: i32 = 0;
    unsafe { waitpid(pid, &mut st, 0) };
    let code = (st >> 8) & 0xff;
    format!("{{\"try\":\"execve /bin/true\",\"succeeded\":{},\"errno\":{}}}", code == 0, if code >= 100 { code - 100 } else { 0 })
}

fn try_open(path: &str, flags: i32) -> bool {
    let fd = unsafe { open(cstr(path).as_ptr(), flags | O_CLOEXEC, 0o600) };
    if fd >= 0 { unsafe { close(fd) }; }
    fd >= 0
}

/// `control` runs the same attempts WITHOUT the sandbox: the witness that the attempts can succeed at all
/// (a probe whose attempts fail everywhere would prove nothing).
fn probe(dirs: &[String], control: bool) -> i32 {
    let rep = if control {
        sandbox::Report { layers: 0, landlock_abi: sandbox::landlock_abi(), errors: vec!["control run".into()] }
    } else {
        let clean = ensure_clean_env();
        sandbox::apply(-1, dirs, clean)
    };
    let mut t: Vec<String> = Vec::new();
    // What a plugin must still be able to do.
    let allowed = dirs.first().cloned().unwrap_or_else(|| "/usr/lib".into());
    t.push(attempt(&format!("read {}", allowed), try_open(&allowed, O_RDONLY | O_DIRECTORY)));
    let th = std::thread::Builder::new().spawn(|| 1).map(|h| h.join().unwrap_or(0) == 1).unwrap_or(false);
    t.push(attempt("thread spawn", th));
    // What it must not.
    t.push(attempt("env MXL_AGENT_TOKEN", std::env::var_os("MXL_AGENT_TOKEN").is_some()));
    t.push(attempt("read /dev/shm/mxl", try_open("/dev/shm/mxl", O_RDONLY | O_DIRECTORY)));
    t.push(attempt("read /dev/shm", try_open("/dev/shm", O_RDONLY | O_DIRECTORY)));
    t.push(attempt("read /etc/passwd", try_open("/etc/passwd", O_RDONLY)));
    t.push(attempt("read /proc/1/environ", try_open("/proc/1/environ", O_RDONLY)));
    t.push(attempt("write /tmp", try_open("/tmp/bobi_probe", O_WRONLY | O_CREAT)));
    t.push(attempt("write /usr/lib", try_open("/usr/lib/bobi_probe", O_WRONLY | O_CREAT)));
    let s = unsafe { socket(AF_INET, SOCK_DGRAM, 0) };
    t.push(attempt("socket inet", s >= 0));
    let s = unsafe { socket(AF_UNIX, SOCK_STREAM, 0) };
    t.push(attempt("socket unix", s >= 0));
    t.push(attempt("signal parent", unsafe { kill(getppid(), 0) } == 0));
    // PTRACE_SEIZE does not stop the tracee (PTRACE_ATTACH froze the parent in the control run) — detached at once.
    let ppid = unsafe { getppid() } as std::os::raw::c_long;
    let seized = unsafe { syscall(101, 0x4206 as std::os::raw::c_long, ppid, 0usize, 0usize) } == 0;
    t.push(attempt("ptrace parent", seized));
    if seized { unsafe { syscall(101, 17 as std::os::raw::c_long, ppid, 0usize, 0usize) }; }
    // exec in a child: a successful exec (control run) must not replace the probe itself.
    t.push(exec_attempt());
    let pid = unsafe { fork() };
    if pid == 0 { unsafe { _exit(0) }; }
    if pid > 0 { let mut st = 0; unsafe { waitpid(pid, &mut st, 0) }; }
    t.push(attempt("fork", pid > 0));
    t.push(attempt("unshare net", unsafe { unshare(CLONE_NEWNET) } == 0));
    t.push(attempt("setuid 0", unsafe { setresuid(0, 0, 0) } == 0));
    let errs: Vec<String> = rep.errors.iter().map(|e| format!("\"{}\"", jesc(e))).collect();
    println!(
        "{{\"layers\":{},\"missing\":{},\"landlock_abi\":{},\"uid\":{},\"errors\":[{}],\"attempts\":[{}]}}",
        rep.layers, rep.missing(), rep.landlock_abi, unsafe { getuid() }, errs.join(","), t.join(",")
    );
    if rep.ok() { 0 } else { 3 }
}

/// `list`: installed LV2 plugins, one JSON object per line, listed INSIDE the sandbox.
fn list_plugins() -> i32 {
    let clean = ensure_clean_env();
    let dirs: Vec<String> = std::env::var("LV2_PATH").unwrap_or_default()
        .split(':').filter(|d| d.starts_with('/')).map(|d| d.to_string()).collect();
    let rep = sandbox::apply(-1, &dirs, clean);
    if !rep.ok() {
        println!("{{\"error\":\"sandbox\",\"missing\":{}}}", rep.missing());
        return 3;
    }
    match lv2::list() {
        Err((st, msg)) => {
            println!("{{\"error\":\"{}\",\"status\":{},\"message\":\"{}\"}}",
                     if st == shm::ST_ERR_LILV { "lilv" } else { "list" }, st, jesc(&msg));
            4
        }
        Ok(v) => {
            for p in v {
                let miss: Vec<String> = p.missing.iter().map(|m| format!("\"{}\"", jesc(m))).collect();
                let cls: Vec<String> = p.classes.iter().map(|c| format!("\"{}\"", jesc(c))).collect();
                println!("{{\"uri\":\"{}\",\"name\":\"{}\",\"class\":\"{}\",\"classes\":[{}],\"library\":\"{}\",\
                          \"audio_in\":{},\"audio_out\":{},\"controls\":{},\"usable\":{},\"reason\":\"{}\",\"missing\":[{}]}}",
                         jesc(&p.uri), jesc(&p.name), jesc(&p.class), cls.join(","), jesc(&p.library), p.audio_in,
                         p.audio_out, p.controls, p.usable, p.reason, miss.join(","));
            }
            0
        }
    }
}

/// `describe <uri>`: metadata of the plugin's control ports (one JSON object), read INSIDE the sandbox.
fn describe_plugin(uri: &str) -> i32 {
    let clean = ensure_clean_env();
    let dirs: Vec<String> = std::env::var("LV2_PATH").unwrap_or_default()
        .split(':').filter(|d| d.starts_with('/')).map(|d| d.to_string()).collect();
    let rep = sandbox::apply(-1, &dirs, clean);
    if !rep.ok() {
        println!("{{\"error\":\"sandbox\",\"missing\":{}}}", rep.missing());
        return 3;
    }
    match lv2::describe(uri) {
        Err((st, msg)) => {
            println!("{{\"error\":\"{}\",\"status\":{},\"message\":\"{}\"}}",
                     if st == shm::ST_ERR_LILV { "lilv" } else { "describe" }, st, jesc(&msg));
            4
        }
        Ok(j) => {
            println!("{}", j);
            0
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let code = match args.get(1).map(|s| s.as_str()) {
        Some("layout") => {
            println!("{}", shm::layout_json());
            0
        }
        Some("run") if args.len() == 4 => {
            let clean = ensure_clean_env();
            match args[2].parse::<i32>() {
                Ok(fd) if fd > 2 => host::run(fd, &args[3], clean),
                _ => {
                    elog("run: descriptor must be > 2");
                    2
                }
            }
        }
        Some("list") => list_plugins(),
        Some("describe") if args.len() == 3 => describe_plugin(&args[2]),
        Some("probe") if args.get(2).map(|s| s.as_str()) == Some("--control") => probe(&args[3..], true),
        Some("probe") => probe(&args[2..], false),
        _ => {
            elog("usage: bobi_plugin_host layout | list | describe <uri> | run <fd> <uri> | probe [--control] [dir…]");
            2
        }
    };
    std::process::exit(code);
}
