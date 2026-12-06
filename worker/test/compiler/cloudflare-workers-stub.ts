// Minimal stand-ins for `cloudflare:workers` so compiler modules load under plain Node.
export class DurableObject<E = unknown> {
  constructor(
    public ctx: unknown,
    public env: E
  ) {}
}
export class WorkerEntrypoint<E = unknown> {
  constructor(
    public ctx: unknown,
    public env: E
  ) {}
}
