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
  /** Set when the request no longer applies (another agent's pane is shown): it is dropped. */
  onDropped: (() => void) | undefined,
  onFocused: (() => void) | undefined
): void {
  const searchFocused = useRef(false)
  useLayoutEffect(() => {
    const root = body.current
    if (onDropped) {
      onDropped()
      return
    }
    if (!ready || !optionId || !root) {
      return
    }
    const search = root.querySelector<HTMLElement>('[cmdk-input]')
    if (searchFocused.current && isUserFocusElsewhere(root)) {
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

/**
 * Focus on another control in the picker: the user's own move. A search input isn't one (a pane
 * focuses its own as it mounts), nor is a focus that never landed in the picker.
 */
function isUserFocusElsewhere(root: HTMLElement): boolean {
  const active = root.ownerDocument.activeElement
  return active !== null && root.contains(active) && !active.matches('[cmdk-input]')
}

/**
 * Where the picker's focus lands as it opens: a requested option, else the switcher's search. The
 * switcher focuses a requested option itself once its controls render (maybe already).
 */
export function focusOptionPickerOnOpen(
  event: Event,
  switcher: boolean,
  requestedOptionId: string | null,
  clearRequest: () => void
): void {
  const content = event.currentTarget
  if (!(content instanceof HTMLElement)) {
    clearRequest()
    return
  }
  if (switcher && (requestedOptionId || content.contains(content.ownerDocument.activeElement))) {
    event.preventDefault()
    return
  }
  clearRequest()
  const control = requestedOptionId ? requestedOptionControl(content, requestedOptionId) : null
  const target = control ?? (switcher ? content.querySelector<HTMLElement>('[cmdk-input]') : null)
  if (target) {
    event.preventDefault()
    target.focus(control ? undefined : { preventScroll: true })
  }
}

/**
 * The switcher's part of a requested option: focused once it renders while the live chat's pane
 * shows, dropped when another agent's pane shows. Returns whether the pane's search may autofocus.
 */
export function useSwitcherOptionFocus(
  body: RefObject<HTMLElement | null>,
  ready: boolean,
  optionId: string | null | undefined,
  showingLive: boolean,
  onFocused: (() => void) | undefined
): boolean {
  // Why kept: the request clears once focused, and a search mounting after must not take focus back.
  const [requestedAtOpen] = useState(Boolean(optionId))
  useRequestedOptionFocus(
    body,
    ready,
    showingLive ? optionId : null,
    optionId && !showingLive ? onFocused : undefined,
    onFocused
  )
  return !requestedAtOpen
}
