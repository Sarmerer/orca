import { lstatSync, readdirSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { CLAUDE_PROFILE_MARKER_FILE as PROFILE_MARKER } from '../../../shared/agent-accounts/claude/claude-profile-routing'

/** Exclude linked history directories to avoid reading them twice. */
export function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Every folder holding account history, including what removed accounts kept. */
export function listClaudeProfileHistoryHomes(dataRoot: string): string[] {
  const root = join(dataRoot, 'claude-profiles')
  let ids: string[]
  try {
    ids = readdirSync(root)
  } catch {
    return []
  }
  return ids.map((id) => join(root, id, 'home')).filter(isDirectory)
}

/** List configured homes unless the caller also reads retained history. */
export async function listClaudeProfileHomesAsync(
  dataRoot: string,
  { includeRetainedHistory = false } = {}
): Promise<string[]> {
  const root = join(dataRoot, 'claude-profiles')
  const ids = await readdir(root).catch(() => [])
  const homes = await Promise.all(
    ids.map(async (id) => {
      const home = join(root, id, 'home')
      const [info, marker] = await Promise.all([
        lstat(home).catch(() => null),
        includeRetainedHistory ? true : lstat(join(root, id, PROFILE_MARKER)).catch(() => null)
      ])
      return info?.isDirectory() && marker ? home : null
    })
  )
  return homes.filter((home) => home !== null)
}

/** False for a removed account's kept folder, which Orca no longer configures. */
export async function isConfigurableClaudeHome(dataRoot: string, dir: string): Promise<boolean> {
  const root = join(dataRoot, 'claude-profiles')
  const path = relative(root, resolve(dir))
  const [id, leaf, ...rest] = path.split(sep)
  if (!path || path.startsWith('..') || isAbsolute(path) || leaf !== 'home' || rest.length > 0) {
    return true
  }
  return (await lstat(join(root, id, PROFILE_MARKER)).catch(() => null)) !== null
}
