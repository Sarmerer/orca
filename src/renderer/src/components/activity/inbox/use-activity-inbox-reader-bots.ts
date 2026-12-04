// Which counted bots the open inbox reads items for, and its answer, from those reads, of whether their Unread marks
// are on rows the dot counts (activity-inbox-listed-unread).
import { useMemo, useState, useSyncExternalStore } from 'react'
import { useAppStore } from '@/store'
import { recomputeOn } from '@/lib/recompute-on'
import { readBots, subscribeToBotChanges } from '@/lib/bot-catalog-snapshot'
import { botRefKey } from '@/lib/bot-hosts'
import { readBotItemsSeenVersion, subscribeBotItemsSeen } from '@/lib/bot-items-seen'
import { useBotItemMarkOverlayVersion } from '@/lib/bot-item-marks-for-bot'
import type { Bot } from '../../../../../shared/bot-types'
import type { ActivityInboxBot } from './activity-inbox'
import type { BotItemsByBot } from './activity-inbox-bot-item-reads'
import {
  createActivityInboxReaderSelector,
  useActivityInboxNewBotsKey
} from './ActivityInboxBotRows'
import { useListedUnreadAnswers } from './activity-inbox-listed-unread'

export function useActivityInboxReaderBots(
  bots: readonly ActivityInboxBot[],
  countedBotsByKey: ReadonlyMap<string, Bot>,
  unreadsOnly: boolean,
  itemsByBot: BotItemsByBot
): ActivityInboxBot[] {
  const allBots = useSyncExternalStore(subscribeToBotChanges, readBots)
  const seenVersion = useSyncExternalStore(subscribeBotItemsSeen, readBotItemsSeenVersion)
  const itemMarks = useAppStore((s) => s.botItemActivityMarks)
  const markOverlayVersion = useBotItemMarkOverlayVersion()
  const [selectReaderBots] = useState(createActivityInboxReaderSelector)
  const newBotsKey = useActivityInboxNewBotsKey()
  const readerBots = useMemo(
    () =>
      recomputeOn([seenVersion, allBots, newBotsKey, markOverlayVersion], () =>
        selectReaderBots(bots, countedBotsByKey, unreadsOnly ? itemMarks : null)
      ),
    [
      seenVersion,
      allBots,
      newBotsKey,
      markOverlayVersion,
      selectReaderBots,
      bots,
      countedBotsByKey,
      unreadsOnly,
      itemMarks
    ]
  )
  // With the rail's pruner, these reads say whether each bot's Unread marks are on counted rows.
  const readerBotsByKey = useMemo(
    () => new Map(readerBots.map(({ bot }) => [botRefKey(bot), bot])),
    [readerBots]
  )
  useListedUnreadAnswers(itemsByBot, readerBotsByKey)
  return readerBots
}
