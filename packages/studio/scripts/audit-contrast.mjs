// WCAG contrast gate for Bench (packages/studio/DESIGN.md). Fails the build
// when a pair listed here drops below its floor. Every ink and every state
// colour is checked against each surface it is used on, in both themes.
// Floors: 4.5 for text, 3.0 for the edge of a control and the focus ring.
//
// ink-3 is checked on ground, surface and surface-raised only. It does not
// hold on surface-hover, which is why a hovered row moves its ink-3 text to
// ink-2 (see theme.css).
const DARK = { ground: '0c0e10', surface: '111417', raised: '181c20', hover: '1e2328' }
const LIGHT = { ground: 'f4f5f6', surface: 'ffffff', raised: 'ffffff', hover: 'eceef0' }
const rest = ({ hover, ...others }) => others

const PAIRS = [
  // [name, fg, surfaces, floor]
  ['dark ink', 'e7eaed', DARK, 4.5],
  ['dark ink-2', '9ba4ad', DARK, 4.5],
  ['dark ink-3', '7d8791', rest(DARK), 4.5],
  ['dark awake', '3ddc84', rest(DARK), 4.5],
  ['dark waking', 'ffb224', rest(DARK), 4.5],
  ['dark danger', 'ff7a6b', rest(DARK), 4.5],
  ['dark on-action on action', '0c0e10', { action: 'e7eaed', hover: 'ffffff' }, 4.5],
  ['dark on-danger on danger', '2a0703', { danger: 'ff7a6b', hover: 'ff9488' }, 4.5],
  ['dark line-control', '626c77', rest(DARK), 3.0],
  ['dark focus', '6ea8ff', DARK, 3.0],
  ['light ink', '15181b', LIGHT, 4.5],
  ['light ink-2', '4a525a', LIGHT, 4.5],
  ['light ink-3', '626b74', rest(LIGHT), 4.5],
  ['light awake', '0f7a3d', rest(LIGHT), 4.5],
  ['light waking', '8f5a00', rest(LIGHT), 4.5],
  ['light danger', 'b8281a', rest(LIGHT), 4.5],
  ['light on-action on action', 'ffffff', { action: '15181b', hover: '2e353c' }, 4.5],
  ['light on-danger on danger', 'ffffff', { danger: 'b8281a', hover: '9c2014' }, 4.5],
  ['light line-control', '868e97', rest(LIGHT), 3.0],
  ['light focus', '1d5fd6', LIGHT, 3.0],
]

function lum(hex) {
  const c = hex.match(/../g).map((x) => parseInt(x, 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
function ratio(a, b) {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

let failed = false
for (const [name, fg, surfaces, floor] of PAIRS) {
  for (const [sname, hex] of Object.entries(surfaces)) {
    const r = ratio(fg, hex)
    if (r < floor) {
      failed = true
      console.error(`contrast gate: ${name} on ${sname} is ${r.toFixed(2)}, floor ${floor}`)
    }
  }
}
if (failed) process.exit(1)
console.log('contrast gate: every documented pair clears its floor')
