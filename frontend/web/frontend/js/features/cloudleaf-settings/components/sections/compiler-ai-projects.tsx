/** Compiler, AI and Projects categories (Cloudleaf settings: POST /api/cloudleaf/settings). */
import { useCallback, useEffect, useState } from 'react'
import { getJSON } from '@/infrastructure/fetch-json'
import OLButton from '@/shared/components/ol/ol-button'
import { BlockRow, DropdownSetting, InfoRow, ToggleSetting } from '../controls'
import { type AiInlineMode, type Compiler, useCloudleafSettings } from '../../context/settings-context'
import { formatUsd } from '../../util/search'

const COMPILERS: { value: Compiler; label: string }[] = [
  { value: 'pdflatex', label: 'pdfLaTeX' },
  { value: 'latex', label: 'LaTeX' },
  { value: 'xelatex', label: 'XeLaTeX' },
  { value: 'lualatex', label: 'LuaLaTeX' },
]

export function DefaultCompilerSetting({ id = 'defaultCompiler', forNewProjects = false }: { id?: string; forNewProjects?: boolean }) {
  const { cl, setCl } = useCloudleafSettings()
  return (
    <DropdownSetting<Compiler>
      id={id}
      label={forNewProjects ? 'Compiler for new projects' : 'Default compiler'}
      description="Used for new projects and uploaded projects; existing projects keep their own compiler (editor → Settings → Compiler)."
      value={cl.defaultCompiler}
      onChange={v => setCl({ defaultCompiler: v })}
      options={COMPILERS}
    />
  )
}

export function TexLiveSetting() {
  const { info } = useCloudleafSettings()
  return (
    <InfoRow id="texLiveImage" label="TeX Live version" description="The compile container image is fixed; every project compiles with it.">
      {info.texLiveImage}
    </InfoRow>
  )
}

export function CompileTimeoutSetting() {
  const { cl, setCl } = useCloudleafSettings()
  const opts = [60, 120, 180, 240, 300, 420, 600]
  if (!opts.includes(cl.compileTimeoutS)) opts.push(cl.compileTimeoutS)
  return (
    <DropdownSetting<number>
      id="compileTimeoutS"
      label="Compile timeout"
      description="A compile running longer than this is stopped."
      value={cl.compileTimeoutS}
      onChange={v => setCl({ compileTimeoutS: v })}
      options={opts.sort((a, b) => a - b).map(s => ({ value: s, label: s % 60 ? `${s} s` : `${s / 60} min` }))}
    />
  )
}

export function ContainerIdleSetting() {
  const { cl, setCl, info } = useCloudleafSettings()
  const defMin = Math.round(info.compilerIdleDefaultMs / 60000)
  const mins = [1, 2, 5, 10, 15, 30, 60]
  const value = cl.containerIdleMs == null ? 0 : Math.round(cl.containerIdleMs / 60000)
  return (
    <DropdownSetting<number>
      id="containerIdleMs"
      label="Keep compiler awake"
      description="How long the compile container stays running after the last compile. Longer = faster recompiles, higher container cost."
      value={value}
      onChange={v => setCl({ containerIdleMs: v === 0 ? null : v * 60000 })}
      options={[{ value: 0, label: `Default (${defMin} min)` }, ...mins.map(m => ({ value: m, label: m === 60 ? '1 hour' : `${m} min` }))]}
    />
  )
}

export function DraftDefaultSetting() {
  const { cl, setCl } = useCloudleafSettings()
  return (
    <ToggleSetting
      id="draftDefault"
      label="Draft mode by default"
      description="Compile in draft mode (images replaced by boxes) in projects where you haven't chosen otherwise."
      checked={cl.draftDefault}
      onChange={v => setCl({ draftDefault: v })}
    />
  )
}

