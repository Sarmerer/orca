import type { HandlerContext } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import type { ClaudeRateLimitAccountsState } from '../../shared/agent-accounts/managed-account-types'
import { getManagedAccountLookupNames } from '../../shared/agent-accounts/managed-account-display-names'
import { formatAccountsBlock } from './account-list-format'

export function claudeAccounts({ client, json }: HandlerContext) {
  const read = () =>
    client.call<{ claude: ClaudeRateLimitAccountsState }>('accounts.list', { refreshUsage: false })
  const format = (state: ClaudeRateLimitAccountsState) => formatAccountsBlock('Claude', state)
  return {
    label: 'Claude',
    hasSystemDefault: true,
    choices: async () => getManagedAccountLookupNames((await read()).result.claude.accounts),
    list: async () => {
      const response = await read()
      printResult({ ...response, result: response.result.claude }, json, format)
    },
    select: async (accountId: string | null) =>
      printResult(
        await client.call<ClaudeRateLimitAccountsState>('accounts.selectClaude', { accountId }),
        json,
        format
      ),
    remove: async (accountId: string) => {
      const response = await client
        .call<ClaudeRateLimitAccountsState>('accounts.removeClaudeWithHistoryChoice', {
          accountId,
          deleteRetainedHistory: false
        })
        .catch((error: unknown) => {
          if (error instanceof RuntimeClientError && error.code === 'method_not_found') {
            throw new RuntimeClientError(
              'incompatible_runtime',
              'Update or restart this Orca host to remove the Claude account and keep its conversations.'
            )
          }
          throw error
        })
      printResult(response, json, format)
    }
  }
}
