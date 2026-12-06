// Bridge to the vendored overleaf-editor-core (CommonJS, frontend/libraries/overleaf-editor-core).
// Lives in a dot-directory on purpose: tsc's `worker/src/**/*` include glob skips dot-dirs, and imports of
// './.editor-core/index.js' resolve to the sibling index.d.ts, so tsc never type-checks the vendored
// sources (they carry `// @ts-check` with types that do not resolve here). esbuild/vite bundle this file normally.
import core from '../../../../frontend/libraries/overleaf-editor-core/index.js'
import fileTreeDiff from '../../../../frontend/libraries/overleaf-editor-core/lib/file_tree_diff.js'

export const Blob = core.Blob
export const BlobStoreBase = core.BlobStoreBase
export const Change = core.Change
export const Chunk = core.Chunk
export const File = core.File
export const Snapshot = core.Snapshot
export const TextOperation = core.TextOperation
export const InsertOp = core.InsertOp
export const RemoveOp = core.RemoveOp
export const RetainOp = core.RetainOp
export const buildFileTreeDiff = fileTreeDiff.buildFileTreeDiff
