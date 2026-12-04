// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ClaudeAccountRemovalDialog } from './claude-account-removal-dialog'

vi.mock('@/runtime/provider-accounts/observations/claude-account-removal-client', () => ({
  measureClaudeRetainedHistory: () => new Promise(() => {}),
  removeClaudeProviderAccount: () => Promise.resolve({ accounts: [] })
}))

afterEach(cleanup)

it.each([100, 1000])('does not scan a roster of %i accounts while closed', (size) => {
  let visits = 0
  const accounts = Array.from({ length: size }, (_, index) => ({
    get id() {
      visits += 1
      return String(index)
    },
    email: `qa-${index}@example.test`
  }))
  const model: ComponentProps<typeof ClaudeAccountRemovalDialog>['model'] = {
    accountOwner: { kind: 'local' },
    accountRuntimeSentenceLabel: 'this computer',
    claudeAccounts: { accounts },
    setRemoveClaudeTarget: () => {},
    runClaudeAccountAction: async () => {}
  }
  const view = render(<ClaudeAccountRemovalDialog model={model} target={null} />)
  expect(visits).toBe(0)

  view.rerender(
    <ClaudeAccountRemovalDialog
      model={model}
      target={{ id: String(size - 1), runtime: { runtime: 'host' } }}
    />
  )
  expect(visits).toBeGreaterThanOrEqual(size)

  visits = 0
  view.rerender(<ClaudeAccountRemovalDialog model={model} target={null} />)
  expect(visits).toBe(0)
})
