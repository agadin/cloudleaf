/**
 * Settings → Compiler defaults for the editor's per-project "Draft mode" / "Stop on first error"
 * toggles (frontend/PATCHES.md: local-compile-context.tsx). A value the user already chose for a
 * project (localStorage `draft:<id>` / `stop_on_first_error:<id>`) still wins.
 */
import { readJsonMeta } from './util/meta'

type Defaults = { draft?: boolean; stopOnFirstError?: boolean }

export function cloudleafCompileDefault(key: keyof Defaults): boolean {
  return Boolean(readJsonMeta<Defaults>('ol-cloudleafCompileDefaults')?.[key])
}
