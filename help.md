# Audio console

Modular audio mixing console on the MXL bus. The console is a **document** (strips, buses, processing
chains, routing) applied live: a change never cuts the outputs that are running.

Everything works with a mouse as well as with a finger. On a tablet, a drag is a **long press** followed by
the move, or **tap then tap** (tap the object, then its destination). Targets are 44 px.

## Getting started

### The top bar

One line, from left to right:

- **The views**, as icons (the name shows on hover): **Console**, **Classic view**, **Signal order**,
  **Synoptic**, **Strips and buses**, **I/O**.
- **The tools of the current view.** In the Console view:
    - the **Strip view** menu: which rows to show and in which order (see below);
    - the **On-screen view** menu: **Whole console**, one of your arrangements, or **My surface's**;
      **Arrangements…** on the last line opens the editor;
    - the **pages** (◀ Page ▶) when an arrangement is shown;
    - **Multiple selection** and **Construction**, as icon buttons.
- **The CLIP alert**, hidden until something has clipped (see "Metering").
- **The status** in short text: connection dot, CPU, late blocks, latency. The version and the reason for an
  error are in the tooltip.
- On the right: **Scenes**, **Cart machine** (if there is one), **Zones**, **Settings**, and the
  **headphones**.

The **headphones** listen to the console in one press, without opening the settings. Green: listening. Red:
listening failed. Orange: the browser is waiting for a touch before it plays sound (when you come back to the
page, on a tablet); a press on the headphones then resumes listening. On every page of the orchestrator, a
headphones icon in the corner of the bar shows what you are hearing; a press lists the sources (console,
monitoring, PFL or fallback).

**Settings** opens a page of its own in place of the view; a second press goes back to the previous view.

### The Console view

The strips side by side, with the VCAs on the left. Touching the **number** at the bottom of a strip (or its
name) selects it and opens its panel.

A **strip view** chooses the rows shown, their order, the strip width and, for the equaliser and dynamics,
the elements shown (on / off, mini-curve, gain, frequency or Q of a band, threshold, ratio, gain
reduction…) as a knob or a value. Four are provided: **Standard**, **Stage sound**, **Phone** and
**Overview**. **Auto** picks the one that suits the screen width. **Strip views…** lets you create your own
and, with the right to configure the console, share them with the whole console.

The **Overview** shows everything: EQ mini-curve, filter, gain reduction history, inserts and plugins, aux
sends as bars (one line per aux, aligned from one strip to the next), direct outs, level history. A touch
opens the tool.

A row that can be added to any view: **Assignments** (one box per bus, colour by type: master red, group
blue, aux yellow, matrix purple, mix-minus cyan, direct out grey; filled = assigned).

### The tool pop-up and the full panel

Touching a tool in a strip (the **EQ**, **HPF**, **COMP**, **GATE**, **DUCK**, **LIM**, **PLUG** chip, or a
mini-curve) opens **that tool alone in a pop-up**, with its real controls: curve with handles, bands, knobs,
switch. **Full panel** switches to the side panel. The pop-up closes with ✕, Escape or a touch elsewhere. You
can prefer the side panel on every touch: Settings › Display → **Touch to adjust**.

**Bypass without opening**: **Shift + click** on a processing element — tool chip, mini-curve, gain-reduction
history, plugin, external insert, Classic view **EQ** / **COMP** head, Signal order block, panel chip — bypasses
it or brings it back without opening anything (the same live setting as its own switch, journalled the same way; a
notice names it). **With a finger**: a **long press** (or a right click) on an element that a touch opens offers
**Bypass** / **Back in** and **Open the settings**; where a touch already toggles (Classic view heads, panel chips),
that is enough; in Signal order a long press moves the block: a touch selects it and the panel's **IN** switch
bypasses it. A bypassed element is struck through and marked **BYP** in every view. Outside your zones nothing
changes (a notice says so). Knobs keep Shift for fine adjustment.

The strip **panel** opens on the right: tabs **INPUT**, **FILTER**, **EQ**, **DYN**, **PLUGINS**, **ASSIGN** (or
**SOURCES** for a matrix), **OUTPUTS**, **SENDS**, plus the level history. ◀ ▶ moves to the neighbouring strip,
**✕ Close** folds it.

- **Width**: drag the handle on its left edge (mouse or finger), up to about 60 % of the view; a double-tap
  goes back to the default width. When wide, its sections go into columns and the curves widen. The width is
  remembered by the browser.
- **Detach** opens the panel in another window (second screen). It **Follows the selection** or stays
  **Locked** on its strip; **Attach** puts it back in the console.

### The classic view

Traditional console strips: one knob or one push per parameter, everything shown from the start. From top to
bottom: name and **Player** line, **Source** (A / B / GEN / TEXT), **Generator** (1 kHz, pink, text, level),
**Trim**, **Filter**, **EQ** (band LF / LMF / HMF / HF, then Freq / Gain / Q and the curve; adjusting a band that
is off turns it on), **Dynamics** (compressor, gate, limiter, true-peak limiter, with their gain reduction),
**Delay**, **Inserts and plugins** (one button per element, **⋯** opens its settings, **+ Plugin**), **Aux** (a
knob and ON per aux), **Pan**, **Assign**, **Mute · PFL · Talk**, then the fader and its meter, with a **VCA**
column along the fader (one button per VCA, lit when the strip is a member) and an **AUTO** column (one button
per automatic mixing group); a touch adds or removes.

