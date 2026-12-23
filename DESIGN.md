---
name: tmuxifier
description: A single-operator fleet dashboard as a creator-hardware desk instrument — machined chassis, keycap controls, amber live readouts
colors:
  chassis-black: "#101216"
  chassis-panel: "#16181d"
  chassis-raised: "#1c1f25"
  gunmetal: "#3e4146"
  bezel-line: "#282c33"
  screen-well: "#0a0b0d"
  bone: "#e6e2da"
  putty: "#b9b4a6"
  legend-dim: "#908b7d"
  amber: "#ffb000"
  amber-deep: "#e09600"
  safety-orange: "#ff6a1a"
  led-green: "#3ecf6e"
  led-red: "#ff5c47"
  led-red-ink: "#ff6b58"
  led-violet: "#a98bff"
  ink-on-orange: "#1a0e05"
  phosphor-moss: "#a8c987"
  phosphor-peach: "#ff9d5c"
typography:
  display:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, monospace"
    fontSize: "42px"
    fontWeight: 400
    lineHeight: 1.05
    letterSpacing: "0.04em"
  nameplate:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, monospace"
    fontSize: "26px"
    fontWeight: 700
    letterSpacing: "0.22em"
  title:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, monospace"
    fontSize: "12.5px"
    fontWeight: 700
    letterSpacing: "0.1em"
  body:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.5
  field:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, monospace"
    fontSize: "14px"
    fontWeight: 400
  glyph:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, monospace"
    fontSize: "16px"
    fontWeight: 400
  legend:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, monospace"
    fontSize: "10px"
    fontWeight: 700
    letterSpacing: "0.14em"
  readout:
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', 'JuliaMono', ui-monospace, monospace"
    fontSize: "11px"
    fontWeight: 400
rounded:
  key: "6px"
  chip: "4px"
  screen: "8px"
  chassis: "14px"
  cursor: "2px"
  lamp: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  key-commit:
    backgroundColor: "{colors.safety-orange}"
    textColor: "#1a0e05"
    rounded: "{rounded.key}"
    padding: "10px 12px"
    typography: "{typography.legend}"
  key-function:
    backgroundColor: "{colors.chassis-raised}"
    textColor: "{colors.putty}"
    rounded: "{rounded.key}"
    padding: "10px 12px"
    typography: "{typography.legend}"
  key-icon:
    textColor: "{colors.legend-dim}"
    rounded: "{rounded.chip}"
    padding: "2px 5px"
  input-field:
    backgroundColor: "{colors.screen-well}"
    textColor: "{colors.bone}"
    rounded: "{rounded.key}"
    padding: "9px 10px"
  chip-mode:
    backgroundColor: "{colors.chassis-raised}"
    textColor: "{colors.putty}"
    rounded: "{rounded.chip}"
    padding: "2px 7px"
    typography: "{typography.legend}"
  screen-readout:
    backgroundColor: "{colors.screen-well}"
    textColor: "{colors.amber}"
    rounded: "{rounded.screen}"
    padding: "10px"
  modal-card:
    backgroundColor: "{colors.chassis-panel}"
    textColor: "{colors.bone}"
    rounded: "{rounded.chassis}"
    padding: "18px"
  tab:
    textColor: "{colors.legend-dim}"
    padding: "7px 12px"
    typography: "{typography.legend}"
---

# Design System: tmuxifier

## Overview

**Creative North Star: "The Bench Instrument"**

Tmuxifier is a desk instrument for operating a fleet: a machined charcoal chassis holding a
control cluster on the left and a screen bay on the right. Every control is a physical part
— box rows are keys with status lamps, buttons have key travel, section labels are engraved
legends, and live values glow amber like an OLED readout. The terminal is the device's
display: the brightest, most alive thing on the bench, recessed into the chassis rather
than floating above it. The personality is **tactile, deliberate, warm-lit**: matte
surfaces, small honest shadows, one saturated action color, and glow that only ever means
"powered and live."

