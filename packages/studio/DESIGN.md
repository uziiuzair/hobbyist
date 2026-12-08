---
name: Hobbyist Studio
description: Bench. A bench instrument for a box you own, where every row is a reading.
colors:
  ground: "#0c0e10"
  surface: "#111417"
  surface-raised: "#181c20"
  surface-hover: "#1e2328"
  line: "#22272c"
  line-strong: "#333a41"
  line-control: "#626c77"
  ink: "#e7eaed"
  ink-2: "#9ba4ad"
  ink-3: "#7d8791"
  action: "#e7eaed"
  action-hover: "#ffffff"
  on-action: "#0c0e10"
  awake: "#3ddc84"
  waking: "#ffb224"
  danger: "#ff7a6b"
  danger-hover: "#ff9488"
  on-danger: "#2a0703"
  awake-wash: "rgba(61, 220, 132, 0.10)"
  waking-wash: "rgba(255, 178, 36, 0.10)"
  danger-wash: "rgba(255, 122, 107, 0.10)"
  focus: "#6ea8ff"
typography:
  display: { fontFamily: Archivo, fontSize: 20px, lineHeight: 28px, fontWeight: 600 }
  title: { fontFamily: Archivo, fontSize: 15px, lineHeight: 22px, fontWeight: 600 }
  body: { fontFamily: Archivo, fontSize: 13px, lineHeight: 20px, fontWeight: 400 }
  small: { fontFamily: Archivo, fontSize: 12px, lineHeight: 18px, fontWeight: 400 }
  readout: { fontFamily: Martian Mono, fontSize: 18px, lineHeight: 24px, fontWeight: 500 }
  data: { fontFamily: Martian Mono, fontSize: 12px, lineHeight: 20px, fontWeight: 400 }
  label: { fontFamily: Martian Mono, fontSize: 10px, lineHeight: 16px, fontWeight: 500 }
rounded:
  lamp: 1px
  mark: 2px
  control: 3px
  panel: 4px
---

# Design system: Bench

Bench is the design system for Hobbyist Studio, the web panel for a box you
own. Studio is a bench instrument: every resource is one line of readings, and
the only colour on the screen tells you what is awake.

Uzair picked this direction on 2026-12-04 out of four, and asked for a whole
system so that these questions are answered once. The reference, with a live
preview of every component, is the design system artifact "Hobbyist Bench".
This file is the copy that lives with the code, and it describes Studio as it
is built.

Build Studio screens from the tokens and components here. Where this page
gives a rule, follow it without asking. Where it gives none, pick the plainer
option and add the rule here in the same change.

## Where it lives in the code

| What | Where |
|---|---|
| Tokens, both themes, and every hand-written class | `packages/studio/src/theme.css` |
| The two faces, as files | `packages/studio/src/fonts/` |
| Button, Badge, Table, Page, Select, Search, CopyCode | `packages/studio/src/components/reusable/` |
| The state lamp and the word for each state | `packages/studio/src/components/State.tsx` |
| Modal | `packages/studio/src/components/Modal.tsx` |
| The coming soon page | `packages/studio/src/views/Soon.tsx` |
| The rules a file's text can be held to | `packages/studio/test/bench.test.ts` |
| The contrast of every pair, checked on each build | `packages/studio/scripts/audit-contrast.mjs` |

Tailwind utilities read the same tokens (`bg-surface-raised`, `text-ink-2`,
`rounded-control`, `text-label`). The type utilities `text-xs` and `text-sm`
are pointed at Bench's `small` and `body`, so a utility cannot ask for a size
the system does not have.

## The five rules

1. **Colour means state, and nothing else.** `awake`, `waking` and `danger`
   appear only on lamps, state words, the activity chart, notices and
   destructive text. Buttons, links, selection and focus never use them.
2. **Actions have no hue.** The primary button is filled with `action`, which
   is the ink colour. There is one per screen or modal.
3. **The machine speaks in mono.** Anything the box named or measured is set
   in the mono face: resource names, ids, sizes, times, hosts, commands.
   Anything a person reads as a sentence is set in the sans face. A person's
   name is sans.
4. **Hairlines, not shadows.** Structure comes from `line` and `line-strong`.
   Only things that float (menus, modals) cast a shadow.
5. **Rows before cards.** More than three of anything is a table or a list of
   rows, 32px each. Cards are not part of this system.

## Colour

- The page is `ground`. Panels, tables and the rail are `surface`. Modals,
  menus and the selected rail item are `surface-raised`. Hover is
  `surface-hover`.
- Text is `ink`. Secondary text is `ink-2`. Labels, column heads and
  placeholders are `ink-3`.
