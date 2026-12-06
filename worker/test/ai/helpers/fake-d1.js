// Minimal D1Database fake over node:sqlite (Node >= 22). Plain JS so tsc (workers types only) skips it.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'

class Stmt {
  constructor(db, sql, params = []) {
    this.db = db
    this.sql = sql
    this.params = params
  }
  bind(...params) {
    return new Stmt(this.db, this.sql, params)
  }
  _norm() {
    // D1 uses ?1 ?2 positional params; node:sqlite supports ?NNN too.
    return this.params.map(p => (typeof p === 'boolean' ? (p ? 1 : 0) : p))
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this._norm())
    return { success: true, results: [], meta: { changes: Number(info.changes) } }
  }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this._norm())
    return { success: true, results: rows.map(r => ({ ...r })), meta: {} }
  }
  async first(col) {
    const row = this.db.prepare(this.sql).get(...this._norm())
    if (!row) return null
    return col ? row[col] : { ...row }
  }
}

export function createFakeD1(migrationPaths = []) {
  const db = new DatabaseSync(':memory:')
  for (const p of migrationPaths) db.exec(readFileSync(p, 'utf8'))
  return {
    raw: db,
    prepare: sql => new Stmt(db, sql),
    batch: async stmts => Promise.all(stmts.map(s => (/^\s*select|\breturning\b/i.test(s.sql) ? s.all() : s.run()))),
    exec: async sql => {
      db.exec(sql)
      return { count: 1, duration: 0 }
    },
  }
}