Anti-references bound the world on both sides. This is not **2010 skeuomorphism** — no
gloss gradients, no leather, no oversized bevels; depth comes from 1–2px extrusions and
recesses a machinist would recognize. And it is not the **neon terminal dashboard** the
category always ships (the previous cyan-phosphor world is retired evidence, not a
precedent) — nothing floods the surface with accent color, and the chassis stays quiet so
the display can lead.

**Key Characteristics:**
- One legend face: the bundled Meslo mono is the entire product's voice — engraved chassis
  legends, key labels, readouts, and the terminal itself share it
- Chassis neutrals (charcoal, gunmetal, bone, putty) with two functional accents: amber =
  live, safety orange = operator action needed
- Depth by machining: keys extrude 1–2px and travel down when pressed; screens recess with
  an inset lip; nothing floats except true overlays
- Status is hardware vocabulary: LED lamps (green/red/amber/violet) and lit-vs-dark chips
- Density serves supervision: dense keycap rows for the fleet, one glowing display at a time

## Themes

This document is the visual authority for the **Instrument** theme — the `:root` token
defaults in `src/web/style.css`, and the world every other page of DESIGN.md describes.
Instrument is the engine's *root* theme, not its shipped *default*: since v1.24.58 a fresh
install wears **Vercel** (`DEFAULT_THEME_ID` in `src/web/themes.ts`), while `<html>` with no
`data-theme` attribute still paints Instrument (`ROOT_THEME_ID`). The two ids are distinct on
purpose — flipping the default touched neither the token fence nor this document. The
themes engine lets a second checked-in CSS file re-skin the whole bench without touching a
single component rule: every color in the sheet flows from the token fence
(`/* === THEME TOKENS (color literals allowed) === */`), and a theme overrides tokens under
`:root[data-theme="<id>"]` in `src/web/themes/<id>.css`. `test/styleTokens.test.js` enforces
both halves — no color literal outside the fence, no theme rule that isn't scoped. Adding one
is three edits: the CSS file, an entry in `src/web/themes.ts`, and its import in `theme.ts`;
the Appearance picker, persistence, open terminals and the script editor all follow.

Every theme has two modes. `<html data-mode="light">` selects the light block,
`:root[data-theme="<id>"][data-mode="light"]` (Instrument's is `:root[data-mode="light"]`, in the
fence); without it the page is dark. Five rules make a light mode:

- **The terminal follows.** It is the light `--screen` with `--text` ink. Programs on a box often
  color themselves for a dark screen, so light mode has its own 16 ANSI colors (`LIGHT_ANSI` in
  `themes.ts`, one set for every theme), white turns into the ink, and a 4.5:1 floor redraws other
  pale text darker. A block
  a program paints dark stays dark, with its text kept readable.
- **Ink and lamp part ways.** On a dark chassis amber is both a lamp and a legible legend; on a
  light one it is only a lamp. In light mode `--accent`, `--ok`, `--warn`, `--crit`, `--auth` and
  `--commit` are the ink (4.5:1 on every chassis surface), and `--lamp-*` is the light: LEDs,
  beacon bars, the tint and border of a state chip. In dark they are the same value.
- **Repaint everything.** A light block sets every color its dark block sets.
- **Shadows thin out, washes turn dark.** Component rules write black shadows through `--shade`
  and fills through `--wash`, never as bare literals.
- **Keep the world.** Light Instrument is the same machined case in bone, with the same orange
  commit key; it is not a white page with amber on it.

A theme owns its world. Overriding the material recipes (`--key-face`, `--key-edge`,
`--recess`, `--bench`) is expected, not a hack — the shipped **Original** theme trades
machined extrusion for neon glow exactly that way. Four rules bound it:

- **Terminal-facing tokens stay plain color literals.** `--screen`, `--text`, `--accent` and
  `--term-sel` are handed to xterm, which parses the strings itself; `theme.ts` resolves them
  through a throwaway probe element (a raw custom property reads back unresolved), and a
  `color-mix()` can come back as `color(srgb …)`, which xterm's parser refuses.
