import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { APP_CONFIG, AppConfig } from '../config';
import { RequestContext } from '../context';
import { ApiError } from '../errors';

/** Thin query helper bound to one transaction. */
export class Tx {
  constructor(public readonly client: PoolClient) {}

  async many<T extends QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.client.query<T>(sql, params)).rows;
  }
  async one<T extends QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.client.query<T>(sql, params)).rows[0];
  }
  async must<T extends QueryResultRow = any>(sql: string, params: unknown[], what: string): Promise<T> {
    const row = await this.one<T>(sql, params);
    if (!row) throw ApiError.notFound(what);
    return row;
  }
  async exec(sql: string, params: unknown[] = []): Promise<number> {
    return (await this.client.query(sql, params)).rowCount ?? 0;
  }
}

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  readonly pool: Pool;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.pool = new Pool({ connectionString: config.appDatabaseUrl, max: config.dbPoolSize });
  }

  /**
   * Run fn in a transaction scoped to the caller's tenant.
   * app.tenant_id is set with SET LOCAL semantics, so row-level security isolates every query.
   */
  async tx<T>(ctx: RequestContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!ctx.tenantId) throw ApiError.forbidden('Token is not bound to a tenant');
    const idem = ctx.idempotency && !ctx.idempotency.used ? ctx.idempotency : undefined;
    if (!idem) return this.run(ctx.tenantId, fn);
    idem.used = true; // only the request's first transaction carries the key
    return this.run(ctx.tenantId, async (tx) => {
      // Inside the business transaction: a concurrent request with the same key waits on this insert until we
      // commit (then replays our answer) or roll back (then does the work itself). Nothing is ever done twice.
      const fresh = await tx.one(
        `INSERT INTO idempotency_keys (tenant_id, key, subject, method, path, request_hash)
         VALUES (current_tenant(), $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING key`,
        [idem.key, ctx.subject, idem.method, idem.path, idem.hash],
      );
      if (!fresh) {
        const prior = await tx.must<{ request_hash: string; status: string; response_body: unknown }>(
          'SELECT request_hash, status, response_body FROM idempotency_keys WHERE key = $1 AND subject = $2',
          [idem.key, ctx.subject],
          'Idempotency key',
        );
        if (prior.request_hash !== idem.hash) {
          throw ApiError.conflict('idempotency_key_reused', 'This Idempotency-Key was already used for a different request');
        }
        return prior.response_body as T;
      }
      const result = await fn(tx);
      await tx.exec(
        `UPDATE idempotency_keys SET status = 'DONE', response_body = $3::jsonb WHERE key = $1 AND subject = $2`,
        [idem.key, ctx.subject, JSON.stringify(result ?? null)],
      );
      if (Math.random() < 0.01) await tx.exec(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
      return result;
    });
  }

  /** Platform-level transaction without a tenant (only tables without RLS are visible). */
  async platformTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.run(null, fn);
  }

  private async run<T>(tenantId: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Tenant for row-level security, and limits: a lock wait or a runaway query fails fast (and is retried by
      // the caller or the user) instead of holding connections and blocking other users of the terminal.
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true),
                set_config('lock_timeout', $3, true), set_config('idle_in_transaction_session_timeout', $4, true)`,
        [tenantId ?? '', String(this.config.dbStatementTimeoutMs), String(this.config.dbLockTimeoutMs), String(this.config.dbStatementTimeoutMs * 2)],
      );
      const result = await fn(new Tx(client));
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
