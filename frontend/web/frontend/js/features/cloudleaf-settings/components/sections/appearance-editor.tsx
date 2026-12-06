/** Appearance + Editor categories: Overleaf's per-user editor preferences (POST /user/settings). */
import getMeta from '@/utils/meta'
import { useEditorThemesOptionGroups } from '@/features/ide-settings/hooks/use-editor-theme-option-groups'
import type { UserSettings } from '../../../../../../types/user-settings'
import { DropdownSetting, ToggleSetting } from '../controls'
import { useCloudleafSettings } from '../../context/settings-context'

function useSetting<K extends keyof UserSettings>(key: K) {
  const { userSettings, setUserSetting } = useCloudleafSettings()
  return [userSettings[key], (v: UserSettings[K]) => setUserSetting(key, v)] as const
}

export function OverallThemeSetting() {
  const [value, set] = useSetting('overallTheme')
  return (
    <DropdownSetting
      id="overallTheme"
      label="Theme"
      description="Light, dark, or follow your system setting. Applies to the dashboard, editor and this page."
      value={value}
      onChange={v => set(v as UserSettings['overallTheme'])}
      options={[
        { value: 'system', label: 'System' },
        { value: 'light-', label: 'Light' },
        { value: '', label: 'Dark' },
      ]}
    />
  )
}

export function EditorThemeSetting() {
  const { userSettings } = useCloudleafSettings()
  const optgroups = useEditorThemesOptionGroups()
  const [theme, setTheme] = useSetting('editorTheme')
  const [light, setLight] = useSetting('editorLightTheme')
  const [dark, setDark] = useSetting('editorDarkTheme')
  if (userSettings.overallTheme === 'system') {
    return (
      <>
        <DropdownSetting id="editorLightTheme" label="Editor theme (light mode)" description="Code editor colour scheme when your system is in light mode." optgroups={optgroups} value={light} onChange={setLight} translateOptions="no" width="wide" />
        <DropdownSetting id="editorDarkTheme" label="Editor theme (dark mode)" description="Code editor colour scheme when your system is in dark mode." optgroups={optgroups} value={dark} onChange={setDark} translateOptions="no" width="wide" />
      </>
    )
  }
  return <DropdownSetting id="editorTheme" label="Editor theme" description="Code editor colour scheme." optgroups={optgroups} value={theme} onChange={setTheme} translateOptions="no" width="wide" />
}

export function FontSizeSetting() {
  const [value, set] = useSetting('fontSize')
  return (
    <DropdownSetting<number>
      id="fontSize"
      label="Font size"
      description="Code editor font size."
      value={value}
      onChange={set}
      options={[10, 11, 12, 13, 14, 16, 18, 20, 22, 24].map(n => ({ value: n, label: `${n}px` }))}
    />
  )
}

export function FontFamilySetting() {
  const [value, set] = useSetting('fontFamily')
  return (
    <DropdownSetting
      id="fontFamily"
      label="Font family"
      description="Code editor font."
      value={value}
      onChange={set}
      options={[
        { value: 'monaco', label: 'Monaco / Menlo / Consolas' },
        { value: 'lucida', label: 'Lucida / Source Code Pro' },
        { value: 'opendyslexicmono', label: 'OpenDyslexic Mono' },
      ]}
    />
  )
}

export function LineHeightSetting() {
  const [value, set] = useSetting('lineHeight')
  return (
    <DropdownSetting
      id="lineHeight"
      label="Line height"
      description="Spacing between lines in the code editor."
      value={value}
      onChange={set}
      options={[
        { value: 'compact', label: 'Compact' },
        { value: 'normal', label: 'Normal' },
        { value: 'wide', label: 'Wide' },
      ]}
    />
  )
}

