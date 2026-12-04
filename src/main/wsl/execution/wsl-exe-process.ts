import { runProcess } from '@orca/process-host'
import type { ProcessResult, ProcessSpec } from '@orca/process-host/process-spec'
import { windowsSystem32Binary } from '@orca/process-host/windows-system-binary'
import { resolveWslExecutablePathAsync } from './wsl-executable-path'
import {
  resolveWslInteropSpawnCwd,
  resolveWslInteropSpawnCwdAsync
} from './wsl-interop-spawn-directory'

export const WSL_PROBE_TIMEOUT_MS = 5000

export async function runWslExe(
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs = WSL_PROBE_TIMEOUT_MS
): Promise<string> {
  return wslExeStdout(await runWslExeProcess(args, timeoutMs, env))
}

export async function runWslExeProcess(
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<ProcessResult> {
  const [program, cwd] = await Promise.all([
    resolveWslExecutablePathAsync(),
    resolveWslInteropSpawnCwdAsync()
  ])
  return runProcess({
    ...wslExeProcessOptions(args, timeoutMs, env),
    program,
    cwd
  })
}

export function wslExeProcessSpec(
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): ProcessSpec {
  return { ...wslExeProcessOptions(args, timeoutMs, env), cwd: resolveWslInteropSpawnCwd() }
}

function wslExeProcessOptions(
  args: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): ProcessSpec {
  // The callers supply a stable cwd so a deleted worktree cannot look like a missing executable.
  return {
    program: windowsSystem32Binary('wsl.exe'),
    args,
    env,
    timeoutMs
  }
}

export function wslExeFailure(result: ProcessResult): string | null {
  if (result.code === 0) {
    return null
  }
  return result.timedOut
    ? 'wsl.exe timed out'
    : `wsl.exe exited with ${result.code ?? result.signal}`
}

export function wslExeStdout(result: ProcessResult): string {
  const failure = wslExeFailure(result)
  if (failure) {
    throw new Error(failure)
  }
  return result.stdout
}
