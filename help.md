# Audio console

A modular audio mixing console on the MXL bus. The console is a **document** (strips, buses,
ordered processing chains), applied live without cutting existing outputs.

- Inputs: MXL audio flows read at one common TAI index, or an internal generator (1 kHz, pink noise).
- Outputs: one MXL flow per bus marked `output`, per direct out and per N-1 out, named `<hostname>_<id>`.
- Latency: every output reports its latency and mode (aligned / minimal) in `/state`.
- A missing or late input gives silence for that strip and increments its counter; nothing blocks.
- Composition: **Configuration** view (`console.build` permission) — the SHAPE of the console, not
  operation. Strips page: every strip as a mini strip (meter, source state: present, expected and
  absent, none, muted), in blocks of 8 or 16, pages of 64 beyond that; the chosen block as large cards
  (long name, short name, mono / stereo, source flow and channels or generator). Dragging a mini strip
  moves it (long press with a finger); Shift+click or a card's checkbox selects, to switch mono /
  stereo, rename as a series or remove at once. Adds 1 to 64 strips from a name template ("Guest {n}")
  at a chosen position; they arrive muted, without a source, with a send to the first master. Buses
  page: grouped by kind, same mini buses; name, width, latency. Every bus has an output. Sends, direct
  outputs, mix-minus returns, group routing and matrix sources are operation settings and are not in
  this view. A removal first states what it takes with it (sends, outputs, zones).
- Linked labels: "Long name → Labels page" / "Short name → Labels page" (Configuration view) pick
  the level each output's name fills; an edit on the Labels page renames the bus or strip. An empty
  short name is derived from the name.
- Touch: drags (Configuration, Signal order) use pointer events — long press with a finger — not the
  browser's drag-and-drop, which does nothing on an iPad.
- Control: `/set` (hot parameter), `/mute`, `/structure/validate` then `/structure/apply` (versioned).
- The DSP kernel is a compiled C library shipped with the plugin. If it cannot load (for instance a
  CPU without AVX2) the console refuses to start and says why on port 8080.

Macros: actions *mute* and *unmute* by strip or bus id. Per-parameter macros arrive with the
orchestrator work (lot 2.5).