- `ink-3` does not hold contrast on `surface-hover`. A hovered row moves its
  `ink-3` text to `ink-2`.
- Every control border is `line-control`. `line` and `line-strong` are for
  dividing, never the only edge of something you can press.
- `awake` is green, `waking` is amber, `danger` is red. Asleep has no colour:
  it is `ink-2` text and a hollow lamp. Sleeping is the product working, so it
  must look calm.
- State is never colour alone. Every state has a word and a lamp shape.
- The washes (`awake-wash`, `waking-wash`, `danger-wash`) are backgrounds for
  notices, the waking bar and the fill under the chart line. Text on a wash is
  `ink`.
- `focus` is the focus ring and nothing else.
- Dark is the first theme and the one screenshots are taken in. Light is a
  full theme with its own values, not an inversion. Studio follows the
  operating system.

Light theme values:

| Token | Light |
|---|---|
| `ground`, `surface`, `surface-raised`, `surface-hover` | `#f4f5f6`, `#ffffff`, `#ffffff`, `#eceef0` |
| `line`, `line-strong`, `line-control` | `#dfe2e6`, `#c5cad0`, `#868e97` |
| `ink`, `ink-2`, `ink-3` | `#15181b`, `#4a525a`, `#626b74` |
| `action`, `action-hover`, `on-action` | `#15181b`, `#2e353c`, `#ffffff` |
| `awake`, `waking`, `danger`, `danger-hover`, `on-danger` | `#0f7a3d`, `#8f5a00`, `#b8281a`, `#9c2014`, `#ffffff` |
| `focus` | `#1d5fd6` |

## Type

Two faces. **Archivo** for sentences, **Martian Mono** for readings. Both ship
inside Studio as font files. Studio never fetches a font from the network,
because the box may have no internet.

| Style | Utility | Use it for |
|---|---|---|
| `display` | `text-display` | The page title. One per screen. |
| `title` | `text-title` | Modal titles and empty state titles. |
| `body` | `text-sm` | Sentences. The default. |
| `body-strong` | `text-sm font-semibold` | People's names, button text, the selected rail item. |
| `small` | `text-xs` | Hints under fields and metadata lines. |
| `readout` | `text-readout` | The value in a readout strip. |
| `data` | `text-data font-mono`, or the `mono` class | Names, ids, sizes, times, connection strings, commands. |
| `label` | `text-label font-mono uppercase` | Column heads, section labels, badges, state words. Always uppercase. |

- No other sizes. If a design needs one, it is wrong or this table is.
- No italics. No underlines except links inside sentences, and the hover of a
  name that is a link.
- Numbers in columns use tabular figures and align right.
- A paragraph runs no wider than `68ch`.

## Space and layout

- Everything sits on a 4px grid.
- Controls are 28px tall. Inside rows they are 24px. Rows are 32px.
- The rail is 216px wide and the topbar is 44px tall. The page gutter is
  24px. Panels are 16px apart. Panel padding is 12px.
- A page is: breadcrumbs, the page header, an optional readout strip, then
  panels. In that order, every time.
