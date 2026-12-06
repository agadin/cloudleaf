/** Usage & costs (AI, compile container, storage) and About. */
import { useCallback, useEffect, useState } from 'react'
import { getJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import { BlockRow, InfoRow } from '../controls'
import { useCloudleafSettings } from '../../context/settings-context'
import { formatBytes, formatUsd } from '../../util/search'
import { AiUsageTable, useAiUsage } from './compiler-ai-projects'

type CompileBucket = { compiles: number; compileSeconds: number; coldStarts: number; awakeSeconds: number; usd: number }
type CompileUsage = {
  compile: { today: CompileBucket; thisMonth: CompileBucket }
  idleMs: number
  pricing: { vcpu: number; memoryGiB: number; diskGB: number; included: string }
}
type Storage = {
  computedAt: string
  totalBytes: number
  objects: number
  categories: { key: string; label: string; bytes: number; objects: number }[]
  projects: { id: string; name: string; bytes: number }[]
  d1Bytes: number | null
  truncated: boolean
  cached: boolean
}

const dur = (s: number) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`)

export function UsageSummarySetting() {
  const ai = useAiUsage()
  const [compile, setCompile] = useState<CompileUsage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const loadCompile = useCallback(() => {
    setError(null)
    getJSON<CompileUsage>('/api/cloudleaf/settings/usage')
      .then(setCompile)
      .catch(() => setError('Compile usage unavailable.'))
  }, [])
  useEffect(() => loadCompile(), [loadCompile])
  const load = () => {
    ai.load()
    loadCompile()
  }
  const total = (k: 'today' | 'thisMonth') => (ai.usage ? ai.usage[k].usd : 0) + (compile ? compile.compile[k].usd : 0)
  return (
    <BlockRow
      id="usageSummary"
      label="Estimated costs"
      description="Rough list-price estimates before the free allowances included in Workers Paid. Your Cloudflare dashboard is authoritative."
      actions={
        <OLButton size="sm" variant="secondary" onClick={load}>
          Refresh
        </OLButton>
      }
    >
      <div className="cl-cost-cards">
        {(['today', 'thisMonth'] as const).map(k => (
          <div key={k} className="cl-cost-card">
            <div className="cl-cost-card-label">{k === 'today' ? 'Today' : 'This month'}</div>
            <div className="cl-cost-card-value">{ai.usage || compile ? formatUsd(total(k)) : '—'}</div>
            <div className="cl-cost-card-detail">
              AI {ai.usage ? formatUsd(ai.usage[k].usd) : '—'} · Compiler {compile ? formatUsd(compile.compile[k].usd) : '—'}
            </div>
          </div>
        ))}
      </div>
      {error && <div className="text-muted small">{error}</div>}
    </BlockRow>
  )
}

export function UsageAiSetting() {
  const { usage, error } = useAiUsage()
  return (
    <BlockRow id="usageAi" label="AI (Workers AI)" description="Tokens and estimated cost of inline suggestions, AI edits, fixes and chat.">
      {error ? <div className="text-muted small">Usage unavailable: {error}</div> : usage ? <AiUsageTable usage={usage} /> : <div className="text-muted small">Loading…</div>}
    </BlockRow>
  )
}

export function UsageCompileSetting() {
  const [u, setU] = useState<CompileUsage | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    getJSON<CompileUsage>('/api/cloudleaf/settings/usage')
      .then(setU)
      .catch(() => setError(true))
  }, [])
  return (
    <BlockRow
      id="usageCompile"
      label="Compile container"
      description={
        u
          ? `Instance: ${u.pricing.vcpu} vCPU, ${u.pricing.memoryGiB} GiB memory, ${u.pricing.diskGB} GB disk; stays awake ${dur(u.idleMs / 1000)} after the last compile. ${u.pricing.included}.`
          : 'Compile time and estimated container cost.'
      }
    >
      {error ? (
        <div className="text-muted small">Compile usage unavailable.</div>
      ) : !u ? (
        <div className="text-muted small">Loading…</div>
      ) : (
        <table className="table table-sm cl-settings-table">
          <thead>
            <tr>
              <th scope="col" />
              <th scope="col">Compiles</th>
              <th scope="col">Compile time</th>
              <th scope="col">Cold starts</th>
              <th scope="col">Awake (est.)</th>
              <th scope="col">Est. cost</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['Today', u.compile.today],
                ['This month', u.compile.thisMonth],
              ] as const
            ).map(([label, b]) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                <td>{b.compiles}</td>
                <td>{dur(b.compileSeconds)}</td>
                <td>{b.coldStarts}</td>
                <td>{dur(b.awakeSeconds)}</td>
                <td>{formatUsd(b.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </BlockRow>
  )
}

export function UsageStorageSetting() {
  const [s, setS] = useState<Storage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback((refresh: boolean) => {
    setLoading(true)
    setError(null)
    getJSON<Storage>(`/api/cloudleaf/settings/storage${refresh ? '?refresh=1' : ''}`)
      .then(setS)
      .catch(err => setError(err?.data?.message || 'Could not compute storage.'))
      .finally(() => setLoading(false))
  }, [])
  useEffect(() => load(false), [load])
  return (
    <BlockRow
      id="usageStorage"
      label="Storage"
      description={s ? `R2 objects summed for your projects; calculated ${new Date(s.computedAt).toLocaleString()}${s.cached ? ' (cached)' : ''}.` : 'R2 object sizes summed for your projects, plus the D1 database.'}
      actions={
        <OLButton size="sm" variant="secondary" isLoading={loading} onClick={() => load(true)}>
          Recalculate
        </OLButton>
      }
    >
      {error && <div className="text-danger small">{error}</div>}
      {s && (
        <>
          <div className="cl-cost-cards">
            <div className="cl-cost-card">
              <div className="cl-cost-card-label">Files &amp; outputs (R2)</div>
              <div className="cl-cost-card-value">{formatBytes(s.totalBytes)}</div>
              <div className="cl-cost-card-detail">
                {s.objects.toLocaleString()} objects{s.truncated ? ' (partial: listing capped)' : ''}
              </div>
            </div>
            <div className="cl-cost-card">
              <div className="cl-cost-card-label">Database (D1)</div>
              <div className="cl-cost-card-value">{formatBytes(s.d1Bytes)}</div>
              <div className="cl-cost-card-detail">whole database</div>
            </div>
          </div>
          <table className="table table-sm cl-settings-table">
            <tbody>
              {s.categories.map(c => (
                <tr key={c.key} className={c.key === 'unreferenced' ? 'text-muted' : undefined}>
                  <th scope="row">{c.label}</th>
                  <td>{c.objects.toLocaleString()} objects</td>
                  <td className="text-end">{formatBytes(c.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.projects.length > 0 && (
            <>
              <div className="ide-setting-title mt-2">Largest projects</div>
              <table className="table table-sm cl-settings-table">
                <tbody>
                  {s.projects.map(p => (
                    <tr key={p.id}>
                      <th scope="row">
                        <a href={`/project/${p.id}`}>{p.name}</a>
                      </th>
                      <td className="text-end">{formatBytes(p.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </BlockRow>
  )
}

// ---------------------------------------------------------------------------
// About

export function AboutVersionSetting() {
  const { info } = useCloudleafSettings()
  return (
    <InfoRow id="aboutVersion" label="Version" description={`Compiles with ${info.texLiveImage}.`}>
      Cloudleaf {info.version || '—'}
    </InfoRow>
  )
}

/** AGPL-3.0 §13: every user of this server gets a link to the Corresponding Source (SOURCE_URL var). */
export const DEFAULT_SOURCE_URL = 'https://github.com/agadin/cloudleaf'

export function AboutLicenseSetting() {
  const { info } = useCloudleafSettings()
  const sourceUrl = info.sourceUrl || document.head.querySelector<HTMLMetaElement>('meta[name="ol-cloudleafSourceUrl"]')?.content || DEFAULT_SOURCE_URL
  return (
    <BlockRow id="aboutLicense" label="License">
      <p className="mb-1">
        Cloudleaf is free software under the{' '}
        <a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noopener noreferrer">
          GNU AGPL-3.0
        </a>
        , based on Overleaf.
      </p>
      <p className="mb-0">
        <a id="cl-source-link" href={sourceUrl} target="_blank" rel="noopener noreferrer">
          Source code
        </a>
      </p>
    </BlockRow>
  )
}

export function AboutLinksSetting() {
  const links: [string, string][] = [
    ['Overleaf (upstream)', 'https://github.com/overleaf/overleaf'],
    ['Overleaf Extended CE', 'https://github.com/yu-i-i/overleaf-cep'],
    ['GNU AGPL-3.0', 'https://www.gnu.org/licenses/agpl-3.0.html'],
    ['LaTeX documentation (Overleaf)', 'https://www.overleaf.com/learn'],
    ['Cloudflare dashboard', 'https://dash.cloudflare.com/'],
  ]
  return (
    <BlockRow id="aboutLinks" label="Links">
      <ul className="cl-about-links list-unstyled mb-0">
        {links.map(([label, href]) => (
          <li key={href}>
            <a href={href} target="_blank" rel="noopener noreferrer">
              {label}
            </a>
          </li>
        ))}
      </ul>
    </BlockRow>
  )
}
