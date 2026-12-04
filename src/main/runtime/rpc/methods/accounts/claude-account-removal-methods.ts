import { randomUUID } from 'node:crypto'
import {
  RemoveAccountParams,
  RemoveClaudeAccountParams
} from '../../../../../shared/rpc-contract/accounts/accounts-params'
import { defineMethod, defineStreamingMethod } from '../../core'
import { bindStructuredAgentSessionStream } from '../structured-sessions/subscriptions/structured-agent-session-status-stream'

// Hosts that delete a removed account's conversations lack the choice and measure methods, so
// they answer method_not_found instead of deleting what the user chose to keep.
export const CLAUDE_ACCOUNT_REMOVAL_METHODS = [
  defineMethod({
    name: 'accounts.removeClaude',
    permission: 'accounts-admin',
    params: RemoveAccountParams,
    handler: async (params, { runtime }) => runtime.removeClaudeAccount(params.accountId)
  }),
  defineMethod({
    name: 'accounts.removeClaudeWithHistoryChoice',
    permission: 'accounts-admin',
    params: RemoveClaudeAccountParams,
    handler: async (params, { runtime }) =>
      runtime.removeClaudeAccount(params.accountId, {
        deleteRetainedHistory: params.deleteRetainedHistory
      })
  }),
  defineStreamingMethod({
    name: 'accounts.measureClaudeRetainedHistory',
    permission: 'accounts-admin',
    params: RemoveAccountParams,
    handler: async ({ accountId }, ctx, emit) => {
      const controller = new AbortController()
      const stream = bindStructuredAgentSessionStream(
        ctx,
        `claude-retained-history:${ctx.connectionId ?? 'local'}:${ctx.requestId ?? randomUUID()}`,
        () => controller.abort()
      )
      if (stream.isClosed()) {
        return
      }
      try {
        const size = await ctx.runtime.measureClaudeAccountRetainedHistory(
          accountId,
          controller.signal
        )
        if (!stream.isClosed()) {
          emit(size)
        }
      } catch (error) {
        if (!stream.isClosed()) {
          throw error
        }
      } finally {
        stream.close()
      }
    }
  })
]
