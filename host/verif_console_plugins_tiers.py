"""(Lives here on the feature branch; moves to tests/ of the main repository when the branch is merged.)
Third-party plugin host of the audio console: contract and behaviour, OFFLINE (built-in test plugins, no
LV2 file). Checks:
  1. the three copies of the shared-segment layout agree (tools/plugin_shm.h, src/plugin_host.py, the host
     binary's `layout`);
  2. the sandbox: every mandatory layer set, every hostile attempt refused (`probe`), AND the same attempts
     succeed without it (`probe --control`) — a probe that fails everywhere would prove nothing;
  3. the exchange: bit-exact processing, values applied BEFORE qualification (measured latency = requested),
     state round trip, NaN -> dry, late -> dry then busy (never two blocks in flight), crash -> no host,
     hang -> watchdog kill, unknown plugin -> coded error, escape plugin refused everywhere.
Needs the host binary (plugins/audio_console/build/bobi_plugin_host, or $BOBI_PLUGIN_HOST) and a kernel
with Landlock: when either is missing the test FAILS — it never reports green on what it did not check.
"""
import json
import os
import re
import subprocess
import sys
import time

import numpy as np

ROOT = os.environ.get("AUDIO_CONSOLE_DIR") or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                                                            "plugins", "audio_console")
sys.path.insert(0, ROOT)
from src import plugin_host as ph  # noqa: E402
import ctypes  # noqa: E402

BIN = os.environ.get("BOBI_PLUGIN_HOST") or os.path.join(ROOT, "build", "bobi_plugin_host")
U = "urn:bobistudio:test:"
B = 240
fails = []


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + (("  — " + str(detail)) if detail and not cond else ""))
    if not cond:
        fails.append(name)


def header_constants():
    """#define NAME <expr> of plugin_shm.h, evaluated in order (expressions only use earlier names)."""
    env = {}
    for line in open(os.path.join(ROOT, "tools", "plugin_shm.h")):
        m = re.match(r"#define\s+(P[OL]\w*|PLUG_\w+)\s+(.+?)\s*(/\*.*)?$", line)
        if not m:
            continue
        expr = re.sub(r"(\d+)u\b", r"\1", m.group(2)).replace("~", "~")
        try:
            env[m.group(1)] = eval(expr, {}, dict(env))
        except Exception:
            pass
    return env


def paced(h, x, n):
    """n blocks at the real cadence (B samples at 48 kHz) — the exchange is tested in time, not in a tight loop."""
    period = B / 48000.0
    codes, t = [], time.monotonic()
    for _ in range(n):
        codes.append(h.process(x)[1])
        t += period
        time.sleep(max(0.0, t - time.monotonic()))
    return codes


KERNEL = os.path.join(ROOT, "build", "audio_dsp.so")
_Real = ph.PluginHost


class Host(_Real):
    """PluginHost bound to the DSP kernel: the exchange under test is dsp_plugin_run, the audio thread's own C."""
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.bind(ctypes.CDLL(KERNEL))


# 1. layout ------------------------------------------------------------------------------------------
hdr = header_constants()
check("host binary present", os.access(BIN, os.X_OK), BIN)
check("DSP kernel present", os.path.exists(KERNEL), KERNEL)
if fails:
    print("FAILED: %s" % fails)
    sys.exit(1)
lay = json.loads(subprocess.run([BIN, "layout"], capture_output=True, text=True, check=True).stdout)
for k, v in sorted(lay.items()):
    check("layout %s: header = host = python" % k, hdr.get(k) == v == getattr(ph, k, None),
          (hdr.get(k), v, getattr(ph, k, None)))

# 2. sandbox -----------------------------------------------------------------------------------------
env = dict(os.environ, MXL_AGENT_TOKEN="must-not-leak")
sb = json.loads(subprocess.run([BIN, "probe", "/usr/lib"], capture_output=True, text=True, env=env).stdout)
ctl = json.loads(subprocess.run([BIN, "probe", "--control", "/usr/lib"], capture_output=True, text=True, env=env).stdout)
check("sandbox: no mandatory layer missing", sb["missing"] == 0, (sb["missing"], sb["errors"]))
check("sandbox: Landlock ABI >= 4 (TCP rules)", sb["landlock_abi"] >= 4, sb["landlock_abi"])
ALLOWED = ("read /usr/lib", "thread spawn")
for a, c in zip(sb["attempts"], ctl["attempts"]):
    if a["try"] in ALLOWED:
        check("sandbox keeps: " + a["try"], a["succeeded"], a)
    else:
        check("sandbox refuses: " + a["try"], not a["succeeded"], a)
# the witness must distinguish: attempts that only fail because of the environment prove nothing
distinguishing = [c["try"] for c in ctl["attempts"] if c["succeeded"] and c["try"] not in ALLOWED]
check("control run: at least 10 attempts succeed without the sandbox", len(distinguishing) >= 10, distinguishing)

# 3. exchange ----------------------------------------------------------------------------------------
x = np.random.default_rng(7).standard_normal((2, B)).astype(np.float32)