export function StopOnFirstErrorSetting() {
  const { cl, setCl } = useCloudleafSettings()
  return (
    <ToggleSetting
      id="stopOnFirstErrorDefault"
      label="Stop on first error by default"
      description="Stop compiling at the first LaTeX error in projects where you haven't chosen otherwise."
      checked={cl.stopOnFirstErrorDefault}
      onChange={v => setCl({ stopOnFirstErrorDefault: v })}
    />
  )
}

// ---------------------------------------------------------------------------
// AI

export function AiInlineModeSetting() {
  const { cl, setCl } = useCloudleafSettings()
  return (
    <DropdownSetting<AiInlineMode>
      id="aiInlineMode"
      label="Inline suggestions"
      description="Ghost-text completions as you type. Tab accepts, Esc dismisses, Alt+\ asks manually."
      value={cl.aiInlineMode}
      onChange={v => setCl({ aiInlineMode: v })}
      options={[
        { value: 'off', label: 'Off' },
        { value: 'code-math', label: 'Code & math' },
        { value: 'everywhere', label: 'Everywhere' },
      ]}
    />
  )
}

const MODEL_LABELS: Record<string, string> = {
  inline: 'Inline suggestions',
  smart: 'Edits, fixes and chat',
  complete: 'Inline suggestions',
  chat: 'Chat',
  commands: 'Commands and fixes',
}

