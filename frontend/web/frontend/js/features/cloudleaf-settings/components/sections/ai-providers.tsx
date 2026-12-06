/**
 * AI → Providers: which AI service runs inline suggestions, chat and commands, per feature
 * (GET/PUT /api/cloudleaf/settings/ai-providers, POST …/test). API keys are write-only: the server
 * only ever returns "has a key" + its last 4 characters.
 */
import { useCallback, useEffect, useState } from 'react'
import { getJSON, postJSON, putJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import OLFormControl from '@/shared/components/ol/ol-form-control'
import OLFormSelect from '@/shared/components/ol/ol-form-select'
import { BlockRow } from '../controls'

type ProviderId = 'workers-ai' | 'openai' | 'anthropic' | 'none'
type Feature = 'complete' | 'chat' | 'commands'

interface FeatureState {
  provider: ProviderId
  baseUrl: string
  model: string
  local: boolean
  override: { provider: ProviderId | ''; baseUrl: string; model: string }
  key: { hasKey: boolean; source: 'user' | 'deployment' | 'none'; last4: string }
  defaults: { model: string; baseUrl: string }
}

interface Payload {
  deployment: { provider: ProviderId; baseUrl: string; models: Record<Feature, string>; hasKey: boolean }
  providers: { id: ProviderId; label: string; available: boolean; defaultModels: Record<Feature, string>; defaultBaseUrl: string }[]
  features: Record<Feature, FeatureState>
  keysEnabled: boolean
  keysDisabledReason: string | null
  customEndpoints: boolean
  presets: { id: string; label: string; provider: ProviderId; baseUrl: string; model: string }[]
}

interface TestResult {
  ok: boolean
  latencyMs: number
  provider: string
  model: string
  sample?: string
  error?: string
}

const FEATURES: { id: Feature; label: string; description: string }[] = [
  { id: 'complete', label: 'Inline suggestions', description: 'Ghost-text completions while you type. A small, fast model works best (a local model keeps working offline in the Mac app).' },
  { id: 'chat', label: 'Chat', description: 'The AI assistant panel.' },
  { id: 'commands', label: 'Commands and fixes', description: '"Fix with AI", rewrite / shorten and the command palette.' },
]

const errMessage = (err: any) => err?.data?.message || err?.message || 'Request failed'

export function AiProvidersSetting() {
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(() => {
    getJSON<Payload>('/api/cloudleaf/settings/ai-providers')
      .then(d => {
        setData(d)
        setError(null)
      })
      .catch(err => setError(errMessage(err)))
  }, [])
  useEffect(() => load(), [load])

  return (
    <BlockRow
      id="aiProviders"
      label="Providers"
      description="Choose the AI service per feature: Cloudflare Workers AI, any OpenAI-compatible API (OpenAI, OpenRouter, Groq, Ollama, LM Studio, …) or Anthropic. Empty fields use the deployment default."
    >
      {error && <div className="text-danger small mb-2">{error}</div>}
      {!data ? (
        !error && <div className="text-muted small">Loading…</div>
      ) : (
        <div className="cl-ai-providers">
          {!data.keysEnabled && <div className="text-muted small mb-2">{data.keysDisabledReason}</div>}
          {FEATURES.map(f => (
            <FeatureEditor key={f.id} feature={f} data={data} onSaved={setData} />
          ))}
        </div>
      )}
    </BlockRow>
  )
}

function FeatureEditor({ feature, data, onSaved }: { feature: (typeof FEATURES)[number]; data: Payload; onSaved: (d: Payload) => void }) {
  const st = data.features[feature.id]
  const [provider, setProvider] = useState<ProviderId | ''>(st.override.provider)
  const [baseUrl, setBaseUrl] = useState(st.override.baseUrl)
  const [model, setModel] = useState(st.override.model)
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState<'save' | 'test' | 'clear' | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    setProvider(st.override.provider)
    setBaseUrl(st.override.baseUrl)
    setModel(st.override.model)
  }, [st.override.provider, st.override.baseUrl, st.override.model])

  const effective: ProviderId = provider || data.deployment.provider
  const http = effective === 'openai' || effective === 'anthropic'
  const providerInfo = data.providers.find(p => p.id === effective)
  const providerChanged = provider !== st.override.provider
  // placeholders show what an empty field falls back to
  const modelPlaceholder = (providerChanged ? providerInfo?.defaultModels[feature.id] : st.defaults.model) || (effective === 'openai' ? 'model name, e.g. llama3.1:8b' : '')
  const urlPlaceholder = (providerChanged ? providerInfo?.defaultBaseUrl : st.defaults.baseUrl) || ''
  const dirty = providerChanged || baseUrl !== st.override.baseUrl || model !== st.override.model || apiKey !== ''
  const presets = data.presets.filter(p => p.provider === effective && (data.customEndpoints || !/localhost|127\.0\.0\.1/.test(p.baseUrl)))

  const keyLabel = st.key.source === 'user' ? `Saved key ••••${st.key.last4}` : st.key.source === 'deployment' ? 'Using the deployment key' : effective === 'anthropic' ? 'Required' : 'Optional (local servers need none)'

  const save = (extra: Record<string, unknown> = {}, kind: 'save' | 'clear' = 'save') => {
    setBusy(kind)
    setMsg(null)
    const body: Record<string, unknown> = { provider, model }
    if (http || baseUrl) body.baseUrl = http ? baseUrl : ''
    if (apiKey) body.apiKey = apiKey
    putJSON<Payload>('/api/cloudleaf/settings/ai-providers', { body: { features: { [feature.id]: { ...body, ...extra } } } })
      .then(d => {
        setApiKey('')
        onSaved(d)
        setMsg({ ok: true, text: kind === 'clear' ? 'Key removed.' : 'Saved.' })
      })
      .catch(err => setMsg({ ok: false, text: errMessage(err) }))
      .finally(() => setBusy(null))
  }

  const test = () => {
    setBusy('test')
    setMsg(null)
    postJSON<TestResult>('/api/cloudleaf/settings/ai-providers/test', {
      body: { feature: feature.id, provider, baseUrl: http ? baseUrl : '', model, ...(apiKey ? { apiKey } : {}) },
    })
      .then(r =>
        setMsg(
          r.ok
            ? { ok: true, text: `Connected: ${r.model} answered in ${r.latencyMs} ms${r.sample ? ` ("${r.sample}")` : ''}.` }
            : { ok: false, text: r.error || 'Test failed.' },
        ),
      )
      .catch(err => setMsg({ ok: false, text: errMessage(err) }))
      .finally(() => setBusy(null))
  }

  const deploymentLabel = data.providers.find(p => p.id === data.deployment.provider)?.label ?? data.deployment.provider

  return (
    <div className="cl-ai-provider" id={`ai-provider-${feature.id}`}>
      <div className="cl-ai-provider-head">
        <div className="ide-setting-title">{feature.label}</div>
        <div className="ide-setting-description">{feature.description}</div>
      </div>
      <div className="cl-ai-provider-grid">
        <label htmlFor={`ai-${feature.id}-provider`}>Provider</label>
        <OLFormSelect
          id={`ai-${feature.id}-provider`}
          size="sm"
          value={provider}
          onChange={e => {
            const v = e.target.value as ProviderId | ''
            setProvider(v)
            if (v !== st.override.provider) {
              setBaseUrl('')
              setModel('')
            } else {
              setBaseUrl(st.override.baseUrl)
              setModel(st.override.model)
            }
          }}
        >
          <option value="">Deployment default ({deploymentLabel})</option>
          {data.providers.map(p => (
            <option key={p.id} value={p.id} disabled={!p.available}>
              {p.label}
              {p.available ? '' : ' (not available here)'}
            </option>
          ))}
        </OLFormSelect>

        {http && (
          <>
            <label htmlFor={`ai-${feature.id}-url`}>Base URL</label>
            <div className="cl-ai-provider-url">
              <OLFormControl
                id={`ai-${feature.id}-url`}
                size="sm"
                type="url"
                placeholder={urlPlaceholder}
                value={baseUrl}
                spellCheck={false}
                onChange={e => setBaseUrl(e.target.value)}
              />
              {presets.length > 0 && (
                <OLFormSelect
                  size="sm"
                  aria-label="Base URL presets"
                  value=""
                  onChange={e => {
                    const p = presets.find(x => x.id === e.target.value)
                    if (!p) return
                    setBaseUrl(p.baseUrl)
                    if (p.model && !model) setModel(p.model)
                  }}
                >
                  <option value="">Presets…</option>
                  {presets.map(p => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </OLFormSelect>
              )}
            </div>
          </>
        )}

        {effective !== 'none' && (
          <>
            <label htmlFor={`ai-${feature.id}-model`}>Model</label>
            <OLFormControl id={`ai-${feature.id}-model`} size="sm" placeholder={modelPlaceholder} value={model} spellCheck={false} onChange={e => setModel(e.target.value)} />
          </>
        )}

        {http && (
          <>
            <label htmlFor={`ai-${feature.id}-key`}>API key</label>
            <div className="cl-ai-provider-url">
              <OLFormControl
                id={`ai-${feature.id}-key`}
                size="sm"
                type="password"
                autoComplete="off"
                placeholder={keyLabel}
                value={apiKey}
                disabled={!data.keysEnabled}
                onChange={e => setApiKey(e.target.value)}
              />
              {st.key.source === 'user' && !providerChanged && (
                <OLButton size="sm" variant="secondary" isLoading={busy === 'clear'} disabled={busy !== null} onClick={() => save({ clearKey: true, apiKey: undefined }, 'clear')}>
                  Remove key
                </OLButton>
              )}
            </div>
          </>
        )}
      </div>
      <div className="cl-ai-provider-actions">
        <OLButton size="sm" variant="primary" isLoading={busy === 'save'} disabled={!dirty || busy !== null} onClick={() => save()}>
          Save
        </OLButton>
        {effective !== 'none' && (
          <OLButton size="sm" variant="secondary" isLoading={busy === 'test'} disabled={busy !== null} onClick={test}>
            Test
          </OLButton>
        )}
        {msg && <span className={`small ${msg.ok ? 'text-success' : 'text-danger'}`}>{msg.text}</span>}
        {!msg && st.local && <span className="small text-muted">Local endpoint: no cost.</span>}
      </div>
    </div>
  )
}