- **Status LEDs inherit unless a theme deliberately overrides them.** `--ok`/`--warn`/
  `--crit`/`--auth` are semantic, not palette: a green/red/amber/violet lamp means the same
  thing on every bench, and the washes mixed from them follow for free.
- **State-coloured text on its own wash takes the ink token.** `--accent-ink` and `--crit-ink`
  are the accent and the red *as text on a wash of themselves* (a working or blocked chip, a
  running badge, an armed key). `--accent-ink` is `var(--accent)` and follows a repainted
  accent by itself; a theme whose accent is too dark for text sets its own (Vercel does).
  `--crit-ink` is a colour in its own right, so a theme that repaints `--crit` repaints it too.
  Fills, borders, lamps and the washes themselves keep the base token.
  `test/themeContrast.test.js` holds every such rule to 4.5:1 in every theme.
- **The Google button's four tokens are brand-fixed.** `--gbtn-bg`, `--gbtn-bg-hover`,
  `--gbtn-ink` and `--gbtn-border` are Google's sign-in identity, not the theme's — never
  repaint them.
- **Two role tokens do double duty**, as their fence comments say: `--key-hi` is the key-face
  top highlight *and* the off-LED lamp fill; `--scroll-thumb-hover` is the scrollbar thumb
  hover *and* the stage-grid bezel edge. Pick each value for both jobs, or split them: the lamp
  reads `--lamp-off`, and the bezel `--bay-edge`/`--bay-top`, which the light modes set apart.

Two non-color knobs are themable alongside the colors. The corner radii of the two large
surface tiers are tokens — `--r-card` (mounted cards: sidebar, login faceplate, modals; 14px
here) and `--r-well` (recessed wells and inner cards; 8px here) — so a theme can tighten the
corners without touching a component rule; the 6px/4px control radii and the 999px pills are
deliberately not tokens, and `.login-logo` keeps a literal radius because it hugs the rounding
baked into the raster mark. And `--face` may swap the chrome onto another bundled face: Geist
Sans and Geist Mono (SIL OFL, vendored from the pinned npm `geist` package) ship beside the
Meslo faces for the Vercel theme — an unreferenced face is never fetched, so it costs the other
themes nothing. `--face-code` is the companion token for code-shaped chrome (command previews,
logs, fingerprints, pairing codes): it defaults to the Meslo stack as a literal copy rather
than `var(--face)`, so a sans-chrome theme keeps mono code unless it overrides it deliberately.
The terminal's own font is `termFont.ts`'s concern and never follows `--face`.

## Colors

Matte chassis neutrals under warm functional light.

