# Audio console

A modular audio mixing console on the MXL bus. The console is a **document** (strips, buses,
ordered processing chains), applied live without cutting existing outputs.

- Inputs: MXL audio flows read at one common TAI index, or an internal generator (1 kHz, pink noise).
- Outputs: 8-channel flows filled by a patch (buses, direct outs, N-1 returns), plus masters and the
  listen bus exposed directly; named `<hostname>_<id>`.
- Direct outs: as many as wanted per strip, each at its own tap point (Signal order: « Add a direct
  output », then drag the chip under another block). Each is patched on its own.
- Inserts: as many as wanted per strip, in place in the chain (Signal order: « Add an insert », drag the
  block). The SEND is patched into an output flow, the RETURN comes in through an input port; the console
  compensates block + margin + the declared processing latency. Active / Inactive live (macros); inactive
  or no return, the signal passes unchanged at the same latency, never silence.
- Strip meters: end of chain by default (what goes to the mix). General setting « Meters: End of chain /
  Pre-fader » (Strips page, live, macros): pre-fader measures before the mute and the fader, so a muted
  strip still shows its level. Each meter is also a small « VU » flag in Signal order, planted
  on the line right after the block it measures, to drag onto any other (hollow: follows the general setting; filled: placed by hand); once
  placed by hand it no longer follows the general setting (« Follow the general setting » brings it back).
- Patch (Configuration → Patch): the PATCH, not the routing (sends stay on the console).
- Key / sidechain (compressor, gate): the detector listens to another strip, a bus or a port patched in the grid;
  key high-pass. Ducker: « Ducker… » in the panel, the strip goes down by a FIXED depth (Range) when the other one
  speaks — threshold on the key, attack, hold, release; always keyed on another source, one gain for all channels.
- Stereo link (compressor, gate): one detector for both channels, the image does not move. Stereo input mode
  (Configuration): swap L/R, one side only, mono sum, M/S.
- VCA: control groups (no signal); columns on the left of the Console view, « VCA n » spills its members;
  assignment in Configuration, multi-select or Build mode; Mute Safe in the strip's card.
- Automatic mic mixing (Configuration → Buses → « + Automix »; membership and weight in each strip's card):
  gain is shared between the group's mics according to who is speaking. One talker alone is at 0 dB, two
  equal talkers at −3 dB each, idle mics lowered by at most the Range; the sum of the gains in power stays
  constant, so background noise and spill do not build up when several mics are open. During silences (no
  mic above the Threshold) the last sharing holds: the last talker stays open, no pumping between sentences.
  Attack / Release: how fast a mic takes or gives back its share. Weight: a mic's priority (+6 dB = ×4 share
  at equal level). The level is measured before the fader (the fader keeps the balance, it does not decide who
  speaks); the gain applies right after it (pre-fader sends do not depend on it); a muted mic or a closed
  fader leaves the sharing. « AUTO −n » under the strip name shows the current attenuation (also in
  `/state`). Everything is live and available to macros (on / off, range, times, threshold, weight).
- Audio follow video (AFV): in a strip card (or a group's, an aux's), « Follows video » and its sources
  (video mixer + input). The strip fades open when one of its sources goes to programme and closes when it
  leaves; the fader never moves (the gain folds into it, like a VCA). Console settings: enabled (off reopens
  everything), open from preview too, fade matched to the video transition. Macro-controllable (strip,
  console); live state in /state (`afv`).
- Listening: transport of your choice — uncompressed (~1.5 Mbit/s) or Opus over WebRTC (~100 kbit/s, ~60 ms more)
  for a weak link; WebRTC needs the WebRTC gateway with its listen relay.
- Synoptic: cables coloured per kind; touching a node keeps only its cables; drawing a cable from a port (or
  touching the port then the destination) creates the assignment, send, route or source.
- Build mode (Console view, configure right): « + » wherever something can be added (aux send, processing,
  Direct Out, mix-minus, aux, strip, bus); applied at once, or grouped for one « Apply ».