h = Host(U + "gain", host_bin=BIN)
check("gain: starts", h.start(values={"gain": 0.25}), h.info())
check("gain: sandbox layers reported", h.info()["sandbox"] & ph.PLUG_SB_MANDATORY == ph.PLUG_SB_MANDATORY)
y, c = h.process(x)
check("gain: bit-exact", c == ph.PLUG_OK and np.array_equal(y, x * np.float32(0.25)))
h.set_values({"gain": 2.0, "invert": 1})
y, c = h.process(x)
check("gain: values applied before the next block", c == ph.PLUG_OK and np.array_equal(y, x * np.float32(-2.0)))
h.set_values({"gain": 1e9})
y, c = h.process(x)
check("gain: value clamped to the declared range", np.array_equal(y, x * np.float32(-2.0)))
st = h.save_state()
check("gain: state saved", st is not None and b"gain=2" in st, st)
h.close()

h = Host(U + "gain", host_bin=BIN)
h.start(state=st)
y, c = h.process(x)
check("gain: state restored", np.array_equal(y, x * np.float32(-2.0)))
h.close()

h = Host(U + "delay", host_bin=BIN)
h.start(values={"samples": 100})
i = h.info()
check("delay: qualification ran with the engine's values (measured = declared = 100)",
      i["latency_measured"] == 100 and i["latency_declared"] == 100, i)
h.close()
h = Host(U + "delay", host_bin=BIN)
h.start(values={"samples": 100, "declared_offset": -30})
i = h.info()
check("delay: a lying declaration is visible (declared 70, measured 100)",
      i["latency_declared"] == 70 and i["latency_measured"] == 100, i)
h.close()

h = Host(U + "gain-mono", host_bin=BIN)
h.start(values={"gain": 0.5})
y, c = h.process(x)
check("mono plugin on a stereo insert: dual mono", np.array_equal(y, x * np.float32(0.5)))
h.close()

h = Host(U + "nan", host_bin=BIN)
h.start(values={"every": 3})
check("nan: block with a NaN passes dry", paced(h, x, 6) == [0, 0, 4, 0, 0, 4])
h.close()

h = Host(U + "slow", host_bin=BIN, budget_ns=2_000_000)
h.start(values={"us": 7000, "every": 4})
codes = paced(h, x, 12)
check("slow: late block dry, then busy until it returns, then served again",
      codes[:3] == [0, 0, 0] and codes[3] == ph.PLUG_DRY_LATE and ph.PLUG_DRY_BUSY in codes[4:6] and codes[-1] == 0,
      codes)
h.close()

h = Host(U + "crash", host_bin=BIN)
h.start(values={"at": 3})
codes = paced(h, x, 6)
check("crash: dry from the crashing block on, host process gone", codes[:2] == [0, 0] and codes[2] == ph.PLUG_DRY_LATE
      and all(c in (ph.PLUG_DRY_BUSY, ph.PLUG_DRY_NOHOST) for c in codes[3:]) and h.proc.poll() is not None, codes)
h.close()

h = Host(U + "hang", host_bin=BIN, wd_blocks=4)
h.start(values={"at": 2})
codes = paced(h, x, 8)
check("hang: watchdog kills after 4 busy blocks", h.counts["kills"] == 1 and codes[-1] == ph.PLUG_DRY_NOHOST, codes)
h.close()

h = Host(U + "crash", host_bin=BIN, wd_blocks=3)
h.supervise(values={"at": 3})
t_end = time.monotonic() + 10
while not h.ready() and time.monotonic() < t_end:
    time.sleep(0.01)
c1 = paced(h, x, 8)
t_end = time.monotonic() + 10
while not h.ready() and time.monotonic() < t_end:
    time.sleep(0.01)
c2 = paced(h, x, 2)
check("supervisor: crash -> dry -> restarted (new generation) -> served again",
      c1[:2] == [0, 0] and ph.PLUG_OK not in c1[2:] and c2 == [0, 0] and h.restarts >= 1 and h.gen >= 2,
      (c1, c2, h.restarts, h.gen))
h.close()
h = Host(U + "not-a-plugin", host_bin=BIN)
h.supervise()
time.sleep(1.5)
check("supervisor: a definitive error is not retried", h.error == "not_found" and h.restarts == 0 and h.gen == 1,
      (h.error, h.restarts, h.gen))
h.close()

for kind in ("crash", "hang", "nan", "slow"):
    h = Host(U + kind, host_bin=BIN)
    check("fault plugins armed only once served (%s loads with its default values)" % kind, h.start(), h.info())
    h.close()

h = Host(U + "escape", host_bin=BIN)
h.start()
v = h.values()
refused = {k: val for k, val in v.items() if k not in ("dummy", "uid", "env_count")}
check("escape: every attempt refused from inside a plugin", all(val == 1.0 for val in refused.values()), v)
check("escape: empty environment, dedicated uid", v["env_count"] == 0 and v["uid"] != 0, v)
h.close()

h = Host(U + "nope", host_bin=BIN)
check("unknown plugin: coded error, full message", not h.start() and h.error == "not_found"
      and h.info()["errmsg"].endswith("test:nope"), h.info())
h.close()

print("FAILED: %s" % fails if fails else "ALL OK")
sys.exit(1 if fails else 0)
