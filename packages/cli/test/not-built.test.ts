// A planned command that is not built yet must say so and fail. It must
// never look like it worked: exit 0 from a stub is a stub a script believes.
// These go through handleError, the one place every thrown error becomes
// output and an exit code; the end to end path (a real planned command typed
// at `run`) is covered where those commands are routed, in new-grammar.test.ts.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NotBuiltError } from '../src/cli/commands.js'
import { EXIT_NOT_BUILT } from '../src/cli/exit.js'
import { handleError, type Io } from '../src/cli/main.js'

function makeIo(): { io: Io; outLines: string[]; errLines: string[] } {
  const outLines: string[] = []
  const errLines: string[] = []
  return {
    io: { out: (s) => outLines.push(s), err: (s) => errLines.push(s), env: {}, cwd: process.cwd(), readLine: async () => '' },
    outLines,
    errLines,
  }
}

test('EXIT_NOT_BUILT is 7, a code no other outcome uses', () => {
  assert.equal(EXIT_NOT_BUILT, 7)
})

test('a not-built command exits 7 and says what it will do, on stderr', () => {
  const { io, outLines, errLines } = makeIo()
  const code = handleError(new NotBuiltError('add mail', 'add mail to your organization'), io, false)
  assert.equal(code, 7)
  assert.deepEqual(errLines, [
    'hobby add mail is not built yet. It is on the way.',
    'When it is ready, it will add mail to your organization.',
  ])
  assert.deepEqual(outLines, [])
})

test('with --json a not-built command prints the error envelope with code not_built', () => {
  const { io, outLines, errLines } = makeIo()
  const code = handleError(new NotBuiltError('add mail', 'add mail to your organization'), io, true)
  assert.equal(code, 7)
  assert.equal(errLines.length, 1)
  assert.deepEqual(JSON.parse(errLines[0] as string), {
    error: { code: 'not_built', message: 'hobby add mail is not built yet', hint: 'it will add mail to your organization' },
  })
  assert.deepEqual(outLines, [])
})
