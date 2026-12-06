import { Dashboard } from '@uppy/react'
import { useTranslation } from 'react-i18next'
// Cloudleaf patch: large zips are unpacked in the browser and imported file by file
import { useCloudleafProjectUploader } from '../../cloudleaf/use-cloudleaf-project-uploader'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
import { useFeatureFlag } from '@/shared/context/split-test-context'
import { useActiveOverallTheme } from '@/shared/hooks/use-active-overall-theme'

import '@uppy/core/dist/style.css'
import '@uppy/dashboard/dist/style.css'

function UploadProjectModal({
  onHide,
  openProject,
}: {
  onHide: () => void
  openProject: (id: string) => void
}) {
  const { t } = useTranslation()
  const themed = useFeatureFlag('themed-modals')
  const uppyTheme = useActiveOverallTheme('themed-modals')

  const { uppy, state } = useCloudleafProjectUploader({
    onSuccess: openProject,
  })
  const { progress, finished, error } = state

  return (
    <OLModal
      show
      animation
      onHide={onHide}
      id="upload-project-modal"
      backdrop="static"
      themed={themed}
    >
      <OLModalHeader>
        <OLModalTitle as="h3">{t('upload_zipped_project')}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        <Dashboard
          uppy={uppy}
          proudlyDisplayPoweredByUppy={false}
          showLinkToFileUploadResult={false}
          hideUploadButton
          showSelectedFiles={false}
          height={300}
          locale={{
            strings: {
              browseFiles: 'Select a .zip file',
              dropPasteFiles: '%{browseFiles} or \n\n drag a .zip file',
            },
          }}
          className="project-list-upload-project-modal-uppy-dashboard"
          theme={uppyTheme}
        />
        {progress && !finished && (
          <p className="mt-3 mb-0 small text-muted" aria-live="polite">
            {progress.phase === 'finishing'
              ? 'Finishing import…'
              : progress.filesTotal > 1
                ? `Importing file ${Math.min(progress.filesDone + 1, progress.filesTotal)} of ${progress.filesTotal}${progress.current ? `: ${progress.current}` : ''}`
                : 'Uploading…'}
          </p>
        )}
        {error && (
          <p className="mt-3 mb-0 small text-danger" role="alert">
            {error}
          </p>
        )}
        {finished && (
          <div className="notification notification-type-warning mt-3" role="alert">
            <div className="notification-content">
              <p className="mb-2">
                The project was imported, but {finished.skipped.length} file
                {finished.skipped.length === 1 ? ' was' : 's were'} skipped:
              </p>
              <ul className="mb-0 small">
                {finished.skipped.slice(0, 20).map(f => (
                  <li key={f.path}>
                    {f.path}: {f.reason}
                  </li>
                ))}
                {finished.skipped.length > 20 && (
                  <li>and {finished.skipped.length - 20} more</li>
                )}
              </ul>
            </div>
          </div>
        )}
      </OLModalBody>
      <OLModalFooter>
        <OLButton variant="secondary" onClick={onHide}>
          {t('cancel')}
        </OLButton>
        {finished && (
          <OLButton
            variant="primary"
            onClick={() => openProject(finished.projectId)}
          >
            Open project
          </OLButton>
        )}
      </OLModalFooter>
    </OLModal>
  )
}

export default UploadProjectModal
