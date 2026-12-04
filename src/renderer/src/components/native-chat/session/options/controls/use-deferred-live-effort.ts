import { useCallback, useEffect, useRef } from 'react'
import type {
  SessionOptionDescriptor,
  SessionOptionValue
} from '../../../../../../../shared/native-chat/input/native-chat-session-options'

type DeferredLiveEffort = { model: string; effort: string; written: boolean }

/**
 * A level picked together with a model the live session hasn't switched to yet. The session
 * publishes that model's levels with it, so the level is set once they offer it.
 */
export function useDeferredLiveEffort(
  model: SessionOptionDescriptor,
  options: readonly SessionOptionDescriptor[],
  pendingIds: ReadonlySet<string>,
  set: (descriptor: SessionOptionDescriptor, value: SessionOptionValue) => void
): (model: string, effort: string) => void {
  // A ref, not state: nothing renders from it, and it settles only as the session reports back.
  const deferred = useRef<DeferredLiveEffort | null>(null)
  useEffect(() => {
    const waiting = deferred.current
    if (!waiting) {
      return
    }
    if ((model.fallbackModel ?? model.kind.currentValue) !== waiting.model) {
      // Still on its way; once a write settles on another model (refused or replaced), the level goes.
      if (pendingIds.has(model.id)) {
        waiting.written = true
      } else if (waiting.written) {
        deferred.current = null
      }
      return
    }
    deferred.current = null
    const effort = options.find((option) => option.id === 'effort')
    if (
      effort?.settable &&
      effort.kind.type === 'select' &&
      effort.kind.currentValue !== waiting.effort &&
      effort.kind.choices.some((choice) => choice.value === waiting.effort)
    ) {
      set(effort, waiting.effort)
    }
  }, [model, options, pendingIds, set])
  return useCallback((nextModel: string, effort: string) => {
    deferred.current = { model: nextModel, effort, written: false }
  }, [])
}
