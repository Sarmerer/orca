import { expect, it } from 'vitest'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'
import { removeAgentAccount } from './account-selection'

it('keeps private Claude history when a running older host only offers destructive removal', async () => {
  const privateHistory = new Set(['acct-a'])
  const call = async (method: string) => {
    if (method === 'accounts.list') {
      return { result: { claude: { accounts: [{ id: 'acct-a', email: 'qa@example.test' }] } } }
    }
    if (method === 'accounts.removeClaude') {
      privateHistory.delete('acct-a')
      return { result: { accounts: [] } }
    }
    throw new RuntimeClientError('method_not_found', `Unknown method: ${method}`)
  }
  const flags = new Map([
    ['agent', 'claude'],
    ['account', 'acct-a']
  ])
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the removal command only uses the client's call method.
  const client = { call } as HandlerContext['client']

  const removal = removeAgentAccount({ client, flags, cwd: '/', json: true })
  await expect(removal).rejects.toMatchObject({ code: 'incompatible_runtime' })
  expect(privateHistory.has('acct-a')).toBe(true)
})
