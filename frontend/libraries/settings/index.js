// Cloudleaf: the frontend build only needs `overleafModuleImports` from the
// settings (read by frontend/macros/import-overleaf-module.macro.js at babel
// time). Everything else is delivered at runtime via <meta name="ol-*"> tags
// rendered by worker/src/pages.
module.exports = require('../../web/config/settings.cloudleaf.js')
