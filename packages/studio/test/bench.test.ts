// Studio is drawn with one design system, Bench (packages/studio/DESIGN.md).
// Uzair, 2026-12-04: "design me an entire design system. You and I will not
// work on arguing over and over again on these matters." A system that is
// only a document gets argued again the first time someone reaches for a
// green button, so this holds the source to the rules that can be read off
// the text of a file.
//
// What it checks is the list under "Settled, and not open again" in
// DESIGN.md, plus the tokens the move retired. It reads every source file
// and the stylesheet, with comments dropped.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// Compiled to dist-test/test, so the package root is two levels up from
// there and one level up from the source file.
const root = here.includes('dist-test') ? join(here, '..', '..') : join(here, '..')
const src = join(root, 'src')

function files(dir: string, pattern: RegExp): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...files(full, pattern))
    else if (pattern.test(entry)) found.push(full)
  }
  return found
}

function withoutComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'`])\/\/.*$/gm, '$1')
}

const css = withoutComments(readFileSync(join(src, 'theme.css'), 'utf8'))
const code = files(src, /\.tsx?$/).map((file) => ({
  file: relative(root, file),
  text: withoutComments(readFileSync(file, 'utf8')),
}))

function offenders(pattern: RegExp): string[] {
  const hits: string[] = []
  if (pattern.test(css)) hits.push('src/theme.css')
  for (const { file, text } of code) if (pattern.test(text)) hits.push(file)
  return hits
}

// Each entry: what must not appear, and the rule in DESIGN.md it breaks.
const RETIRED: Array<[RegExp, string]> = [
  [/Fraunces|IBM Plex|JetBrains/i, 'a face Bench retired'],
  [/font-serif/, 'a serif: there is none in Bench'],
  [/--accent|\b(bg|text|border|outline|caret|ring|fill|stroke)-accent/, 'the accent colour: actions have no hue'],
  [/--(sage|iris|honey-t|rose)\b|\b(text|bg|border)-(sage|iris|honey|rose)\b/, 'a jewel colour: colour means state only'],
  [/--glow-|--awake-dim|--awake-ring|--waking-dim|--danger-dim/, 'a glow or a dim: Bench has washes, for notices only'],
  [/--surface-[23]\b|\b(bg|border|text)-surface-[23]\b/, 'an old surface name: use surface-raised or surface-hover'],
  [/\b(bg|text|border)-(red|green|blue|amber|yellow|emerald|slate|gray|zinc|neutral|stone)-\d/, 'a Tailwind palette colour: use a Bench token'],
  [/\brounded-(full|xl|2xl|3xl|md|sm|lg)\b|\brounded(?![-\w])/, 'a radius outside Bench: use rounded-control or rounded-panel'],
  [/backdrop-blur|backdrop-filter/, 'glass: Bench has no blur except over a coming soon page'],
  [/linear-gradient|radial-gradient/, 'a gradient: Bench has none'],
  [/font-style:\s*italic|\bitalic\b/, 'italics: Bench has none'],
]

for (const [pattern, why] of RETIRED) {
  test(`no source file uses ${why}`, () => {
    assert.deepEqual(offenders(pattern), [])
  })
}

test('nothing is rounder than 4px', () => {
  const radii = [...css.matchAll(/border-radius:\s*([^;]+);/g)].map((m) => m[1]!.trim())
  const tooRound = radii.filter((value) => {
    if (value.includes('var(')) return false
    if (value === '50%') return false
    return value.split(/\s+/).some((part) => parseFloat(part) > 4)
  })
  assert.deepEqual(tooRound, [])
})

test('a circle is only ever the radio', () => {
  const circles = [...css.matchAll(/([^{}]+)\{[^{}]*border-radius:\s*50%[^{}]*\}/g)].map((m) => m[1]!.trim())
  assert.deepEqual(
    circles.filter((selector) => !/radio/.test(selector)),
    [],
  )
})

test('the two faces are files in the package, and nothing is fetched', () => {
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]!)
  assert.ok(faces.length > 0, 'theme.css declares no font face')
  for (const face of faces) {
    assert.match(face, /url\("\.\/fonts\/[\w-]+\.woff2"\)/)
    assert.match(face, /"Archivo"|"Martian Mono"/)
  }
  assert.doesNotMatch(css, /https?:\/\//)
  for (const { file, text } of code) {
    assert.doesNotMatch(text, /fonts\.googleapis|fonts\.gstatic/, file)
  }
})

test('the colour of a state is never the colour of a button', () => {
  // The primary and the quiet button are drawn in button.tsx. Green, amber
  // and the washes are state, so none of them may appear there.
  const button = code.find(({ file }) => file.endsWith('reusable/button.tsx'))
  assert.ok(button, 'button.tsx is missing')
  assert.doesNotMatch(button.text, /awake|waking|-wash/)
})

test('light is a theme of its own', () => {
  const light = /@media \(prefers-color-scheme: light\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(css)
  assert.ok(light, 'no light theme')
  const dark = /:root\s*\{([^}]*)\}/.exec(css)
  assert.ok(dark, 'no dark theme')
  const names = (block: string): string[] =>
    [...block.matchAll(/(--[\w-]+):\s*(#|rgba?\()/g)].map((m) => m[1]!).sort()
  // Every colour the dark theme sets, the light theme sets too.
  assert.deepEqual(names(light[1]!), names(dark[1]!))
})
