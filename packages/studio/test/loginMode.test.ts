// Which sign-in form the login page opens on. Pure, no browser.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readLoginMode, rememberLoginMode, type ModeStorage } from '../src/lib/loginMode.js'

function memory(): ModeStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) }
}

test('the page opens on the email form by default, with the box password as the backup', () => {
  assert.equal(readLoginMode(memory()), 'account')
  assert.equal(readLoginMode(undefined), 'account')
})

test('it remembers that this browser last signed in with the box password', () => {
  const storage = memory()
  rememberLoginMode(storage, 'box')
  assert.equal(readLoginMode(storage), 'box')
  rememberLoginMode(storage, 'account')
  assert.equal(readLoginMode(storage), 'account')
})

test('anything unexpected in storage means the default', () => {
  const storage = memory()
  storage.data.set('hobby.studio.loginMode', 'something else')
  assert.equal(readLoginMode(storage), 'account')
})

test('storage that throws never breaks the page', () => {
  const broken: ModeStorage = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {
      throw new Error('blocked')
    },
  }
  assert.equal(readLoginMode(broken), 'account')
  rememberLoginMode(broken, 'box')
})
