// Ported from overleaf-cep services/document-updater/app/js/DiffCodec.js
// Copyright Overleaf. GNU Affero General Public License v3.
// Cloudleaf changes: CommonJS -> TypeScript ESM. Logic unchanged.
import DMP from 'diff-match-patch'
import type { Op } from './sharejs-text'

const dmp = new DMP()
// Do not attempt to produce a diff for more than 100ms
dmp.Diff_Timeout = 0.1

export const ADDED = 1
export const REMOVED = -1
export const UNCHANGED = 0

export function diffAsShareJsOp(before: string[], after: string[]): Op {
  const diffs = dmp.diff_main(before.join('\n'), after.join('\n'))
  dmp.diff_cleanupSemantic(diffs)

  const ops: Op = []
  let position = 0
  for (const diff of diffs) {
    const [type, content] = diff
    if (type === ADDED) {
      ops.push({ i: content, p: position })
      position += content.length
    } else if (type === REMOVED) {
      ops.push({ d: content, p: position })
    } else if (type === UNCHANGED) {
      position += content.length
    } else {
      throw new Error('Unknown type')
    }
  }
  return ops
}