export function PdfViewerSetting() {
  const [value, set] = useSetting('pdfViewer')
  return (
    <DropdownSetting
      id="pdfViewer"
      label="PDF viewer"
      description="The built-in viewer supports SyncTeX (jump between source and PDF); the browser viewer uses your browser's PDF plugin."
      value={value}
      onChange={v => set(v as UserSettings['pdfViewer'])}
      options={[
        { value: 'pdfjs', label: 'Built-in (PDF.js)' },
        { value: 'native', label: 'Browser' },
      ]}
    />
  )
}

export function DarkModePdfSetting() {
  const [value, set] = useSetting('darkModePdf')
  return <ToggleSetting id="darkModePdf" label="Dark mode PDF" description="Invert PDF colours in the preview when the editor is dark." checked={value} onChange={set} />
}

// ---------------------------------------------------------------------------
// Editor

function BoolSetting({ k, label, description }: { k: 'autoComplete' | 'autoPairDelimiters' | 'syntaxValidation' | 'mathPreview' | 'breadcrumbs' | 'nonBlinkingCursor' | 'floatingMenu' | 'editorTabs'; label: string; description: string }) {
  const [value, set] = useSetting(k)
  return <ToggleSetting id={k} label={label} description={description} checked={Boolean(value)} onChange={v => set(v as never)} />
}

export const AutoCompleteSetting = () => <BoolSetting k="autoComplete" label="Auto-complete" description="Suggest LaTeX commands, environments, labels and citations as you type." />
export const AutoCloseBracketsSetting = () => <BoolSetting k="autoPairDelimiters" label="Auto-close brackets" description="Insert the matching closing bracket, brace or $ automatically." />
export const CodeCheckSetting = () => <BoolSetting k="syntaxValidation" label="Code check" description="Flag LaTeX syntax problems (unbalanced environments, etc.) while you type." />
export const MathPreviewSetting = () => <BoolSetting k="mathPreview" label="Equation preview" description="Show a rendered preview of the equation under the cursor." />
export const BreadcrumbsSetting = () => <BoolSetting k="breadcrumbs" label="Breadcrumbs" description="Show the section path of the cursor above the editor." />
export const NonBlinkingCursorSetting = () => <BoolSetting k="nonBlinkingCursor" label="Non-blinking cursor" description="Keep the text cursor steady." />
export const FloatingMenuSetting = () => <BoolSetting k="floatingMenu" label="Selection toolbar" description="Show the formatting / AI edit toolbar when text is selected." />

export function KeybindingsSetting() {
  const [value, set] = useSetting('mode')
  return (
    <DropdownSetting
      id="mode"
      label="Keybindings"
      description="Work in Vim or Emacs emulation mode."
      value={value === 'none' ? 'default' : value}
      onChange={v => set(v as UserSettings['mode'])}
      options={[
        { value: 'default', label: 'None' },
        { value: 'vim', label: 'Vim' },
        { value: 'emacs', label: 'Emacs' },
      ]}
    />
  )
}

export function ReferencesSearchSetting() {
  const [value, set] = useSetting('referencesSearchMode')
  return (
    <DropdownSetting
      id="referencesSearchMode"
      label="Reference search"
      description="How \cite autocompletion searches your bibliography."
      value={value}
      onChange={v => set(v as UserSettings['referencesSearchMode'])}
      options={[
        { value: 'advanced', label: 'Advanced (author, title, year…)' },
        { value: 'simple', label: 'Simple (citation key)' },
      ]}
    />
  )
}

export function SpellCheckLanguageSetting() {
  const { spellCheckLanguage, setSpellCheckLanguage } = useCloudleafSettings()
  const languages = (getMeta('ol-languages') ?? []) as { code: string; name: string; dic?: string }[]
  return (
    <DropdownSetting
      id="spellCheckLanguage"
      label="Spell-check language"
      description="Default for new projects (each project can override it in the editor's settings)."
      value={spellCheckLanguage}
      onChange={setSpellCheckLanguage}
      options={[{ value: '', label: 'Off' }, ...languages.map(l => ({ value: l.code, label: l.name }))]}
    />
  )
}
