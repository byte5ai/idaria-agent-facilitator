// The administrator API (spec 5.8, 7): metadata of every moderation, contents
// only through an audited access with a stated reason, and termination.
//
// The kernel mounts it behind its session gate (`auth: 'session'`), so every
// request here already belongs to a signed-in administrator. Reading contents also
// needs the access scope `facilitation.content` (ADR 0424), checked per
// request by the kernel; metadata, the audit list and termination do not. `handle()` is the
// whole API as a function of plain values; `router()` adapts it to Express,
// which the kernel provides. No Express import: the package ships unbundled
// and a middleware is just a function.

import { ACCESS_SCOPE_REQUIRED_CODE } from '@idaria/plugin-api';

import { Refusal } from '../engine/core.js';
import type { FacilitationEngine } from '../engine/engine.js';
import { listAudit, listMetadata, operatorContent, operatorTerminate } from '../engine/governance.js';

export const OPERATOR_API_PREFIX = '/api/v1/facilitation';

/** The access scope that opens the contents of a moderation (ADR 0424),
 *  declared in `permissions.access_scopes` of the manifest. */
export const CONTENT_ACCESS_SCOPE = 'facilitation.content';


export interface ApiRequest {
  method: string;
  /** Path below the mount point, e.g. '/facilitations/<id>/content'. */
  path: string;
  query: Record<string, unknown>;
  body: unknown;
  /** Who is signed in, as the kernel resolved it. */
  actor: string;
  /** ADR 0424 — whether the caller holds `facilitation.content` now, as the
   *  kernel answers it for this request. Absent: contents stay closed. */
  holdsContentScope?: () => Promise<boolean>;
}

export interface ApiResponse {
  status: number;
  body: { ok: boolean; data: unknown; error: { code: string; message: string } | null; meta?: Record<string, unknown> };
}

const ok = (data: unknown, meta?: Record<string, unknown>): ApiResponse => ({ status: 200, body: { ok: true, data, error: null, ...(meta ? { meta } : {}) } });
const fail = (status: number, code: string, message: string): ApiResponse => ({ status, body: { ok: false, data: null, error: { code, message } } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHASES = ['configuring', 'active', 'concluding', 'closed', 'aborted'];
const STATUS_BY_CODE: Record<string, number> = { not_found: 404, reason_required: 400, not_live: 409, unknown_facilitation: 404 };

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
const field = (body: unknown, key: string): string | undefined =>
  body !== null && typeof body === 'object' ? text((body as Record<string, unknown>)[key]) : undefined;

/** The kernel's answer for this request; no check, or one that fails, is no. */
async function holdsContentScope(engine: FacilitationEngine, request: ApiRequest): Promise<boolean> {
  if (!request.holdsContentScope) return false;
  try {
    return await request.holdsContentScope();
  } catch (err) {
    // Error class only: the request carries no content worth logging.
    engine.core.log(`administrator api: access scope check failed (${err instanceof Error ? err.name : typeof err}), refusing contents`);
    return false;
  }
}

export async function handle(engine: FacilitationEngine, request: ApiRequest): Promise<ApiResponse> {
  // One parse for the scope gate and the dispatch below, so no path variant
  // reaches the content branch without the gate.
  const segments = request.path.split('/').filter((s) => s !== '');
  const method = request.method.toUpperCase();
  const [root, id, action] = segments;
  const readsContents = root === 'facilitations' && id !== undefined && action === 'content' && method === 'POST';
  // ADR 0424 — the scope comes first: before the engine, the reason and the
  // audit row, so a caller without it learns nothing about the moderation.
  if (readsContents && !(await holdsContentScope(engine, request))) {
    return fail(403, ACCESS_SCOPE_REQUIRED_CODE, 'You do not have access to this.');
  }
  if (!engine.available()) return fail(503, 'engine_unavailable', 'The moderation engine has no database.');
  const db = engine.core.db();
  try {
    if (root !== 'facilitations') return fail(404, 'not_found', 'No such resource.');

    if (id === undefined) {
      if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
      const phase = text(request.query['phase']);
      if (phase !== undefined && !PHASES.includes(phase)) return fail(400, 'bad_phase', `phase must be one of: ${PHASES.join(', ')}`);
      const facilitator = text(request.query['facilitator']);
      const data = await listMetadata(db, { ...(phase ? { phase } : {}), ...(facilitator ? { facilitator } : {}) });
      return ok(data, { total: data.length });
    }

    if (!UUID.test(id)) return fail(400, 'bad_id', 'The moderation id is not valid.');

    if (action === undefined) {
      if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
      const [data] = await listMetadata(db, { id });
      return data ? ok(data) : fail(404, 'not_found', 'No such moderation.');
    }

    if (action === 'audit' && method === 'GET') {
      const audit = await listAudit(db, id);
      return ok(audit.map((a) => ({ action: a.action, actor: a.actor, reason: a.reason, occurredAt: a.occurredAt.toISOString() })));
    }

    // Reading contents is a POST: it writes the audit record and needs a
    // reason. `readsContents` above is this branch's condition; the gate ran.
    if (readsContents) {
      return ok(await operatorContent(engine.core, id, request.actor, field(request.body, 'reason')));
    }

    if (action === 'terminate' && method === 'POST') {
      const ended = await operatorTerminate(engine.core, id, request.actor, field(request.body, 'reason'));
      return ok({ id: ended.id, phase: ended.phase });
    }

    return fail(404, 'not_found', 'No such resource.');
  } catch (err) {
    if (err instanceof Refusal) return fail(STATUS_BY_CODE[err.code] ?? 400, err.code, err.message);
    engine.core.log(`administrator api ${method} ${request.path} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    // The detail stays in the server log.
    return fail(500, 'internal_error', 'The request could not be completed.');
  }
}

interface ExpressLikeRequest {
  method: string;
  path?: string;
  url?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  headers: Record<string, string | string[] | undefined>;
}

interface ExpressLikeResponse {
  status(code: number): ExpressLikeResponse;
  json(body: unknown): unknown;
}

/** Resolves the signed-in administrator for the audit trail. */
export type ActorResolver = (cookieHeader: string | undefined) => Promise<string | undefined>;

/** Whether the caller of this request holds {@link CONTENT_ACCESS_SCOPE} now:
 *  the kernel's answer (`ctx.accessScopes.routeCallerHolds`). */
export type ContentAccessCheck = (req: unknown) => Promise<boolean>;

export function router(engine: FacilitationEngine, resolveActor: ActorResolver, contentAccess: ContentAccessCheck | undefined) {
  return (req: ExpressLikeRequest, res: ExpressLikeResponse): void => {
    void (async () => {
      const cookie = req.headers['cookie'];
      // The session gate already ran; this only names the administrator. An
      // administrator the kernel cannot name is refused for anything audited.
      const actor = await resolveActor(Array.isArray(cookie) ? cookie.join('; ') : cookie);
      const path = req.path ?? (req.url ?? '/').split('?')[0] ?? '/';
      const audited = req.method.toUpperCase() === 'POST';
      if (audited && !actor) {
        res.status(403).json(fail(403, 'unknown_operator', 'The signed-in administrator could not be identified, so this action cannot be audited.').body);
        return;
      }
      const response = await handle(engine, {
        method: req.method,
        path,
        query: req.query ?? {},
        body: req.body,
        actor: actor ?? 'operator',
        ...(contentAccess ? { holdsContentScope: () => contentAccess(req) } : {}),
      });
      res.status(response.status).json(response.body);
    })();
  };
}
