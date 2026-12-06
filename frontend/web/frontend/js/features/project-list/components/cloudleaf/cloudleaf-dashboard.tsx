// Cloudleaf dashboard layout:
//   top bar = logo · master search (⌘K) · New project · Backup
//   left    = All / Recent / Folders tree / Archived / Trash · Settings (bottom)
//   main    = Overleaf's project table, scoped to the selected view/folder
import { lazy, Suspense } from 'react'
import { CaretRight, Folder } from '@phosphor-icons/react'
import { useProjectListContext } from '../../context/project-list-context'
import NewProjectButton from '../new-project-button'
import ProjectListTable from '../table/project-list-table'
import ProjectTools from '../table/project-tools/project-tools'
import LoadMore from '../load-more'
import DashApiError from '../dash-api-error'
import UserNotifications from '../notifications/user-notifications'
import SystemMessages from '@/shared/components/system-messages'
import { TableContainer } from '@/shared/components/ol/ol-table'
import { CloudleafFoldersProvider, useCloudleafFolders } from './folders-context'
import CloudleafSidebar from './cloudleaf-sidebar'
import MasterSearch from './master-search'
import { MoveSelectedToFolderButton } from './move-to-folder'
// OS file drag-and-drop (zips, folders, loose files) + keyboard "Upload" menu
import { CloudleafDropzone, DropzoneUploadMenu } from './dropzone'

// encrypted GitHub backups (cloudleaf-backup feature)
const BackupButton = lazy(
  () => import('@/features/cloudleaf-backup/backup-button')
)

export function CloudleafLogo({ className }: { className?: string }) {
  return (
    <a href="/project" className={`cl-logo ${className ?? ''}`} aria-label="Cloudleaf home">
      <img
        src="/img/cloudleaf/mark.svg"
        alt=""
        width={34}
        height={34}
        className="cl-logo-mark"
      />
      <span className="cl-logo-word" translate="no">
        Cloud<span className="cl-logo-word-accent">leaf</span>
      </span>
    </a>
  )
}

function TopBar() {
  return (
    <header className="cl-topbar">
      <CloudleafLogo />
      <div className="cl-topbar-search">
        <MasterSearch />
      </div>
      <div className="cl-topbar-actions">
        <NewProjectButton id="new-project-button-topbar" align="end" />
        <DropzoneUploadMenu />
        <Suspense fallback={null}>
          <BackupButton />
        </Suspense>
      </div>
    </header>
  )
}

function Title() {
  const { view, pathOf, setView } = useCloudleafFolders()
  if (view.kind === 'folder') {
    const path = pathOf(view.folderId)
    return (
      <h1 id="main-content" tabIndex={-1} className="cl-title cl-breadcrumb">
        <button type="button" className="cl-crumb" onClick={() => setView({ kind: 'all' })}>
          All projects
        </button>
        {path.map((f, i) => (
          <span key={f.id} className="cl-crumb-part">
            <CaretRight size={14} aria-hidden="true" />
            {i === path.length - 1 ? (
              <span className="cl-crumb-current">{f.name}</span>
            ) : (
              <button
                type="button"
                className="cl-crumb"
                onClick={() => setView({ kind: 'folder', folderId: f.id })}
              >
                {f.name}
              </button>
            )}
          </span>
        ))}
      </h1>
    )
  }
  const label = {
    all: 'All projects',
    recent: 'Recent',
    archived: 'Archived',
    trashed: 'Trash',
  }[view.kind]
  return (
    <h1 id="main-content" tabIndex={-1} className="cl-title">
      {label}
    </h1>
  )
}

function SubfolderChips() {
  const { view, childrenOf, setView, projectCount } = useCloudleafFolders()
  if (view.kind !== 'folder') return null
  const kids = childrenOf(view.folderId)
  if (!kids.length) return null
  return (
    <div className="cl-subfolders" aria-label="Subfolders">
      {kids.map(f => (
        <button
          key={f.id}
          type="button"
          className="cl-subfolder-chip"
          data-cl-drop-folder={f.id} // dropzone target
          onClick={() => setView({ kind: 'folder', folderId: f.id })}
        >
          <Folder size={16} weight="duotone" />
          <span>{f.name}</span>
          <span className="cl-nav-count">{projectCount(f.id) || ''}</span>
        </button>
      ))}
    </div>
  )
}

function EmptyView() {
  const { view } = useCloudleafFolders()
  const { searchText, totalProjectsCount } = useProjectListContext()
  let text = 'No projects here yet.'
  if (searchText) text = `No project names match “${searchText}”. The search box also looks inside files: see its results above.`
  else if (totalProjectsCount === 0) text = 'Welcome to Cloudleaf! Create your first project to get started.'
  else if (view.kind === 'folder') text = 'This folder is empty. Drag projects here from “All projects”, or use “Move to folder”.'
  else if (view.kind === 'trashed') text = 'Trash is empty.'
  else if (view.kind === 'archived') text = 'No archived projects.'
  return (
    <div className="cl-empty">
      <p>{text}</p>
      {view.kind !== 'trashed' && view.kind !== 'archived' && (
        <p className="cl-empty-drop-hint">
          Tip: drop a .zip, a folder or LaTeX files anywhere on this page to create a project.
        </p>
      )}
      {totalProjectsCount === 0 && (
        <NewProjectButton id="new-project-button-empty" />
      )}
    </div>
  )
}

function Main() {
  const { error, selectedProjects, visibleProjects } = useProjectListContext()
  const { view } = useCloudleafFolders()
  return (
    <main className="cl-main" aria-labelledby="main-content">
      {error ? <DashApiError /> : null}
      <UserNotifications />
      <div className="cl-main-header">
        <Title />
        <div className="cl-main-tools">
          {selectedProjects.length > 0 && (
            <>
              {view.kind !== 'archived' && view.kind !== 'trashed' && (
                <MoveSelectedToFolderButton />
              )}
              <ProjectTools />
            </>
          )}
        </div>
      </div>
      <SubfolderChips />
      {visibleProjects.length === 0 ? (
        <EmptyView />
      ) : (
        <>
          <div className="cl-table">
            <TableContainer bordered>
              <ProjectListTable />
            </TableContainer>
          </div>
          <div className="mt-3">
            <LoadMore />
          </div>
        </>
      )}
    </main>
  )
}

export default function CloudleafDashboard() {
  return (
    <CloudleafFoldersProvider>
      <CloudleafDropzone>
        <div className="cl-dashboard project-ds-nav-page">
          <SystemMessages />
          <TopBar />
          <div className="cl-body project-list-wrapper">
            <CloudleafSidebar />
            <Main />
          </div>
        </div>
      </CloudleafDropzone>
    </CloudleafFoldersProvider>
  )
}
