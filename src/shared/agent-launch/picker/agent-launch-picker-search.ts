import { agentPickerModels } from './agent-launch-picker-catalog'
import { resolveAgentChoiceLayers } from '../choices/agent-choice-layers'
import type { TuiAgent } from '../catalog/tui-agent'
import type { AgentPickerEntry, AgentPickerModel } from './agent-launch-picker'
import type { AgentDedicatedChoices } from '../choices/agent-launch-choices'

export type AgentPickerSetup = {
  entry: AgentPickerEntry
  model: AgentPickerModel
  choices: AgentDedicatedChoices
  label: string
}

const AGENT_SEARCH_ALIASES: Partial<Record<TuiAgent, readonly string[]>> = {
  antigravity: ['agy']
}

function agentPickerEntryAliases(
  entry: Pick<AgentPickerEntry, 'agent' | 'aliases'>
): readonly string[] {
  const builtIn = AGENT_SEARCH_ALIASES[entry.agent] ?? []
  return entry.aliases?.length ? [...builtIn, ...entry.aliases] : builtIn
}

export function filterAgentPickerEntries(
  entries: readonly AgentPickerEntry[],
  query: string
): AgentPickerEntry[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) {
    return [...entries]
  }
  return entries.filter((entry) => {
    const haystack = [entry.agent, entry.label, ...agentPickerEntryAliases(entry)]
      .join(' ')
      .toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}

// Why: entries are kept between keystrokes, so each catalog is projected once rather than per keystroke.
const projectedModels = new WeakMap<AgentPickerEntry, AgentPickerModel[]>()
const pickerModels = (entry: AgentPickerEntry): AgentPickerModel[] => {
  let models = projectedModels.get(entry)
  if (!models) {
    models = agentPickerModels(entry)
    projectedModels.set(entry, models)
  }
  return models
}

// Why: projected models are kept per entry, so each model is normalized once rather than per keystroke.
const normalizedModels = new WeakMap<AgentPickerModel, string[]>()
const modelTokens = (model: AgentPickerModel): string[] => {
  let words = normalizedModels.get(model)
  if (!words) {
    words = tokens([model.id, model.label].join(' '))
    normalizedModels.set(model, words)
  }
  return words
}

const tokens = (value: string): string[] =>
  value
    .toLowerCase()
    .replace(/extra[\s-]*high/g, 'xhigh')
    .split(/[\s_\-/·]+/)
    .filter(Boolean)
const score = (word: string, values: readonly string[]): number =>
  values.includes(word)
    ? 2
    : word.length >= 2 && values.some((value) => value.startsWith(word))
      ? 1
      : 0

/** Finds the words search scores in a label, so highlights agree with what matched. */
export function agentPickerSearchPattern(query: string): RegExp | null {
  // The typed words as split for scoring, before aliases such as "extra high" become "xhigh".
  const words = query
    .toLowerCase()
    .split(/[\s_\-/·]+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return words.length ? new RegExp(words.join('|'), 'gi') : null
}

export function searchAgentPickerSetups(
  entries: readonly AgentPickerEntry[],
  query: string,
  limit = 8
): AgentPickerSetup[] {
  const words = tokens(query)
  if (!words.length) {
    return []
  }
  // Why bounded: only the best `limit` matches are kept while scanning, so a wide catalog builds no extra rows.
  const best: {
    entry: AgentPickerEntry
    model: AgentPickerModel
    effort?: AgentPickerModel['efforts'][number]
    score: number
  }[] = []
  for (const entry of entries) {
    if (!entry.surfaces.length) {
      continue
    }
    const agentWords = tokens(
      [entry.agent, entry.label, ...agentPickerEntryAliases(entry)].join(' ')
    )
    if (words.every((word) => score(word, agentWords))) {
      continue
    }
    for (const model of pickerModels(entry)) {
      const modelWords = modelTokens(model)
      if (!words.some((word) => !score(word, agentWords) && score(word, modelWords))) {
        continue
      }
      const effortQuery = model.efforts.filter((effort) =>
        words.some(
          (word) =>
            !score(word, agentWords) &&
            !score(word, modelWords) &&
            score(word, tokens(`${effort.value} ${effort.label}`))
        )
      )
      const efforts = effortQuery.length ? effortQuery : [undefined]
      for (const effort of efforts) {
        const effortWords = effort ? tokens(`${effort.value} ${effort.label}`) : []
        const values = words.map((word) =>
          score(word, [...agentWords, ...modelWords, ...effortWords])
        )
        if (values.some((value) => value === 0)) {
          continue
        }
        const total = values.reduce((a, b) => a + b, 0)
        // Kept in score order; an equal score stays after earlier ones, as a stable sort would.
        const at = best.findIndex((match) => match.score < total)
        if (at !== -1) {
          best.splice(at, 0, { entry, model, effort, score: total })
          best.length = Math.min(best.length, limit)
        } else if (best.length < limit) {
          best.push({ entry, model, effort, score: total })
        }
      }
    }
  }
  return best.map(({ entry, model, effort }) => ({
    entry,
    model,
    choices: resolveAgentChoiceLayers({
      agent: entry.agent,
      explicit: { model: model.id, ...(effort ? { options: { effort: effort.value } } : {}) },
      argumentOwner: 'defaults'
    }),
    label: [entry.label, model.label, effort?.label].filter(Boolean).join(' · ')
  }))
}

/** The most rows one search shows: past a few screens, a longer query finds a model faster than scrolling. */
export const AGENT_PICKER_SEARCH_LIMIT = 60

/** Launchable agents' models a query names: a named agent's, then model and effort matches, at most `limit`. */
export function searchAgentPickerModels(
  entries: readonly AgentPickerEntry[],
  query: string,
  limit = AGENT_PICKER_SEARCH_LIMIT
): AgentPickerSetup[] {
  if (!tokens(query).length) {
    return []
  }
  // Model matches keep up to 24 slots; named agents share the rest evenly (one each in turn).
  const lists = filterAgentPickerEntries(entries, query)
    .filter((entry) => entry.surfaces.length)
    .map((entry) => {
      const models: AgentPickerModel[] = []
      for (const model of pickerModels(entry)) {
        if (models.length >= limit) {
          break
        }
        if (!model.hidden) {
          models.push(model)
        }
      }
      return { entry, models }
    })
  const key = (agent: string, model: string) => `${agent}\u0000${model}`
  const namedAgents = new Set(lists.map(({ entry }) => entry.agent))
  // Other agents' matches, and named agents' matches their lists may not reach, ranked apart so one
  // wide named catalog can't fill the pool before another agent's match.
  const others = searchAgentPickerSetups(
    entries.filter((entry) => !namedAgents.has(entry.agent)),
    query,
    Math.min(24, limit)
  )
  const namedMatches = searchAgentPickerSetups(
    entries.filter((entry) => namedAgents.has(entry.agent)),
    query,
    limit
  )
  const plain = (setup: AgentPickerSetup) => setup.choices.options?.effort === undefined
  // Named agents take rows in turn up to `rows`; what each shows is the first `taken` of its list.
  const allocate = (rows: number) => {
    const taken = lists.map(() => 0)
    let total = 0
    while (total < rows && lists.some((list, i) => taken[i] < list.models.length)) {
      lists.forEach((list, i) => {
        if (total < rows && taken[i] < list.models.length) {
          taken[i] += 1
          total += 1
        }
      })
    }
    return lists.flatMap(({ entry, models }, i) =>
      models
        .slice(0, taken[i])
        .map((model) => ({ entry, model, choices: { model: model.id }, label: model.label }))
    )
  }
  const unlisted = (shown: AgentPickerSetup[]) => {
    const listed = new Set(shown.map(({ entry, model }) => key(entry.agent, model.id)))
    return [...others, ...namedMatches].filter(
      (setup) => !plain(setup) || !listed.has(key(setup.entry.agent, setup.model.id))
    )
  }
  // Matches the rows wouldn't show keep up to 24 slots; the lists share the rest.
  const reserve = Math.min(24, unlisted(allocate(limit - Math.min(24, others.length))).length)
  const named = allocate(limit - reserve)
  const setups = unlisted(named)
  return [...named, ...setups.slice(0, limit - named.length)]
}