- The blocks have the same height on every strip: the knobs line up in rows, named in the left column. Buses
  show the blocks that concern them; a master carries its loudness (LUFS M and integrated measurement) instead of
  the source, a matrix the levels of its sources instead of the aux.
- **Absent tool**: dashed knobs, without needle or value, and **+ COMP** (+ HPF, + DELAY…) which adds the
  processing, for whoever may configure the console.
- **Two instances** of a tool: **1 · 2** in the block head picks the one being adjusted.
- The **Blocks** bar hides a block on every strip; **Show all** brings them back. The choice is kept by the
  browser.
- The view follows **On-screen view** and its pages, like the Console view. A strip's name or number opens its
  fiche. No mix-minus, no ducker, no Trim A / B here: they stay in the fiche.

### The synoptic

Strips on the left, groups, auxes and mix-minus in the middle, masters and matrices on the right, linked by
cables coloured by type.

- **Touching** a node keeps only its cables; **Only what reaches it** also hides the other nodes; the
  "What reaches …" panel lets you remove a route.
- **Creating a route**: pull a cable from a node's dot to its destination (or tap the dot, then the
  destination). Strip → group or master: assignment; strip → aux: send at −∞; group → master: route;
  bus → matrix: source.
- **Search** (name, identifier, flow), quick filters **Unrouted**, **Muted**, **With signal**, and display by
  bus type. A counter tells how many elements are shown.
- **Zoom**: −, +, **Actual size**, **Fit to screen**, or two-finger pinch.
- Every node has a vertical **meter** and a **listen button** (PFL or AFL depending on the monitoring mode).
  As soon as you listen, an **inset** on the right shows what you are listening to, the monitoring meter and
  its history (peak, 8 s).

**Automatic or Free layout** (synoptic bar). In **Free**, each element is placed by hand: drag with the mouse, with
the finger by a **long press** then a move; it snaps to a fine grid (**Snap** button, or hold **Alt** during the
gesture to turn it off) and the cables follow. **Shift + click**, or a long press without moving, adds an element to
the selection; the **lasso** (button, or Shift + drag on the background, or a long press on the background with the
finger) takes several; the selection moves as one block, the arrow keys nudge it one step. Dragging the background
moves the view, the wheel or a pinch zooms, **Fit to screen** reframes. **Zones** (« + Zone ») are titled frames,
resized by their corner, in an identity colour: moving a zone takes what it holds along. A strip or bus added later
places itself in its column, under the elements already placed. **Back to the automatic layout** erases positions
and zones (after confirmation). As for arrangements, there is a **common layout** (changed with the right to
configure the console, « Make it the common layout ») and a **personal layout** per operator; without that right,
changing the common one first makes it your copy. The **Show** menu (both modes, kept with the layout) chooses what
each element displays: long name, short name, levels of the Labels page, a strip's source (port, producer, title
playing), own latency (+), accumulated up to the element (Σ) and an output's total (⇥), latency at the cables' tap;
the elements grow accordingly.

### Strips and buses

The **shape** of the console (right to configure the console). At the top, the choice **General layout**
(the console itself) or **Custom arrangements** (see "Working with several operators").

- **Strips page**: every strip in small (meter, source status: present, expected and absent, none, muted),
  in blocks; the chosen block as large cards: long name, short name, mono / stereo, source, colour, VCA, fader
  start. The card keeps the **shape** of the console only: stereo input, Follows video, Mute Safe and automatic
  mixing are operation settings and live in the strip's **fiche** (the card's **Fiche ▸** button opens it). Dragging a mini-strip moves it; Shift+click or a card's
  box selects, to switch mono / stereo, **Rename as a series…** or delete in one go.
- **Add strips**: 1 to 64, with a name template ("Guest {n}") and a position. They arrive muted, with no
  source, with a send to the first master.
- Beyond 64 strips, pages of 64; the **Tray** (at the top) carries strips from one page to another,
  **Empty** cancels.
- **Buses page**: sorted by type. Name, width, latency, colour; **+ VCA**, **+ Automix**.
- **Templates…** (opened by default on an empty console): **Interview**, **Panel debate**, **Multiplex**,
  **Empty**. What disappears is announced before applying.
- **Long name → Labels page** / **Short name → Labels page**: output names follow the Labels page.
- **Alignment…**: alignment groups (see "Routing").
- A deletion first announces what it takes with it (sends, outputs, zones).

### I/O: patch and flows

- **Flows**: the input flows (8-channel ports, wired on the Cables page) and the 8-channel output flows.
- **Patch, inputs**: sources as rows (internal generators, then one row per input flow, folded or
  unfolded), destinations as columns (A and B inputs of every strip, insert returns, key, talkback).
- **Patch, outputs**: the console's signals (buses, monitorings, mix-minus returns, direct outs, insert
  sends) as rows, output flows × 8 channels as columns. A stereo signal takes two consecutive channels;
  unfolded (▸), its L and R rows are patched separately.
- Search, filters (A inputs, B inputs, Inserts, Monitoring, **Unpatched**) and **Flow order** (console order,
  name, most used, node). Dragging diagonally on an unfolded flow wires 1→1, 2→2… in one go.

### New console: the assistant

