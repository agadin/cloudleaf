// Cloudleaf /settings page (worker/src/pages renderCloudleafSettingsPage; root element #cloudleaf-settings-root).
import '../utils/meta'
import '../utils/webpack-public-path'
import '../infrastructure/error-reporter'
import '@/i18n'
import { createRoot } from 'react-dom/client'
import CloudleafSettingsRoot from '../features/cloudleaf-settings/components/root'

const element = document.getElementById('cloudleaf-settings-root')
if (element) {
  createRoot(element).render(<CloudleafSettingsRoot />)
}
