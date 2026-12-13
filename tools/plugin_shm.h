// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 BOBI SAS, France
/* plugin_shm.h — contract of the memory shared between the console engine and the third-party plugin
 * host (co-process, docs/chantiers/CONSOLE_PLUGINS_TIERS_BANC0.md). ONE source of truth for the layout:
 * the Rust host (host/src/shm.rs) and the Python side (src/plugin_host.py) carry the same offsets, and
 * tests/verif_console_plugins_tiers.py compares the three (offsetof here, `layout` of the host binary,
 * constants of plugin_host.py) — a drift fails the test, never the antenna.
 *
 * The segment is a sealed memfd (F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL): the host can write inside but
 * can neither shrink it (which would SIGBUS the console) nor grow it. It is passed by DESCRIPTOR, never by a
 * name in /dev/shm (the host must not see /dev/shm at all).
 *
 * TRUST RULE. Everything in this segment may have been written by the host, which runs third-party code:
 * the engine NEVER takes a size, a pointer, a pid or a counter from it. It compares `done` / `out_seq` for
 * EQUALITY with its own private sequence number, copies `out` into its own buffer and checks finiteness on
 * that copy. The pid it may kill, the generation it trusts, its sequence number and its counters live in
 * private memory (`pst`, see audio_plan.c). Informative fields (latency, timings, parameter descriptions,
 * error text) are sanitised by the Python side before being published.
 *
 * Protocol (one block in flight, numbers taken from the bench):
 *   engine : host ready (host_ready == private gen) and nothing in flight -> copy in[], req = s (release),
 *            FUTEX_WAKE(req), FUTEX_WAIT_BITSET(done) until the ABSOLUTE deadline (block start + 2 ms,
 *            shared by all the plugin inserts of the console, and the per-insert budget); accepted only if
 *            done == s AND out_seq == s. Deadline missed -> the block passes DRY; while the host has not
 *            returned (done != s), following blocks pass dry too (never two blocks in flight). After
 *            PLUG_WD_BLOCKS busy blocks the AUDIO THREAD kills the host (SIGKILL, kill() never blocks).
 *   host   : waits on req (FUTEX_WAIT with a timeout, to serve commands), reads in[], applies parameters,
 *            runs the plugin, writes out[], out_seq = req, done = req, FUTEX_WAKE(done).
 */
#ifndef PLUGIN_SHM_H
#define PLUGIN_SHM_H
#include <stdint.h>

#define PLUG_MAGIC 0x31485042u        /* "BPH1" */
#define PLUG_PROTO 3                  /* 3 (2026-10-18): PLUG_MAXP 256 -> 4096 */
#define PLUG_MAXB 1024                /* samples per block */
#define PLUG_MAXCH 2                  /* audio channels exchanged (mono or stereo insert) */
#define PLUG_MAXP 4096                /* control ports described / settable (inputs + outputs; largest installed 2334) */
#define PLUG_SYM 48                   /* symbol / name field sizes (NUL terminated) */
#define PLUG_STATE_MAX (1u << 20)     /* opaque state blob, bytes */
#define PLUG_ERR 256

