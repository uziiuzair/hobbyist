import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import { allocateHostPort, hostPortProbe, isHostPortFree } from '../src/ports.js'
import { createFakeRuntime } from '../src/runtime.js'

function hold(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({ port, close: () => new Promise((res) => server.close(() => res())) })
    })
  })
}

// Issue #60: the store only knew the ports its own rows held, so a port
// taken by any other process made every `hobby new` fail the same way
// until that process let go.
test('allocateHostPort skips a port another process holds and hands out the next one', async () => {
  const held = await hold()
  try {
    const from = held.port
    const store = {
      allocatePort(_from: number, _to: number, exclude: number[] = []): number {
        for (let port = from; port <= from + 5; port++) {
          if (!exclude.includes(port)) return port
        }
        throw new Error('exhausted')
      },
    }
    assert.equal(await isHostPortFree(held.port), false)
    const port = await allocateHostPort(store, from, from + 5)
    assert.notEqual(port, held.port)
    assert.equal(await isHostPortFree(port), true)
  } finally {
    await held.close()
  }
})

test('allocateHostPort passes the caller exclusions through and keeps its own', async () => {
  const asked: number[][] = []
  const store = {
    allocatePort(_from: number, _to: number, exclude: number[] = []): number {
      asked.push([...exclude])
      return 40000 + exclude.length
    },
  }
  const port = await allocateHostPort(store, 40000, 40010, [39999], async (p) => p !== 40001)
  assert.equal(port, 40002)
  assert.deepEqual(asked, [[39999], [39999, 40001]])
})

// The flaky branch-workflows test (2026-12). A daemon-level test builds on
// createFakeRuntime, whose containers publish nothing, and every probe it
// made still bound a real loopback port: the first one each test process
// allocates, 15432. Another test file's probe of that same port, in its own
// process at the same instant, read as "held by another process" and failed
// the wake. The fake now answers for itself, from a set a test controls.
test('hostPortProbe: the fake runtime answers for itself and never asks the real host', async () => {
  const held = await hold()
  try {
    assert.equal(await isHostPortFree(held.port), false, 'really held, by this process')
    const runtime = createFakeRuntime()
    const probe = hostPortProbe({ runtime })
    assert.equal(await probe(held.port), true, 'a port held on the real host is nothing to the fake')

    runtime._heldPorts.add(41000)
    assert.equal(await probe(41000), false, 'held because the test said so')
    assert.equal(await probe(41001), true)
  } finally {
    await held.close()
  }
})

test('hostPortProbe: an explicit answer on the deps wins over the runtime', async () => {
  const runtime = createFakeRuntime()
  runtime._heldPorts.add(41000)
  const probe = hostPortProbe({ runtime, isHostPortFree: async (port) => port === 41000 })
  assert.equal(await probe(41000), true)
  assert.equal(await probe(41001), false)
})

// What production gets: the Docker adapter defines no isHostPortFree, so the
// answer is a real bind on loopback, as it was before the seam existed.
test('hostPortProbe: a runtime with no view of its own gets a real bind', async () => {
  const held = await hold()
  try {
    const probe = hostPortProbe({ runtime: {} })
    assert.equal(await probe(held.port), false)
  } finally {
    await held.close()
  }
  const probe = hostPortProbe({ runtime: {} })
  assert.equal(await probe(held.port), true, 'free again once released')
})

test('allocateHostPort with the fake runtime skips only what the fake holds', async () => {
  const runtime = createFakeRuntime()
  runtime._heldPorts.add(42000)
  const store = {
    allocatePort(from: number, _to: number, exclude: number[] = []): number {
      for (let port = from; ; port++) {
        if (!exclude.includes(port)) return port
      }
    },
  }
  assert.equal(await allocateHostPort(store, 42000, 42010, [], hostPortProbe({ runtime })), 42001)
})
