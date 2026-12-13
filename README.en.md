# Bobi.Studio audio console

*[Version française](README.md)*

Modular audio mixing console on the MXL bus.
Submodule of [bobi.studio](https://github.com/bob-integration/bobistudio), mounted at `plugins/audio_console/`.
Its orchestrator side lives in [`services/audio`](https://github.com/bob-integration/bobistudio-service-audio):
the two are installed together.

## What it does

- **Strips and buses**, mono or stereo: aux sends, groups, VCAs, masters, matrices, mix-minus, direct outputs,
  effect returns, external loops.
- **Built-in tools** on every strip: gain, filter, 4-band EQ, gate, compressor, ducker, delay, limiter and
  true-peak limiter.
- **Third-party plugins** — LV2, CLAP and VST3 — hosted in an isolated process: a plugin that crashes does not
  stop the console. Its latency is measured and compensated.
- **Alignment**: the latency of every processing step is compensated so that strips stay in phase. Sources
  that arrive late (SDI capture) are realigned per group.
- **Automation**: automatic mixing, audio follow video, fader start.
- **Monitoring** and pre-fade listen, in the browser too.
- **Metering**: meters, correlation, level history, clip log, R128 loudness.
- **Memories**: scenes, shows, tool memories, libraries.
- **Several operators**: zones, rights, custom layouts, operation log.

A change to the console never cuts the outputs that are running. It is applied in one go, live. If it
changes the latency of an output, the console announces it and asks for confirmation.

## Latency

The base latency of an output is the sum of two waits: the **block** (the console gathers samples before
computing them) and the **read margin** (the time left to the sources to write).

- **The engine** is written in C and runs on a reserved core. It computes in blocks of 16 samples
  (0.33 ms) and accepts a 0.33 ms margin: **0.67 ms** at the shortest.
- **The presets** leave more margin, to wait for sources that do not all write on time, and a larger
  block for a shared core or a loaded console: from 1.8 ms (Low latency, 16-sample block) to 15 ms.
  The default, Standard, is 4 ms and holds on a shared core.

## Views

Console, classic view, signal order, synoptic, strips and buses, I/O. Everything works with a mouse as
well as with a finger: the iPad is the touch reference.

## Control

Every continuous setting can be driven by macros (`param_tree`). Discrete actions (scene recall, mute,
start-stop) are in `actions[]`. `GET /state` returns the console state; `:8080` publishes the engine
counters.

## License

GNU GPL v3 or later — see `LICENSE`.
