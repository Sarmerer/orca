import type { AgentHookEventPayload } from '../../../shared/agent-hook-listener/listener-event'
import type { AgentHookSource } from '../../../shared/agent-hook-listener/transport/agent-hook-relay'
import { CLAUDE_LATE_PROMPT_SUBMIT_EVENT } from '../../../shared/agent-hook-listener/providers/claude/lifecycle/claude-prompt-turn-order'
import { PaneTimers } from './program-status/pane-timers'
import { AgentHookServerIngestNormalization } from './server-ingest-normalization'
import type {
  EnrichedAgentHookEventPayload,
  IncomingAgentHookEvent,
  NormalizedLocalHook
} from './server-types'
import { isValidPaneKey, paneCacheKeyMatchesTab } from './server-status-identity'

type ModelWaitHookEvent = Pick<
  AgentHookEventPayload | IncomingAgentHookEvent,
  | 'paneKey'
  | 'toolAgentId'
  | 'toolUseId'
  | 'providerSession'
  | 'providerPromptId'
  | 'hostTurnRevision'
  | 'opensTurn'
  | 'connectionId'
  | 'payload'
  | 'providerSessionOnly'
>

/** Model time, the stopwatch Claude's hooks can keep: a turn is open, no lead tool runs, no one is asked. */
export type TerminalModelWait = {
  /** The pane's last hook: the stopwatch's start. */
  since: number
  turnKey: string
  /** The screen can confirm a running tool when the hook history is incomplete. */
  toolMaybeOpen: boolean
  /** Recovered tool markers must show live progress before they extend the wait. */
  requireToolProgress?: boolean
  /** False once a hook moved the stopwatch, or the turn ended, after this look began. */
  stillWaiting: () => boolean
  /** The screen shows a tool running: model time can only start after it. */
  toolSeenRunning: (runningTool?: boolean) => void
  /** A live screen has confirmed the end of a replayed turn. */
  endedOnScreen?: () => void
  /** Starts a full quiet window when the tool's return could have been missed. */
  canReportSilence?: () => boolean
  /** The lead Claude's transcript, as its last hook named it. */
  transcriptPath?: string
  /** True once per stretch: a repeat look's notice is already in mail, so it needs no read. */
  firstTranscriptLook: () => boolean
  /** Registers a disposer called when this stretch ends or its pane is torn down. */
  onCleared?: (clear: () => void) => void
}

export const TERMINAL_MODEL_WAIT_MS = 10 * 60_000

type PaneModelWait = {
  paneKey: string
  tools: Set<string>
  since: number
  turnKey: string
  /** The lead's Claude session: a nested `claude -p` in its Bash tool shares the pane key. */
  session?: string
  transcriptPath?: string
  /** The stretch (its `since`) whose transcript was read. */
  transcriptReadSince?: number
  /** Disposer for this pane's recorded model-wait stall entry, if any. */
  clearStall?: () => void
  revision: number
  relay?: {
    connectionId: string
    generation: number
    promptId?: string
    turnRevision?: string
    retiredPrompts: readonly string[]
    // A reconnect's newest cached row is only a partial view of the tools in this turn.
    toolHistoryIncomplete: boolean
    needsQuietScreen: boolean
    pausedOnReplay?: boolean
    replayedRest?: boolean
  }
}

const TURN_ENDS = new Set(['Stop', 'StopFailure', 'SessionEnd'])
const TOOL_ENDS = new Set(['PostToolUse', 'PostToolUseFailure'])
const RETAINED_PROMPTS = 16

/** Terminal Claude's model time, from its own hooks: every hook restarts one pane timer. When it
 *  runs out while the pane's row is working and no lead tool is open, the terminal lifecycle reads
 *  the screen, since Claude fires no hook while a reply streams. */
export abstract class AgentHookServerModelWait extends AgentHookServerIngestNormalization {
  private readonly modelWaits = new Map<string, PaneModelWait>()
  private readonly modelWaitTimers = new PaneTimers()
  /** Panes whose Claude has sent PostToolBatch: an open tool there is tool time, in every turn. */
  private readonly batchingPanes = new Set<string>()

