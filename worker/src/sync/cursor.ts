/** Folder sync: per-project doc-edit cursor in D1 (table sync_doc_cursor, migration 0900). */
export async function bumpDocCursor(db: D1Database, projectId: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sync_doc_cursor (project_id, seq, updated_at) VALUES (?1, 1, ?2)
       ON CONFLICT(project_id) DO UPDATE SET seq = seq + 1, updated_at = excluded.updated_at`,
    )
    .bind(projectId, Date.now())
    .run()
}
