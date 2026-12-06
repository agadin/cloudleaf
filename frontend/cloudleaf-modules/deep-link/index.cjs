// Cloudleaf module manifest (read by frontend/web/config/settings.cloudleaf.js at build time).
// deep-link: jump to `#cl-line=<n>` after the editor opens a doc (dashboard master-search hits link to
// `/project/:id?doc=<docId>#cl-line=<n>`; Overleaf's own `?doc=` deep link opens the doc).
module.exports = {
  moduleImports: {
    sourceEditorExtensions: ['./frontend/extension.ts'],
  },
}
