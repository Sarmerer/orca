import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createWslProcessGroupTermination } from './wsl-process-group-termination'

it.skipIf(process.platform !== 'linux')(
  'requires a guest group and supports setsid without --wait',
  () => {
    const bin = mkdtempSync(join(tmpdir(), 'wsl-guest-group-'))
    try {
      const termination = createWslProcessGroupTermination('fixture', { required: true })
      const args = termination.wrapGuestArgs(['/bin/sh', '-c', 'read -r line; printf "%s" "$line"'])
      const missing = spawnSync('/bin/sh', args.slice(1), {
        input: 'fixture input\n',
        encoding: 'utf8',
        env: { PATH: bin }
      })
      expect(missing.status).toBe(1)
      expect(missing.stdout).toBe('')

      writeFileSync(
        join(bin, 'setsid'),
        '#!/bin/sh\n[ "$1" != --wait ] || exit 1\nexec /usr/bin/setsid "$@"\n',
        { mode: 0o700 }
      )
      const busybox = spawnSync('/bin/sh', args.slice(1), {
        input: 'fixture input\n',
        encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin` }
      })
      expect(busybox.status).toBe(0)
      expect(busybox.stdout).toBe('fixture input')
      expect(busybox.stderr).toMatch(/__ORCA_WSL_PROCESS_GROUP_.+__=\d+/)
      expect(termination.stripControlOutput(busybox.stderr)).toBe('')
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  }
)
