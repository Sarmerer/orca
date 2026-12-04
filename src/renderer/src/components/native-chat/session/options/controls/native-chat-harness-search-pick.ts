import type { AgentPickerModel } from '../../../../../../../shared/agent-launch/picker/agent-launch-picker'
import type {
  SessionOptionDescriptor,
  SessionOptionValue
} from '../../../../../../../shared/native-chat/input/native-chat-session-options'

/**
 * A search result applied over a staged pick: the result's model and level win, and a staged
 * level the result's model doesn't offer is dropped rather than carried to it.
 */
export function mergeStagedSearchPick(
  staged: Readonly<Record<string, string>> | undefined,
  picked: Readonly<Record<string, string>>,
  model: Pick<AgentPickerModel, 'efforts' | 'chatEfforts'>
): Record<string, string> {
  const merged = { ...staged, ...picked }
  // Chat-only levels (Claude's Ultracode) count: the switch lands in a chat.
  const offered = [...model.efforts, ...(model.chatEfforts ?? [])]
  if (
    !picked.effort &&
    merged.effort &&
    !offered.some((effort) => effort.value === merged.effort)
  ) {
    delete merged.effort
  }
  return merged
}

/** A live agent's search result, written in place: its model now, its level once that model offers it. */
export function applyLiveSearchPick(
  picked: Readonly<Record<string, string>>,
  model: SessionOptionDescriptor,
  options: readonly SessionOptionDescriptor[],
  setLiveOption: (descriptor: SessionOptionDescriptor, value: SessionOptionValue) => void,
  deferEffort?: (model: string, effort: string) => void
): void {
  const effort = options.find((option) => option.id === 'effort')
  const offered =
    effort?.kind.type === 'select' &&
    effort.kind.choices.some((choice) => choice.value === picked.effort)
  const switchesModel =
    picked.model && picked.model !== (model.fallbackModel ?? model.kind.currentValue)
  if (picked.model) {
    setLiveOption(model, picked.model)
  }
  if (picked.effort && effort && offered && !switchesModel) {
    setLiveOption(effort, picked.effort)
  } else if (picked.effort && picked.model) {
    // The picked model's levels arrive with it; the level waits for them.
    deferEffort?.(picked.model, picked.effort)
  }
}
