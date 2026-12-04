// Studio is a product people use, not a place to report on how far along it
// is. Text that talks about the build ("not built yet", "for now", a phase
// or a decision number, "a later step") reads as unfinished to the person
// looking at it, and is exactly what gets forgotten when the thing it
// apologises for is finally built.
//
// Uzair, 2026-12-04: "STOP adding development notes into apps. If we
// complete the development, I am 1000% sure you will forget to catch all
// these." So this does the catching. It reads every source file in Studio,
// drops the comments, and fails on any of those phrases in what is left.
//
// If something is not ready, leave it out of the product. Do not ship a
// sentence about it.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const BANNED: Array<[RegExp, string]> = [
  [/not built/i, 'says something is not built'],
  [/built yet/i, 'says something is not built yet'],
  [/\bnot started\b/i, 'reports build status'],
  [/\bphase \d/i, 'names a development phase'],
  [/\bADR ?\d/, 'names a decision record'],
  [/\broadmap\b/i, 'talks about the roadmap'],
  [/later step/i, 'promises a later step'],
  [/\bfor now\b/i, 'says "for now"'],
  [/at the moment/i, 'says "at the moment"'],
  [/on the way/i, 'says it is on the way'],
  [/\bTODO\b|\bFIXME\b/, 'is a note to a developer'],
  [/will be (here|available|added)/i, 'promises something for later'],
]

// "Coming soon" is allowed, and is the one thing a page for something that
// is not ready may say about it (Uzair, 2026-12-04). The page for it is
// views/Soon.tsx: the shape of the feature, blurred, under that notice.
//
// No file is excused. The rail's map (nav.ts) used to carry a paragraph per
// destination on what existed underneath, and a phase. Those are gone.
const EXISTED_BEFORE = new Set<string>()

function sourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      found.push(...sourceFiles(path))
    } else if (/\.(ts|tsx)$/.test(entry)) {
      found.push(path)
    }
  }
  return found
}

// What a person could end up reading: the file with its comments removed.
function withoutComments(source: string): string {
  return source
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'`])\/\/.*$/gm, '$1')
}

// From dist-test/test back to the package's src.
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')

test('nothing a person reads in Studio talks about how far along the build is', () => {
  const offences: string[] = []
  for (const file of sourceFiles(SRC)) {
    const name = relative(SRC, file)
    if (EXISTED_BEFORE.has(name)) continue
    const lines = withoutComments(readFileSync(file, 'utf8')).split('\n')
    lines.forEach((line, index) => {
      for (const [pattern, why] of BANNED) {
        if (pattern.test(line)) {
          offences.push(`${name}:${index + 1} ${why}: ${line.trim().slice(0, 100)}`)
        }
      }
    })
  }
  assert.deepEqual(offences, [], 'development notes in the product. Say what the product does, or leave the thing out')
})

test('no file is excused from this', () => {
  assert.equal(EXISTED_BEFORE.size, 0)
})

test('the map of destinations carries a sentence about each feature, and nothing about our build', () => {
  const nav = withoutComments(readFileSync(join(SRC, 'nav.ts'), 'utf8'))
  assert.equal(/\btoday:/.test(nav), false, 'no account of what exists underneath')
  assert.equal(/\bphase:/.test(nav), false, 'no phase')
})

test('the comment stripper leaves text and removes comments', () => {
  const sample = ['const a = "kept" // gone', '/* gone */ const b = "http://kept"', '<p>{/* gone */}kept</p>'].join('\n')
  const out = withoutComments(sample)
  assert.equal(out.includes('gone'), false)
  assert.equal(out.match(/kept/g)?.length, 3)
})