- Assignments: a row of squares (one per bus, colour per kind), a touch opens the buttons; the panel has
  Assignments, Outputs (Direct Out, mix-minus following a bus) and, for a matrix, Sources.
- Detached panel: « Detach ↗ » opens the strip panel in another window (2nd screen); it follows the selection
  or stays locked on its strip; « Attach » puts it back in the console.
- Multi-select (Console view): a mode; the numbers tick the strips, the bottom panel acts on all of them
  (mute, PFL, input A/B, generator, relative level and sends). Named selections: for yourself or the console.
- Sends and assignments: to an aux or a mix-minus, a send has a tap point and a level; to a GROUP or a
  MASTER it is an ASSIGNMENT — end of the chain, 0 dB, one per bus, on / off. Inputs: sources
  in rows — internal generators, then one row per 8-channel input flow (folded, the cell shows the patched
  channel; unfolded, one touch patches or unpatches) — and destinations in columns: each strip (A, B, its
  inserts' returns) and the talkback. Outputs: the console's signals (buses, monitorings, N-1 returns,
  direct outs, insert sends) in rows, output flows × 8 channels in columns; a stereo signal takes two
  channels in a row. Search and filters (A, B, inserts, monitoring, unpatched), flow order (console order,
  name, most used, node); dragging diagonally on an unfolded flow (long press with a finger) wires 1→1,
  2→2… at once; 44 px touch targets.
- External listening sources (Monitoring panel): each monitoring can receive input ports to listen to
  (off-air, another room's PGM…), patched in the grid; its fallback (no PFL) is a bus or one of them,
  heard as early as possible, without alignment delay.
- Two inputs per strip (A main, B backup, each with its gain): Signal order → two blocks, Input A and Input B
  (each: source, gain), and the Generator, tied to the chain by a SWITCH: one touch switches A / B (20 ms
  crossfade, never automatic); the generator, when on, takes over. Detailed view: A / B switch at the top of
  each column.
- Voice ident: the generator's « Voice » signal — the strip or bus announces its long name, short name or a
  free text (French or English) in a loop. Synthesis is done by the orchestrator's OPTIONAL « Speech
  synthesis » service (Settings → Speech synthesis → Install); without it, the option says it is not
  installed. The clip is cached and sent again by itself after a console restart.
- Console view — layouts: a layout picks the rows shown and their order, the strip width and, for the equaliser and
  the dynamics, the ELEMENTS shown (on/off, mini curve, a band's gain / frequency / Q, threshold, ratio, gain
  reduction…) as a knob or a value. Three are built in (Standard, Stage sound, Phone); « Layouts… » to make your
  own or, with the `console.build` permission, share them with the whole console. « Auto » takes the one whose bounds
  hold the screen width; the choice is remembered by this browser.
- Console view — strip panel: touching a strip's NUMBER at the bottom (or its name) selects it and opens its panel on
  the right (◀ ▶ for the neighbour, ⟩ to fold): input A/B and gains, generator, the equaliser curve — computed with
  the engine's own filter formulas — with one handle per band to drag (horizontal: frequency, vertical: gain), band
  tabs, type and knobs (filter: slope 6 to 24 dB/octave, Butterworth); for each compressor, gate and limiter: transfer curve, gain reduction and its last seconds,
  knobs; sends, inserts, MUTE / PFL / TALKBACK.
- Generator overlay (Console view: « GEN »; detailed view: 1 kHz tone or pink noise, level): on a STRIP it
  replaces the input and goes through processing and fader; on a BUS (master, group, aux, matrix) it
  replaces the output, after the chain, at a fixed level. The wiring stays in place: identify a strip or a
  feed without unplugging anything. 20 ms fade; off, it costs nothing. All live, and through macros.
- Monitorings: as many as wanted. One by default; in the Monitoring panel each operator uses it or
  « Create my own » (named after them; the choice is remembered by this browser). Each monitoring has ITS
  PFLs, its PFL / AFL mode, its controls (level, dim, mono, cut), its fallback and its flow; browser
  listening follows the chosen monitoring. Macros: « PFL in a monitoring » (strip or bus); the former paths
  (`strips.<id>.pfl`, `listen_mode`) drive the default monitoring. With zones, one only listens to the
  strips of one's zones.
- Latency: every output reports its latency and mode (aligned / minimal) in `/state`, per alignment group.
- Alignment groups (Configuration → Strips → « Alignment… », and on each card): the console keeps phase
  WITHIN a group (the mics of one studio) and adds no delay BETWEEN groups — an independent external source
  (remote, phone, playback) does not pay for the insert on a studio mic. « Free » = a group of its own. By
  default one group (« Main »): everything aligned, as before. An output therefore has one latency PER group,
  and a latency jump is announced only for the groups it affects. Warning when one source feeds two groups
  (possible comb filtering).
- A missing or late input gives silence for that strip and increments its counter; nothing blocks.
- Composition: **Configuration** view (`console.build` permission) — the SHAPE of the console, not
  operation. Strips page: every strip as a mini strip (meter, source state: present, expected and
  absent, none, muted), in blocks of 8 or 16, pages of 64 beyond that; the chosen block as large cards
  (long name, short name, mono / stereo, source flow and channels or generator). Dragging a mini strip
  moves it (long press with a finger); Shift+click or a card's checkbox selects, to switch mono /
  stereo, rename as a series or remove at once. Beyond 64 strips, pages of 64; the TRAY (at the top, next
  to the page tabs) carries strips from one page to another — they stay in place and keep working until
  dropped, "Empty" cancels. Adds 1 to 64 strips from a name template ("Guest {n}")
  at a chosen position; they arrive muted, without a source, with a send to the first master. Buses
  page: grouped by kind, same mini buses; name, width, latency. Every bus has an output. Sends, direct
  outputs, mix-minus returns, group routing and matrix sources are operation settings and are not in
  this view. A removal first states what it takes with it (sends, outputs, zones).
- Templates: "Templates…" (opened by itself on an empty console) — Interview, Panel debate, Multiplex,
  Empty. Replaces strips and buses; what disappears is stated before applying. Shape only.
- Linked labels: "Long name → Labels page" / "Short name → Labels page" (Configuration view) pick
  the level each output's name fills; an edit on the Labels page renames the bus or strip. An empty
  short name is derived from the name.
- Touch: drags (Configuration, Signal order) use pointer events — long press with a finger — not the
  browser's drag-and-drop, which does nothing on an iPad.
- Real time: a structure change is prepared off the audio thread (plan compilation that yields, latency
  report, copy). Python's automatic garbage collector is off: a low-priority housekeeping thread retires
  replaced plans and collects (full collection at most once an hour); counters in `/state.gc`.
- Control: `/set` (hot parameter), `/mute`, `/structure/validate` then `/structure/apply` (versioned).
- The DSP kernel is a compiled C library shipped with the plugin. If it cannot load (for instance a
  CPU without AVX2) the console refuses to start and says why on port 8080.
- Strip sources: a strip fed by a producer that publishes the status of its flows (the cart machine today)
  shows, in the "Source playing" row, the title, the remaining time to the tenth (alert colour under the
  producer's threshold) and intro / outro with their own countdown. Nothing on the public page.
- Fader start: strip card (Strips and buses) → "Link to a player…": producer, player, and on close stop /
  pause / nothing. The link is a project trigger (trigger rights: editor); FS badge on the strip; removed
  from the same place.
- Cart panel: top-bar button, present as soon as a cart feeds a port (or is chosen in Settings → Cart
  machine). It mounts the cart machine's own interface.

Macros: actions *mute* and *unmute* by strip or bus id. Per-parameter macros arrive with the
orchestrator work (lot 2.5).
