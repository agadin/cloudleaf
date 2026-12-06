/**
 * Cloudleaf shared contracts: the types and interfaces the Worker modules share.
 * Modules import these; they never redefine them.
 */
import type { Context } from 'hono'

// ---------- Environment ----------
export interface Env {
  ASSETS: Fetcher
  DB: D1Database
  BLOBS: R2Bucket
  AI: Ai
  PROJECT_DO: DurableObjectNamespace<import('./project-do').ProjectDO>
  COMPILER_DO: DurableObjectNamespace<import('./compiler').CompilerDO>
  GITSYNC_DO: DurableObjectNamespace<import('./gitsync').GitSyncDO>
  BACKUP_DO: DurableObjectNamespace<import('./backup/do').BackupDO>
  APP_ORIGIN: string
  ACCESS_TEAM_DOMAIN: string
  ACCESS_AUD: string
  DEV_USER_EMAIL: string
  AI_GATEWAY_ID: string
  AI_MODEL_SMART: string
  AI_MODEL_INLINE: string
  COMPILER_IDLE_MS: string
  SIGNING_KEY: string
  GITHUB_TOKEN_KEY?: string
  BACKUP_KEY_WRAP?: string
  /** Optional user id (24-hex) allowed to edit/delete any template, including the built-ins (owner_id NULL). */
  TEMPLATES_ADMIN_ID?: string
  /** Optional daily AI caps (see worker/src/ai/helpers.ts dailyBudget); unset/invalid → defaults. */
  AI_DAILY_USER_MICROUSD?: string
  AI_DAILY_GLOBAL_MICROUSD?: string
  AI_DAILY_USER_REQUESTS?: string
  AI_DAILY_GLOBAL_REQUESTS?: string
  // Pluggable AI providers (worker/src/ai/provider-config.ts, docs/SETUP.md "AI providers"). All optional:
  // unset AI_PROVIDER = Workers AI when the AI binding exists, else AI disabled.
  AI_PROVIDER?: string // 'workers-ai' | 'openai' | 'anthropic' | 'none'
  AI_BASE_URL?: string // openai-compatible / anthropic base URL of the deployment provider
  AI_API_KEY?: string // secret; only ever sent to AI_PROVIDER at AI_BASE_URL
  AI_MODEL_COMPLETE?: string // per-feature model of the deployment provider
  AI_MODEL_CHAT?: string
  AI_MODEL_COMMANDS?: string
  AI_KEY_SECRET?: string // secret; encrypts per-user API keys (unset → per-user keys disabled)
  AI_ALLOW_CUSTOM_ENDPOINTS?: string // '1' → any user may set any http(s) base URL (else admins only)
  // Login system + AGPL §13 source link. See docs/AUTH.md.
  AUTH_MODE?: string // 'access' (default) | 'password'
  SETUP_TOKEN?: string // secret; password mode: one-time gate for /setup-admin
  SOURCE_URL?: string // public source repository shown in Settings → About and on the login page
}

/** Authenticated user, resolved by the auth middleware from the Access JWT. */
export interface SessionUser {
  id: string // 24-hex ObjectId, stable per email (row in D1 users)
  email: string
  firstName: string
  lastName: string
}

export type AppEnv = { Bindings: Env; Variables: { user: SessionUser } }
export type AppContext = Context<AppEnv>

// ---------- IDs ----------
/** 24-hex Mongo-style ObjectId (4-byte seconds timestamp + 8 random bytes). Implemented in ./lib/ids.ts */
export type ObjectId = string
/** git blob sha1 of the bytes: sha1("blob " + byteLength + "\0" + bytes), 40 hex. Implemented in ./lib/hash.ts */
export type BlobHash = string

/** R2 key layout (all modules must use these helpers). */
export const R2Keys = {
  blob: (hash: BlobHash) => `blobs/${hash.slice(0, 2)}/${hash.slice(2)}`,
  bigDoc: (projectId: ObjectId, docId: ObjectId) => `docs/${projectId}/${docId}`,
  historySnapshot: (projectId: ObjectId, version: number) => `history/${projectId}/snapshots/${version}.json.gz`,
  compileOutput: (projectId: ObjectId, buildId: string, file: string) => `output/${projectId}/${buildId}/${file}`,
  compileAuxCache: (projectId: ObjectId) => `output/${projectId}/aux-cache.tar`,
  template: (templateId: string, version: number, kind: 'zip' | 'pdf') => `templates/${templateId}/v/${version}/${kind}`,
} as const

// ---------- Project tree (D1 is source of truth; schema in worker/migrations) ----------
export type EntityType = 'doc' | 'file' | 'folder'
export interface ProjectEntity {
  id: ObjectId
  type: EntityType
  name: string
  parentId: ObjectId | null // null only for the root folder
  path: string // full path without leading slash, e.g. "chapters/intro.tex"; "" for root
  hash?: BlobHash // files only
  size?: number // files only
  created: string // ISO
  linkedFileData?: unknown
}

