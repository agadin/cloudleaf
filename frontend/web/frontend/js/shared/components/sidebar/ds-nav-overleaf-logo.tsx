import getMeta from '@/utils/meta'

// Cloudleaf patch: the "Overleaf, A Digital Science Solution" logo is replaced by the app name.
export function DsNavOverleafLogo() {
  const appName = getMeta('ol-ExposedSettings')?.appName ?? 'Cloudleaf'

  return (
    <div className="ds-nav-page-switcher-logo">
      <a
        href="/"
        aria-label={appName}
        className="fs-4 fw-bold text-reset text-decoration-none"
      >
        {appName}
      </a>
    </div>
  )
}