  protected override normalizeLocalHookPayload(
    source: AgentHookSource,
    body: unknown,
    isReplay = false
  ): NormalizedLocalHook {
    const normalized = super.normalizeLocalHookPayload(source, body, isReplay)
    const { event } = normalized
    if (source !== 'claude' || !event?.hookEventName) {
      return normalized
    }
    const name = event.hookEventName
    // Only a hook the pane's status took: a nested CLI's refused Stop must not end the lead's turn.
    // A replay after a restart counts too: a request stalled across it sends no hook of its own.
    return {
      ...normalized,
      onAccepted: () => {
        normalized.onAccepted?.()
        this.observeModelWaitHook(event, name)
      }
    }
  }

  protected observeRemoteModelWaitHook(
    event: ModelWaitHookEvent & {
      source?: AgentHookSource
      hookEventName?: string
      isReplay?: boolean
    },
    previous: EnrichedAgentHookEventPayload | undefined
  ): void {
    if (event.source !== 'claude' || !event.hookEventName) {
      return
    }
    if (event.isReplay !== true || !event.connectionId) {
      this.observeModelWaitHook(event, event.hookEventName)
      return
    }
    const paneKey = this.resolvePaneKeyAlias(event.paneKey)
    const name = event.hookEventName
    const session = event.providerSession?.id
    const wait = this.modelWaits.get(paneKey)
    if (event.toolAgentId !== undefined || !session || event.providerSessionOnly) {
      return
    }
    if (!wait) {
      // The cache may only have the latest tool hook of a turn that started during the outage.
      if (
        event.payload.state === 'working' &&
        event.payload.workingMode !== 'monitoring' &&
        (!previous ||
          (previous.payload.state === 'working' && previous.isReplay !== true) ||
          (previous.payload.state !== 'working' &&
            (previous.providerSession?.id !== session ||
              (event.providerPromptId !== undefined
                ? previous.providerPromptId !== event.providerPromptId ||
                  previous.payload.state === 'waiting'
                : name === 'UserPromptSubmit'))))
      ) {
        const started = this.startModelWait(paneKey, Date.now())
        started.session = session
        started.relay = this.relayTurn(event.connectionId, event)
        started.relay.toolHistoryIncomplete = true
        started.relay.needsQuietScreen = name !== 'UserPromptSubmit'
        started.transcriptPath = event.providerSession?.transcriptPath
      }
      return
    }
    const relay = wait.relay
    if (!relay || !this.replayMatchesWait(wait, event)) {
      return
    }
    if (event.payload.state !== 'working' || event.payload.workingMode === 'monitoring') {
      if (!relay.replayedRest) {
        relay.replayedRest = true
        wait.revision++
      }
      return
    }
    if (relay.pausedOnReplay) {
      relay.pausedOnReplay = false
      relay.needsQuietScreen = true
      this.startModelWait(paneKey, Date.now())
    }
    if (relay.toolHistoryIncomplete) {
      return
    }
    if (
      name !== 'PostToolBatch' &&
      (!event.toolUseId || (name !== 'PreToolUse' && !TOOL_ENDS.has(name)))
    ) {
      return
    }
    relay.toolHistoryIncomplete = true
    relay.needsQuietScreen = true
    wait.revision++
  }

  private replayMatchesWait(wait: PaneModelWait, event: ModelWaitHookEvent): boolean {
    const relay = wait.relay
    if (
      !relay ||
      !wait.session ||
      event.toolAgentId !== undefined ||
      event.providerSession?.id !== wait.session ||
      event.connectionId !== relay.connectionId
    ) {
      return false
    }
    // Claude's prompt ID survives a relay restart. A relay's own revision only matches exactly.
    return relay.promptId !== undefined || event.providerPromptId !== undefined
      ? relay.promptId === event.providerPromptId
      : relay.turnRevision !== undefined && relay.turnRevision === event.hostTurnRevision
  }

