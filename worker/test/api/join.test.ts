import { describe, expect, it } from 'vitest'
import { projectStore } from '../../src/api'
import { setup } from './helpers'

const ID = /^[0-9a-f]{24}$/
const ISO = /^\d{4}-\d\d-\d\dT/

describe('ProjectStore.buildJoinProjectJson', () => {
  it('produces the Overleaf joinProjectResponse project shape', async () => {
    const s = setup()
    const u = await s.json('GET', '/user/personal_info')
    const user = { id: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name }
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'Shape', template: 'example' })
    const store = projectStore(s.env)
    const join0 = (await store.buildJoinProjectJson(id, user))!
    const rootId = (join0.project as any).rootFolder[0]._id
    const fig = await s.json('POST', `/project/${id}/folder`, { parent_folder_id: rootId, name: 'figs' })
    await s.json('POST', `/project/${id}/doc`, { parent_folder_id: fig._id, name: 'x.tex' })
    await s.req('POST', `/project/${id}/track_changes`, { on: true })

    const join = (await store.buildJoinProjectJson(id, user))!
    expect(join.permissionsLevel).toBe('owner')
    const p = join.project as any
    // structural snapshot with ids/dates normalised
    const norm = JSON.parse(JSON.stringify(p), (_k, v) => (typeof v === 'string' && ID.test(v) ? '<id>' : typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? '<hash>' : typeof v === 'string' && ISO.test(v) ? '<date>' : v))
    expect(norm).toMatchInlineSnapshot(`
      {
        "_id": "<id>",
        "compiler": "pdflatex",
        "deletedByExternalDataSource": false,
        "description": "",
        "dropboxEnabled": false,
        "features": {
          "collaborators": -1,
          "compileGroup": "standard",
          "compileTimeout": 240,
          "dropbox": false,
          "mendeley": false,
          "references": true,
          "referencesSearch": true,
          "symbolPalette": true,
          "templates": true,
          "trackChanges": true,
          "trackChangesVisible": true,
          "versioning": true,
        },
        "invites": [],
        "members": [],
        "name": "Shape",
        "owner": {
          "_id": "<id>",
          "email": "dev@example.com",
          "first_name": "dev",
          "last_name": "",
          "privileges": "owner",
          "signUpDate": "<date>",
        },
        "png2pdf": false,
        "publicAccesLevel": "private",
        "rootDoc_id": "<id>",
        "rootFolder": [
          {
            "_id": "<id>",
            "docs": [
              {
                "_id": "<id>",
                "name": "main.tex",
              },
              {
                "_id": "<id>",
                "name": "sample.bib",
              },
            ],
            "fileRefs": [
              {
                "_id": "<id>",
                "created": "<date>",
                "hash": "<hash>",
                "name": "frog.jpg",
              },
            ],
            "folders": [
              {
                "_id": "<id>",
                "docs": [
                  {
                    "_id": "<id>",
                    "name": "x.tex",
                  },
                ],
                "fileRefs": [],
                "folders": [],
                "name": "figs",
              },
            ],
            "name": "rootFolder",
          },
        ],
        "spellCheckLanguage": "en_US",
        "trackChangesState": true,
      }
    `)
    expect(p.rootFolder[0].fileRefs[0].hash).toMatch(/^[0-9a-f]{40}$/)
    expect(p.rootFolder[0].docs[0]._id).toBe(p.rootDoc_id)
    expect(p.owner._id).toBe(user.id)
  })

  it('returns null for unknown projects and for users without access', async () => {
    const s = setup()
    const store = projectStore(s.env)
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'Mine' })
    expect(await store.buildJoinProjectJson('0'.repeat(24), { id: 'x', email: 'x', firstName: '', lastName: '' })).toBeNull()
    expect(await store.buildJoinProjectJson(id, { id: 'f'.repeat(24), email: 'other@example.com', firstName: '', lastName: '' })).toBeNull()
  })

  it('listEntities returns paths and the root folder', async () => {
    const s = setup()
    const { project_id: id } = await s.json('POST', '/project/new', { projectName: 'L', template: 'example' })
    const ents = await projectStore(s.env).listEntities(id)
    expect(ents.map(e => [e.type, e.path]).sort()).toEqual([
      ['doc', 'main.tex'],
      ['doc', 'sample.bib'],
      ['file', 'frog.jpg'],
      ['folder', ''],
    ])
    const frog = ents.find(e => e.name === 'frog.jpg')!
    expect(frog.size).toBe(97080)
    expect(frog.hash).toMatch(/^[0-9a-f]{40}$/)
  })
})