/* offsets (bytes) */
#define PO_MAGIC 0          /* u32  engine */
#define PO_PROTO 4          /* u32  engine */
#define PO_SIZE 8           /* u32  engine : total size */
#define PO_BLOCK 12         /* u32  engine : B */
#define PO_NCH 16           /* u32  engine : channels exchanged (1 | 2) */
#define PO_RATE 20          /* u32  engine */
#define PO_GEN 24           /* u32  engine : generation of the host instance expected to answer */
#define PO_REQ 64           /* u32  futex, engine : sequence number of the submitted block */
#define PO_DONE 128         /* u32  futex, host  : sequence number of the returned block */
#define PO_OUT_SEQ 132      /* u32  host : block whose result is in out[] */
#define PO_HOST_READY 136   /* u32  host : = generation once the plugin is instantiated and qualified */
#define PO_LATENCY 140      /* i32  host : latency DECLARED by the plugin (samples) */
#define PO_STATUS 144       /* u32  host : PLUG_ST_* */
#define PO_NPARAMS 148      /* u32  host : control ports described in info[] */
#define PO_PROC_LAST 152    /* u64  host : ns of the last run() */
#define PO_PROC_MAX 160     /* u64  host : max ns since the engine last cleared it */
#define PO_QUAL_P999 168    /* u64  host : qualification at load, p99.9 ns of run() */
#define PO_QUAL_MAX 176     /* u64  host : qualification at load, max ns */
#define PO_CMD_SEQ 184      /* u32  engine : command mailbox (save state…) */
#define PO_CMD 188          /* u32  engine : PLUG_CMD_* */
#define PO_CMD_ACK 192      /* u32  host : = cmd_seq once handled */
#define PO_CMD_RC 196       /* i32  host : 0 ok, < 0 error */
#define PO_PARAMS_GEN 200   /* u32  engine : bumped after writing values[] */
#define PO_PARAMS_ACK 204   /* u32  host : last params_gen applied */
#define PO_STATE_LEN 208    /* u32  engine (state to restore at start) / host (saved state) */
#define PO_SANDBOX 212      /* u32  host : PLUG_SB_* layers in force (informative, verified by the test) */
#define PO_BLOCKS 216       /* u64  host : blocks processed */
#define PO_LAT_MEAS 224     /* i32  host : latency MEASURED at load (impulse), -1 = inconclusive */
#define PO_PLUG_AIN 228     /* u32  host : audio inputs of the plugin */
#define PO_PLUG_AOUT 232    /* u32  host : audio outputs of the plugin */
#define PO_PLUG_BLOCK 236   /* u32  host : block length the PLUGIN runs at (= block, or the power of two of the adapter) */
#define PO_REBLOCK_LAT 240  /* u32  host : latency added by the block adapter (samples, included in PO_LATENCY) */
#define PO_HOST_WORK 248    /* u64  host : ns spent on the host's OWN per-block work (values applied, values published), summed */
#define PO_ERRMSG 256       /* char[256] host : "@code k=v ..." = a coded reason the console translates, else a plugin's words */
#define PO_IN 512           /* f32[2][1024] engine */
#define PO_OUT (PO_IN + PLUG_MAXCH * PLUG_MAXB * 4)               /* 8704  f32[2][1024] host */
#define PO_VALUES (PO_OUT + PLUG_MAXCH * PLUG_MAXB * 4)           /* 16896  f32[4096] engine : control inputs */
#define PO_INFO (PO_VALUES + PLUG_MAXP * 4)                       /* 33280  struct plug_param[4096] host */
#define PLUG_INFO_SIZE 128
#define PO_PARAM_OUT (PO_INFO + PLUG_MAXP * PLUG_INFO_SIZE)       /* 557568 f32[4096] host : current values (outputs too) */
/* VALUES SET (protocol 3): the engine writes values[k] THEN sets values_set[k] = 1, then bumps params_gen; the host
 * clears the flag BEFORE reading the value and applies the flagged ports only — never a walk of every port per gesture. */
#define PO_VALUES_SET (PO_PARAM_OUT + PLUG_MAXP * 4)              /* 573952 u8[4096] engine sets, host clears */
#define PO_STATE (PO_VALUES_SET + PLUG_MAXP)                      /* 578048 u8[1 MiB] */

/* ATOM TRANSPORT (protocol 2, 2026-10-18): the LV2 messages between the plugin and its NATIVE interface (plugin_gui).
 * Two single-producer / single-consumer byte rings with free-running u32 counters, never a lock, never a wait:
 *   output ring (host -> engine): after a block is RETURNED (done + wake), the host copies each atom of the plugin's atom
 *     output ports — only while now < sub_until (CLOCK_MONOTONIC ns, set by the engine for 2 s at each exchange with an
 *     interface): no interface, no copy. Full ring, record too big, more than PLUG_ATOM_OUT_BLOCK_MAX bytes in one block:
 *     the atom is DROPPED and counted (out_drop).
 *   input ring (engine -> host): records appended by the host, between blocks, as events at frame 0 of the plugin's atom
 *     input port; a record that does not fit before the next run stays in the ring.
 * Record: u32 atom length (header included), u16 slot (index in the atom port table), u16 0, the atom, zero padding to 8;
 * u32 0xFFFFFFFF = wrap marker (continue at offset 0). Atoms carry the HOST's URIDs: the host publishes its URID table
 * (entry k = URID k + 1: u16 length then the URI's bytes; length 0 = URI longer than PLUG_URI_MAX, unknown). The engine
 * translates to URIs and walks every atom again (trust rule: sizes, URIs, structure all checked there). */
#define PO_ATOM (PO_STATE + PLUG_STATE_MAX)                       /* 1100288 */
#define PO_A_SUB_UNTIL (PO_ATOM + 0)   /* u64 engine */
#define PO_A_OUT_W (PO_ATOM + 8)       /* u32 host : bytes written in the output ring */
#define PO_A_OUT_DROP (PO_ATOM + 12)   /* u32 host : output atoms dropped */
#define PO_A_OUT_R (PO_ATOM + 16)      /* u32 engine : bytes consumed from the output ring */
#define PO_A_IN_W (PO_ATOM + 20)       /* u32 engine */
#define PO_A_IN_R (PO_ATOM + 24)       /* u32 host */
#define PO_A_IN_BAD (PO_ATOM + 28)     /* u32 host : input records refused */
#define PO_A_URID_N (PO_ATOM + 32)     /* u32 host : URID entries published */
#define PO_A_URID_USED (PO_ATOM + 36)  /* u32 host : bytes used in the URID table */
#define PO_A_NPORTS (PO_ATOM + 40)     /* u32 host : atom ports described */
#define PO_A_OUT_COPIED (PO_ATOM + 44) /* u32 host : output atoms copied */
#define PO_A_PORTS (PO_ATOM + 64)      /* plug_atom_port[PLUG_MAX_ATOM_PORTS] host */
#define PLUG_ATOM_PORT_SIZE 64
#define PLUG_MAX_ATOM_PORTS 8
#define PO_ATOM_OUT (PO_ATOM + 1024)
#define PLUG_ATOM_OUT_RING (512 * 1024)
#define PO_ATOM_IN (PO_ATOM_OUT + PLUG_ATOM_OUT_RING)
#define PLUG_ATOM_IN_RING (64 * 1024)
#define PO_URIDS (PO_ATOM_IN + PLUG_ATOM_IN_RING)
#define PLUG_URIDS_SIZE (64 * 1024)
#define PLUG_ATOM_REC_MAX_OUT (128 * 1024)
#define PLUG_ATOM_REC_MAX_IN (16 * 1024)
#define PLUG_ATOM_OUT_BLOCK_MAX (64 * 1024)
#define PLUG_URI_MAX 1024
#define PLUG_SHM_SIZE (((PO_URIDS + PLUG_URIDS_SIZE) + 4095) & ~4095u)   /* 1757184 */

