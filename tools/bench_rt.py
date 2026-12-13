#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Banc de la LATENCE MOTEUR de la console (à lancer à la main, sur un nœud) — tools/bench_rt.c fait la mesure.

Console : gabarit « Démo deux postes » (34 tranches, 6 flux d'entrée), toutes les tranches patchées, ouvertes,
EQ (4 bandes actives) et compresseur au travail sur du bruit — la charge du banc du 2026-10-18, sans plugin LV2.
Option --model grand : 64 mono + 16 stéréo, 8 aux, 4 groupes, mêmes traitements.

Usage : bench_rt.py --so bench.so --B 32,48,64,96 --cpu 16 --prio 70 [--spin-us 100] --seconds 600 --out res.json
Sortie : une ligne JSON par B (percentiles du réveil, du calcul, du total ; blocs manqués : total > B/fs)."""
import argparse
import ctypes
import json
import os
import sys
import time

import numpy as np

P = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(P, "src"))
import console_model as cm  # noqa: E402
import dsp  # noqa: E402
import engine  # noqa: E402
import templates  # noqa: E402

BINS, BIN_US, EVENTS = 5000, 2.0, 256


class Ev(ctypes.Structure):
    _fields_ = [("t_s", ctypes.c_double), ("wake_us", ctypes.c_double), ("comp_us", ctypes.c_double),
                ("smi", ctypes.c_int64)]


class Res(ctypes.Structure):
    _fields_ = [("blocks", ctypes.c_uint64), ("missed", ctypes.c_uint64), ("late_half", ctypes.c_uint64),
                ("wake_max_us", ctypes.c_double), ("comp_max_us", ctypes.c_double), ("tot_max_us", ctypes.c_double),
                ("comp_sum_us", ctypes.c_double), ("rt_ok", ctypes.c_int32), ("affinity_ok", ctypes.c_int32),
                ("mlock_ok", ctypes.c_int32), ("nevents", ctypes.c_int32),
                ("smi_total", ctypes.c_int64), ("smi_in_blocks", ctypes.c_int64),
                ("h_wake", ctypes.c_uint32 * BINS), ("h_comp", ctypes.c_uint32 * BINS), ("h_tot", ctypes.c_uint32 * BINS),
                ("ev", Ev * EVENTS)]


def make_doc(model, lib):
    if model == "grand":
        d = templates.build("standard", lib, counts={"mono": 64, "stereo": 16, "aux": 8, "groups": 4, "listens": 1},
                            procs={"hpf": True, "gate": True, "eq": True, "comp": True, "delay": False}, flows_in=12)
    else:
        d = templates.build("duo", lib)
    ports = d["inputs"]
    for k, p in enumerate(ports):
        p["flow"] = "bench_in%d" % k
    ch = 0
    for s in d["strips"]:
        if s["input"].get("kind") != "flow":
            continue
        port = ports[(ch // 8) % len(ports)]
        c0 = ch % 8
        s["input"].update(src=port["id"], flow=port["flow"], channels=[c0, (c0 + 1) % 8] if s["width"] == 2 else [c0])
        ch += s["width"]
        for el in s["chain"]:
            if el["kind"] == "mute":
                el["params"]["on"] = False
            elif el.get("type") == "eq4":
                for b, g in (("b1", 3.0), ("b2", -2.0), ("b3", 2.5), ("b4", -1.5)):
                    if b in el["params"]:
                        el["params"][b].update(enabled=True, gain=g)
            elif el.get("type") == "comp":
                el["params"].update(threshold=-30.0, ratio=3.0)
    return d


def pct(h, q):
    tot = sum(h)
    if not tot:
        return None
    need, acc = q * tot, 0
    for i, n in enumerate(h):
        acc += n
        if acc >= need:
            return round((i + 1) * BIN_US, 1)
    return round(BINS * BIN_US, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--so", required=True)
    ap.add_argument("--B", default="32,48,64,96")
    ap.add_argument("--cpu", type=int, default=-1)
    ap.add_argument("--prio", type=int, default=70)
    ap.add_argument("--spin-us", type=int, default=0, help="0 : sommeil ; n : sommeil jusqu'à n µs avant l'échéance, puis boucle active")
    ap.add_argument("--seconds", type=float, default=600)
    ap.add_argument("--warmup", type=float, default=5)
    ap.add_argument("--model", default="duo")
    ap.add_argument("--label", default="")
    ap.add_argument("--out", default="")
    ap.add_argument("--msr", action="store_true", help="compte les SMI (/dev/cpu/<cpu>/msr : module msr, CAP_SYS_RAWIO)")
    a = ap.parse_args()
    D = dsp.load(a.so)
    so = D.lib
    so.bench_rt_res_size.restype = ctypes.c_int
    if so.bench_rt_res_size() != ctypes.sizeof(Res):
        raise SystemExit("taille de résultat inattendue : %d / %d" % (so.bench_rt_res_size(), ctypes.sizeof(Res)))
    so.bench_rt_run.restype = ctypes.c_int
    VP, I = ctypes.c_void_p, ctypes.c_int
    so.bench_rt_run.argtypes = [VP, I, VP, ctypes.c_int64, VP, ctypes.c_int64, I, I, VP, VP, I, I, I, I,
                                ctypes.c_double, ctypes.c_double, I, ctypes.POINTER(Res)]
    msr_fd = os.open("/dev/cpu/%d/msr" % a.cpu, os.O_RDONLY) if a.msr else -1
    lib = cm.load_library()
    rng = np.random.default_rng(1)
    for B in [int(x) for x in a.B.split(",")]:
        doc = make_doc(a.model, lib)
        doc["block_samples"] = B
        pl = engine.compile_plan(doc, lib, D, block_samples=B, executor="c", hosts=False)
        ins = {f: (rng.standard_normal((8, B)) * 0.1).astype(np.float32) for f in pl.inputs_needed}
        keep = pl._stage_inputs(ins)
        r = Res()
        t0 = time.time()
        rc = so.bench_rt_run(pl._tab_p, pl.nrows, pl._pool_p, pl._pool.mem.size, pl._pool64_p, pl._pool64.mem.size,
                             B, 48000, pl._fp_p, pl._fr_p, len(pl._flow_names), a.cpu, a.prio, a.spin_us,
                             a.seconds, a.warmup, msr_fd, ctypes.byref(r))
        del keep
        period = B * 1e6 / 48000
        out = {"label": a.label, "model": a.model, "strips": len(doc["strips"]), "B": B, "period_us": round(period, 1),
               "cpu": a.cpu, "prio": a.prio, "spin_us": a.spin_us, "rc": rc, "rt_ok": r.rt_ok, "affinity_ok": r.affinity_ok,
               "mlock_ok": r.mlock_ok, "seconds": round(time.time() - t0, 1), "blocks": r.blocks,
               "missed": r.missed, "late_half": r.late_half, "smi_total": r.smi_total, "smi_in_blocks": r.smi_in_blocks,
               "events": [[round(e.t_s, 3), round(e.wake_us, 1), round(e.comp_us, 1), e.smi] for e in r.ev[:r.nevents]],
               "comp_mean_us": round(r.comp_sum_us / max(r.blocks, 1), 1),
               "max_us": {"wake": round(r.wake_max_us, 1), "comp": round(r.comp_max_us, 1), "tot": round(r.tot_max_us, 1)}}
        for name, h in (("wake", r.h_wake), ("comp", r.h_comp), ("tot", r.h_tot)):
            hl = list(h)
            out[name] = {"p50": pct(hl, .5), "p99": pct(hl, .99), "p99.9": pct(hl, .999), "p99.99": pct(hl, .9999),
                         "p99.999": pct(hl, .99999)}
        line = json.dumps(out)
        print(line, flush=True)
        if a.out:
            with open(a.out, "a") as f:
                f.write(line + "\n")


if __name__ == "__main__":
    main()