  protected observeModelWaitHook(event: ModelWaitHookEvent, name: string): void {
    const paneKey = this.resolvePaneKeyAlias(event.paneKey)
    const lead = event.toolAgentId === undefined
    // A nested Claude run by the lead's open tool is that tool's work, not the lead's turn.
    if (this.fromNestedSession(paneKey, event)) {
      return
    }
    const current = this.modelWaits.get(paneKey)
    const relay = current?.relay
    const session = event.providerSession?.id
    const connection = event.connectionId
    const relayChanged =
      !!relay &&
      !!connection &&
      relay.connectionId === connection &&
      relay.generation !== this.relaySessions.generation(connection)
    const sessionChanged = current?.session && session && current.session !== session
    const opensTurn = name === 'UserPromptSubmit' || event.opensTurn === true || !!sessionChanged
    const differentPrompt =
      relay?.promptId && event.providerPromptId && relay.promptId !== event.providerPromptId
    const previous = this.state.lastStatusByPaneKey.get(paneKey)
    const confirmsReplayedPrompt =
      event.providerPromptId !== undefined &&
      previous?.isReplay === true &&
      previous.connectionId === connection &&
      previous.hookEventName === 'UserPromptSubmit' &&
      previous.providerSession?.id === session &&
      previous.providerPromptId === event.providerPromptId
    if (lead && differentPrompt && event.providerPromptId && !sessionChanged) {
      const late = relay?.retiredPrompts.includes(event.providerPromptId) === true
      // The first event on a replacement link can be a delayed completion from an older turn.
      const freshStart =
        opensTurn ||
        confirmsReplayedPrompt ||
        (relayChanged && (name === 'PreToolUse' || name === CLAUDE_LATE_PROMPT_SUBMIT_EVENT))
      if (late || !freshStart) {
        return
      }
    }
    if (lead && TURN_ENDS.has(name)) {
      this.endModelWait(paneKey)
      if (name === 'SessionEnd') {
        this.batchingPanes.delete(paneKey)
      }
      return
    }
    const now = Date.now()
    // A subagent's or background task's hook after the turn ended opens no model time.
    if (!lead && !this.modelWaits.has(paneKey)) {
      return
    }
    const wait = this.startModelWait(paneKey, now)
    clearWaitStall(wait)
    wait.since = now
    wait.revision++
    if (lead) {
      wait.session = session ?? wait.session
      wait.transcriptPath = event.providerSession?.transcriptPath ?? wait.transcriptPath
    }
    const newTurn = lead && (opensTurn || differentPrompt)
    if (newTurn) {
      wait.tools.clear()
      wait.turnKey = `${paneKey}:${now}`
    }
    if (lead && connection) {
      const nextRelay = this.relayTurn(connection, event)
      if (relay && relay.connectionId === connection && !sessionChanged) {
        nextRelay.retiredPrompts = relay.retiredPrompts
        if (newTurn) {
          if (differentPrompt && relay.promptId) {
            nextRelay.retiredPrompts = [...relay.retiredPrompts, relay.promptId].slice(
              -RETAINED_PROMPTS
            )
          }
        } else {
          nextRelay.promptId ??= relay.promptId
          nextRelay.turnRevision ??= relay.turnRevision
          nextRelay.toolHistoryIncomplete = relay.toolHistoryIncomplete || relayChanged
        }
      } else if (
        !current &&
        previous?.providerSession?.id === session &&
        previous?.providerPromptId &&
        previous.providerPromptId !== nextRelay.promptId
      ) {
        nextRelay.retiredPrompts = [previous.providerPromptId]
      }
      wait.relay = nextRelay
    } else if (lead) {
      wait.relay = undefined
    }
    if (lead && name === 'PreToolUse') {
      wait.tools.add(event.toolUseId ?? '')
    } else if (lead && TOOL_ENDS.has(name)) {
      if (event.toolUseId === undefined) {
        wait.tools.clear()
      } else {
        wait.tools.delete(event.toolUseId)
      }
    } else if (lead && name === 'PostToolBatch') {
      wait.tools.clear()
      if (wait.relay) {
        wait.relay.toolHistoryIncomplete = false
      } else {
        this.batchingPanes.add(paneKey)
      }
    }
  }

  private relayTurn(
    connectionId: string,
    event: ModelWaitHookEvent
  ): NonNullable<PaneModelWait['relay']> {
    return {
      connectionId,
      generation: this.relaySessions.generation(connectionId),
      promptId: event.providerPromptId,
      turnRevision: event.hostTurnRevision,
      retiredPrompts: [],
      toolHistoryIncomplete: false,
      needsQuietScreen: false
    }
  }