- The page column is 1180px at most and sits in the middle of the space
  beside the rail, breadcrumbs included, so a wide screen has an even margin
  on both sides (Uzair, 2026-12-08: a column pinned left "reads as a 2000s
  website"). The workbench is the exception and runs edge to edge.
- Inside the column, content is left aligned. No text is centred except in
  a modal on the screen, the sign-in panel and the coming soon notice.
- Under 900px the rail becomes one row across the top that scrolls sideways,
  with its group headings hidden. A wide table scrolls inside its panel. The
  page never scrolls sideways.

## Shape and depth

- Corners are 3px on controls and 4px on panels, modals and menus. Nothing is
  rounder than 4px. There are no pills and no circles, except the radio.
- Panels have a `line` edge and no shadow. `shadow-pop` is for menus,
  `shadow-modal` for modals.
- No gradients, no glows, no glass. The one blur is over the skeleton on a
  coming soon page.

## State, the signature

The lamp is the one thing a person should remember. It is a 6px square placed
first in a row, so a column of lamps down the left edge of a list shows the
whole box at a glance.

| State | Lamp | Word |
|---|---|---|
| Awake | Filled, `awake` | Awake |
| Waking, creating, stopping, removing | Filled, `waking`, blinking | Waking, Creating, Stopping, Removing |
| Asleep | Hollow | Asleep |
| Not deployed | Hollow, dashed | Not deployed |
| Failed | Filled, `danger`, turned 45 degrees | Failed |

- Use `State` wherever a resource, a project or the box itself appears. The
  name Hobbyist in the rail sits beside a lamp that is lit when anything on
  the box is awake. There is no logo.
- Waking is the only thing that moves on a calm screen: the lamp blinks and
  the waking bar sweeps.
- A wake that finishes quickly shows no waking bar at all (`WakingBanner`
  holds it back until the wait is noticeable).

## Motion

- Hover and press: 120ms. A menu or a modal arriving: 180ms. Nothing else
  animates.
- No motion on page load, no shimmer on skeletons, no counting numbers.
- With reduced motion on, nothing moves. The word "Waking" and the clock
  still show.

## Icons

- 16px or smaller, a 1.5px stroke, in the colour of the text beside them.
- An icon never stands alone as a button without an `aria-label`.
- No icons in buttons that already have a clear verb. No emoji anywhere.
- No illustrations and no empty-state drawings.

## Words

- Sentence case everywhere. No full stop on buttons, labels or titles.
- Say what is true now, in plain words: "Asleep", "1 of 2 awake", "Last
  active 2h ago".
- Buttons are verbs. A confirming button repeats the verb in the modal's
  title.
- Errors end with what to do next.
- Never write about how far along the product is: no "not built", "for now",
  "later", phase names or decision numbers. A destination that is not ready
  shows the coming soon page and says only "Coming soon".
  `packages/studio/test/no-dev-notes.test.ts` holds every file to this.
- Units are separated from numbers by a space: "212 MB".

## Components

| Component | Rule |
|---|---|
| **Button** | Five kinds. `default` (a `line-control` edge on `surface-raised`), `primary` (filled with ink, one per screen or modal), `ghost` (no edge, for Cancel and quiet actions), `danger` (red text, opens a confirmation) and `danger-solid` (the confirming button inside it). Disabled is greyed, not faded. |
| **Field** | A label above a 28px input filled with `ground`. A hint or an error under it in `small`. |
| **Select** | Headless UI Listbox. The trigger looks like an input; the list is a menu. |
| **Checkbox, radio** | 14px, square, filled with ink when on. The radio is the one circle. |
| **Segmented control** | Two or three exclusive views of one list. The pressed one is filled with ink. |
| **Badge** | A word in mono capitals inside a hairline. `soon` is dashed. `caution` (amber) and `danger` (red) are state. |
| **Table** | A real `<table>`. Mono capital heads over a `line-strong` rule, 32px rows, the first cell is the link. Numbers right aligned in mono. |
| **Readout strip** | Figures read off the machine, side by side in one bordered strip: label above, value in `readout`. No colour. |
| **Key and value** | The label in mono capitals, the reading in mono beside it. |
| **Panel** | A `line` edge on `surface`, a 40px head with a label, then the body. |
| **Rail** | Group headings fold. The current item has a raised fill and an inset hairline, no colour. |
| **Tabs** | An ink underline marks where you are. |
| **Modal** | 440px, `surface-raised`, title in `title`, footer buttons on the right with the confirming one last. |
| **Menu** | `surface-raised`, `line-strong` edge, `shadow-pop`, 28px items. A destructive item is red text. |
| **Notice** | A bordered line in the page. Danger and waking have a wash. |
| **Empty state** | A title, one sentence and one action, left aligned. |
| **Coming soon** | The shape of the page as a skeleton, blurred, under one notice: a dashed Coming soon badge, the name, one sentence. |
| **Copy field** | A command or a connection string in mono with a copy button. |

## Behaviour that is fixed

- Every form, action and confirmation is a Modal built on Headless UI. No
  inline forms.
- Row actions live in a Menu opened by a ghost button labelled Actions, in
  the last column.
- Destroying something asks first, in a Modal, with a `danger-solid`
  confirming button and focus on Cancel.
- Messages appear as a Notice in the page. There are no toasts.
- Keyboard: every control is reachable by Tab and shows the `focus` ring.
  Escape closes a modal or menu.

## Settled, and not open again

These were decided on 2026-12-04. Changing one is a new decision with a
reason, written here.

| Question | Answer |
|---|---|
| Direction | Bench: dense, square, mono readings. |
| Does anything use a brand colour? | No. There is no brand hue. Ink is the brand. |
| Cards or rows? | Rows. |
| Serif anywhere? | No. Fraunces is retired. |
| Rounded corners? | 4px at most. |
| Toasts? | No. |
| Green buttons? | No. Green is awake. |
| Illustrations and empty-state art? | No. |
| Which theme first? | Dark. Light is complete. |
| Density setting for users? | No. One density. |
| Charts? | The activity chart only, until another is added here first. |

## In the reference and not in Studio

The artifact describes four things Studio does not have. They are listed so
nobody reads the reference and assumes them.

- A rail that becomes a drawer on a narrow screen. Studio's becomes a row.
- A tooltip component.
- The `/` key focusing search.
- A theme picker. Studio follows the operating system only.
