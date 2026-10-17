"""(Lives here on the feature branch; moves to tests/ of the main repository when the branch is merged.)
Third-party plugin inserts IN THE ENGINE (module `plugin`, OP_PLUGIN), offline, with the host's built-in test
plugins:
  1. a stereo strip through `gain` (0.5) gives EXACTLY half of the same console without it, and the C executor
     equals the Python one to the bit;
  2. a hot value (`params.values.gain`) applies on the next block, without rebuilding the plan;
  3. latency: a plugin `delay` of 100 samples declared `latency_samples: 100` equals a delay module of 100 samples
     to the bit — and STILL does once the host is killed (the dry path holds the declared latency);
  4. a validation plan (hosts=False) launches no process; a plan rebuilt with the same plugin REUSES its host;
     `retire` closes the host once no live plan holds it; another URI gets another host.
Needs the host binary ($BOBI_PLUGIN_HOST or build/bobi_plugin_host) and a C compiler: missing -> FAIL.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import time

import numpy as np

ROOT = os.environ.get("AUDIO_CONSOLE_DIR") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                                                            "plugins", "audio_console")
sys.path.insert(0, os.path.join(ROOT, "src"))
import console_model as cm  # noqa: E402
import dsp  # noqa: E402
import engine  # noqa: E402
import plugin_host  # noqa: E402

BIN = os.environ.get("BOBI_PLUGIN_HOST") or os.path.join(ROOT, "build", "bobi_plugin_host")
plugin_host.HOST_BIN = BIN
U = "urn:bobistudio:test:"
B = 240
LIB = cm.load_library()
fails = []


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + (("  — " + str(detail)) if detail and not cond else ""))
    if not cond:
        fails.append(name)


check("host binary present", os.access(BIN, os.X_OK), BIN)
tmp = tempfile.mkdtemp(prefix="plugins_moteur_")
so = os.path.join(tmp, "audio_dsp.so")
env = dict(os.environ)
if " avx2" not in open("/proc/cpuinfo").read():
    env["DSP_ARCH"] = ""
r = subprocess.run(["sh", os.path.join(ROOT, "tools", "build_dsp.sh"), so], env=env, capture_output=True, text=True)
check("kernel builds without warning", r.returncode == 0 and not r.stderr.strip(), r.stdout + r.stderr)
if fails:
    print("FAILED: %s" % fails)
    sys.exit(1)
D = dsp.load(so)


def doc_with(chain, width=2):
    s = {"id": "s_1", "width": width, "chain": chain, "sends": [{"id": "x_1", "bus": "b_pgm", "after": "input",
                                                                   "level_db": 0.0}],
         "input": {"kind": "flow", "flow": "f", "channels": list(range(width))}}
    s["sends"][0]["after"] = chain[-1]["id"] if chain else "input"
    return {"version": 1, "block_samples": B, "strips": [s], "buses": [{"id": "b_pgm", "kind": "master", "width": 2,
                                                                       "chain": []}], "zones": []}


def plug(uri, values=None, latency=0, mid="m_pl"):
    return {"id": mid, "kind": "module", "type": "plugin",
            "params": {"uri": U + uri, "values": values or {}, "latency_samples": latency}}


def wait_ready(plan, eid="m_pl", timeout=10.0):
    t_end = time.monotonic() + timeout
    while time.monotonic() < t_end:
        if plan.plugins().get(eid, {}).get("ready"):
            return True
        time.sleep(0.01)
    return False


rs = np.random.default_rng(3)
N = 12
sig = rs.uniform(-0.4, 0.4, (2, B * N)).astype(np.float32)


def run(plan, k0, n):
    out = []
    for k in range(k0, k0 + n):
        out.append(plan.process({"f": np.ascontiguousarray(sig[:, k * B:(k + 1) * B])})["b_pgm"])
    return np.concatenate(out, axis=1)


# 1. gain ---------------------------------------------------------------------------------------------
d_pl = doc_with([plug("gain", {"gain": 0.5})])
d_ref = doc_with([])
pp = engine.compile_plan(d_pl, LIB, D, executor="python")
pc = engine.compile_plan(d_pl, LIB, D, executor="c")
pr = engine.compile_plan(d_ref, LIB, D, executor="python")
check("hosts ready (Python and C plans)", wait_ready(pp) and wait_ready(pc), (pp.plugins(), pc.plugins()))
op, oc, orf = run(pp, 0, 6), run(pc, 0, 6), run(pr, 0, 6)
check("gain 0.5: exactly half of the console without the plugin", np.array_equal(op, orf * np.float32(0.5)),
      np.abs(op - orf * 0.5).max())
check("C executor = Python executor, to the bit", np.array_equal(op, oc), np.abs(op - oc).max())

# 2. hot value ----------------------------------------------------------------------------------------
for p in (pp, pc):
    p.set("strips.s_1.chain.m_pl.params.values.gain", 0.25)
op, oc, orf = run(pp, 6, 3), run(pc, 6, 3), run(pr, 6, 3)
check("hot value applied on the next block (Python)", np.array_equal(op, orf * np.float32(0.25)))
check("hot value applied on the next block (C)", np.array_equal(oc, orf * np.float32(0.25)))
try:
    pp.set("strips.s_1.chain.m_pl.params.uri", U + "lowpass")
    check("changing the plugin is a structure change", False)
except engine.StructureChange:
    check("changing the plugin is a structure change", True)
for p in (pp, pc, pr):
    p.retire()

# 3. latency held -------------------------------------------------------------------------------------
d_pl = doc_with([plug("delay", {"samples": 100}, latency=100)])
d_ref = doc_with([{"id": "m_dl", "kind": "module", "type": "delay", "params": {"ms": 100 * 1000.0 / 48000}}])
for ex in ("python", "c"):
    pl = engine.compile_plan(d_pl, LIB, D, executor=ex)
    rf = engine.compile_plan(d_ref, LIB, D, executor=ex)
    wait_ready(pl)
    a, b = run(pl, 0, 4), run(rf, 0, 4)
    check("%s: plugin delay 100 = delay module 100, to the bit" % ex, np.array_equal(a, b), np.abs(a - b).max())
    check("%s: declared = measured = compensated: no mismatch" % ex, not pl.plugins()["m_pl"]["latency_mismatch"],
          pl.plugins()["m_pl"])
    pl._hosts["m_pl"].kill()                           # host gone: the block passes dry, latency held
    a, b = run(pl, 4, 4), run(rf, 4, 4)
    check("%s: host killed -> dry path, same latency, to the bit" % ex, np.array_equal(a, b), np.abs(a - b).max())
    check("%s: the blocks were counted dry, not processed" % ex,
          pl.plugins()["m_pl"]["counts"]["dry_nohost"] >= 4, pl.plugins()["m_pl"]["counts"])
    pl.retire()
    rf.retire()

d_mis = doc_with([plug("delay", {"samples": 64}, latency=0)])
pm = engine.compile_plan(d_mis, LIB, D, executor="c")
wait_ready(pm)
check("a plugin declaring a latency the document does not compensate is flagged",
      pm.plugins()["m_pl"]["latency_mismatch"] and pm.plugins()["m_pl"]["latency_measured"] == 64, pm.plugins())
pm.retire()

# 4. life cycle ---------------------------------------------------------------------------------------
d = doc_with([plug("gain", {"gain": 0.5})])
v = engine.compile_plan(d, LIB, D, executor="c", hosts=False)
check("validation plan: no host launched (insert listed as no_host)",
      v._hosts == {} and v.plugins()["m_pl"]["error"] == "no_host", v.plugins())
v.retire()
p1 = engine.compile_plan(d, LIB, D, executor="c")
wait_ready(p1)
i = p1.plugins()["m_pl"]
check("state of an insert: ready, compensated latency 0, no mismatch for a 0-latency plugin",
      i["ready"] and i["latency_doc"] == 0 and not i["latency_mismatch"], i)
h1 = p1._hosts["m_pl"]
d2 = doc_with([plug("gain", {"gain": 0.5}), {"id": "e_f", "kind": "fader", "params": {"gain_db": -3.0}}])
p2 = engine.compile_plan(d2, LIB, D, executor="c", previous=p1)
check("rebuilt plan around the same plugin reuses its host (no new process)",
      p2._hosts.get("m_pl") is h1 and h1.gen == 1, (p2._hosts, h1.gen))
p1.retire()
check("retiring the old plan keeps the host the new one uses", h1.ready())
d3 = doc_with([plug("lowpass", {"coef": 0.5})])
p3 = engine.compile_plan(d3, LIB, D, executor="c", previous=p2)
check("another plugin URI gets another host", p3._hosts["m_pl"] is not h1)
p2.retire()
check("retiring the last plan holding a host closes it", h1.proc is None and h1._closed)
p3.retire()

print("FAILED: %s" % fails if fails else "ALL OK")
sys.exit(1 if fails else 0)
