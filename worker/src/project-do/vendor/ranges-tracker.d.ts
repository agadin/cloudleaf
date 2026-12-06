export interface TrackedChange { id: string; op: { p: number; i?: string; d?: string }; metadata: { user_id?: string; ts?: Date | string } }
export interface Comment { id: string; op: { p: number; c: string; t: string }; metadata?: { user_id?: string; ts?: Date | string } }
declare class RangesTracker {
  constructor(changes?: TrackedChange[], comments?: Comment[])
  changes: TrackedChange[]
  comments: Comment[]
  track_changes: boolean
  getIdSeed(): string
  setIdSeed(seed: string): void
  static generateIdSeed(): string
  static generateId(): string
  newId(): string
  getComment(id: string): Comment | null
  removeCommentId(id: string): void
  getChange(id: string): TrackedChange | null
  getChanges(ids: string[]): TrackedChange[]
  removeChangeId(id: string): void
  removeChangeIds(ids: string[]): void
  validate(text: string): void
  applyOp(op: unknown, metadata?: { user_id?: string; ts?: Date }): void
  getDirtyState(): { change: { removed: Record<string, unknown>; added: Record<string, unknown>; moved: Record<string, unknown> }; comment: { removed: Record<string, unknown>; added: Record<string, unknown>; moved: Record<string, unknown> } }
  resetDirtyState(): void
}
export default RangesTracker