A new console opens on the **creation assistant** (for whoever may configure it; the others see « waiting for
configuration »). **Start**: recall a saved console (settings, wiring, zones as you choose), start from a
template — **Standard** (4 mono + 2 stereo, neutral EQ and compressor, Aux 1 pre-fader, Aux 2 post-fader, 2
groups, TP limiter at −1 dBTP on the PGM, one monitor), **Two-operator demo** (Studio floor and Machines zones,
32 inputs) or one of **My templates** — or a blank console. Then the **dimensions** (−/+), the **MXL flows** the
console declares (number of input and output flows, 8 channels each) and the **summary**. The assistant does no
routing: strips arrive muted and **unpatched**; the internal routing is done in the **I/O** tab (« Open the I/O
tab » button) and the input flows are wired on the Cables page. **Later** closes the assistant; **Settings ›
Console** reopens it (« Start from scratch », confirmed: the structure is replaced) and saves the console as a
template (structure only, neutral settings, no wired flow).

One of **My templates** takes the same −/+ (inputs, auxes, groups, mix-minus, matrices, monitors, VCAs, flows): an
added element copies the **last one of its kind** in the template (processing, sends and their tap point, VCA,
zone) — or the Standard template's settings when the template has none; a removed element is taken from the
**end**, and what it took along (sends, mix-minus outputs, return strips, patch, zones…) is said before creating.
Recalling a saved console (with its zones) or a template also gives the **rights** back: an account that exists
here gets its zone again (matched by its login); for an absent account, the summary asks whom to give the zone
to, or to leave it to nobody. These rights replace those of the zones concerned, and restoring them needs the
right to assign zones (`settings.edit`).

### Construction mode

With the right to configure, "+" buttons appear wherever something can be added: aux send, processing,
Direct Out, mix-minus, aux row, strip, bus, VCA. Each "+" applies at once; **Group changes** holds them for a
single **Apply**.

### Multiple selection

A mode: touching the numbers adds or removes strips and buses. The bottom panel acts on the whole selection
you are allowed to operate: mute / **Unmute**, PFL / **Clear PFL**, **All on A** / **All on B**, **GEN 1 kHz** /
**Voice** / **Off**, relative level (−3, −1, +1, +3 dB; a fader at −∞ is never reopened), relative send per
aux, **ASSIGN TO A VCA**. A selection can be saved under a name, **For me** or **For the console**.

## Processing

### Input and generator

Every strip has two inputs: **Input A** (main) and **Input B** (backup), each with its own gain. The switch
moves from one to the other with a 20 ms fade, never by itself. The source of an input is a patched port, or
a **bus** of the console (see "Return strip").

A stereo strip has a **Stereo input** mode: normal, swap L / R, left only, right only, mono sum,
M/S → L/R (fiche, **INPUT** section; requires the right to configure the console).

The fiche's **PLAYER** section shows what is playing the strip (file loaded or playing, as in the Player row)
and its **fader start**, the same setting as on the strip card.

The **generator** (**GEN** chip) goes on top without unwiring anything: 1 kHz sine, pink noise or **Voice**.
On a strip it replaces the input and goes through the whole chain; on a bus it replaces its output. **Voice**
announces the long name, the short name or a text in a loop, in French or English. The voice is made by the
optional "Speech synthesis" service of the orchestrator (Settings → Speech synthesis → Install); without it,
the option is shown as not installed. A restarted console keeps announcing its strips by itself.

### Built-in tools

All are adjusted live, in the pop-up or the panel.

- **Trim** and **Gain / polarity**.
- **Filter** (high-pass or low-pass): frequency, slope of 6, 12, 18 or 24 dB/octave. Its curve shows the filter
  alone, with a handle at the cut-off.
- **4-band EQ**: a tool separate from the filter. Curve with handles 1 to 4 (horizontal: frequency, vertical:
  gain); a two-finger pinch sets the Q of the chosen band. A disabled band stays drawn in grey dots.
- **Compressor** and **Gate**: transfer curve, gain reduction and its last seconds. **Stereo link**: one
  detector for both channels, the image does not move.
- **Key** (compressor, gate): the detector listens to **Self**, another strip, a bus, or an **Input port (patch
  grid)**; **Key high-pass**.
- **Ducker** (**Ducker…** in the panel): the strip drops by a fixed depth (**Range**) when another source
  speaks. Threshold, attack, hold, release. The key is always another source.
- **Limiter**: ceiling (dBFS), lookahead. It holds the peak of the SAMPLES: between two samples the rebuilt
  signal can still go up to 3 dB higher.
- **TP limiter**: ceiling in **dBTP**, lookahead, release. It holds the TRUE peak (ITU-R BS.1770: the signal
  rebuilt between the samples, 4× oversampling), what a dBTP meter reads after the console. It costs more, adds
  0.7 ms to its lookahead, and cuts above 20 kHz (21 kHz: −3 dB). Lookahead: 0.5 ms at least, also set in its
  panel, where two choices name it: **Low latency · 0.5 ms** (default of a new limiter: the ceiling still holds, the
  attack is less clean — a slight grain on transients and low end while it works) and **Precise · 1.5 ms** (smoother
  attack, 1 ms more).
- **Delay**: an **effect** — it shifts ITS strip, and only that one, against the others (an ambience to realign, a
  distant mic). It is not compensated: the console does not delay the other strips for it, output latencies do not
  change. The **Latencies** tab still shows it, under "What adds latency", marked "effect, not counted". **Bypassing**
  it removes it (with a fade). **Compensated by alignment** option (off by default): the former behaviour — the delay
  counts as a processing latency, every strip of the group is delayed as much to stay in phase, and bypassing it does
  not remove it; keep it for when you want to delay the whole group.

