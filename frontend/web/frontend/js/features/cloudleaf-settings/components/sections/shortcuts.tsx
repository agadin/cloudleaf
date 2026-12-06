/** Keyboard shortcuts (read-only): Overleaf editor hotkeys + Cloudleaf AI keys. */
import { BlockRow, Kbd } from '../controls'

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const mod = isMac ? '⌘' : 'Ctrl'
const alt = isMac ? '⌥' : 'Alt'

export type ShortcutGroup = { id: string; title: string; description?: string; items: [string, string][] }

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    id: 'shortcutsAi',
    title: 'Cloudleaf AI',
    description: 'Inline suggestions and AI edits in the code editor.',
    items: [
      ['Tab', 'Accept the inline suggestion'],
      ['Esc', 'Dismiss the inline suggestion'],
      [`${mod} + →`, 'Accept the next word of the suggestion'],
      [`${alt} + \\`, 'Ask for a suggestion now (works even when inline mode is Off)'],
      [`${mod} + K`, 'Open AI edit for the selection or cursor'],
    ],
  },
  {
    id: 'shortcutsCommon',
    title: 'Common',
    items: [
      [`${mod} + Enter`, 'Compile'],
      [`${mod} + S`, 'Compile (save)'],
      [`${mod} + F`, 'Find and replace'],
      [`${mod} + Z`, 'Undo'],
      [`${mod} + Y`, 'Redo'],
      [`${mod} + P`, 'Command palette'],
    ],
  },
  {
    id: 'shortcutsNavigation',
    title: 'Navigation',
    items: [
      [`${mod} + Home`, 'Beginning of document'],
      [`${mod} + End`, 'End of document'],
      [`${mod} + Shift + L`, 'Go to line'],
    ],
  },
  {
    id: 'shortcutsEditing',
    title: 'Editing',
    items: [
      [`${mod} + /`, 'Toggle comment'],
      [`${mod} + D`, 'Delete current line'],
      [`${mod} + A`, 'Select all'],
      ['Ctrl + U', 'To uppercase'],
      ['Ctrl + Shift + U', 'To lowercase'],
      ['Tab', 'Indent selection'],
      [`${mod} + B`, 'Bold text'],
      [`${mod} + I`, 'Italic text'],
    ],
  },
  {
    id: 'shortcutsAutocomplete',
    title: 'Autocomplete',
    items: [
      ['Ctrl + Space', 'Open the autocomplete menu / search references'],
      ['Up / Down', 'Select a candidate'],
      ['Enter / Tab', 'Insert the candidate'],
    ],
  },
  {
    id: 'shortcutsReview',
    title: 'Review',
    items: [
      [`${mod} + J`, 'Toggle review panel'],
      [`${mod} + Shift + A`, 'Toggle track changes'],
      [`${mod} + Shift + C`, 'Add a comment'],
    ],
  },
  {
    id: 'shortcutsSettings',
    title: 'This page',
    items: [
      ['/', 'Search settings'],
      ['Esc', 'Clear the search'],
    ],
  },
]

export function ShortcutGroupBlock({ group }: { group: ShortcutGroup }) {
  return (
    <BlockRow id={group.id} label={group.title} description={group.description}>
      <dl className="cl-shortcuts">
        {group.items.map(([combo, desc]) => (
          <div key={combo + desc} className="cl-shortcut">
            <dt>
              <Kbd combo={combo} />
            </dt>
            <dd>{desc}</dd>
          </div>
        ))}
      </dl>
    </BlockRow>
  )
}