### Chassis (neutral)
- **Chassis Black** (#101216): the bench field — powder-coated near-black, warm not blue.
- **Chassis Panel** (#16181d): standard panel surface — sidebar, modals, drawer chrome.
- **Chassis Raised** (#1c1f25): extruded parts — keys, inputs at rest, hover fills, chips.
- **Gunmetal** (#3e4146): pressed/engaged key fill and strong bezel edges.
- **Bezel Line** (#282c33): the 1px machined seam that separates parts.
- **Screen Well** (#0a0b0d): recessed display glass — terminals, logs, code editors, and
  text inputs. Content and typing happen *in the glass*, one step darker than the chassis.
- **Bone** (#e6e2da): primary legends and text — warm off-white, never #fff.
- **Putty** (#b9b4a6): secondary legends, resting key labels.
- **Legend Dim** (#908b7d): tertiary/disabled legends, hints, engraved section labels.
  The dimmest ink that still reads 4.5:1 on a raised part (Chassis Raised), so it is the
  floor: subordinate text steps down to this token, never to a fraction of it by opacity
  (`test/themeContrast.test.js` holds every theme's `--muted` and `--dim` to that bar).

### Functional light

The two functional accents are the theme-facing pair: the token names are semantic (`--accent`,
`--commit`), the hues below are Instrument's answer to them.

- **Amber** (#ffb000, `--accent`): live state — the screen's phosphor. Readout values, the
  active tab's lit legend, a working agent, a running job, focus glow on inputs. Amber Deep
  (#e09600, `--accent-deep`) for borders/edges of lit elements.
- **Safety Orange** (#ff6a1a, `--commit`): operator action needed — the one committing key on
  any surface (Unlock, Run on N boxes, Create), the done chip (a finished turn awaiting you), needs-interactive
  states. Text on solid orange is near-black (#1a0e05, `--commit-ink`), and the key's material
  ramp has its own `--commit-*` tokens.

### Status LEDs (semantic only)
- **LED Green** (#3ecf6e, `--ok`): reachable, healthy, success.
- **LED Red** (#ff5c47, `--crit`): down, error, a blocked agent chip, destructive affordances.
  (Agent chips: done = `--commit`, idle = `--dim`, working = `--accent`.)
- **LED Red Ink** (#ff6b58, `--crit-ink`): the red as *text on a wash of the red* (blocked
  chip, error badge, armed key). A wash lifts the ground towards the ink, so the lamp red reads
  4.38:1 on its own 16% wash over a raised part; this step lighter reads 4.78:1. Never a lamp,
  a border or a fill. Amber needs no such step: `--accent-ink` is the amber itself.
- **LED Violet** (#a98bff, `--auth`): reachable but needs a login — actionable, not dead.
- Warn/degraded uses **Amber** in lamp form (`--warn`, a dot or chip), distinct from
  amber-as-glow by shape, matching annunciator practice.
- The mic button carries both: its **recording** state keeps `--crit` (capturing audio now),
  while its **linked** state (engaged with Claude Code's own voice mode) reads `--accent`
  (engaged) instead — the two are visually distinct even though both mean "the mic is live".

### Display phosphors (content only)
- **Phosphor Moss** (#a8c987, `--syn-string`) and **Phosphor Peach** (#ff9d5c, `--syn-const`):
  syntax-highlight phosphors for code shown on screen glass (the Fleet script editor) — display
  *content*, never chrome, and deliberately softer than the LED hues so machine-state color
  keeps its monopoly on meaning. Only the hues with no chassis counterpart get their own
  `--syn-*` tokens; the editor's keywords, caret and selection already read `--accent`, its
  comments `--dim`, its variables `--text`. Ink-on-Orange (#1a0e05) is the engraved text on
  the commit key.

### Named Rules
**The Orange Means You Rule.** Safety orange appears only where the operator's press is the
point: primary commits and states waiting on the operator. Never decoration, never headers,
never more than one solid-orange key per view.
**The Amber Means Alive Rule.** Amber glow marks something currently powered/working —
readouts, live values, engaged modes, focus. A resting surface never glows.
**The LED Rule.** Green/red/violet appear only as machine-state semantics (lamps, chips,
status text). Never decorate with them.

## Typography

**The One Legend Face Rule.** MesloLGMDZ Nerd Font (bundled, with MesloLGSDZ and JuliaMono
fallbacks) is the only face in the product. The chrome is machined from the same metal as
the screen: key legends, engraved labels, readouts, body copy, and the terminal all speak
it. No sans-serif anywhere.

**Character:** authority comes from case and tracking, not size. Engraved legends are
small, bold, uppercase, and tracked wide (0.12–0.16em); prose is regular-case at 12.5px;
readout values glow amber. The two display moments differ in kind: the standby dashboard
speaks the terminal's own vocabulary — a 20px `~ $` masthead, growing to 42px/400 on a
fresh install (a prompt, not a headline) — while the login
nameplate is engraved — 26px/700, lowercase (brand commitment), tracked 0.22em, with a
lit standby lamp beside it.

### Hierarchy
- **Display** (400, 42px): the standby dashboard's fresh-install prompt only (the masthead
  prompt runs ~20px).
- **Nameplate** (700, 26px, lowercase, 0.22em): the login engraving.
- **Title** (700, 12.5px, upper, 0.1em): modal and hub headings.
- **Legend** (700, 10px, upper, 0.12–0.14em): key labels, section engravings, tab labels.
  The chassis voice.
- **Body** (400, 12.5px, 1.5): rows, prose, hints. Regular case.
- **Field** (400, 14px): text inputs and selects — typing in the glass.
- **Readout** (400, 11px, tabular-nums): meta figures, timestamps, event times.
- **Glyph** (14–16px): icon keys (✎ ↻ ✕ ⚷, closes); geometry, not copy.
  The size is the *drawn* mark, not the font-size. Unicode geometry ink varies
  wildly at one font-size (the power mark ⏻ inks 0.97em, the reboot arrow ↺ only
  0.54em), so a lone Unicode mark carries a compensating font-size outside this
  step to land on the same drawn height, in a fixed-size box so the compensation
  moves the mark and never the layout.
  **Prefer a set to a lone mark.** Where several marks sit in one row, take them
  from a single Nerd Font icon family rather than from Unicode: the family's
  designer has already balanced a solid square against a hairline ring, so one
  font-size serves the row and nothing drifts when the face changes. Matching
  ink *height* is not the same as matching perceived *weight*, which is why the
  pane's lifecycle keys hand-tuned four sizes twice and looked wrong both times
  before moving to the bundled Font Awesome set (`.pane-life-icon`).
  Pick marks the bundled face actually has — a missing one falls through to a
  system face and lands at the wrong size — and pin that face literally for PUA
  codepoints (`.box-meta .nf`), since a theme's chrome face may not carry them.
  The rail's head goes one step further and types no mark at all: its keys are
  drawn (`railNav.ts`, `.rail-icon`), so no face, bundled or system, decides their
  shape or their ink.

## Layout

The topology is unchanged from the product's working shape — fixed rail beside a fluid
stage (`320px 1fr`, collapsing to 56px), right-side drawers (`min(560px, 92vw)`), centered
modals in role widths (340px for a confirm, 560–760px for a form or a hub, 1040px for the
fleet script editor — a workbench, not a dialog; a tabbed form whose tabs differ in height, the
Add/Edit Box panel, hangs from its top edge instead, so its tab strip holds still under the
pointer) — but the world reframes it: the rail is the **control
cluster** (keys, lamps, the commit bar), the stage is the **screen bay** (a recessed
display mounted in the chassis), and drawers/modals are **service panels** that open with
mechanical directness (fast transforms, no bounce). Panel gutters are 12–16px; key rows
run dense at 8px padding on a 4px rhythm. The chassis shows between parts: panels and the
screen bay sit inside a visible margin of Chassis Black, like components mounted on a
faceplate, not edge-to-edge web regions.

## Elevation & Depth

Depth is machined, not lit. Three honest moves:
- **Extrusion** (keys, buttons, chips): `box-shadow: 0 1px 0 <darker edge>` plus a 1px top
  highlight inside (`inset 0 1px 0 rgba(255,255,255,0.04)`); pressing translates the part
  down 1px and drops the edge shadow — key travel.
- **Recess** (screen well, inputs, log wells): `inset 0 2px 6px rgba(0,0,0,0.5)` under a
  1px bezel line — the glass sits below the faceplate.
- **Overlay lift** (modals, toasts, drawers — parts genuinely above the bench):
  `0 16px 48px rgba(0,0,0,0.55)` with a bezel border.

**The Glow Is Power Rule.** Amber emission (`0 0 12–20px` of the accent at 12–35%, mixed from
`var(--accent)`) appears only on live/engaged elements — the empty-stage standby cursor, focused inputs,
the mark of an armed Fleet Command row, working-agent chips, the mic button while linked to Claude Code
(`● live`). Glow never signals altitude; shadow never decorates.

## Shapes

Keys are soft rectangles at 6px; chips and small controls 4px; recessed screens 8px; the
chassis and modals 12–14px. Status lamps are true circles (8–9px) with an off-state ring
(`1px solid` bezel) so a dark lamp still reads as a lamp. Every part is edged by the 1px
Bezel Line; interactive warmth comes from putty→bone legend brightening and amber glow,
never from painted borders alone.

**The Lamp-and-Beacon Rule.** Selection/attachment is a lamp turned on plus a 2px amber
inset bar on the part's left edge (`inset 2px 0 0 var(--accent)`); the row itself lifts one
chassis step. Focus (keyboard) is the shared accent ring (`outline: 2px solid
color-mix(in srgb, var(--accent) 60%, transparent)` offset 2px — amber here, the theme's
accent elsewhere). Dropdowns are the exception: they focus like inputs, the bezel lit and the
soft glow around it, no offset ring, and keep their raised-key fill.

## Components

- **Commit key** (one per view): solid Safety Orange, near-black legend, extruded with key
  travel; hover deepens to #ff7d38, active presses down. Disabled = unpainted (chassis
  raised, dim legend).
- **Function keys** (the fleet bar's keys, Add box, secondary actions): Chassis Raised extrusion,
  putty uppercase legends; hover brightens legend to bone; engaged mode = Gunmetal fill,
  amber legend, amber lamp dot, faint amber glow. Add box is the one keycap in the rail's head:
  a square key with a drawn plus, as tall as the search glass at its left.
- **Rail rows** (the ledger under the nameplate: Fleet Command, Fleet Jobs, Events, Messages,
  Proxmox, Layouts): a list, not a keypad, so one more destination is one more 28px row and
  never an empty socket. Each row is flat, in the icon-key family: a drawn 16px mark in
  legend-dim, the name in body type (putty, regular case), and at the right edge a count where
  there is one (running fleet jobs as a readout in the accent's ink, unseen events as the
  action-colour pill). Hover raises the row one chassis step and brightens name and mark. A row
  whose drawer is open or whose mode is on stays raised with its mark lit in the accent's ink;
  the 2px beacon is not used here, it stays the attached box's alone. Fleet Command is the mode
  row: armed, its name lights too and the mark's glow breathes (steady under reduced motion).
  The collapsed rail keeps each row as its mark on a 32px pad under a bezel seam, the name
  clipped but still the key's name, and a count as a small pill on the pad's corner. On a phone
  a row is 40px tall.
- **Icon keys** (row actions ✎ ↻ ✕ ⚷; the nameplate row's collapse, Settings and Log out):
  flat legend-dim glyphs on 4px hit pads; hover raises one chassis step and brightens;
  destructive hover turns LED Red. The nameplate row's keys and the rail rows share one drawn
  set (`railNav.ts`): a 16-unit grid, one 1.5 stroke with round caps, no fill, inked by the key.
- **Box rows** (the fleet cluster): 9px lamp, bone name, readout meta line with LED-colored
  figures, optional amber sparkline (off by default, Settings → Appearance); hover =
  Chassis Raised; attached = Lamp-and-Beacon.
- **Inputs**: recessed Screen Well glass, bone text, bezel border; focus lights the bezel
  amber with a soft outer glow — the input powers on. Placeholders legend-dim. Dropdowns
  (native selects) focus the same way, lit bezel and soft glow with no offset ring, but stay
  raised keys: Chassis Raised fill, no recess. Their chevron is drawn by the stylesheet in the
  text color, inset from the right edge as the text is from the left; the browser's own arrow
  ignores padding and sat on the border.
- **Chips/badges**: 4px mode chips in legend type — lit (amber/orange/LED color at 12–16%
  fill + colored text) or dark (chassis + putty).
- **Narrow pane header**: nothing in a pane's header is ever drawn over another part, wrapped or
  squeezed to a sliver. What does not fit leaves whole, in one order: the lifecycle keys' words
  (they become marks), the address, the keys, the agent chip's cause (`blocked · permission`
  becomes `blocked`, the whole text in its tooltip), the label (cut with its ellipsis, then gone),
  the status dot, and the agent chip last, because it is the part that says an agent needs you.
  The first four leave as soon as the label would be cut under about ten letters. The session
  picker always stays: its trigger is whole while the dot is drawn, and cut by its own ellipsis
  after that. An armed lifecycle key never leaves. The header is measured, again whenever its
  width or anything in it changes; on top of that the words are away at 560px of header and under,
  the address at 520 and the keys at 400, so a narrow header does not change with every chip.
- **Header notice** (a selected layout could not bring something back): a lit chip in the
  action colour beside the pane's agent chip, Safety Orange text on a 10% orange wash as the
  done chip is, in its own case because it names a session. It is never left undrawn. Where its
  header has room for fewer than about eight of its letters (66px) once the label is whole, it is
  the **marker**: the same key, 18px wide, a single "!" in the chip's own lit paint (border, wash,
  colour, height and focus ring), never a letter and an ellipsis; its name and title stay the
  whole text, and it opens the same popover. Wider, the chip is text, cut with an ellipsis. It
  gives way before anything else in its header (to the marker); after that the header gives up its
  parts as any header does (**Narrow pane header**), and the notice stays the marker while the
  agent chip's cause, the label, the dot or the chip is away. The focus ring is drawn inside the
  chip and the marker.
  Pressing the chip opens a small popover under it, hung from the right edge of the header's keys
  and never wider than the header: overlay lift on panel, one sentence in bone at body size, one
  commit key that creates the missing thing (none for a worker's session; the Layouts manager's
  Save key in a smaller cap, the same paint) and an icon-key dismiss. The popover sits above the
  terminal and covers nothing while closed; it never resizes a terminal.
- **Screens** (terminal, logs, provision output, script editor): Screen Well glass recessed
  behind a bezel; content glows slightly (no text-shadow on body sizes — glow reserved for
  display-scale readouts).
- **Tabs**: legend type; active tab's legend lits amber with a 2px amber underline seam.
- **Standby dashboard (signature)**: the display in standby — the recessed glass showing
  the instrument's home readout: a shrunken `~ $` masthead with the breathing amber block
  cursor, a fleet strip (lamps, agent chips, amber sparklines), grouped service tiles
  (Nerd Font glyph, LED lamp, amber latency readout), and an infrastructure readout row
  (Proxmox counts, NetBox prefix utilization). Everything on the glass is flat display
  content — legends engrave, lamps light, hover brightens and edges glow amber; nothing
  extrudes. On a fresh install (no boxes, no services) it collapses to the original
  standby prompt: the 42px `~ $`, the `NO TERMINAL ATTACHED` legend, and a keycap-drawn
  `+ Add box` hint. Reduced motion holds the cursor solid.
- **Login (signature)**: the instrument's faceplate powered down to one module — machined
  logo badge, engraved lowercase nameplate with a breathing amber standby lamp, recessed
  password glass, and the orange UNLOCK commit key.
- **Toast**: a small readout module lifted above the bench, amber-edged for info, LED-red
  for errors.

## Do's and Don'ts

### Do:
- **Do** pull every color from the frontmatter tokens; the `:root` custom properties inside
  style.css's token fence are the same system in code, and a new literal outside it fails
  `test/styleTokens.test.js`.
- **Do** give every part its material: extrude interactive parts, recess content glass,
  keep the chassis visible between mounted panels.
- **Do** keep one solid-orange commit per view and let everything else stay neutral.
- **Do** give every animation a `prefers-reduced-motion` alternative that holds a
  meaningful resting state (cursor solid, glow steady, key un-pressed).
- **Do** write legends uppercase, bold, tracked (0.12–0.16em) at 10–11px.

### Don't:
- **Don't** reintroduce the retired cyan/blue-glass world or any foreign accent hue; the
  GitHub blues are gone, not resting.
- **Don't** gloss: no glass highlights taller than 1px, no gradients steeper than 6% L
  across a surface, no drop shadows on resting inline parts.
- **Don't** let amber and orange trade jobs: amber never commits, orange never merely
  glows.
- **Don't** use LED colors decoratively or repurpose violet away from needs-auth.
- **Don't** put a sans-serif anywhere; if a glyph is missing, it comes from the bundled
  fallback monos, not a system sans.
