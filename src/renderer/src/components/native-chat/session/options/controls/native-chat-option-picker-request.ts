import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** One opening of the picker, asked for by a slash command. */
export type NativeChatOptionPickerRequest = {
  id: string
  /** Drops the request once the picker has seen it, whether or not it could open. */
  consume: () => void
}

/**
 * The option a slash command asked for, focused in place of the search by that opening only. A
 * request opens the picker; a close drops it so a later open from the pill doesn't take focus.
 */
export function useOptionPickerRequest(
  request: NativeChatOptionPickerRequest | null,
  /** False: the request is seen and dropped without opening. */
  canOpen: boolean,
  modelId: string,
  open: boolean,
  setOpen: (open: boolean) => void
): [string | null, (id: string | null) => void] {
  const [seenRequest, setSeenRequest] = useState<NativeChatOptionPickerRequest | null>(null)
  const [requestedOptionId, setRequestedOptionId] = useState<string | null>(null)
  if (request !== seenRequest) {
    setSeenRequest(request)
    if (request && canOpen) {
      setOpen(true)
      setRequestedOptionId(request.id === modelId ? null : request.id)
    }
  }
  if (!open && requestedOptionId) {
    setRequestedOptionId(null)
  }
  return [requestedOptionId, setRequestedOptionId]
}

/** The requested option's control to focus: its checked choice, else its first enabled button. */
export function requestedOptionControl(root: ParentNode, optionId: string): HTMLElement | null {
  const row = root.querySelector(`[data-option-id="${CSS.escape(optionId)}"]`)
  return (
    row?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ??
    row?.querySelector<HTMLElement>('button:not(:disabled)') ??
    null
  )
}

/**
 * Focuses a requested option once its control renders; until then the search holds focus. The
 * request stays until the control appears (a picked model's levels arrive after it), the user
 * moves focus elsewhere, or the picker closes.
 */
export function useRequestedOptionFocus(
  body: RefObject<HTMLElement | null>,
  ready: boolean,
  optionId: string | null | undefined,
  onFocused: (() => void) | undefined
): void {
  const searchFocused = useRef(false)
  useLayoutEffect(() => {
    const root = body.current
    if (!ready || !optionId || !root) {
      return
    }
    const search = root.querySelector<HTMLElement>('[cmdk-input]')
    if (searchFocused.current && isUserFocusElsewhere(root, search)) {
      // The user moved on (rail, a row); a control rendering later doesn't pull focus back.
      onFocused?.()
      return
    }
    const control = requestedOptionControl(root, optionId)
    if (control) {
      control.focus({ preventScroll: true })
      onFocused?.()
    } else if (!searchFocused.current) {
      searchFocused.current = true
      search?.focus({ preventScroll: true })
    }
  })
}

/** Focus on another control in the picker: the user's own move, not a focus that never landed. */
function isUserFocusElsewhere(root: HTMLElement, search: HTMLElement | null): boolean {
  const active = root.ownerDocument.activeElement
  return active !== null && active !== search && root.contains(active)
}
