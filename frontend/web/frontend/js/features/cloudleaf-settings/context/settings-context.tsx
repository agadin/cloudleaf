/**
 * State for the /settings view: Overleaf user settings (ol-userSettings → POST /user/settings, shared
 * with UserSettingsProvider so the page theme follows immediately) and Cloudleaf settings
 * (ol-cloudleafSettings → POST /api/cloudleaf/settings).
 */
import { createContext, FC, PropsWithChildren, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { postJSON } from '@/infrastructure/fetch-json'
import { useUserSettingsContext } from '@/shared/context/user-settings-context'
import type { UserSettings } from '../../../../../types/user-settings'
import { readJsonMeta } from '../util/meta'

export type AiInlineMode = 'off' | 'code-math' | 'everywhere'
export type Compiler = 'pdflatex' | 'latex' | 'xelatex' | 'lualatex'

export interface CloudleafSettings {
  aiInlineMode: AiInlineMode
  defaultCompiler: Compiler
  compileTimeoutS: number
  containerIdleMs: number | null
  draftDefault: boolean
  stopOnFirstErrorDefault: boolean
  defaultFolderId: string | null
}

export interface SettingsInfo {
  version: string
  texLiveImage: string
  compilerIdleDefaultMs: number
  models: Record<string, string>
  aiGateway: boolean
  signOutUrl: string
  accessProtected: boolean
  /** 'access' (Cloudflare Access) | 'password' (built-in login) */
  authMode?: 'access' | 'password'
  /** password mode: may manage users at /admin/users */
  isAdmin?: boolean
  /** AGPL §13 source link */
  sourceUrl?: string
}

export interface SettingsPayload {
  settings: CloudleafSettings
  defaults: CloudleafSettings
  spellCheckLanguage: string
  info: SettingsInfo
}

export type SaveState = { state: 'idle' | 'saving' | 'saved' | 'error'; message?: string }

type Ctx = {
  userSettings: UserSettings
  cl: CloudleafSettings
  info: SettingsInfo
  defaults: CloudleafSettings
  spellCheckLanguage: string
  saveState: SaveState
  setUserSetting: <K extends keyof UserSettings>(key: K, value: UserSettings[K]) => Promise<void>
  setSpellCheckLanguage: (lang: string) => Promise<void>
  setCl: (patch: Partial<CloudleafSettings>) => Promise<void>
  saveProfile: (firstName: string, lastName: string) => Promise<void>
}

const SettingsContext = createContext<Ctx | undefined>(undefined)

const FALLBACK: SettingsPayload = {
  settings: {
    aiInlineMode: 'code-math',
    defaultCompiler: 'pdflatex',
    compileTimeoutS: 240,
    containerIdleMs: null,
    draftDefault: false,
    stopOnFirstErrorDefault: false,
    defaultFolderId: null,
  },
  defaults: {
    aiInlineMode: 'code-math',
    defaultCompiler: 'pdflatex',
    compileTimeoutS: 240,
    containerIdleMs: null,
    draftDefault: false,
    stopOnFirstErrorDefault: false,
    defaultFolderId: null,
  },
  spellCheckLanguage: 'en_US',
  info: {
    version: '',
    texLiveImage: 'TeX Live 2025',
    compilerIdleDefaultMs: 300000,
    models: {},
    aiGateway: false,
    signOutUrl: '/cdn-cgi/access/logout',
    accessProtected: true,
  },
}

const AI_LOCAL_KEY = 'cloudleaf.ai.inlineMode'

const errorMessage = (err: any) => err?.data?.message || err?.message || 'Could not save'

export const CloudleafSettingsProvider: FC<PropsWithChildren> = ({ children }) => {
  const { userSettings, setUserSettings } = useUserSettingsContext()
  const [payload] = useState<SettingsPayload>(() => readJsonMeta<SettingsPayload>('ol-cloudleafSettings') ?? FALLBACK)
  const [cl, setClState] = useState<CloudleafSettings>(() => ({ ...FALLBACK.settings, ...payload.settings }))
  const [spellCheckLanguage, setSpell] = useState(payload.spellCheckLanguage)
  const [saveState, setSaveState] = useState<SaveState>({ state: 'idle' })
  const seq = useRef(0)

  const track = useCallback(async (p: Promise<unknown>, revert: () => void) => {
    const n = ++seq.current
    setSaveState({ state: 'saving' })
    try {
      await p
      if (n === seq.current) setSaveState({ state: 'saved' })
    } catch (err) {
      revert()
      setSaveState({ state: 'error', message: errorMessage(err) })
    }
  }, [])

  const setUserSetting = useCallback<Ctx['setUserSetting']>(
    (key, value) => {
      const prev = userSettings[key]
      setUserSettings(s => ({ ...s, [key]: value }))
      return track(postJSON('/user/settings', { body: { [key]: value } }), () => setUserSettings(s => ({ ...s, [key]: prev })))
    },
    [userSettings, setUserSettings, track]
  )

  const setSpellCheckLanguage = useCallback(
    (lang: string) => {
      const prev = spellCheckLanguage
      setSpell(lang)
      return track(postJSON('/user/settings', { body: { spellCheckLanguage: lang } }), () => setSpell(prev))
    },
    [spellCheckLanguage, track]
  )

  const setCl = useCallback(
    (patch: Partial<CloudleafSettings>) => {
      const prev = cl
      setClState(s => ({ ...s, ...patch }))
      if (patch.aiInlineMode) {
        try {
          window.localStorage.setItem(AI_LOCAL_KEY, patch.aiInlineMode)
        } catch {
          // storage disabled
        }
      }
      return track(
        postJSON<{ settings: CloudleafSettings }>('/api/cloudleaf/settings', { body: patch as Record<string, unknown> }).then(r =>
          setClState(r.settings)
        ),
        () => setClState(prev)
      )
    },
    [cl, track]
  )

  const saveProfile = useCallback(
    (firstName: string, lastName: string) =>
      track(postJSON('/user/settings', { body: { first_name: firstName, last_name: lastName } }), () => {}),
    [track]
  )

  // The AI inline mode used to live only in localStorage: migrate a non-default local choice once.
  const migrated = useRef(false)
  useEffect(() => {
    if (migrated.current) return
    migrated.current = true
    let local: string | null = null
    try {
      local = window.localStorage.getItem(AI_LOCAL_KEY)
    } catch {
      local = null
    }
    const modes: AiInlineMode[] = ['off', 'code-math', 'everywhere']
    const def = (payload.defaults ?? FALLBACK.defaults).aiInlineMode
    if (local && modes.includes(local as AiInlineMode) && local !== cl.aiInlineMode && cl.aiInlineMode === def) {
      setCl({ aiInlineMode: local as AiInlineMode })
    }
  }, [cl.aiInlineMode, payload.defaults, setCl])

  const value = useMemo<Ctx>(
    () => ({
      userSettings,
      cl,
      info: { ...FALLBACK.info, ...payload.info },
      defaults: payload.defaults ?? FALLBACK.defaults,
      spellCheckLanguage,
      saveState,
      setUserSetting,
      setSpellCheckLanguage,
      setCl,
      saveProfile,
    }),
    [userSettings, cl, payload, spellCheckLanguage, saveState, setUserSetting, setSpellCheckLanguage, setCl, saveProfile]
  )

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>
}

export function useCloudleafSettings() {
  const ctx = useContext(SettingsContext)
  if (!ctx) throw new Error('useCloudleafSettings must be used inside CloudleafSettingsProvider')
  return ctx
}
