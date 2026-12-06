/**
 * Every category and setting of the /settings view. Search (util/search.ts) matches a setting's
 * label, description and keywords; `render` draws it (inside its category or in search results).
 */
import type { ReactNode } from 'react'
import type { SearchableCategory, SearchableSetting } from './util/search'
import { AccountEmail, AccountName, AccountPassword, AccountSignOut, AccountUsers } from './components/sections/account'
import { readJsonMeta } from './util/meta'
import {
  AutoCloseBracketsSetting,
  AutoCompleteSetting,
  BreadcrumbsSetting,
  CodeCheckSetting,
  DarkModePdfSetting,
  EditorThemeSetting,
  FloatingMenuSetting,
  FontFamilySetting,
  FontSizeSetting,
  KeybindingsSetting,
  LineHeightSetting,
  MathPreviewSetting,
  NonBlinkingCursorSetting,
  OverallThemeSetting,
  PdfViewerSetting,
  ReferencesSearchSetting,
  SpellCheckLanguageSetting,
} from './components/sections/appearance-editor'
import { DictionarySetting } from './components/sections/dictionary'
import {
  AiInlineModeSetting,
  AiModelsSetting,
  AiUsageSetting,
  CompileTimeoutSetting,
  ContainerIdleSetting,
  DefaultCompilerSetting,
  DefaultFolderSetting,
  DraftDefaultSetting,
  StopOnFirstErrorSetting,
  TexLiveSetting,
} from './components/sections/compiler-ai-projects'
import { AiProvidersSetting } from './components/sections/ai-providers'
import { BackupsSetting, GitHubAccountSetting, GitHubProjectsSetting } from './components/sections/github-backups'
import { SHORTCUT_GROUPS, ShortcutGroupBlock } from './components/sections/shortcuts'
import {
  AboutLicenseSetting,
  AboutLinksSetting,
  AboutVersionSetting,
  UsageAiSetting,
  UsageCompileSetting,
  UsageStorageSetting,
  UsageSummarySetting,
} from './components/sections/usage-about'

export type CategoryDef = SearchableCategory & { icon: string; description: string }
export type SettingDef = SearchableSetting & { render: () => ReactNode; when?: () => boolean }

// settings that only exist in one auth mode (server payload in the ol-cloudleafSettings meta)
const authInfo = () => readJsonMeta<{ info?: { authMode?: string; isAdmin?: boolean } }>('ol-cloudleafSettings')?.info
const passwordMode = () => authInfo()?.authMode === 'password'
const passwordAdmin = () => passwordMode() && !!authInfo()?.isAdmin

export const CATEGORIES: CategoryDef[] = [
  { id: 'account', title: 'Account', icon: 'person', description: 'Your profile and sign-in.', keywords: ['profile', 'user'] },
  { id: 'appearance', title: 'Appearance', icon: 'palette', description: 'Theme, editor colours, fonts and the PDF viewer.', keywords: ['look', 'display'] },
  { id: 'editor', title: 'Editor', icon: 'edit_note', description: 'How the code editor behaves while you type.', keywords: ['typing', 'code'] },
  { id: 'compiler', title: 'Compiler', icon: 'build', description: 'Compiler defaults and the compile container.', keywords: ['latex', 'pdf', 'build'] },
  { id: 'ai', title: 'AI', icon: 'auto_awesome', description: 'Cloudleaf AI: inline suggestions, AI edits and chat.', keywords: ['assistant', 'workers ai', 'llm', 'openai', 'anthropic', 'ollama'] },
  { id: 'github', title: 'GitHub', icon: 'commit', description: 'Push projects to GitHub repositories.', keywords: ['git', 'sync', 'repository'] },
  { id: 'backups', title: 'Backups', icon: 'backup', description: 'Encrypted backups of all your projects.', keywords: ['restore', 'archive', 'encryption'] },
  { id: 'projects', title: 'Projects', icon: 'folder', description: 'Defaults for new projects.', keywords: ['new project', 'dashboard'] },
  { id: 'keyboard', title: 'Keyboard shortcuts', icon: 'keyboard', description: 'Hotkeys in the editor (read-only).', keywords: ['hotkeys', 'keys', 'shortcuts'] },
  { id: 'usage', title: 'Usage & costs', icon: 'monitoring', description: 'AI tokens, compile time and storage, with cost estimates.', keywords: ['billing', 'cost', 'price', 'storage'] },
  { id: 'about', title: 'About', icon: 'info', description: 'Version, license and links.', keywords: ['version', 'license'] },
]