The same tool can appear several times on a strip: each has its own numbered section and its own gain
reduction.

A setting that changes a latency (compensated delay, limiter lookahead) goes through a structure change: the console
announces the latency jump and asks for confirmation.

### Signal order

The **Signal order** view is for **ordering** the chain, not for adjusting the processing: selecting a module
offers earlier, later, remove, IN, and its structure settings (lookahead, delay).

- **Add an insert**: outboard processing. The send is patched into an output flow, the return comes in on a
  port; the console compensates the declared latency. Inactive or without a return, the signal passes
  unchanged, never silence.
- **Add a direct output**: dragging its dot under another block changes its tap point.
- **Meters**: the small "VU" flag on the cable can be dragged after any block. Hollow, it follows the general
  setting (**End of chain** or **Pre-fader**, Strips and buses page); filled, it is placed by hand (**Follow the
  general setting** brings it back).

### Plugins

The console hosts audio plugins in the LV2, CLAP and VST3 (Linux) formats, installed on the orchestrator
(Settings → Audio plugins, right to manage audio plugins). The three formats are handled alike: same sandbox,
same real time, declared latency, saved state; the picker shows each plugin's format discreetly.

- **Add**: **+ Plugin** in the Inserts · plugins row, or **Plugin…** in Construction mode and in Signal order.
  At the top of the list, a row of **families** with the number of plugins in each: **All**, **Dynamics**,
  **EQ & filters**, **Reverb**, **Delay**, **Modulation**, **Saturation**, **Spatial**, **Channel strip**,
  **Metering**, **Utilities**, **Generators** (an empty family is not shown). The list is grouped under these
  headings, search is still there, and the last family chosen is remembered. A plugin with a missing library
  is not offered. The same family filter exists in Settings → Audio plugins.
- **Adjust**: **PLUGINS** tab of the panel, or the pop-up. Every plugin has a **generic interface**, built from
  what it declares: an **Essentials** section, then the groups the plugin declares (for example **Band 1**,
  **Band 2**…), then **Advanced**, folded. Choice lists show their names, on / off controls are switches,
  values carry their unit and a suitable precision. A **Measures** section shows live what the plugin
  publishes (levels, gain reduction…). A setting marked "Costly setting" may let blocks pass untreated when
  you change it.
