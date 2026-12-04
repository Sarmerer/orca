import { useLayoutEffect, useRef, type RefObject } from 'react'

/** One opening of the picker, asked for by a slash command. */
export type NativeChatOptionPickerRequest = {
  id: string
  /** Drops the request once the picker has seen it, whether or not it could open. */
  consume: () => void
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
 * request stays until the control appears (a picked model's levels arrive after it) or the picker closes.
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
    const control = requestedOptionControl(root, optionId)
    if (control) {
      control.focus({ preventScroll: true })
      onFocused?.()
    } else if (!searchFocused.current) {
      searchFocused.current = true
      root.querySelector<HTMLElement>('[cmdk-input]')?.focus({ preventScroll: true })
    }
  })
}
