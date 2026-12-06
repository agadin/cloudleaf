// Cloudleaf dashboard: "Move to folder" for one project (row action) or the selected projects (toolbar).
import { memo, useState } from 'react'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import { Project } from '../../../../../../types/project/dashboard/api'
import { useProjectListContext } from '../../context/project-list-context'
import { useOptionalCloudleafFolders } from './folders-context'
import { FolderPickerModal } from './folder-modals'

export const MoveToFolderButtonTooltip = memo(function MoveToFolderButton({
  project,
}: {
  project: Project
}) {
  const folders = useOptionalCloudleafFolders()
  const [show, setShow] = useState(false)
  if (!folders || project.archived || project.trashed) return null
  const text = 'Move to folder'
  return (
    <>
      <OLTooltip
        id={`move-to-folder-${project.id}`}
        description={text}
        overlayProps={{ placement: 'top', trigger: ['hover', 'focus'] }}
      >
        <span>
          <OLIconButton
            onClick={() => setShow(true)}
            variant="link"
            accessibilityLabel={text}
            className="action-btn"
            icon="drive_file_move"
          />
        </span>
      </OLTooltip>
      <FolderPickerModal
        show={show}
        title={`Move “${project.name}” to…`}
        currentFolderId={folders.assignments[project.id] ?? null}
        onHide={() => setShow(false)}
        onPick={folderId => folders.moveProjects([project.id], folderId)}
      />
    </>
  )
})

export function MoveSelectedToFolderButton() {
  const folders = useOptionalCloudleafFolders()
  const { selectedProjects, selectOrUnselectAllProjects } =
    useProjectListContext()
  const [show, setShow] = useState(false)
  if (!folders) return null
  const movable = selectedProjects.filter(p => !p.archived && !p.trashed)
  if (!movable.length) return null
  const current = new Set(movable.map(p => folders.assignments[p.id] ?? null))
  const text = 'Move to folder'
  return (
    <>
      <OLTooltip
        id="tooltip-move-projects-to-folder"
        description={text}
        overlayProps={{ placement: 'bottom', trigger: ['hover', 'focus'] }}
      >
        <OLIconButton
          onClick={() => setShow(true)}
          variant="secondary"
          accessibilityLabel={text}
          icon="drive_file_move"
        />
      </OLTooltip>
      <FolderPickerModal
        show={show}
        title={`Move ${movable.length} project${movable.length === 1 ? '' : 's'} to…`}
        currentFolderId={current.size === 1 ? [...current][0] : undefined}
        onHide={() => setShow(false)}
        onPick={async folderId => {
          await folders.moveProjects(
            movable.map(p => p.id),
            folderId
          )
          selectOrUnselectAllProjects(false)
        }}
      />
    </>
  )
}
