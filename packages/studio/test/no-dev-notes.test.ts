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
  [/coming soon/i, 'says "coming soon"'],
  [/\bTODO\b|\bFIXME\b/, 'is a note to a developer'],
  [/will be (here|available|added)/i, 'promises something for later'],
]

// Files that carried such text before this rule existed: the rail's map of
// unbuilt destinations and the page behind each one. They are Uzair's to
// keep or remove. Nothing may be added to this list, and a file leaves it
// the day its text is cleaned up.
const EXISTED_BEFORE = new Set(['nav.ts', 'views/Soon.tsx', 'views/Project.tsx'])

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

test('the list of files excused from this is not growing, and each one still exists', () => {
  assert.ok(EXISTED_BEFORE.size <= 3)
  const present = new Set(sourceFiles(SRC).map((file) => relative(SRC, file)))
  for (const name of EXISTED_BEFORE) {
    assert.ok(present.has(name), `${name} is gone: take it off the list`)
  }
})

test('the comment stripper leaves text and removes comments', () => {
  const sample = ['const a = "kept" // gone', '/* gone */ const b = "http://kept"', '<p>{/* gone */}kept</p>'].join('\n')
  const out = withoutComments(sample)
  assert.equal(out.includes('gone'), false)
  assert.equal(out.match(/kept/g)?.length, 3)
})
