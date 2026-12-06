/**
 * Webpack manifest access. The manifest (frontend/dist/manifest.json, written by
 * webpack-assets-manifest) is fetched from the ASSETS binding at runtime and
 * memoised per isolate: assets and Worker code are deployed together, so it can
 * never go stale within an isolate. This keeps `tsc`/tests independent of
 * whether the frontend has been built.
 */
export interface WebpackManifest {
  entrypoints: Record<string, { assets: { js?: string[]; css?: string[] } }>
  [file: string]: unknown
}

let cached: Promise<WebpackManifest> | null = null

export function loadManifest(assets: Fetcher): Promise<WebpackManifest> {
  if (!cached) {
    cached = (async () => {
      const res = await assets.fetch(new Request('https://assets.local/manifest.json'))
      if (!res.ok) throw new Error(`webpack manifest not found in ASSETS (${res.status}); run \`cd frontend && yarn build\``)
      return (await res.json()) as WebpackManifest
    })()
    cached.catch(() => {
      cached = null // retry on next request
    })
  }
  return cached
}

/** For tests: inject a manifest (or reset with null). */
export function setManifestForTesting(manifest: WebpackManifest | null): void {
  cached = manifest ? Promise.resolve(manifest) : null
}

export function entrypointAssets(manifest: WebpackManifest, entrypoint: string): { js: string[]; css: string[] } {
  const ep = manifest.entrypoints[entrypoint]
  if (!ep) throw new Error(`entrypoint ${entrypoint} missing from webpack manifest`)
  return { js: ep.assets.js ?? [], css: ep.assets.css ?? [] }
}

export function assetPath(manifest: WebpackManifest, file: string): string | undefined {
  const v = manifest[file]
  return typeof v === 'string' ? v : undefined
}
