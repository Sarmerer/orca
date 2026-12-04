// Tracks per-turn assistant reply line and Markdown code-fence state across ACP chunks so a
// warning quoted mid-line or inside a fenced block is never misread as a standalone provider notice.

import { BoundedMap } from '../../../shared/collections/bounded-map'
import type { AcpDialectNotification } from '../acp-dialects/acp-dialect'
import type { SessionUpdate } from '../generated/acp-protocol.generated'

type CodeFence = { char: '`' | '~'; length: number }
type LinePhase = 'indent' | 'fence' | 'opener-info' | 'closer-trail' | 'text'

type ReplyStreamState = {
  atLineStart: boolean
  pendingCr: boolean
  openFence: CodeFence | null
  phase: LinePhase
  fenceChar: '`' | '~' | null
  fenceLen: number
  openerInvalidBacktick: boolean
}

function createState(): ReplyStreamState {
  return {
    atLineStart: true,
    pendingCr: false,
    openFence: null,
    phase: 'indent',
    fenceChar: null,
    fenceLen: 0,
    openerInvalidBacktick: false
  }
}

function resetLine(state: ReplyStreamState): void {
  state.atLineStart = true
  state.phase = 'indent'
  state.fenceChar = null
  state.fenceLen = 0
  state.openerInvalidBacktick = false
}

function lineOpensFence(state: ReplyStreamState): CodeFence | null {
  if (
    state.openFence === null &&
    (state.phase === 'fence' || state.phase === 'opener-info') &&
    state.fenceChar !== null &&
    state.fenceLen >= 3 &&
    !state.openerInvalidBacktick
  ) {
    return { char: state.fenceChar, length: state.fenceLen }
  }
  return null
}

function lineClosesFence(state: ReplyStreamState): boolean {
  return (
    state.openFence !== null &&
    (state.phase === 'fence' || state.phase === 'closer-trail') &&
    state.fenceChar === state.openFence.char &&
    state.fenceLen >= state.openFence.length
  )
}

function finishLine(state: ReplyStreamState): void {
  if (state.openFence === null) {
    const opened = lineOpensFence(state)
    if (opened) {
      state.openFence = opened
    }
  } else if (lineClosesFence(state)) {
    state.openFence = null
  }
  resetLine(state)
}

function stepChar(state: ReplyStreamState, ch: string): void {
  state.atLineStart = false
  if (state.phase === 'indent') {
    if (ch === ' ' || ch === '\t') {
      return
    }
    if ((ch === '`' || ch === '~') && (state.openFence === null || ch === state.openFence.char)) {
      state.phase = 'fence'
      state.fenceChar = ch
      state.fenceLen = 1
    } else {
      state.phase = 'text'
    }
    return
  }
  if (state.phase === 'fence') {
    if (ch === state.fenceChar) {
      state.fenceLen += 1
      return
    }
    if (state.openFence === null) {
      state.phase = state.fenceLen >= 3 ? 'opener-info' : 'text'
      return
    }
    state.phase =
      state.fenceLen >= state.openFence.length && (ch === ' ' || ch === '\t')
        ? 'closer-trail'
        : 'text'
    return
  }
  if (state.phase === 'opener-info') {
    if (state.fenceChar === '`' && ch === '`') {
      state.openerInvalidBacktick = true
    }
    return
  }
  if (state.phase === 'closer-trail' && ch !== ' ' && ch !== '\t') {
    state.phase = 'text'
  }
}

function streamKey(turn: string, messageId?: string): string {
  return messageId !== undefined ? `${turn}\0${messageId}` : turn
}

export class AcpReplyStreamContext {
  private readonly turns = new BoundedMap<string, ReplyStreamState>({ maxEntries: 128 })

  constructor(private readonly enabled: boolean) {}

  /** True when the chunk continues an assistant line or sits inside an unclosed fenced code block. */
  blocksReplyNotice(turn: string, text: string, messageId?: string): boolean {
    if (!this.enabled) {
      return false
    }
    const state = this.turns.get(streamKey(turn, messageId))
    if (!state) {
      return false
    }
    const startsWithNewline = text.startsWith('\n') || text.startsWith('\r')
    if (state.openFence !== null) {
      return state.pendingCr || !(startsWithNewline && lineClosesFence(state))
    }
    if (state.atLineStart) {
      return false
    }
    return !startsWithNewline || lineOpensFence(state) !== null
  }

  /** True when a text chunk sits mid-line or inside an unclosed fenced code block and cannot be a standalone notice. */
  blocksNotification(
    turn: string | undefined,
    update: SessionUpdate | undefined,
    extension: AcpDialectNotification | undefined
  ): boolean {
    if (!this.enabled) {
      return false
    }
    if (turn !== undefined && extension?.disposition === 'map' && extension.usage) {
      this.breakMessage(turn)
    }
    if (
      turn === undefined ||
      extension?.disposition !== 'map' ||
      extension.failure === undefined ||
      update?.sessionUpdate !== 'agent_message_chunk' ||
      update.content.type !== 'text'
    ) {
      return false
    }
    return this.blocksReplyNotice(turn, update.content.text, update.messageId ?? undefined)
  }

  observeUpdate(turn: string | undefined, update: SessionUpdate | undefined): void {
    if (!this.enabled || turn === undefined || !update) {
      return
    }
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      this.observeText(turn, update.content.text, update.messageId ?? undefined)
    } else if (
      update.sessionUpdate === 'agent_thought_chunk' ||
      update.sessionUpdate === 'tool_call' ||
      update.sessionUpdate === 'tool_call_update' ||
      update.sessionUpdate === 'plan'
    ) {
      this.breakMessage(turn)
    }
  }

  observeText(turn: string, text: string, messageId?: string): void {
    if (!this.enabled || text.length === 0) {
      return
    }
    const key = streamKey(turn, messageId)
    let state = this.turns.get(key)
    if (!state) {
      state = createState()
      this.turns.set(key, state)
    }
    // Track next LF and CR positions lazily so LF-only or CR-only chunks never rescan the remaining suffix.
    let nextLf = -2
    let nextCr = -2
    for (let i = 0; i < text.length;) {
      if (state.pendingCr) {
        state.pendingCr = false
        if (text[i] === '\n') {
          i += 1
          continue
        }
      }
      if (state.phase === 'text') {
        if (nextLf === -2 || (nextLf !== -1 && nextLf < i)) {
          nextLf = text.indexOf('\n', i)
        }
        if (nextCr === -2 || (nextCr !== -1 && nextCr < i)) {
          nextCr = text.indexOf('\r', i)
        }
        const nl = nextLf === -1 ? nextCr : nextCr === -1 || nextLf < nextCr ? nextLf : nextCr
        if (nl === -1) {
          return
        }
        finishLine(state)
        if (text[nl] === '\r') {
          state.pendingCr = true
        }
        i = nl + 1
        continue
      }
      const ch = text[i]!
      if (ch === '\r') {
        finishLine(state)
        state.pendingCr = true
      } else if (ch === '\n') {
        finishLine(state)
      } else {
        stepChar(state, ch)
      }
      i += 1
    }
  }

  /** Reset message-level state on step/tool boundaries so a later step's real notice still fails the turn. */
  breakMessage(turn: string): void {
    this.turns.delete(turn)
    const prefix = `${turn}\0`
    for (const key of this.turns.keys()) {
      if (key.startsWith(prefix)) {
        this.turns.delete(key)
      }
    }
  }

  end(turn: string): void {
    this.breakMessage(turn)
  }

  dispose(): void {
    this.turns.clear()
  }
}
