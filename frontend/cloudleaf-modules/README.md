# Cloudleaf frontend modules

Each directory here is a frontend module that plugs into Overleaf's
`importOverleafModules('<key>')` macro, the same way `services/web/modules/*`
do upstream.

    cloudleaf-modules/<name>/index.{cjs,js,mjs,json}   (Node-loadable manifest)

    module.exports = {
      moduleImports: {
        sourceEditorExtensions: ['./frontend/extension.ts'],   // export const extension = (options) => Extension
        sourceEditorToolbarEndButtons: ['./frontend/button.tsx'], // export default Component
        mainEditorLayoutModals: ['./frontend/modal.tsx'],         // export default Component
      },
    }

- Paths are relative to the module directory (or absolute). The manifest is
  `require`d at build time by `frontend/web/config/settings.cloudleaf.js`;
  keep it free of TS/JSX.
- Keys and the export shape each one expects: see the call sites, e.g.
  `grep -rn "importOverleafModules('" frontend/web/frontend/js`. Full key list
  in `frontend/web/config/settings.cloudleaf.js`. A new key is accepted
  (added to the settings) but only does something if code reads it.
- Module code is compiled with the web babel config; `@/…` (web/frontend/js),
  `@ol-types/…`, `@modules/…` aliases work, plus `@cloudleaf-modules/…`.
- Rebuild after changing a manifest (`cd frontend && yarn build`); the babel
  cache is invalidated automatically.
- `placeholder/` is a minimal example (adds `data-cloudleaf-modules` to the
  CodeMirror root).
- `deep-link/` — `/project/:id?doc=<docId>#cl-line=<n>` jumps to line n (dashboard
  master-search hits).
