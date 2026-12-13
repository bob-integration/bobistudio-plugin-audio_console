#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 BOBI SAS, France
"""Banc de coût du moteur Python (à lancer à la main) : µs par bloc, appels ctypes par bloc,
partage C+ctypes / glue Python. Usage : bench_engine.py [N_tranches ...]  (défaut 8 32 64)
Compare l'exécuteur Python (référence) et l'exécuteur C (un appel par bloc).
Console : par tranche trim+hpf+eq4+comp+mute+fader+pan, 3 départs ; PGM stéréo + limiteur."""
import os
import subprocess
import sys
import tempfile
import time

import numpy as np

P = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(P, "src"))
import console_model as cm  # noqa: E402
import dsp  # noqa: E402
import engine  # noqa: E402

B = 240


def make_doc(n):
    strips = []
    for i in range(n):
        t = "%03d" % i
        ch = [{"id": "e_t" + t, "kind": "trim"},
              {"id": "m_h" + t, "kind": "module", "type": "filter", "params": {"mode": "hpf", "freq": 80.0}},
              {"id": "m_q" + t, "kind": "module", "type": "eq4",
               "params": {"b2": {"enabled": True, "gain": 3.0}, "b3": {"enabled": True, "gain": -2.0}}},
              {"id": "m_c" + t, "kind": "module", "type": "comp", "params": {"threshold": -30.0, "ratio": 3.0}},
              {"id": "e_m" + t, "kind": "mute"}, {"id": "e_f" + t, "kind": "fader"},
              {"id": "e_p" + t, "kind": "pan"}]
        sends = [{"id": "x_a" + t, "bus": "b_aux1", "after": "m_c" + t, "level_db": -6.0},
                 {"id": "x_b" + t, "bus": "b_aux2", "after": "e_f" + t, "level_db": -3.0},
                 {"id": "x_p" + t, "bus": "b_pgm", "after": "e_p" + t, "level_db": 0.0}]
        strips.append({"id": "s_" + t, "width": 1, "chain": ch, "sends": sends,
                       "input": {"kind": "flow", "flow": "f" + t, "channels": [0]}})
    buses = [{"id": "b_pgm", "kind": "master", "width": 2,
              "chain": [{"id": "m_lim", "kind": "module", "type": "limiter", "params": {}}]},
             {"id": "b_aux1", "kind": "aux", "width": 2}, {"id": "b_aux2", "kind": "aux", "width": 1}]
    return {"version": 1, "block_samples": B, "strips": strips, "buses": buses, "zones": []}


def main():
    ns = [int(a) for a in sys.argv[1:]] or [8, 32, 64]
    tmp = tempfile.mkdtemp()
    so = os.path.join(tmp, "a.so")
    env = dict(os.environ)
    if " avx2" not in open("/proc/cpuinfo").read():
        env["DSP_ARCH"] = ""
        print("CPU SANS AVX2 : noyau scalaire, chiffres de la machine de dev, à refaire sur la flotte")
    prebuilt = os.environ.get("DSP_SO")                     # noyau déjà compilé (nœud sans compilateur)
    if prebuilt:
        so = prebuilt
    else:
        subprocess.run(["sh", os.path.join(P, "tools", "build_dsp.sh"), so], env=env, check=True, capture_output=True)
    D = dsp.load(so)
    lib = cm.load_library()
    rng = np.random.default_rng(1)
    avx = " avx2" in open("/proc/cpuinfo").read()
    print("noyau %s ; B=%d (budget %d us/bloc)" % ("AVX2" if avx else "SCALAIRE (dev VM sans AVX2, à refaire sur la flotte)",
                                                    B, B * 1e6 // 48000))
    for n in ns:
        doc = make_doc(n)
        ins = {"f%03d" % i: rng.uniform(-0.3, 0.3, (1, B)).astype(np.float32) for i in range(n)}
        for meters in (True, False):
            res = {}
            for ex in ("python", "c"):
                pl = engine.compile_plan(doc, lib, D, meters=meters, executor=ex)
                for _ in range(50):
                    pl.process(ins)
                N = 2000
                t0 = time.perf_counter()
                for _ in range(N):
                    pl.process(ins)
                res[ex] = (time.perf_counter() - t0) / N * 1e6
            cp = engine.compile_plan(doc, lib, D, meters=meters, fast=engine.CountingFast(D, record=True))
            cp.F.calls.clear()
            cp.process(ins)
            calls = list(cp.F.calls)
            t0 = time.perf_counter()
            for _ in range(N // 4):
                for f, a in calls:
                    f(*a)
            rep = (time.perf_counter() - t0) / (N // 4) * 1e6
            print("%2d tranches, mesures %-3s : python %7.1f us (%4d appels ctypes, dont C+marshalling %6.1f) | "
                  "C %7.1f us (1 appel, %d lignes de table) | gain x%.1f"
                  % (n, "oui" if meters else "non", res["python"], len(calls), rep, res["c"],
                     pl_rows(doc, lib, D, meters), res["python"] / res["c"]))


def pl_rows(doc, lib, D, meters):
    return engine.compile_plan(doc, lib, D, meters=meters, executor="c").nrows


if __name__ == "__main__":
    main()
