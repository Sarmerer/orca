// Per-dispatch in-memory change listeners, fired on a microtask after SQLite writes or immediately on close.

export class DispatchChangeListeners {
  private readonly byDispatch = new Map<string, Set<() => void>>()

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

  /** Deferred to a microtask so callers triggered from SQLite write hooks read committed rows. */
  notify(dispatchId: string): void {
    if (!this.byDispatch.has(dispatchId)) {
      return
    }
    queueMicrotask(() => {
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
    const pending: (() => void)[] = []
    for (const listeners of this.byDispatch.values()) {
      for (const listener of listeners) {
        pending.push(listener)
      }
    }
    this.byDispatch.clear()
    for (const listener of pending) {
      listener()
    }
  }
}
