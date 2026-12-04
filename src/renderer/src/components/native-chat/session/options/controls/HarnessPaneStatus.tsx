import { useTranslate } from '@/i18n/use-translate'
import { structuredAgentLabel } from '@/lib/agent-session/launch/structured-agent-session-launch-label'

/** Another agent's pane before its models show: loading, or not available here (its pick stays). */
export function HarnessPaneStatus({
  unavailable,
  agent
}: {
  unavailable: boolean
  agent: string
}): React.JSX.Element {
  const t = useTranslate()
  return unavailable ? (
    <div role="status" className="px-2.5 py-2 text-xs text-muted-foreground">
      {t(
        'agentPicker.agentUnavailable',
        "{{agent}} isn't available here. Its pick stays for your next message until you change it.",
        { agent: structuredAgentLabel(agent) }
      )}
    </div>
  ) : (
    <div
      role="status"
      aria-busy
      className="flex h-9 items-center px-2.5 text-xs text-muted-foreground"
    >
      {t('agentPicker.catalogLoading', 'Loading models…')}
    </div>
  )
}
