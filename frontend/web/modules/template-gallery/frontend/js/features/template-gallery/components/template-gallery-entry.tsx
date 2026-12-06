import { memo } from 'react'
import { cleanHtml } from '../../../../../app/src/CleanHtml.mjs'
import TemplatePdfImage from '../../template/components/template-pdf-image'

function TemplateGalleryEntry({ template }) {
  return (
    <div className={"gallery-thumbnail col-12 col-md-6 col-lg-4"}>
      <a href={`/template/${template.id}`} className="thumbnail-link">
        <div className="thumbnail">
          {/* Cloudleaf patch: pdf.js thumbnail instead of an ImageMagick-rendered <img> */}
          <TemplatePdfImage
            url={`/template/${template.id}/preview?version=${template.version}&style=thumbnail`}
            alt={template.name}
            renderWidth={360}
          />
        </div>
        <span className="gallery-list-item-title">
          <span className="caption-title">{template.name}</span>
          <span className="badge-container"></span>
        </span>
      </a>
      <div className="caption">
        <p className="caption-description" dangerouslySetInnerHTML={{ __html: cleanHtml(template.description, 'plainText') }} />
      </div>
      <div className="author-name">
        <div dangerouslySetInnerHTML={{ __html: cleanHtml(template.author, 'plainText') }} />
      </div>
    </div>
  )
}

export default memo(TemplateGalleryEntry)