export function AiModelsSetting() {
  const { info } = useCloudleafSettings()
  const entries = Object.entries(info.models)
  return (
    <InfoRow
      id="aiModels"
      label="Deployment models"
      description={`Defaults set by the deployment (wrangler vars)${info.aiGateway ? '; Workers AI via AI Gateway' : ''}. Override them per feature under Providers.`}
    >
      {entries.length === 0 ? (
        <span className="text-muted">Not configured</span>
      ) : (
        <dl className="cl-settings-dl">
          {entries.map(([k, v]) => (
            <div key={k}>
              <dt>{MODEL_LABELS[k] ?? k}</dt>
              <dd translate="no">
                <code>{v}</code>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </InfoRow>
  )
}

export interface AiBucket {
  requests: number
  cacheHits: number
  rateLimited: number
  inputTokens: number
  outputTokens: number
  usd: number
  /** Requests to models without a price (tokens only). */
  unpricedRequests?: number
}
export interface AiUsage {
  today: AiBucket
  thisMonth: AiBucket
  byModel: { model: string; provider?: string; today: AiBucket; thisMonth: AiBucket }[]
}

const fmtTokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))

export function useAiUsage() {
  const [usage, setUsage] = useState<AiUsage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(() => {
    setError(null)
    getJSON<AiUsage>('/api/cloudleaf/ai/usage')
      .then(setUsage)
      .catch(err => setError(err?.data?.message || err?.message || 'unavailable'))
  }, [])
  useEffect(() => load(), [load])
  return { usage, error, load }
}

const PROVIDER_NAMES: Record<string, string> = { openai: 'OpenAI-compatible', anthropic: 'Anthropic' }
const costCell = (b: AiBucket) => (b.unpricedRequests && !b.usd ? '—' : formatUsd(b.usd))

export function AiUsageTable({ usage }: { usage: AiUsage }) {
  const models = usage.byModel.filter(m => m.thisMonth.requests > 0 || m.thisMonth.cacheHits > 0)
  return (
    <>
      <AiUsageTotals usage={usage} />
      {models.length > 1 || models.some(m => m.provider) ? (
        <table className="table table-sm cl-settings-table">
          <thead>
            <tr>
              <th scope="col">This month, by model</th>
              <th scope="col">Requests</th>
              <th scope="col">Tokens in / out</th>
              <th scope="col">Est. cost</th>
            </tr>
          </thead>
          <tbody>
            {models.map(m => (
              <tr key={`${m.provider ?? ''}:${m.model}`}>
                <th scope="row" translate="no">
                  <code>{m.model}</code>
                  <span className="text-muted"> · {m.provider ? (PROVIDER_NAMES[m.provider] ?? m.provider) : 'Workers AI'}</span>
                </th>
                <td>{m.thisMonth.requests}</td>
                <td>
                  {fmtTokens(m.thisMonth.inputTokens)} / {fmtTokens(m.thisMonth.outputTokens)}
                </td>
                <td>{costCell(m.thisMonth)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  )
}

function AiUsageTotals({ usage }: { usage: AiUsage }) {
  return (
    <table className="table table-sm cl-settings-table">
      <thead>
        <tr>
          <th scope="col" />
          <th scope="col">Requests</th>
          <th scope="col">Tokens in / out</th>
          <th scope="col">Est. cost</th>
        </tr>
      </thead>
      <tbody>
        {(
          [
            ['Today', usage.today],
            ['This month', usage.thisMonth],
          ] as const
        ).map(([label, b]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td>
              {b.requests}
              {b.cacheHits ? <span className="text-muted"> (+{b.cacheHits} cached)</span> : null}
              {b.rateLimited ? <span className="text-muted"> · {b.rateLimited} rate-limited</span> : null}
            </td>
            <td>
              {fmtTokens(b.inputTokens)} / {fmtTokens(b.outputTokens)}
            </td>
            <td>
              {costCell(b)}
              {b.unpricedRequests ? (
                <span className="text-muted" title="Models missing from the price table are counted in tokens only">
                  {' '}
                  (+{b.unpricedRequests} unpriced)
                </span>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function AiUsageSetting({ id = 'aiUsage' }: { id?: string }) {
  const { usage, error, load } = useAiUsage()
  return (
    <BlockRow
      id={id}
      label="AI usage"
      description="Estimated from token counts and list prices (Workers AI includes 10,000 free neurons per day). Local models cost nothing; models without a known price show tokens only (—)."
      actions={
        <OLButton size="sm" variant="secondary" onClick={load}>
          Refresh
        </OLButton>
      }
    >
      {error ? <div className="text-muted small">Usage unavailable: {error}</div> : usage ? <AiUsageTable usage={usage} /> : <div className="text-muted small">Loading…</div>}
    </BlockRow>
  )
}

// ---------------------------------------------------------------------------
// Projects

type Folder = { id: string; name: string; path: string }

/** Dashboard folders (GET /api/cloudleaf/folders → { folders: [{ id, name, parentId }] }), as "A / B" paths. */
function useFolders() {
  const [folders, setFolders] = useState<Folder[] | null>(null)
  useEffect(() => {
    getJSON<{ folders?: { id: string; name: string; parentId: string | null }[] }>('/api/cloudleaf/folders')
      .then(body => {
        const list = body?.folders ?? []
        const byId = new Map(list.map(f => [f.id, f]))
        const pathOf = (id: string) => {
          const parts: string[] = []
          for (let f = byId.get(id), n = 0; f && n < 64; f = f.parentId ? byId.get(f.parentId) : undefined, n++) parts.unshift(f.name)
          return parts.join(' / ')
        }
        setFolders(list.map(f => ({ id: f.id, name: f.name, path: pathOf(f.id) })).sort((a, b) => a.path.localeCompare(b.path)))
      })
      .catch(() => setFolders([]))
  }, [])
  return folders
}

export function DefaultFolderSetting() {
  const { cl, setCl } = useCloudleafSettings()
  const folders = useFolders()
  const known = folders?.some(f => f.id === cl.defaultFolderId)
  return (
    <DropdownSetting
      id="defaultFolderId"
      label="Folder for new projects"
      description={folders && folders.length === 0 ? 'Create folders on the dashboard to file new projects into one automatically.' : 'New projects are filed into this dashboard folder.'}
      value={cl.defaultFolderId ?? ''}
      loading={folders === null}
      onChange={v => setCl({ defaultFolderId: v || null })}
      options={[
        { value: '', label: 'None (All projects)' },
        ...(folders ?? []).map(f => ({ value: f.id, label: f.path })),
        ...(cl.defaultFolderId && !known && folders !== null ? [{ value: cl.defaultFolderId, label: 'Unknown folder' }] : []),
      ]}
    />
  )
}
