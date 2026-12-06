import OLCol from '@/shared/components/ol/ol-col'
import OLRow from '@/shared/components/ol/ol-row'
import { useTemplateContext } from '../context/template-context'
import TemplatePdfImage from './template-pdf-image'


function TemplatePreview() {
  const { template, setTemplate } = useTemplateContext()
  return (
    <div className="entry">
      <OLRow>
        <OLCol md={12}>
          <div className="gallery-large-pdf-preview">
            {/* Cloudleaf patch: pdf.js render instead of an ImageMagick-rendered <img> */}
            <TemplatePdfImage
              url={`/template/${template.id}/preview?version=${template.version}&style=preview`}
              alt={template.name}
              renderWidth={720}
            />
          </div>
        </OLCol>
      </OLRow>
    </div>
  )
}
export default TemplatePreview
