/** Filename validation (SafePath) and doc-vs-binary classification (FileTypeManager), ported from upstream. */

// overleaf-editor-core/lib/text_file_defaults.js
export const TEXT_EXTENSIONS = [
  'tex', 'latex', 'sty', 'cls', 'bst', 'bib', 'bibtex', 'txt', 'tikz', 'mtx', 'rtex', 'md', 'asy', 'lbx', 'bbx',
  'cbx', 'm', 'lco', 'dtx', 'ins', 'ist', 'def', 'clo', 'ldf', 'rmd', 'qmd', 'lua', 'py', 'gv', 'mf', 'yml', 'yaml',
  'lhs', 'lean', 'lean4', 'hs', 'mk', 'xmpdata', 'cfg', 'rnw', 'ltx', 'inc',
]
export const EDITABLE_FILENAMES = ['latexmkrc', '.latexmkrc', 'makefile', 'gnumakefile']
export const VALID_ROOT_DOC_EXTENSIONS = ['tex', 'Rtex', 'ltx', 'Rnw']
export const FILE_IGNORE_PATTERN =
  '**/{{__MACOSX,.git,.texpadtmp,.R,.venv,venv}{,/**},.!(latexmkrc),*.{dvi,aux,log,toc,out,pdfsync,synctex,synctex(busy),fdb_latexmk,fls,nlo,ind,glo,gls,glg,bbl,blg,doc,docx,gz,swp}}'

export const MAX_DOC_LENGTH = 2 * 1024 * 1024 // chars (settings.max_doc_length)
export const MAX_TEXT_FILE_SIZE = 3 * MAX_DOC_LENGTH // bytes (6 MB)
export const MAX_ENTITIES_PER_PROJECT = 2000
export const MAX_UPLOAD_SIZE = 50 * 1024 * 1024

const TEXT_EXT_SET = new Set(TEXT_EXTENSIONS.map(e => `.${e}`))

// SafePath.mjs
const BADCHAR_RX = /[\/\\*\u0000-\u001F\u007F\u0080-\u009F\uD800-\uDFFF]/
const BADFILE_RX = /(^\.$)|(^\.\.$)|(^\s+)|(\s+$)/
const BLOCKEDFILE_RX =
  /^(prototype|constructor|toString|toLocaleString|valueOf|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|__defineGetter__|__lookupGetter__|__defineSetter__|__lookupSetter__|__proto__)$/
const MAX_PATH = 1024

export function isCleanFilename(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 150 &&
    !BADCHAR_RX.test(name) &&
    !BADFILE_RX.test(name) &&
    !BLOCKEDFILE_RX.test(name)
  )
}

export function isCleanPath(path: string): boolean {
  if (path.length > MAX_PATH) return false
  const parts = path.split('/').filter(p => p !== '')
  return parts.length > 0 && parts.every(isCleanFilename)
}

/** EditorHttpController._nameIsAcceptableLength */
export const nameIsAcceptableLength = (name: unknown): name is string =>
  typeof name === 'string' && name.length > 0 && name.length < 150

const extname = (name: string) => {
  const base = name.split('/').pop() ?? ''
  const i = base.lastIndexOf('.')
  return i <= 0 ? '' : base.slice(i).toLowerCase()
}

export function isTextFilename(filename: string): boolean {
  const base = (filename.split('/').pop() ?? '').toLowerCase()
  return TEXT_EXT_SET.has(extname(filename)) || EDITABLE_FILENAMES.includes(base)
}

export function isValidRootDocName(name: string): boolean {
  const ext = extname(name).slice(1)
  return VALID_ROOT_DOC_EXTENSIONS.some(e => e.toLowerCase() === ext)
}

/** FileTypeManager.isEditable */
export function isEditable(content: string): boolean {
  if (content.length >= MAX_DOC_LENGTH) return false
  if (content.includes('\x00')) return false
  if (/[\uD800-\uDFFF]/.test(content)) return false
  return true
}

function latin1(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return s
}

/** FileTypeManager._detectEncoding + decode. BOMs are preserved, like Buffer.toString(). */
export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: false, ignoreBOM: true }).decode(bytes)
    return latin1(bytes)
  }
}

export type UploadType = { binary: true } | { binary: false; text: string }

/** FileTypeManager.getType: doc iff text filename (or replacing an existing doc), <= 6 MB, and decodable/editable. */
export function classifyUpload(name: string, bytes: Uint8Array, existingType: 'doc' | 'file' | 'folder' | null): UploadType {
  if (existingType !== 'doc' && !isTextFilename(name)) return { binary: true }
  if (bytes.byteLength > MAX_TEXT_FILE_SIZE) return { binary: true }
  const text = decodeText(bytes)
  return isEditable(text) ? { binary: false, text } : { binary: true }
}

/** FileSystemImportManager: split on any newline style. */
export const textToLines = (text: string) => text.split(/\r\n|\n|\r/)

/** Minimal check equivalent to fileIgnorePattern for zip imports. */
export function shouldIgnorePath(path: string): boolean {
  const parts = path.split('/').filter(Boolean)
  if (parts.some(p => ['__MACOSX', '.git', '.texpadtmp', '.R', '.venv', 'venv'].includes(p))) return true
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  if (base.startsWith('.') && base !== '.latexmkrc') return true
  return /\.(dvi|aux|log|toc|out|pdfsync|synctex|synctex\(busy\)|fdb_latexmk|fls|nlo|ind|glo|gls|glg|bbl|blg|doc|docx|gz|swp)$/.test(base)
}