const ALL_SETTINGS: SettingDef[] = [
  // Account
  { id: 'accountName', category: 'account', label: 'Name', description: 'First and last name shown on history, chat and comments', keywords: ['first name', 'last name', 'profile'], render: () => <AccountName /> },
  { id: 'accountEmail', category: 'account', label: 'Email', description: 'Your login identity', keywords: ['address', 'login', 'access'], render: () => <AccountEmail /> },
  { id: 'accountPassword', category: 'account', label: 'Password', description: 'Change your password', keywords: ['password', 'security', 'login'], render: () => <AccountPassword />, when: passwordMode },
  { id: 'accountUsers', category: 'account', label: 'Users', description: 'Invite users, reset links, remove access', keywords: ['invite', 'admin', 'users', 'reset password', 'members'], render: () => <AccountUsers />, when: passwordAdmin },
  { id: 'accountSignOut', category: 'account', label: 'Sign out', description: 'End your session on this device', keywords: ['log out', 'logout', 'sign off'], render: () => <AccountSignOut /> },
  // Appearance
  { id: 'overallTheme', category: 'appearance', label: 'Theme', description: 'Light, dark or system', keywords: ['dark mode', 'light mode', 'system', 'colour', 'color'], render: () => <OverallThemeSetting /> },
  { id: 'editorTheme', category: 'appearance', label: 'Editor theme', description: 'Code editor colour scheme', keywords: ['syntax', 'colour scheme', 'color', 'monokai', 'dracula', 'textmate'], render: () => <EditorThemeSetting /> },
  { id: 'fontSize', category: 'appearance', label: 'Font size', description: 'Code editor font size', keywords: ['text size', 'zoom', 'px'], render: () => <FontSizeSetting /> },
  { id: 'fontFamily', category: 'appearance', label: 'Font family', description: 'Code editor font', keywords: ['typeface', 'monaco', 'lucida', 'dyslexic'], render: () => <FontFamilySetting /> },
  { id: 'lineHeight', category: 'appearance', label: 'Line height', description: 'Spacing between lines', keywords: ['line spacing', 'compact', 'wide'], render: () => <LineHeightSetting /> },
  { id: 'pdfViewer', category: 'appearance', label: 'PDF viewer', description: 'Built-in PDF.js or the browser viewer', keywords: ['preview', 'synctex', 'pdf.js'], render: () => <PdfViewerSetting /> },
  { id: 'darkModePdf', category: 'appearance', label: 'Dark mode PDF', description: 'Invert PDF colours in dark mode', keywords: ['invert', 'preview'], render: () => <DarkModePdfSetting /> },
  // Editor
  { id: 'autoComplete', category: 'editor', label: 'Auto-complete', description: 'Suggest commands, environments, labels and citations', keywords: ['autocomplete', 'intellisense', 'suggestions'], render: () => <AutoCompleteSetting /> },
  { id: 'autoPairDelimiters', category: 'editor', label: 'Auto-close brackets', description: 'Insert matching closing brackets', keywords: ['brackets', 'braces', 'parentheses', 'pair', 'delimiters'], render: () => <AutoCloseBracketsSetting /> },
  { id: 'syntaxValidation', category: 'editor', label: 'Code check', description: 'Flag LaTeX syntax problems while you type', keywords: ['lint', 'linter', 'syntax', 'validation', 'errors'], render: () => <CodeCheckSetting /> },
  { id: 'mode', category: 'editor', label: 'Keybindings', description: 'Vim or Emacs emulation', keywords: ['vim', 'emacs', 'key bindings', 'keymap'], render: () => <KeybindingsSetting /> },
  { id: 'spellCheckLanguage', category: 'editor', label: 'Spell-check language', description: 'Default spelling language for new projects', keywords: ['spelling', 'spellcheck', 'dictionary', 'language', 'english'], render: () => <SpellCheckLanguageSetting /> },
  { id: 'dictionary', category: 'editor', label: 'Dictionary', description: 'Words the spell checker accepts', keywords: ['spelling', 'learned words', 'custom words', 'add word', 'remove word'], render: () => <DictionarySetting /> },
  { id: 'mathPreview', category: 'editor', label: 'Equation preview', description: 'Rendered preview of the equation under the cursor', keywords: ['math', 'mathjax', 'formula'], render: () => <MathPreviewSetting /> },
  { id: 'referencesSearchMode', category: 'editor', label: 'Reference search', description: 'How citation autocompletion searches', keywords: ['cite', 'bibliography', 'bibtex'], render: () => <ReferencesSearchSetting /> },
  { id: 'breadcrumbs', category: 'editor', label: 'Breadcrumbs', description: 'Section path above the editor', keywords: ['outline', 'navigation'], render: () => <BreadcrumbsSetting /> },
  { id: 'floatingMenu', category: 'editor', label: 'Selection toolbar', description: 'Formatting and AI edit toolbar on selected text', keywords: ['floating menu', 'bold', 'italic'], render: () => <FloatingMenuSetting /> },
  { id: 'nonBlinkingCursor', category: 'editor', label: 'Non-blinking cursor', description: 'Keep the text cursor steady', keywords: ['caret', 'blink', 'accessibility'], render: () => <NonBlinkingCursorSetting /> },
  // Compiler
  { id: 'defaultCompiler', category: 'compiler', label: 'Default compiler', description: 'Compiler for new projects', keywords: ['pdflatex', 'xelatex', 'lualatex', 'latex', 'engine'], render: () => <DefaultCompilerSetting /> },
  { id: 'texLiveImage', category: 'compiler', label: 'TeX Live version', description: 'Fixed compile image', keywords: ['texlive', '2025', 'image', 'distribution'], render: () => <TexLiveSetting /> },
  { id: 'compileTimeoutS', category: 'compiler', label: 'Compile timeout', description: 'Stop compiles that run longer than this', keywords: ['time limit', 'seconds', 'minutes'], render: () => <CompileTimeoutSetting /> },
  { id: 'containerIdleMs', category: 'compiler', label: 'Keep compiler awake', description: 'Container idle timeout after the last compile', keywords: ['idle', 'sleep', 'container', 'cold start', 'warm'], render: () => <ContainerIdleSetting /> },
  { id: 'draftDefault', category: 'compiler', label: 'Draft mode by default', description: 'Compile in draft mode unless chosen otherwise', keywords: ['draft', 'fast compile', 'images'], render: () => <DraftDefaultSetting /> },
  { id: 'stopOnFirstErrorDefault', category: 'compiler', label: 'Stop on first error by default', description: 'Stop compiling at the first error', keywords: ['halt', 'errors'], render: () => <StopOnFirstErrorSetting /> },
  // AI
  { id: 'aiInlineMode', category: 'ai', label: 'Inline suggestions', description: 'Ghost-text completions: Off, Code & math, Everywhere', keywords: ['autocomplete', 'copilot', 'ghost text', 'completion'], render: () => <AiInlineModeSetting /> },
  { id: 'aiProviders', category: 'ai', label: 'Providers', description: 'AI service per feature: Workers AI, OpenAI-compatible (incl. Ollama, LM Studio) or Anthropic', keywords: ['provider', 'openai', 'anthropic', 'claude', 'ollama', 'lm studio', 'openrouter', 'groq', 'api key', 'local model', 'base url'], render: () => <AiProvidersSetting /> },
  { id: 'aiModels', category: 'ai', label: 'Deployment models', description: 'Default models set by the deployment', keywords: ['model', 'llm', 'deepseek', 'glm'], render: () => <AiModelsSetting /> },
  { id: 'aiUsage', category: 'ai', label: 'AI usage', description: 'Tokens and estimated cost today and this month', keywords: ['usage', 'tokens', 'cost', 'meter', '$'], render: () => <AiUsageSetting /> },
  // GitHub
  { id: 'githubAccount', category: 'github', label: 'GitHub account', description: 'Link or unlink a personal access token', keywords: ['token', 'pat', 'link', 'unlink', 'git'], render: () => <GitHubAccountSetting /> },
  { id: 'githubProjects', category: 'github', label: 'Linked projects', description: 'Projects pushed to GitHub repositories', keywords: ['repository', 'push', 'sync', 'schedule'], render: () => <GitHubProjectsSetting /> },
  // Backups
  { id: 'backups', category: 'backups', label: 'Encrypted backups', description: 'Back up all projects to GitHub, encrypted', keywords: ['backup', 'restore', 'key', 'recovery', 'clbak', 'schedule'], render: () => <BackupsSetting /> },
  // Projects
  { id: 'defaultFolderId', category: 'projects', label: 'Folder for new projects', description: 'Dashboard folder new projects are filed into', keywords: ['folder', 'organize', 'default'], render: () => <DefaultFolderSetting /> },
  { id: 'newProjectCompiler', category: 'projects', label: 'Compiler for new projects', description: 'Same as Compiler → Default compiler', keywords: ['pdflatex', 'xelatex', 'lualatex'], render: () => <DefaultCompilerSetting id="newProjectCompiler" forNewProjects /> },
  // Keyboard shortcuts
  ...SHORTCUT_GROUPS.map<SettingDef>(g => ({
    id: g.id,
    category: 'keyboard',
    label: g.title === 'Cloudleaf AI' ? 'Cloudleaf AI shortcuts' : `${g.title} shortcuts`,
    description: g.description,
    keywords: g.items.flatMap(([combo, desc]) => [desc, combo]),
    render: () => <ShortcutGroupBlock group={g} />,
  })),
  // Usage & costs
  { id: 'usageSummary', category: 'usage', label: 'Estimated costs', description: 'Today and this month', keywords: ['cost', 'price', 'billing', '$', 'dollars'], render: () => <UsageSummarySetting /> },
  { id: 'usageAi', category: 'usage', label: 'AI usage', description: 'AI tokens and cost per provider', keywords: ['tokens', 'requests'], render: () => <UsageAiSetting /> },
  { id: 'usageCompile', category: 'usage', label: 'Compile container', description: 'Compile time, cold starts and estimated container cost', keywords: ['container', 'cpu', 'memory', 'compiles'], render: () => <UsageCompileSetting /> },
  { id: 'usageStorage', category: 'usage', label: 'Storage', description: 'R2 files and D1 database size', keywords: ['r2', 'd1', 'disk', 'space', 'bytes', 'size'], render: () => <UsageStorageSetting /> },
  // About
  { id: 'aboutVersion', category: 'about', label: 'Version', description: 'Cloudleaf version and TeX Live', keywords: ['release', 'build'], render: () => <AboutVersionSetting /> },
  { id: 'aboutLicense', category: 'about', label: 'License', description: 'Free software under AGPL-3.0, based on Overleaf; source code link', keywords: ['agpl', 'source code', 'overleaf', 'open source', 'github'], render: () => <AboutLicenseSetting /> },
  { id: 'aboutLinks', category: 'about', label: 'Links', description: 'Upstream projects and documentation', keywords: ['github', 'documentation', 'help'], render: () => <AboutLinksSetting /> },
]

export const SETTINGS: SettingDef[] = ALL_SETTINGS.filter(s => !s.when || s.when())
