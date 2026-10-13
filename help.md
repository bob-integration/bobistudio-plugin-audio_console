# Audio console

A modular audio mixing console on the MXL bus. The console is a **document** (strips, buses,
ordered processing chains), applied live without cutting existing outputs.

- Inputs: MXL audio flows read at one common TAI index, or an internal generator (1 kHz, pink noise).
- Outputs: one MXL flow per bus marked `output`, per direct out and per N-1 out, named `<hostname>_<id>`.
- Latency: every output reports its latency and mode (aligned / minimal) in `/state`.
- A missing or late input gives silence for that strip and increments its counter; nothing blocks.
- Control: `/set` (hot parameter), `/mute`, `/structure/validate` then `/structure/apply` (versioned).
- The DSP kernel is a compiled C library shipped with the plugin. If it cannot load (for instance a
  CPU without AVX2) the console refuses to start and says why on port 8080.

Macros: actions *mute* and *unmute* by strip or bus id. Per-parameter macros arrive with the
orchestrator work (lot 2.5).
