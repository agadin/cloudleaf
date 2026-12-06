export function createFakeD1(migrationPaths?: string[]): D1Database & {
  raw: { exec(sql: string): void; prepare(sql: string): { all(...a: unknown[]): unknown[]; get(...a: unknown[]): Record<string, unknown> | undefined } }
}
