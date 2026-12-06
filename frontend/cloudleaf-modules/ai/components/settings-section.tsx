/**
 * Editor settings section (module key: settingsModalEditorTabSections — a hook returning a SettingsSection).
 * Inline suggestion mode (localStorage) + usage meter (GET /api/cloudleaf/ai/usage).
 */
import { useCallback, useEffect, useState } from 'react'
import DropdownSetting from '@/features/ide-settings/components/dropdown-setting'
import Setting from '@/features/ide-settings/components/setting'
import OLButton from '@/shared/components/ol/ol-button'
import type { SettingsSection } from '@/features/ide-settings/context/types'
import { fetchUsage } from '../api'
import { getInlineMode, setInlineMode } from '../settings-store'
import type { AiInlineMode, UsageBucket, UsageResponse } from '../shared/protocol'

function AiModeSetting() {
  const [mode, setMode] = useState<AiInlineMode>(getInlineMode())
  const onChange = useCallback((m: AiInlineMode) => {
    setInlineMode(m)
    setMode(m)
  }, [])
  return (
    <DropdownSetting<AiInlineMode>
      id="cloudleafAiInlineMode"
      label="AI inline suggestions"
      description="Ghost-text completions as you type. Tab accepts, Esc dismisses, Alt+\ asks manually, ⌘/Ctrl+K opens AI edit."
      value={mode}
      onChange={onChange}
      options={[
        { value: 'off', label: 'Off' },
        { value: 'code-math', label: 'Code & math only' },
        { value: 'everywhere', label: 'Everywhere' },
      ]}
    />
  )
}

const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const fmtUsd = (n: number) => (n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`)
const line = (b: UsageBucket) =>
  `${fmtTokens(b.inputTokens)} in / ${fmtTokens(b.outputTokens)} out · ~${fmtUsd(b.usd)} · ${b.requests} req` +
  (b.cacheHits ? ` (+${b.cacheHits} cached)` : '') +
  (b.rateLimited ? ` · ${b.rateLimited} rate-limited` : '')

function AiUsageMeter() {
  const [usage, setUsage] = useState<UsageResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(() => {
    const ac = new AbortController()
    setError(null)
    fetchUsage(ac.signal)
      .then(setUsage)
      .catch(err => !ac.signal.aborted && setError((err as Error).message))
    return () => ac.abort()
  }, [])
  useEffect(() => load(), [load])
  return (
    <Setting
      controlId="cloudleafAiUsage"
      label="AI usage (estimated)"
      description={
        error ? (
          `Usage unavailable: ${error}`
        ) : usage ? (
          <>
            <div>Today: {line(usage.today)}</div>
            <div>This month: {line(usage.thisMonth)}</div>
            <div className="text-muted small">
              Inline: {usage.models.inline} · Edits/fixes: {usage.models.smart}. Workers AI includes 10,000 free neurons/day.
            </div>
          </>
        ) : (
          'Loading…'
        )
      }
    >
      <OLButton id="cloudleafAiUsage" variant="secondary" size="sm" onClick={() => load()}>
        Refresh
      </OLButton>
    </Setting>
  )
}

export default function useCloudleafAiSettingsSection(): SettingsSection | null {
  return {
    key: 'cloudleaf-ai',
    title: 'AI assistant',
    settings: [
      { key: 'cloudleafAiInlineMode', component: <AiModeSetting /> },
      { key: 'cloudleafAiUsage', component: <AiUsageMeter /> },
    ],
  }
}