- **Dedicated views**: a few plugins have a view of their own, with **All parameters** to switch to the
  generic interface (and **Dedicated view** to come back):
    - equalisers: x42 fil4 (EQ curve with handles); LSP Parametric Equalizer, 8 or 16 bands (**approximate**
      curve: the plugin's own filter modes are not reproduced, and the view says so);
    - dynamics: x42 dpl, x42 darc, LSP Compressor and ZamComp (transfer curve and gain reduction; a plugin
      that does not publish its gain reduction shows the curve only);
    - x42 meters: BBC PPM, BBC M6, EBU, DIN, Nordic, VU, correlation, K-meter (K-12, K-14, K-20), true peak,
      and the third-octave spectrum.
- **Native interface**: the graphical interface supplied by the plugin itself, shown in a panel of the page
  when a **Native LV2 interfaces** container (plugin `plugin_gui`) is deployed and can show this plugin —
  otherwise the button does not appear, and the generic interface and the dedicated views stand in for it.
  Right needed: operate plugins. **One native interface open at a time per console**: opening another one
  closes the previous one; the panel says so first ("Open anyway" / "Cancel") when the previous one is in
  your page, and a message says who closed it when it was someone else's. By touch: tap = click, one-finger
  drag = turn a knob; two fingers pan and zoom the panel. The interface closes by itself when the page goes
  away (tab closed, iPad asleep: 15 s). Graphs a plugin sends as messages (LSP real-time curves) stay
  empty; knobs, settings and meters work.
- **Save the plugin state** also keeps its internal state (what its controls do not say), restored at the
  next load.
- **Latency**: if the plugin has a latency the console does not compensate yet, the panel says so with
  **Compensate** (confirmed latency jump). Beyond one second, the plugin "cannot be aligned": avoid it on air.
  A plugin that does not answer the test impulse is shown as "latency not verified".
- **Plugin too heavy or failing**: every plugin runs isolated. If it is late, stops or returns an aberrant
  value, the signal **passes dry** (unprocessed) for that block; latency and alignment do not move. The panel
  compares its processing time per block with the available budget: "Close to the limit", then "**Too heavy
  for this core**", with the number of blocks passed untreated.
- **Block size**: a few plugins only accept blocks of 256 samples (ZamVerb, for instance), while the console works
  in 240. The console regroups the audio for them alone; the panel says so, with the 240 samples of extra latency,
  which **Compensate** takes into account like the rest of the plugin's latency.
- **Real time**: the plugins run in real time just below the console's audio thread, which always keeps the
  priority. A plugin with a thread that runs without ever stopping is stopped by the system (after 200 ms of
  computation), then restarted; the sound passes dry meanwhile.
- **Plugin cores** (Settings › **Plugin cores**): by default the plugins share the console's core, with 40 % of
  each block between them (2 ms for the standard 5 ms block, 0.4 ms in Low latency; beyond it, the block passes dry
  rather than coming late). For heavy plugins, one or two cores can be **dedicated** to them, reserved for this
  console: their budget goes to 70 % of the block (3.5 ms at standard), with no added latency. Changing this number **recreates**
  the console (a few seconds of interruption): do it off air.
- **Audio thread alone**: off by default. If the console is given one CPU more than its cores, its audio thread
  keeps the first to itself and its other threads (interface, meters) move to the second; the console log says
  so at startup. Measured on the Z8, this is worse than sharing: try it knowingly.

## Routing

### Aux sends

A send to an aux has a tap point and a level. Every aux is offered on every strip: in the panel, **Sends**
section, "**Add a send:**" shows a **+ Aux** button for each aux without a send; the send is created at −∞, at
the same tap point as the strip's other aux sends.

### Assignments to masters and groups

To a group or a master, it is an **assignment**: at the end of the chain, at 0 dB, one per bus, on / off.
Switching an existing assignment is immediate; creating one requires the right to configure the console. They
are set in the **Assignments** row (a press opens the buttons) or the **ASSIGN** tab of the panel. A group is
assigned to masters the same way.

### Matrices

A bus (master, group, aux) chooses **from its own Assign box** the matrices it feeds. The **levels** are set in
the matrix panel, **SOURCES** tab (level, **ON**, removal, + source). A muted source keeps its level.

### Mix-minus and direct outs

**OUTPUTS** tab of a strip's panel:

- **Direct Out**: choose the **Tap point**, then "+ Direct Out". It is then patched into an output flow.
- **Mix-minus**: the origin mix minus this strip. It follows Master 1 by default; you can choose another
  master, group or aux, or **Manual** (what goes in is then set by sends). **TALKBACK** sends talkback into
  this mix-minus.

### Effect return strip

The source of a strip can be a **bus** of the console (aux, group, master or matrix; never a mix-minus or a
monitoring): in the source choice, "Bus · FX1" next to the ports. Typical use: aux → return strip (with the
reverb) → master.

- Shortcut: on an aux card (Strips and buses), **Create the return strip** creates a strip whose source is
  this bus, assigned to the master, with no send back to the aux, arriving muted.
- A stereo bus on a mono strip is summed ((L+R)/2); a mono bus on a stereo strip is duplicated.
- **Alignment**: the return strip inherits the latency of its bus, then of its chain, and reaches the master
  aligned like any other path, with no added delay.
- **Loops refused**: a strip that would send back to the bus that feeds it, even indirectly, is refused, on
  a change as well as when a send is switched back on.

### External loops

A console output rewired to one of its own ports, whose signal would come back to that same flow through the
routing, is **refused**: from the console as well as from the Cables page, and also when a send or a matrix
source is switched back on live. The message names the loop. Sending an output back to an input stays
allowed when the signal does not come back. Switching off is never refused.

### Alignment groups

**Alignment…** (Strips and buses): the console keeps phase **within** a group (the microphones of one studio)
and adds no delay **between** groups: an independent source (remote, phone, playback) does not pay for a
studio microphone's insert. **Free** = a group on its own. By default, a single group ("Main"). An output
therefore has one latency per group. A warning flags a source entering two groups (possible comb filtering).

**Group read delay**: a source that delivers its audio later than the others (SDI capture: the audio comes in
packets of one frame, 20 to 40 ms after the time it carries) is only read if its group waits for it. Put its strips
in a group (for instance "SDI") and set its delay: only those strips wait, the console and the other groups do not
move, output latencies include it. The console continuously measures each source's real lateness, shows it in the
panel and **proposes** the value ("Use the measurement" stages it, **Apply** sends it) — it never changes it on its
own. A source arriving after its group's read point is flagged: red "⏱" badge on the strip, "late" state in the
configuration, an operations-journal line with the missing setting. 200 ms at most; beyond that, the console says so.

**Follow-source reading** (each group's **Aligned / Follows source** choice, in the same panel): for sources whose
arrival time does not matter — players, cart player, returns, music. Each source of the group is read as soon as it
arrives, right behind its own writing (2 ms guard): the delay is **automatic**, the source is never read dry and
delays no one, neither the console nor the mics. If it falls behind, the delay rises at once; it only comes back down
during a silent passage, so the jump cannot be heard. The strip's "〰" badge and the panel show the current delay;
published output latencies do not include it (it varies). Sources of such a group are not in phase with each other:
do not put the mics of one set there. A source also read by an aligned group stays aligned.

**Bus latency** (bus card, Strips and buses): **aligned** — in phase with the programme, the output waits for the
whole console's latency; **minimal** — nothing at the output, but the bus sources wait for the slowest of them;
**direct** (aux and listen buses) — no alignment: each source arrives with the latency of its own path, a strip
with an external insert no longer delays the others (headphone and in-ear returns). The bus has no single figure
any more: the **Latencies** tab shows the fastest and the slowest, then each source. Risk: a strip that reaches the
direct bus by two paths of different latency (direct send + return strip, two sends at two taps) sounds
comb-filtered — the bus card and the Latencies tab flag it. In a direct listen bus, soloing a strip together with
the group that carries it does the same. Like any latency, it is a structure change (latency jump confirmed),
never a macro setting.

**Base latency** (Settings › Latencies, **Change…**): every output pays one block plus a read margin, before any
processing. Both are **waits**: the block (the console gathers a packet of samples before computing it) and the
margin (the time left to the sources to write); the output table shows them in separate columns, **Block** and
**Margin**. The **computation time**, measured live and shown apart, adds nothing: it runs while the next block
accumulates and only has to fit in its duration (flagged if it does not). The engine computes in blocks as small as
0.33 ms and accepts a 0.33 ms margin, i.e. 0.67 ms; the presets leave more margin to wait for the sources. Five
presets:

| Preset | Block | Margin | Total | For |
|---|---|---|---|---|
| **Extra wide** | 10 ms | 5 ms | 15 ms | a console loaded with third-party plugins |
| **Wide** | 5 ms | 3 ms | 8 ms | an aligned source of an earlier version; little computation (24 % of the core measured for 34 strips and 3 plugins) |
| **Standard** (default) | 2 ms | 2 ms | 4 ms | every case, shared core included (35 % of the core measured, same console) |
| **Reduced** | 1 ms | 1.5 ms | 2.5 ms | a **dedicated** core (20 % of the core measured for 34 strips); on a shared core, blocks come late |
| **Low latency** | 0.33 ms | 1.5 ms | 1.8 ms | a dedicated core on a node with a real-time kernel, or an isolated core; a third-party plugin only gets 133 µs per block |

A console whose block and margin match no preset shows **Custom setting**.
A short margin only suits
aligned sources that write on time: 2110, mics, consoles of this version. The cart player, players and returns do
not count: put in a **follows source** group (see "Alignment groups"), they are read when they arrive and impose
nothing on the margin; an SDI capture that must stay in phase goes in an aligned group, with its delay. The tab reports live, since the change, late blocks (block too small for the core) and dry reads
(source too slow for the margin). Structure change: every output jumps by the difference, confirmation asked.

### VCAs, automatic mixing, audio follow video

- **VCA**: control groups with no signal, as columns on the left of the Console view. **VCA n** spills its
  members only. An ivory mark on each member's fader shows its real level; the member's fader does not move.
  A VCA's PFL listens to all its members. **Mute Safe** (foot of the strip's fiche, next to MUTE): a VCA mute never cuts this strip.
  A strip, group or aux can belong to **several VCAs**; a VCA can itself sit in other VCAs (no loop, three levels
  at most). The applied level is the **sum in dB** of all its VCAs and their parents, each counted **once** (a
  parent shared by two of the strip's VCAs counts once); one of these VCAs muted mutes the strip (except Mute
  Safe), one at −∞ closes it. Assigning: the **VCA** row of the Standard and Overview layouts (a touch opens the
  checkboxes, "none" clears them), the fiche's **VCA** tab (with each checked VCA's level and mute),
  Configuration cards and multi-selection, **ASSIGN TO A VCA** in the multi-selection (one more VCA for all, or
  taken out of all if they all are in it). Requires the right to configure the console.