/* one atom port (untrusted : sanitised by the Python side) */
typedef struct {
    uint32_t index;            /* port index in the plugin */
    uint32_t output;           /* 1 = output (plugin -> interface) */
    uint32_t size;             /* buffer bytes */
    uint32_t pad;
    char symbol[PLUG_SYM];
} plug_atom_port;

/* one control port, as described by the host (untrusted : sanitised by the Python side) */
typedef struct {
    char symbol[PLUG_SYM];     /* LV2 port symbol : the STABLE id of a parameter (never its position) */
    char name[PLUG_SYM];
    float min, max, def;
    uint32_t flags;            /* PLUG_PF_* */
    uint32_t index;            /* port index in the plugin (host side only) */
    uint32_t pad[3];
} plug_param;

#define PLUG_PF_OUTPUT 1u      /* output port (meter : read only) */
#define PLUG_PF_TOGGLED 2u
#define PLUG_PF_INTEGER 4u
#define PLUG_PF_ENUM 8u
#define PLUG_PF_LOG 16u

#define PLUG_ST_STARTING 0u
#define PLUG_ST_READY 1u
#define PLUG_ST_DESCRIBED 2u           /* ports described in info[] : the host waits for the engine's values (params_gen) */
#define PLUG_ST_ERR_SANDBOX 100u     /* a mandatory isolation layer could not be set : host refused to load */
#define PLUG_ST_ERR_LILV 101u        /* liblilv not loadable */
#define PLUG_ST_ERR_NOT_FOUND 102u   /* plugin URI not installed */
#define PLUG_ST_ERR_FEATURE 103u     /* plugin requires a feature the host does not provide */
#define PLUG_ST_ERR_INSTANTIATE 104u
#define PLUG_ST_ERR_PORTS 105u       /* no usable audio in/out, too many ports */
#define PLUG_ST_ERR_STATE 106u       /* saved state could not be restored */
#define PLUG_ST_ERR_SHM 107u         /* segment invalid (magic, size, block) */

#define PLUG_CMD_NONE 0u
#define PLUG_CMD_SAVE_STATE 1u

#define PLUG_SB_ENV 1u               /* environment emptied */
#define PLUG_SB_FDS 2u               /* every descriptor closed but the segment */
#define PLUG_SB_RLIMIT 4u
#define PLUG_SB_UID 8u               /* dedicated uid / gid, no supplementary groups */
#define PLUG_SB_NNP 16u              /* no_new_privs */
#define PLUG_SB_LANDLOCK_FS 32u
#define PLUG_SB_LANDLOCK_NET 64u
#define PLUG_SB_SECCOMP 128u
#define PLUG_SB_NETNS 256u           /* own network namespace (when the container allows it) */
#define PLUG_SB_MNTNS 512u           /* own mount namespace, /dev/shm hidden (when the container allows it) */
#define PLUG_SB_LANDLOCK_SCOPE 1024u /* signals / abstract unix sockets scoped (Landlock ABI >= 6) */

/* private engine state of one plugin insert (int64[PST_N], owned by Python, never in the segment) */
enum {
    PST_SEQ = 0, PST_PENDING, PST_BUSY_RUN, PST_PID, PST_GEN, PST_SEEN_GEN, PST_BUDGET_NS,
    PST_OK, PST_DRY_LATE, PST_DRY_BUSY, PST_DRY_NOHOST, PST_DRY_NAN, PST_KILLS,
    PST_RT_LAST, PST_RT_MAX, PST_LAST, PST_WD_BLOCKS, PST_SUBMITTED,
    PST_N = 24
};
/* block result (PST_LAST, return value of dsp_plugin_run) */
#define PLUG_OK 0
#define PLUG_DRY_LATE 1
#define PLUG_DRY_BUSY 2
#define PLUG_DRY_NOHOST 3
#define PLUG_DRY_NAN 4
#define PLUG_WD_BLOCKS 10            /* default watchdog : busy blocks before SIGKILL */

#endif