  /** A Claude turn restored working after a restart: a request stalled across it sends no hook. */
  protected override hydrateLastStatusFromDisk(): void {
    super.hydrateLastStatusFromDisk()
    const now = Date.now()
    for (const [paneKey, row] of this.state.lastStatusByPaneKey) {
      if (
        (row.connectionId === null || row.connectionId.startsWith('wsl:')) &&
        row.payload.agentType === 'claude' &&
        row.payload.state === 'working'
      ) {
        // A tool begun before the restart sent its PreToolUse to the old server: the screen decides.
        const wait = this.startModelWait(paneKey, now)
        wait.tools.add('')
        wait.session = row.providerSession?.id
        if (row.connectionId) {
          wait.relay = this.relayTurn(row.connectionId, row)
        }
      }
    }
  }

  override transferPaneAuthority(
    ...args: Parameters<AgentHookServerIngestNormalization['transferPaneAuthority']>
  ): void {
    const [fromPaneKey, toPaneKey] = args
    // The owner the move takes the pane's state from, as the base resolves it.
    const from = this.resolvePaneKeyAlias(fromPaneKey)
    super.transferPaneAuthority(...args)
    if (from === toPaneKey || !isValidPaneKey(fromPaneKey) || !isValidPaneKey(toPaneKey)) {
      return
    }
    if (this.batchingPanes.delete(from)) {
      this.batchingPanes.add(toPaneKey)
    }
    const wait = this.modelWaits.get(from)
    if (!wait) {
      return
    }
    this.modelWaits.delete(from)
    clearWaitStall(this.modelWaits.get(toPaneKey))
    wait.paneKey = toPaneKey
    this.modelWaits.set(toPaneKey, wait)
    this.modelWaitTimers.move(from, toPaneKey)
    // A wait whose timer already fired (its screen look still running) needs one at its new key.
    this.modelWaitTimers.deferUnlessPending(
      toPaneKey,
      wait.since + TERMINAL_MODEL_WAIT_MS - Date.now(),
      (key) => {
        void this.modelWaitElapsed(key)
      }
    )
  }

  // A pane's row cleared mid-turn (a tmux republish) keeps its wait; its timer drops one at rest.
  override dropStatusEntriesByTabPrefix(tabId: string): void {
    for (const paneKey of [...this.modelWaits.keys(), ...this.batchingPanes]) {
      if (paneCacheKeyMatchesTab(paneKey, tabId)) {
        this.endModelWait(paneKey)
        this.batchingPanes.delete(paneKey)
      }
    }
    super.dropStatusEntriesByTabPrefix(tabId)
  }

  protected override clearPaneProcessState(paneKey: string): void {
    this.endModelWait(paneKey)
    this.batchingPanes.delete(paneKey)
    super.clearPaneProcessState(paneKey)
  }

  protected clearModelWaits(): void {
    this.modelWaits.forEach(clearWaitStall)
    this.modelWaits.clear()
    this.modelWaitTimers.clear()
    this.batchingPanes.clear()
  }

  /** One timer per pane: a hook only moves `since`, and the timer finds the rest when it runs. */
  private startModelWait(paneKey: string, now: number): PaneModelWait {
    const wait = this.modelWaits.get(paneKey) ?? {
      paneKey,
      tools: new Set<string>(),
      since: now,
      turnKey: `${paneKey}:${now}`,
      revision: 0
    }
    this.modelWaits.set(paneKey, wait)
    this.modelWaitTimers.deferUnlessPending(paneKey, TERMINAL_MODEL_WAIT_MS, (key) => {
      void this.modelWaitElapsed(key)
    })
    return wait
  }

  private endModelWait(paneKey: string): void {
    clearWaitStall(this.modelWaits.get(paneKey))
    this.modelWaits.delete(paneKey)
    this.modelWaitTimers.cancel(paneKey)
  }