/** Implemented in worker/src/api/project-store.ts */
export interface ProjectStore {
  listEntities(projectId: ObjectId): Promise<ProjectEntity[]>
  /** Overleaf "project" object as sent in joinProjectResponse (rootFolder tree with docs/fileRefs/folders, owner, members, features, settings...). */
  buildJoinProjectJson(projectId: ObjectId, user: SessionUser): Promise<{ project: unknown; permissionsLevel: 'owner' | 'readAndWrite' | 'review' | 'readOnly' } | null>
  touchProject(projectId: ObjectId, userId: ObjectId): Promise<void> // lastUpdated / lastUpdatedBy
}

// ---------- ProjectDO RPC (implemented by worker/src/project-do; other modules call it) ----------
// `unknown` collapses to `never` through DO RPC stubs and recursive JSON types blow up stub typing,
// so ranges use `any` (shapes: ranges-tracker Comment / TrackedChange).
export interface DocRanges { comments?: any[]; changes?: any[] }
type HistRawOperation = import('./project-do/history').RawOperation
type HistRawChange = import('./project-do/history').RawChange
type HistOrigin = import('./project-do/history').Origin
export interface HistoryChangeRow { version: number; docId: string | null; docVersion: number | null; ts: number; userId: string | null; change: HistRawChange }
export interface DocState {
  lines: string[]
  version: number
  ranges: DocRanges
}

export interface ProjectDORpc {
  /** Must be called once before anything else; idempotent. */
  init(projectId: ObjectId): Promise<void>
  /** Broadcast a socket.io event to every client in the project room (replaces web's EditorRealTimeController.emitToRoom). */
  emitToRoom(event: string, ...args: unknown[]): Promise<void>
  /** Broadcast to clients that have joined a specific doc. */
  emitToDoc(docId: ObjectId, event: string, ...args: unknown[]): Promise<void>
  createDoc(docId: ObjectId, lines: string[], userId: ObjectId | null, origin?: HistOrigin): Promise<void>
  deleteDoc(docId: ObjectId, origin?: HistOrigin, userId?: ObjectId | null): Promise<void>
  getDoc(docId: ObjectId): Promise<DocState | null>
  /** Replace contents as a user edit (diffed into OT ops, broadcast, versioned). Used by restore/AI/git import. */
  setDocLines(docId: ObjectId, lines: string[], userId: ObjectId | null, source: string, origin?: HistOrigin): Promise<void>
  /** All docs' current text, for compile / search / git-sync. Keys are docIds. */
  getAllDocs(): Promise<Record<ObjectId, { lines: string[]; version: number }>>
  // review panel (track-changes module routes call these, then emit events)
  acceptChanges(docId: ObjectId, changeIds: string[]): Promise<void>
  rejectChanges(docId: ObjectId, changeIds: string[], userId: ObjectId): Promise<void>
  deleteComment(docId: ObjectId, commentId: string, userId: ObjectId): Promise<void>
  getRanges(): Promise<Array<{ id: ObjectId; ranges: DocRanges }>>
  /** Purge all doc/op/history storage (after project delete). */
  destroy(): Promise<void>
  // history (one version sequence for doc edits + file-tree changes)
  historyVersion(): Promise<number>
  getHistoryChanges(since: number, limit?: number): Promise<{ changes: HistoryChangeRow[]; hasMore: boolean }>
  /** Record non-doc changes (file add/rename/move/delete from api) in the same history sequence. Call deleteDoc BEFORE removing the D1 entity. */
  recordHistoryChange(operations: HistRawOperation[], userId: ObjectId | null, origin?: HistOrigin): Promise<number>
  /** Number of connected sockets (used by compiler pre-warm & idle logic). */
  connectedCount(): Promise<number>
}

/** Header the Worker sets when forwarding a websocket upgrade to ProjectDO (after Access auth). JSON of SessionUser. */
export const HDR_USER = 'x-cloudleaf-user'
export const HDR_PROJECT = 'x-cloudleaf-project'

// ---------- Compiler ----------
export interface CompileRequestBody {
  rootDoc_id?: ObjectId
  draft?: boolean
  check?: 'silent' | 'error' | 'validate'
  incrementalCompilesEnabled?: boolean
  stopOnFirstError?: boolean
  editorId?: string
  // plus whatever the frontend sends (Overleaf web compile request + clsi request shapes)
}

// ---------- Route modules: each module exports a Hono sub-app mounted by worker/src/index.ts ----------
// api:       worker/src/api/index.ts         export const apiApp: Hono<AppEnv>, export const authMiddleware
// realtime:  worker/src/project-do/routes.ts export const realtimeApp: Hono<AppEnv>  (mounted at "/")
// compiler:  worker/src/compiler/routes.ts   export const compileApp: Hono<AppEnv>
// ai:        worker/src/ai/routes.ts         export const aiApp: Hono<AppEnv>   (paths under /api/cloudleaf/ai/*)
// pages:     worker/src/pages/index.ts       export page renderers (HTML shells for the React frontend)
