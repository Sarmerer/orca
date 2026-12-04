import { useLayoutEffect, type RefObject } from 'react'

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

/** Focuses a requested option once the picker's controls render; the search when it has none. */
export function useRequestedOptionFocus(
  body: RefObject<HTMLElement | null>,
  ready: boolean,
  optionId: string | null | undefined,
  onFocused: (() => void) | undefined
): void {
  useLayoutEffect(() => {
    const root = body.current
    if (ready && optionId && root) {
      const control = requestedOptionControl(root, optionId)
      ;(control ?? root.querySelector<HTMLElement>('[cmdk-input]'))?.focus({ preventScroll: true })
      onFocused?.()
    }
  }, [body, ready, optionId, onFocused])
}