  private async modelWaitElapsed(paneKey: string): Promise<void> {
    const wait = this.modelWaits.get(paneKey)
    if (!wait) {
      return
    }
    const rearm = (delayMs: number) =>
      this.modelWaitTimers.deferUnlessPending(paneKey, delayMs, (key) => {
        void this.modelWaitElapsed(key)
      })
    const remaining = wait.since + TERMINAL_MODEL_WAIT_MS - Date.now()
    if (remaining > 0) {
      rearm(remaining)
      return
    }
    // Waiting on a person, or at rest: the next hook starts the stopwatch again.
    // A background task keeps the row working (monitoring) after the lead's turn is done.
    const row = this.state.lastStatusByPaneKey.get(paneKey)
    const status = row?.payload
    const relay = wait.relay
    const atRest = status?.state !== 'working' || status.workingMode === 'monitoring'
    const cachedRest = atRest && relay && row?.isReplay === true
    const restForCurrentWait =
      cachedRest &&
      (this.replayMatchesWait(wait, row) ||
        (row.providerPromptId === undefined &&
          relay.promptId === undefined &&
          row.connectionId === relay.connectionId &&
          row.providerSession?.id === wait.session &&
          row.toolAgentId === undefined))
    if (atRest && !cachedRest) {
      return this.endModelWait(paneKey)
    }
    if (restForCurrentWait && status?.state === 'waiting') {
      // A replay can restore a pending question. Its answer, or another live hook, rearms the wait.
      if (wait.clearStall === undefined) {
        return this.endModelWait(paneKey)
      }
      if (relay) {
        relay.pausedOnReplay = true
      }
      return
    }
    const needsEndConfirmation = restForCurrentWait && wait.clearStall !== undefined
    if (restForCurrentWait && !needsEndConfirmation) {
      return this.endModelWait(paneKey)
    }
    const generation = relay ? this.relaySessions.generation(relay.connectionId) : undefined
    const hasTool = wait.tools.size > 0
    if (relay && (relay.generation !== generation || hasTool) && !relay.toolHistoryIncomplete) {
      relay.toolHistoryIncomplete = true
      relay.needsQuietScreen = true
    }
    if (hasTool && !relay && this.batchingPanes.has(paneKey)) {
      rearm(TERMINAL_MODEL_WAIT_MS)
      return
    }
    const incomplete = relay?.toolHistoryIncomplete === true
    const { since, revision } = wait
    const sameObservation = () =>
      this.modelWaits.get(paneKey) === wait &&
      wait.revision === revision &&
      (!relay || incomplete || this.relaySessions.generation(relay.connectionId) === generation)
    const stillWaiting = () => sameObservation() && wait.since === since
    const check = this.terminalPaneLifecycle?.modelWaitElapsed
    const keep = check
      ? await check(paneKey, {
          since,
          turnKey: wait.turnKey,
          toolMaybeOpen: hasTool || incomplete,
          requireToolProgress: incomplete,
          stillWaiting,
          toolSeenRunning: (runningTool) => {
            clearWaitStall(wait)
            wait.since = Date.now()
            if (relay?.toolHistoryIncomplete) {
              relay.needsQuietScreen = runningTool === true
            }
          },
          ...(needsEndConfirmation && { endedOnScreen: () => this.endModelWait(paneKey) }),
          ...(relay && {
            canReportSilence: () => {
              if (!relay.needsQuietScreen) {
                return true
              }
              relay.needsQuietScreen = false
              wait.since = Date.now()
              return false
            }
          }),
          ...(wait.transcriptPath ? { transcriptPath: wait.transcriptPath } : {}),
          firstTranscriptLook: () => {
            const first = wait.transcriptReadSince !== wait.since
            wait.transcriptReadSince = wait.since
            return first
          },
          onCleared: (clear) => {
            if (!stillWaiting()) {
              clear()
              return
            }
            wait.clearStall?.()
            wait.clearStall = clear
          }
        }).catch(() => false)
      : false
    if (this.modelWaits.get(paneKey) !== wait) {
      return
    }
    // No worker on the pane: nothing to tell anyone until its next hook.
    if (!sameObservation()) {
      // Invalidation without a live hook still leaves one normal timer, never a tight retry loop.
      rearm(TERMINAL_MODEL_WAIT_MS)
    } else if (keep) {
      rearm(TERMINAL_MODEL_WAIT_MS)
    } else {
      this.endModelWait(paneKey)
    }
  }

  private fromNestedSession(paneKey: string, event: ModelWaitHookEvent): boolean {
    const known = this.modelWaits.get(paneKey)
    const session = event.providerSession?.id
    return Boolean(known?.session && session && session !== known.session && known.tools.size > 0)
  }
}

function clearWaitStall(wait: PaneModelWait | undefined): void {
  const clear = wait?.clearStall
  if (clear) {
    wait.clearStall = undefined
    clear()
  }
}
