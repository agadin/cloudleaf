/**
 * Cloudleaf: variant of hooks/use-project-uploader.tsx for "Upload project (.zip)" that uses the
 * CloudleafZipImport uploader (browser-side unzip for large zips) instead of XHRUpload.
 */
import { useEffect, useState } from 'react'
import Uppy from '@uppy/core'
import getMeta from '@/utils/meta'
import {
  CloudleafZipImport,
  type ImportProgress,
  MAX_PROJECT_ZIP_SIZE,
  type SkippedFile,
} from './zip-import'

export type ZipImportState = {
  progress: ImportProgress | null
  /** Set when the import finished but some files were skipped (the user confirms before opening). */
  finished: { projectId: string; skipped: SkippedFile[] } | null
  error: string | null
}

export function useCloudleafProjectUploader({
  onSuccess,
}: {
  onSuccess: (projectId: string) => void
}) {
  const { maxUploadSize, projectUploadTimeout } = getMeta('ol-ExposedSettings')
  const [ableToUpload, setAbleToUpload] = useState(false)
  const [state, setState] = useState<ZipImportState>({
    progress: null,
    finished: null,
    error: null,
  })

  const [uppy] = useState(() => {
    return new Uppy({
      allowMultipleUploadBatches: false,
      restrictions: {
        maxNumberOfFiles: 1,
        maxFileSize: MAX_PROJECT_ZIP_SIZE,
        allowedFileTypes: ['.zip'],
      },
    })
      .use(CloudleafZipImport, {
        csrfToken: getMeta('ol-csrfToken'),
        maxFileSize: maxUploadSize,
        timeout: projectUploadTimeout,
        onProgress: (progress: ImportProgress) =>
          setState(s => ({ ...s, progress, error: null })),
      })
      .on('file-added', () => {
        setState({ progress: null, finished: null, error: null })
        setAbleToUpload(true)
      })
      .on('upload-error', (_file, err) => {
        setAbleToUpload(false)
        setState(s => ({ ...s, progress: null, error: err?.message ?? null }))
      })
      .on('upload-success', (_file, response) => {
        const body = response.body as {
          project_id?: string
          skipped?: SkippedFile[]
        }
        if (!body.project_id) return
        if (body.skipped?.length) {
          setState(s => ({
            ...s,
            finished: { projectId: body.project_id!, skipped: body.skipped! },
          }))
        } else {
          onSuccess(body.project_id)
        }
      })
      .on('restriction-failed', () => {
        setAbleToUpload(false)
      })
  })

  useEffect(() => {
    if (ableToUpload) {
      uppy.upload()
    }
  }, [ableToUpload, uppy])

  return { uppy, state }
}
