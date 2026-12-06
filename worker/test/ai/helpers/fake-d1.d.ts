export function createFakeD1(migrationPaths?: string[]): D1Database & { raw: { prepare(sql: string): { all(...a: unknown[]): unknown[] } } }
