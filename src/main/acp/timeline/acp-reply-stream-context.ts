// Tracks per-turn assistant reply line and Markdown code-fence state across ACP chunks so a
// warning quoted mid-line or inside a fenced block is never misread as a standalone provider notice.

import { BoundedMap } from '../../../shared/collections/bounded-map'
import type { AcpDialectNotification } from '../acp-dialects/acp-dialect'
import type { SessionUpdate } from '../generated/acp-protocol.generated'

type CodeFence = { char: '`' | '~'; length: number }

type ReplyStreamState = {
  atLineStart: boolean
  openFence: CodeFence | null
  linePrefix: string
  linePrefixCapped: boolean
  lineHasLaterBacktick: boolean
}

const MAX_LINE_PREFIX = 32

function createState(): ReplyStreamState {
  return {
    atLineStart: true,
    openFence: null,
    linePrefix: '',
    linePrefixCapped: false,
    lineHasLaterBacktick: false
  }
}

function parseFenceOpener(line: string, hasLaterBacktick: boolean): CodeFence | null {
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') {
    i += 1
  }
  const ch = line[i]
  if (ch !== '`' && ch !== '~') {
    return null
  }
  let length = 0
  while (i < line.length && line[i] === ch) {
    length += 1
    i += 1
  }
  if (length < 3) {
    return null
  }
  if (ch === '`' && (hasLaterBacktick || line.includes('`', i))) {
    return null
  }
  return { char: ch, length }
}

function closesFence(line: string, prefixCapped: boolean, fence: CodeFence): boolean {
  if (prefixCapped) {
    return false
  }
  let i = 0
  while (i < line.length && i < 3 && line[i] === ' ') {
    i += 1
  }
  let length = 0
  while (i < line.length && line[i] === fence.char) {
    length += 1
    i += 1
  }
  if (length < fence.length) {
    return false
  }
  while (i < line.length) {
    const ch = line[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      return false
    }
    i += 1
  }
  return true
}

function finishLine(state: ReplyStreamState): void {
  if (state.openFence === null) {
    const opened = parseFenceOpener(state.linePrefix, state.lineHasLaterBacktick)
    if (opened) {
      state.openFence = opened
    }
  } else if (closesFence(state.linePrefix, state.linePrefixCapped, state.openFence)) {
    state.openFence = null
  }
  state.atLineStart = true
  state.linePrefix = ''
  state.linePrefixCapped = false
  state.lineHasLaterBacktick = false
}

export class AcpReplyStreamContext {
  private readonly turns = new BoundedMap<string, ReplyStreamState>({ maxEntries: 128 })

  /** True when the chunk continues an assistant line or sits inside an unclosed fenced code block. */
  blocksReplyNotice(turn: string, text: string): boolean {
    const state = this.turns.get(turn)
    if (!state) {
      return false
    }
    const startsWithNewline = text.startsWith('\n') || text.startsWith('\r')
    if (state.openFence !== null) {
      if (
        startsWithNewline &&
        closesFence(state.linePrefix, state.linePrefixCapped, state.openFence)
      ) {
        return false
      }
      return true
    }
    if (state.atLineStart) {
      return false
    }
    if (!startsWithNewline) {
      return true
    }
    return parseFenceOpener(state.linePrefix, state.lineHasLaterBacktick) !== null
  }

  observeText(turn: string, text: string): void {
    if (text.length === 0) {
      return
    }
    let state = this.turns.get(turn)
    if (!state) {
      state = createState()
      this.turns.set(turn, state)
    }
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!
      if (ch === '\n') {
        finishLine(state)
        continue
      }
      state.atLineStart = false
      if (!state.linePrefixCapped) {
        if (state.linePrefix.length < MAX_LINE_PREFIX) {
          state.linePrefix += ch
        } else {
          state.linePrefixCapped = true
          if (ch === '`') {
            state.lineHasLaterBacktick = true
          }
        }
      } else if (ch === '`') {
        state.lineHasLaterBacktick = true
      }
    }
  }

  /** True when a text chunk sits mid-line or inside an unclosed fenced code block and cannot be a standalone notice. */
  blocksNotification(
    turn: string | undefined,
    update: SessionUpdate | undefined,
    extension: AcpDialectNotification | undefined
  ): boolean {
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
    return this.blocksReplyNotice(turn, update.content.text)
  }

  observeUpdate(turn: string | undefined, update: SessionUpdate | undefined): void {
    if (turn === undefined || !update) {
      return
    }
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      this.observeText(turn, update.content.text)
    } else if (
      update.sessionUpdate === 'agent_thought_chunk' ||
      update.sessionUpdate === 'tool_call' ||
      update.sessionUpdate === 'tool_call_update' ||
      update.sessionUpdate === 'plan'
    ) {
      this.breakMessage(turn)
    }
  }

  /** Reset message-level state on step/tool boundaries so a later step's real notice still fails the turn. */
  breakMessage(turn: string): void {
    this.turns.delete(turn)
  }

  end(turn: string): void {
    this.turns.delete(turn)
  }

  dispose(): void {
    this.turns.clear()
  }
}
