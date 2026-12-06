// Cloudleaf AI module manifest (read by frontend/web/config/settings.cloudleaf.js at build time).
// Paths are relative to this directory. See README.md.
module.exports = {
  moduleImports: {
    // export const extension = (options) => Extension   (ghost text, Tab/Esc/Alt-\, Mod-k)
    sourceEditorExtensions: ['./extension.ts'],
    // export default Component — AI command popup + command-registry entries
    mainEditorLayoutModals: ['./components/ai-command-controller.tsx'],
    // export default Component({ logEntry, id }) — "Fix with AI" on error log entries
    pdfLogEntryHeaderActionComponents: ['./components/fix-error-button.tsx'],
    // export default () => SettingsSection | null — mode selector + usage meter
    settingsModalEditorTabSections: ['./components/settings-section.tsx'],
    // export default Component — "AI edit" button on the selection floating menu
    editorFloatingMenuActions: ['./components/floating-menu-action.tsx'],
    // export default RailElement — "AI assistant" chat panel tab in the editor's left rail
    railEntries: ['./components/chat/rail-entry.tsx'],
  },
}