- **Automatic mixing** (Strips and buses → Buses → **+ Automix**): gain is shared between the group's
  microphones according to who speaks; one speaker is at 0 dB, two equal speakers at −3 dB, background noise
  does not rise. Two **laws**: **Pure sharing** (default for a new group) — each mic continuously receives its share
  of the total gain in proportion to its share of the total level, with no threshold and no time settings (attack
  3 ms, release 100 ms, fixed); **Threshold** — the original law (threshold, attack, release), kept by groups created
  before 0.4.141. **Range** = a mic's maximum attenuation. **Last mic hold**: during a silence the last share holds.
  **Ambient protection** (pure sharing): a reference follows the room's background (each mic's noise floor, learnt in
  a few seconds) and takes part in the sharing; a steady background — air conditioning, music — lowers all mics
  together instead of opening one; **Reference** says by how much. A strip joins a group, and gets its **Weight** (a
  microphone's priority) and its **Role** — **Auto** (in the sharing), **Full** (full gain, outside the sharing),
  **Muted** (muted by the automix) — in its fiche, **DYN** section. Everything is live and reachable from macros.
  Next to each member's VU meter, a **pink** bar shows the gain the automix gives it: full = 0 dB (its whole share),
  empty = the range reached (Console view, classic view, synoptic). "AUTO −n" indicator under the name.
- **Audio follow video** (**Follows video**, **AFV** section of the fiche of a strip, group or aux): the strip opens
  when its **video source** goes on air — its **tally**, on the chosen **tally level** — and closes when it leaves.
  The fader never moves: a dashed **ghost cap** shows the level actually applied and slides down while closing
  (hidden while the strip is open). On a control surface the motor fader follows this real level (a surface setting,
  AFV by default); moving it holds AFV open while it is held (orchestrator help, "Control surfaces"). The followed video source is the one the **Labels** page links to the audio flow of the
  strip's input ("Followed video source: … (linked in Labels)"); otherwise **Follow a video source…** picks one from
  the list, by label (several possible: open when one is on air). Choosing sources and level requires the right to
  configure the console.
  **Transition**: start and duration of the **opening** (incoming source) and of the **closing** (outgoing source),
  counted from the cut, closed level and **curve shape** (classic, linear, constant power, S-curve); presets
  Simultaneous, Open then close, Close then open, Hard cut. The graph shows both curves and flags a gap or an
  overlap. A start before the cut (negative time) only makes sense in "on program and in preview" mode (the source
  opens as soon as it goes to preview); in "on program" it counts as 0. The console's by default, or **Own
  transition** in the fiche. Live settings (macros).
  **Settings › Follow video (AFV)**: every strip in a table (follows or not, followed video source, tally level,
  open / closed, link to the fiche), with search and filter; the general rules (enabled, also open on preview), the
  default **tally level** (an orchestrator level: broadcast controller over TSL, IS-07, our mixers that emit tally;
  or direct reading of the video mixers) and the console's **transition**. Read only without the right to configure
  the console.

## Listening

### Monitorings

Settings › **Monitoring**. A console has a default monitoring, and as many others as needed.

- **Create my own** creates a monitoring in your name; it is **assigned to you automatically** and you find it
  again on any screen.
- Every monitoring has its own PFLs, **Mode**, **Fallback (no PFL)** (a bus, or an external source), controls
  (level, dim, mono, cut), output flow and **External sources** (off-air, another control room's PGM…, patched
  in the grid).
- **Mode**: **AUTO · PFL strips, AFL buses** (broadcast console logic), PFL or AFL.
- **One PFL at a time** by default: switching one on switches the others of the same monitoring off. Group
  gestures (multiple selection, VCA) listen to the whole group. **Cumulative PFL**: PFLs add up (operator
  preference).
- With zones, you only listen to the strips of your zones.

### Listening in the browser

The headphones in the bar, or **Listen** in Settings › Monitoring. **Transport**: **Uncompressed** (~1.5 Mbit/s,
minimal latency) or **Opus (WebRTC)** (~100 kbit/s, about 60 ms more, for a weak link; needs the WebRTC gateway
with its listening relay). Listening stays on after a page reload or a menu change.

### Talkback

**Create talkback**, then its source: an MXL flow, or the browser microphone (**Arm microphone**; needs the
interface over HTTPS). **TALK to all**, **Talk latched**, **Programme dim**. A **TALKBACK** button also exists on
every mix-minus return.

## Metering

- **Meters** on every strip and bus; on a stereo bus, the **Correlation**.
- **Level history**, kept by the console (it survives a page reload): 60 seconds in detail and 10 minutes
  summarised. Graph in the panel, **Level history** row in the overview, large graph in a pop-up
  (1 min / 10 min), listening inset of the synoptic.
- **Clipping**: a peak at 0 dBFS or more lights the **CLIP · n** alert in the bar and the meter's indicator. A
  touch lists the clipped elements (how long ago, maximum peak) and lets you **Acknowledge**. Settings ›
  Display → **Clip indicator**: held **A few seconds** (adjustable, 3 s by default) or **Until acknowledged**.
  No short clip is lost.
- **Clipping log**: Settings › **Logs**, a sliding 24 hours, with exact date and time, peak and duration of
  each event.
- **Loudness (R128)**: on each master, in the classic view, the momentary loudness (LUFS M) and the integrated
  measurement: **INT** starts or stops it, ↺ resets it. The integrated measurement never runs continuously.

## Memories

### Scenes

The **Scenes** button in the bar opens the cue list. A scene keeps the console's **values**: faders, mutes,
pans, trims, sends, assignments, EQ, dynamics, filters, generator, VCAs, A/B input choice, bypasses, plugin
settings, labels, colours. Recall happens live, without recompiling or a latency jump.

- **Store…**: number (1, 2, 2.5…), name, **Fade (s)** (0 = hard cut), when the **Switches (mutes, A/B…)** flip:
  at the end or at the start of the fade.
- **Previous** / **Next**, or a touch on a scene to recall it. During a fade, a fader you touch is left to your
  hand.
- An assignment that would need a missing send is reported, never created.
- **Zones**: an operator limited to zones stores and recalls only their own scope; a partial recall is
  reported.

### Recall protection

- **Recall protections (shared)**: a protected strip, bus or VCA does not move on recall, whoever the operator.
  Whole (**All**) or per tool (the presenter's fader stays, their EQ follows). **SAFE** badge on the column.
  Changing protections requires the right to configure the console.
- **Also protect for this recall**: a one-off protection, for the next recall only.

### Shows

Settings › **Shows**. A show is the **whole** console (strips, buses, patch, routing, plugins, zones and scene
cue list), reusable from one programme to the next and on another console.

- **Save the console** under a name.
- **Load…** first shows a report (latencies that move, input flows missing on this studio, zones with no
  grant), then **Load off air**: loading a show recompiles the console. Options **Unwire absent flows** and
  **Re-bind looped-back outputs to this console**.
- **Export** / **Import a file…** (JSON). A show written by a newer version of the console is refused.
- Right to configure the console; never by macro.

### Tool memories, copy and paste

In every tool (pop-up or panel), a compact row:

- **pills**: your favourites first, then the most recently recalled (8 at most). A touch recalls;
- **All…**: the full list (search, library, author, date, folder, tags, recall count, favourite), **Apply to**
  several strips, **Store the tool…**, rename, delete;
- **Copy** / **Paste**: a personal clipboard, valid on every console.

Two libraries: **Mine** (follows you on every console) and **Common** (writing to it requires the right to
configure the console).

Pasting onto a tool of another shape is done **as best it can**: the console first shows "Before pasting: what
it will do" (what passes, what stays as it is, what is ignored, values clamped), then **Paste anyway**. Two
different tool families are refused. A latency is never changed live. A plugin's internal state loads
separately (**Also load the internal state**, which recompiles the console).

### Strip and bus colour

On the strip or bus card (Strips and buses), **Colour**: a closed palette (None, Red, Orange, Yellow, Green,
Cyan, Blue, Violet, Pink, Grey). Live setting, recalled by scenes.

### Libraries

Settings › **Libraries**: everything the console keeps, in one place — tool memories, scenes, shows,
arrangements, strip views.

- Favourites (yours, brought to the top everywhere), **Classify…** (folder, tags), sorting (name, date,
  author, last use, number of uses).
- Tool memories: **Export mine** / **Import into mine…** (and the same for the common library), **Share…** with
  everyone (goes into the common library) or with given users and groups; they find them under **Shared with
  me**.

## Working with several operators

### Zones and rights

The **Zones** button opens their management. With no grant, everyone operates everything. An operator who is
granted a zone (**Create zone**, its **Strips and buses**, then **Grant** to a user or a group) is limited to
their zones. Changing the shape of the console requires the right to configure it.

### Custom arrangements

An arrangement presents strips, buses and VCAs in the order you want, in pages. What is placed nowhere falls
into the **Rest** page.

- **Build**: Strips and buses view → **Custom arrangements**. Every strip, bus and VCA as miniatures (a badge
  tells which pages they are placed on), and next to them the editor: **New**, **Rename**, delete, **Strips per
  page**, strip view, master (fixed fader: an element or **My monitoring**), pages.
- **Drag** a miniature onto a slot (a multiple selection fills the next ones), a slot onto another (move, or
  swap if it is taken), or outside the pages to remove it. With a finger: long press, or tap then tap.
  **Empty slots** are allowed: a removal leaves the slot empty. **Fill the page with the selection**, **Empty the
  page**.
- Every gesture is saved at once, with **Undo** for a few seconds.
- **Share…** (the "⋯" menu of the editor): with every operator of the console (right to configure), or with
  given users and groups. For them it shows as "shared by" its author: viewable and copyable (**Copy to
  mine**), not editable.
- **Show**: the **On-screen view** menu of the Console view, or Settings › Display. The choice is kept by the
  server and follows you on any screen, unless you tick **Specific to this screen**. A deleted or empty
  arrangement goes back to the whole console.

### Operator monitoring

Settings › **Operators** (reserved to whoever grants rights): assign a monitoring to each operator and
designate the console's. The operator switches between their own and the console's, nothing else, and finds
their choice again on any screen.

### Operations log

The orchestrator records who did what on the console (operator, macro, automation), with the time: Monitoring
page → **Operations log**, or the "Operations log of this instance" button at the top of the console page.

- **Recorded**: mutes, discrete settings (send on / off, bypass, phase invert, mode, active input, generator,
  audio follow video, VCA mute…), structure changes, scenes (recall, store, edit, delete) and protections. Plus
  the console's events: start, real-time refused, late audio blocks, input flow lost or restored, clipping.
- **Never recorded**: continuous gestures (fader, pan, trim, levels, EQ, dynamics), PFL, talkback, a plugin's
  internal state.

## Cart machine in the console

- **Countdown on the strip**: a strip fed by a cart machine shows, in the **Source playing** row, the title, the
  remaining time to the tenth (in alert colour below the cart machine's threshold), and **INTRO** / **OUT** with
  their own countdown. The row only appears when a port is fed that way.
- **Fader start**: strip card (Strips and buses) → **Link to a player…**: producer, player, and **On close**
  stop, pause or nothing; **Create the link**. Opening the fader starts the player. **FS** badge on the strip;
  **Remove the link** in the same place. The link requires the project editor role, and the console and the
  player must be in the same project.
- **Panel**: the **Cart machine** button in the bar mounts the cart machine's own interface. It appears as soon
  as a cart machine feeds a port; Settings › **Cart machine** lets you offer others.

## Macros and control

The orchestrator's macros and triggers drive the console.

- **Actions**: recall a scene, next scene, previous scene; set or clear a recall protection; mute or unmute a
  strip or a bus; listening mode; PFL in a monitoring (set, clear); meter point; start, stop, reset the
  integrated loudness; announce a strip or a bus (synthetic voice) and stop the announcement; recall a tool
  memory from the common library (same tool shape only).
- **Parameters**: the parameter tree gives every continuous setting of strips and buses (fader, pan, trim,
  filter, EQ, dynamics, sends, colour, PFL…), the VCAs, automatic mixing, audio follow video, and the settings
  of loaded plugins.
- **Never by macro**: loading a show.

Ember+ publishes the console's slot like any other container's; it does not drive its settings. Physical
control surfaces go through a separate orchestrator service; the **My surface's** option stays greyed out as
long as no surface is attached to you.

## Settings page

- **Monitoring**: monitoring choice, **Create my own**, mode, cumulative PFL, fallback, external sources,
  listening in the browser, talkback.
- **Display**: on-screen view, touch to adjust, row names, **Strip views…**, clip indicator.
- **Arrangements**: the list of yours and the shared ones; **Edit in Strips and buses**.
- **Scenes**: defaults of a new scene, shared recall protections.
- **Shows**: save, load, export, import the whole console.
- **Libraries**: favourites, folders, tags, sorting, export and sharing of everything the console keeps.
- **Cart machine**: the cart machines offered in the panel.
- **Operators** (reserved to whoever grants rights): each operator's monitoring.
- **Follow video (AFV)**: every strip that can follow video, the general rules, the tally level and the transition.
- **Logs**: clipping over the last 24 hours.

## Good to know

- A missing or late input gives silence for the strip and increments its counter; nothing blocks.
- The processing core needs a recent processor (AVX2). Otherwise the console refuses to start and says why.
