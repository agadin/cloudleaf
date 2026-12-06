import { useGitSync } from '../../git-sync-provider'
import {
  OLModalBody,
  OLModalFooter,
} from '@/shared/components/ol/ol-modal'
import OLButton from '@/shared/components/ol/ol-button'
// Cloudleaf: paste a PAT here instead of the OAuth popup (frontend/PATCHES.md, gitsync)
import PatForm from '../cloudleaf/pat-form'

const GitSyncNeedAuthModal = ({ handleHide, onLinked }: { handleHide: () => void; onLinked?: () => void }) => {
  const { t } = useGitSync()
  return (
    <>
      <OLModalBody>
        <p>Link Cloudleaf to GitHub with a personal access token to push this project to a repository.</p>
        <PatForm onLinked={() => onLinked?.()} />
      </OLModalBody>
      <OLModalFooter>
        <OLButton
          variant="secondary"
          onClick={handleHide}
        >
          {t('close')}
        </OLButton>
      </OLModalFooter>
    </>
  )
}

export default GitSyncNeedAuthModal
