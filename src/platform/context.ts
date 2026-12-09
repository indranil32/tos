/** Identity and scope of the caller, derived from the verified access token. */
export interface RequestContext {
  subject: string;
  tenantId?: string;
  tenantCode?: string;
  roles: string[];
  /** Facility codes the caller may act on; undefined = every facility of the tenant. */
  allowedFacilities?: string[];
  /** Facility selected for this request (X-Facility header). */
  facilityCode?: string;
  isPlatformAdmin: boolean;
  /**
   * Idempotency-Key of a write request. The first transaction of the request records the key together with its
   * result, in the same transaction as the change; a repeat with the same key gets the stored result back.
   */
  idempotency?: { key: string; hash: string; method: string; path: string; used?: boolean };
}

export const ROLES = {
  platformAdmin: 'platform:admin',
  admin: 'tos:admin',
  planner: 'tos:planner',
  operator: 'tos:operator',
  gate: 'tos:gate',
  billing: 'tos:billing',
  edi: 'tos:edi',
  viewer: 'tos:viewer',
} as const;
