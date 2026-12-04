import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createSharedCancellableReader } from '../../../shared/concurrency/shared-cancellable-reader'
import {
  GUEST_MEASURE_HISTORY_SCRIPT,
  measureRetainedClaudeHistory
} from './claude-profile-retained-history'

const observation = vi.hoisted(() => ({ stat: (_path: string) => {} }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>()
  return {
    ...fs,
    lstat: (...args: Parameters<typeof fs.lstat>) => {
      observation.stat(String(args[0]))
      return fs.lstat(...args)
    }
  }
})

const roots: string[] = []
afterEach(() => {
  observation.stat = () => {}
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'claude-history-perf-'))
  roots.push(root)
  const folder = join(root, 'account')
  const home = join(folder, 'home')
  mkdirSync(home, { recursive: true })
  return { root, folder, home }
}

it.each([100, 1000])('stops filesystem work at the last consumer (%i files)', async (size) => {
  const { root, folder, home } = fixture()
  const todos = join(home, 'todos')
  mkdirSync(todos)
  for (let index = 0; index < size; index += 1) {
    writeFileSync(join(todos, `file-${index}`), 'x')
  }
  const reader = createSharedCancellableReader<number>(0)
  const read = (signal: AbortSignal) => measureRetainedClaudeHistory(folder, root, signal)
  let visits = 0
  observation.stat = (path) => {
    if (path.startsWith(join(todos, 'file-'))) {
      visits += 1
      if (visits === 1) {
        reader.release('first')
      }
    }
  }
  const first = reader.read(read, 'first')
  const other = reader.read(read, 'other')
  await expect(other).resolves.toBe(size)
  await expect(first).resolves.toBe(size)
  expect(visits).toBe(size)

  visits = 0
  await expect(reader.read(read, 'first')).rejects.toMatchObject({ name: 'AbortError' })
  expect(visits).toBeGreaterThan(0)
  expect(visits).toBeLessThanOrEqual(16)

  observation.stat = () => {}
  await expect(reader.read(read, 'reopened')).resolves.toBe(size)
})

it.skipIf(process.platform !== 'linux').each([10, 100])(
  'measures %i WSL entries in one find process',
  (size) => {
    const { root, folder, home } = fixture()
    const count = join(root, 'find-count')
    for (let index = 0; index < size; index += 1) {
      writeFileSync(join(home, `history.jsonl.orca-profile-merge-${index}`), 'x')
    }
    const script = [
      'export FIND_COUNT=$2',
      'find() { printf "." >> "$FIND_COUNT"; command find "$@"; }',
      'export -f find',
      GUEST_MEASURE_HISTORY_SCRIPT
    ].join('\n')
    const result = spawnSync('bash', ['-c', script, 'bash', folder, count], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(String(size))
    expect(readFileSync(count, 'utf8')).toBe('.')
  }
)
