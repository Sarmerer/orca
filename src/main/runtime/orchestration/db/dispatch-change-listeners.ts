// Per-dispatch in-memory change listeners, fired on a microtask after SQLite writes or immediately on close.

export class DispatchChangeListeners {
  private readonly byDispatch = new Map<string, Set<() => void>>()
  private readonly scheduled = new Set<string>()

  subscribe(dispatchId: string, listener: () => void): () => void {
    let set = this.byDispatch.get(dispatchId)
    if (!set) {
      set = new Set()
      this.byDispatch.set(dispatchId, set)
    }
    set.add(listener)
    return () => {
      const current = this.byDispatch.get(dispatchId)
      if (current) {
        current.delete(listener)
        if (current.size === 0) {
          this.byDispatch.delete(dispatchId)
        }
      }
    }
  }

  /** Coalesced per dispatch within a microtask so write bursts trigger one post-commit check. */
  notify(dispatchId: string): void {
    if (!this.byDispatch.has(dispatchId) || this.scheduled.has(dispatchId)) {
      return
    }
    this.scheduled.add(dispatchId)
    queueMicrotask(() => {
      this.scheduled.delete(dispatchId)
      const listeners = this.byDispatch.get(dispatchId)
      if (!listeners) {
        return
      }
      for (const listener of Array.from(listeners)) {
        listener()
      }
    })
  }

  close(): void {
    this.byDispatch.clear()
    this.scheduled.clear()
  }
}
