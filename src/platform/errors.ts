import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import type { Response } from 'express';
import { ZodError } from 'zod';

/** Domain error rendered as RFC 9457 problem+json. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
  static notFound(what: string) {
    return new ApiError(404, 'not_found', `${what} not found`);
  }
  static conflict(code: string, message: string, details?: unknown) {
    return new ApiError(409, code, message, details);
  }
  static invalid(message: string, details?: unknown) {
    return new ApiError(422, 'validation_failed', message, details);
  }
  static forbidden(message = 'Forbidden') {
    return new ApiError(403, 'forbidden', message);
  }
  static unauthorized(message = 'Unauthorized') {
    return new ApiError(401, 'unauthorized', message);
  }
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    let status = 500;
    let body: Record<string, unknown> = { type: 'about:blank', title: 'internal_error', detail: 'Unexpected error' };

    if (err instanceof ApiError) {
      status = err.status;
      body = { type: 'about:blank', title: err.code, detail: err.message, ...(err.details ? { errors: err.details } : {}) };
    } else if (err instanceof ZodError) {
      status = 422;
      body = {
        type: 'about:blank',
        title: 'validation_failed',
        detail: 'Request body is invalid',
        errors: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
    } else if (err instanceof HttpException) {
      status = err.getStatus();
      body = { type: 'about:blank', title: 'http_error', detail: err.message };
    } else if (isPgError(err)) {
      const mapped = mapPgError(err);
      status = mapped.status;
      body = { type: 'about:blank', title: mapped.code, detail: mapped.message };
      // Unexpected database errors are bugs: log them server-side (the client only sees a generic message).
      // eslint-disable-next-line no-console
      if (status >= 500) console.error(`database error ${err.code}: ${(err as unknown as Error).message}`);
    } else {
      // eslint-disable-next-line no-console
      console.error(err);
    }
    res.status(status).type('application/problem+json').send(JSON.stringify({ status, ...body }));
  }
}

interface PgError {
  code: string;
  constraint?: string;
  detail?: string;
}
function isPgError(e: unknown): e is PgError {
  return typeof e === 'object' && e !== null && typeof (e as PgError).code === 'string' && /^[0-9A-Z]{5}$/.test((e as PgError).code);
}
/** Messages for the invariants the database enforces itself (unique indexes in migrations 002 and 009). */
const INVARIANTS: Record<string, string> = {
  units_active_ref: 'This unit number is already active in this facility',
  units_yard_slot: 'That yard slot is already occupied',
  wi_one_open_vessel_move: 'This unit already has an open move of this kind for this call',
  wi_one_open_yard_move: 'This unit already has an open yard move',
  wi_one_restow: 'This restow already has a move',
  wi_one_load_per_cell: 'Another load is already planned into that vessel cell',
  wi_one_job_per_machine: 'This machine already holds a job',
};

function mapPgError(e: PgError): { status: number; code: string; message: string } {
  switch (e.code) {
    case '23505':
      return { status: 409, code: 'duplicate', message: INVARIANTS[e.constraint ?? ''] ?? `Already exists (${e.constraint ?? 'unique'})` };
    case '55P03': // lock_not_available (lock_timeout)
      return { status: 409, code: 'busy', message: 'Another user is changing the same records right now; please try again' };
    case '40001': // serialization_failure
    case '40P01': // deadlock_detected
      return { status: 409, code: 'retry', message: 'A concurrent change got in first; please try again' };
    case '57014': // query_canceled (statement_timeout)
      return { status: 503, code: 'timeout', message: 'The request took too long and was stopped; please try again or narrow it down' };
    case '23503':
      return { status: 422, code: 'invalid_reference', message: `Referenced record does not exist (${e.constraint ?? 'fk'})` };
    case '23514':
      return { status: 422, code: 'validation_failed', message: `Value rejected (${e.constraint ?? 'check'})` };
    case '42501':
      return { status: 403, code: 'forbidden', message: 'Row-level security rejected the write' };
    default:
      return { status: 500, code: 'database_error', message: 'Database error' };
  }
}
