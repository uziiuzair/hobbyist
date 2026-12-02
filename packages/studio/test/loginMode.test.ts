// Which sign-in form the login page opens on. Pure, no browser.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readLoginMode, rememberLoginMode, type ModeStorage } from '../src/lib/loginMode.js'

function memory(): ModeStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) }
}

test('the page opens on the box password by default, as every existing install expects', () => {
  assert.equal(readLoginMode(memory()), 'box')
  assert.equal(readLoginMode(undefined), 'box')
})

test('it remembers that this browser last signed in with an account', () => {
  const storage = memory()
  rememberLoginMode(storage, 'account')
  assert.equal(readLoginMode(storage), 'account')
  rememberLoginMode(storage, 'box')
  assert.equal(readLoginMode(storage), 'box')
})

test('anything unexpected in storage means the default', () => {
  const storage = memory()
  storage.data.set('hobby.studio.loginMode', 'something else')
  assert.equal(readLoginMode(storage), 'box')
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
  assert.equal(readLoginMode(broken), 'box')
  rememberLoginMode(broken, 'account')
})
