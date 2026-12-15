// Issue #122: what "Create a project" does, pinned against a fake API so
// the sequence is the one `hobby new` runs (packages/cli/src/cli/commands.ts,
// cmdNew): create the project, create a postgres named primary, and roll the
// project back if the postgres fails. `empty` is `hobby new --empty`.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Project, Resource } from '@hobby.sh/core'
import {
  createProjectWithDefaults,
  DEFAULT_POSTGRES_NAME,
  type ProjectCreator,
} from '../src/lib/createProject.js'
import { ApiError } from '../src/api.js'

interface Recorded {
  op: 'createProject' | 'createResource' | 'deleteProject'
  args: unknown[]
}

function fakeApi(overrides: Partial<ProjectCreator> = {}): { api: ProjectCreator; calls: Recorded[] } {
  const calls: Recorded[] = []
  const api: ProjectCreator = {
    createProject: async (name) => {
      calls.push({ op: 'createProject', args: [name] })
      return { project: { id: 'p1', name } as Project }
    },
    createResource: async (projectName, name) => {
      calls.push({ op: 'createResource', args: [projectName, name] })
      return { resource: { id: 'r1', name } as Resource }
    },
    deleteProject: async (name, opts) => {
      calls.push({ op: 'deleteProject', args: [name, opts] })
      return { deleted: true }
    },
    getProject: async (name) => ({ project: { id: 'p1', name } as Project }),
    ...overrides,
  }
  return { api, calls }
}

test('the default postgres is named the same as the CLI names it', () => {
  // packages/core/src/names.ts, DEFAULT_POSTGRES_NAME
  assert.equal(DEFAULT_POSTGRES_NAME, 'primary')
})

test('creates the project, then a postgres named primary in it', async () => {
  const { api, calls } = fakeApi()
  const result = await createProjectWithDefaults(api, 'blog')
  assert.deepEqual(
    calls.map((c) => [c.op, ...c.args]),
    [
      ['createProject', 'blog'],
      ['createResource', 'blog', 'primary'],
    ],
  )
  assert.equal(result.project.name, 'blog')
  assert.equal(result.resource?.name, 'primary')
})

test('empty creates the project and nothing else', async () => {
  const { api, calls } = fakeApi()
  const result = await createProjectWithDefaults(api, 'blog', { empty: true })
  assert.deepEqual(
    calls.map((c) => c.op),
    ['createProject'],
  )
  assert.equal(result.resource, null)
})

test('a failed postgres rolls the project back and rethrows the original error', async () => {
  const boom = new Error('image still pulling')
  const { api, calls } = fakeApi({
    createResource: async () => {
      throw boom
    },
  })
  await assert.rejects(() => createProjectWithDefaults(api, 'blog'), (err: unknown) => err === boom)
  assert.deepEqual(
    calls.filter((c) => c.op !== 'createResource').map((c) => [c.op, c.args[0]]),
    [
      ['createProject', 'blog'],
      ['deleteProject', 'blog'],
    ],
  )
})

// Uzair, 2026-12-08, on a box with no Docker: the daemon removed the project
// record and then answered the delete with an error, because the container
// and network steps could not run. Studio read that as "could not be rolled
// back" and told him to remove a project that was already gone.
test('a rollback that errors but did remove the project reports only the original failure', async () => {
  const boom = new ApiError('runtime_unavailable', 'docker network inspect failed', 503, 'spawn docker ENOENT')
  const { api } = fakeApi({
    createResource: async () => {
      throw boom
    },
    deleteProject: async () => {
      throw new ApiError('internal', 'project blog was deleted, but 2 teardown step(s) did not complete cleanly', 500)
    },
    getProject: async () => {
      throw new ApiError('project_not_found', 'no project named blog', 404)
    },
  })
  await assert.rejects(() => createProjectWithDefaults(api, 'blog'), (err: unknown) => err === boom)
})

test('a rollback that left the project behind says so in plain words, and keeps the reason', async () => {
  const { api } = fakeApi({
    createResource: async () => {
      throw new ApiError('runtime_unavailable', 'could not pull postgres:17', 503, 'is this box online?')
    },
    deleteProject: async () => {
      throw new Error('store locked')
    },
  })
  await assert.rejects(
    () => createProjectWithDefaults(api, 'blog'),
    (err: unknown) =>
      err instanceof Error &&
      err.message ===
        'could not pull postgres:17 (is this box online?). The project blog was created without its database. Delete the project, then try again.',
  )
})

test('a failed createProject attempts nothing else', async () => {
  const { api, calls } = fakeApi()
  const base = api.createProject
  api.createProject = async (name) => {
    await base(name)
    throw new Error('name_taken')
  }
  await assert.rejects(() => createProjectWithDefaults(api, 'blog'), /name_taken/)
  assert.deepEqual(
    calls.map((c) => c.op),
    ['createProject'],
  )
})
