// Visibility, retention and quotas (spec 5.8, 5.10).
//
//   Active participants   everything of the facilitation.
//   Participants who left what was recorded while they were members.
//   Other users           nothing.
//   Operator              metadata; contents and protocol only through an
//                         audited access with a stated reason.

import { HOUR_MS } from '../clock.js';
import type { Queryable } from '../db/pool.js';
import { insert, rows } from '../db/sql.js';
import * as store from '../db/store.js';
import type { AccessAudit, Facilitation, LifecycleState, Phase } from '../model.js';
import { LIVE_PHASES, lifecycleOf } from '../model.js';
import { texts } from '../texts/index.js';
import type { EngineCore } from './core.js';
import { Refusal } from './core.js';
import { abortFacilitation, abortInWork, registerStartCheck } from './lifecycle.js';
import { limitsOf } from './quota.js';
import { buildProtocol } from './protocol.js';
import { registerJobHandler } from './scheduler.js';

// ── visibility ──────────────────────────────────────────────────────────────

/** The protocol as one person may see it. */
export async function protocolFor(q: Queryable, f: Facilitation, principalId: string): Promise<string> {
  const participant = await store.getParticipant(q, f.id, principalId);
  if (!participant) throw new Refusal('not_visible', texts(f.language).notVisible());
  if (participant.status === 'active') return buildProtocol(q, f);
  // Somebody who left sees what was recorded while they were a member.
  return buildProtocol(q, f, { until: participant.leftAt ?? participant.changedAt });
}

export interface FacilitationMetadata {
  id: string;
  facilitator: string;
  channelType: string;
  conversationId: string;
  phase: Phase;
  /** Where it is in the lifecycle of the specification (5.2): the phase,
   *  and after the close `following_up` or `ended`. */
  state: LifecycleState;
  format: string;
  language: string;
  counts: { participants: number; activeParticipants: number; contributions: number; decisions: number; actionItems: number; steps: number; messagesSent: number };
  deadline: string | null;
  createdAt: string;
  activatedAt: string | null;
  concludedAt: string | null;
  closedAt: string | null;
  closeReason: string | null;
  followupState: string;
  /** When the retention period ends: counted from `ended` or `aborted`. */
  purgeAfter: string | null;
  endedAt: string | null;
  /** When the records are actually deleted: the later of the retention end
   *  and the end of every scope and closing still running (spec 5.8). */
  effectiveDeletionAt: string | null;
}

interface MetadataRow {
  id: string;
  participants: string;
  activeParticipants: string;
  contributions: string;
  decisions: string;
  actionItems: string;
  steps: string;
  effectiveDeletionAt: Date | null;
}

/** The effective deletion time of a facilitation (spec 5.8, criterion 61):
 *  the later of its retention end and the end of every closing and scope
 *  still running. Plugin tables, outbox and the kernel's events go with it. */
export const EFFECTIVE_DELETION_SQL = `CASE WHEN f.purge_after IS NULL THEN NULL ELSE greatest(
    f.purge_after,
    (SELECT max(c.absolute_until) FROM plg_idaria_agent_facilitator_closings c WHERE c.facilitation_id = f.id AND c.ended_at IS NULL),
    (SELECT max(s.deadline) FROM plg_idaria_agent_facilitator_scopes s WHERE s.facilitation_id = f.id AND s.state = 'open')) END`;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/** What an operator sees without asking: no goal, no contents, no names. */
export async function listMetadata(q: Queryable, filter: { phase?: string; facilitator?: string; id?: string } = {}): Promise<FacilitationMetadata[]> {
  const facilitations = await rows<Facilitation>(
    q,
    `SELECT * FROM plg_idaria_agent_facilitator_facilitations
      WHERE ($1::text IS NULL OR phase = $1) AND ($2::text IS NULL OR facilitator_agent = $2) AND ($3::uuid IS NULL OR id = $3)
      ORDER BY created_at DESC LIMIT 500`,
    [filter.phase ?? null, filter.facilitator ?? null, filter.id ?? null],
  );
  if (facilitations.length === 0) return [];
  const counts = await rows<MetadataRow>(
    q,
    `SELECT f.id,
            (SELECT count(*) FROM plg_idaria_agent_facilitator_participants p WHERE p.facilitation_id = f.id) AS participants,
            (SELECT count(*) FROM plg_idaria_agent_facilitator_participants p WHERE p.facilitation_id = f.id AND p.status = 'active') AS active_participants,
            (SELECT count(*) FROM plg_idaria_agent_facilitator_contributions c WHERE c.facilitation_id = f.id AND c.status = 'valid') AS contributions,
            (SELECT count(*) FROM plg_idaria_agent_facilitator_decisions d WHERE d.facilitation_id = f.id) AS decisions,
            (SELECT count(*) FROM plg_idaria_agent_facilitator_action_items a WHERE a.facilitation_id = f.id AND a.status <> 'declined') AS action_items,
            (SELECT count(*) FROM plg_idaria_agent_facilitator_steps s WHERE s.facilitation_id = f.id) AS steps,
            ${EFFECTIVE_DELETION_SQL} AS effective_deletion_at
       FROM plg_idaria_agent_facilitator_facilitations f WHERE f.id = ANY($1::uuid[])`,
    [`{${facilitations.map((f) => f.id).join(',')}}`],
  );
  const byId = new Map(counts.map((c) => [c.id, c]));
  return facilitations.map((f) => {
    const c = byId.get(f.id);
    return {
      id: f.id,
      facilitator: f.facilitatorAgent,
      channelType: f.channelType,
      conversationId: f.conversationId,
      phase: f.phase,
      state: lifecycleOf(f),
      format: f.format,
      language: f.language,
      counts: {
        participants: Number(c?.participants ?? 0),
        activeParticipants: Number(c?.activeParticipants ?? 0),
        contributions: Number(c?.contributions ?? 0),
        decisions: Number(c?.decisions ?? 0),
        actionItems: Number(c?.actionItems ?? 0),
        steps: Number(c?.steps ?? 0),
        messagesSent: f.messagesSent,
      },
      deadline: iso(f.deadline),
      createdAt: f.createdAt.toISOString(),
      activatedAt: iso(f.activatedAt),
      concludedAt: iso(f.concludedAt),
      closedAt: iso(f.closedAt),
      closeReason: f.phase === 'closed' ? f.closeReason : f.closeReason ? 'ended without a result' : null,
      followupState: f.followupState,
      purgeAfter: iso(f.purgeAfter),
      endedAt: iso(f.endedAt),
      effectiveDeletionAt: iso(c?.effectiveDeletionAt ?? null),
    };
  });
}

const MIN_REASON = 10;

function requireReason(reason: string | undefined): string {
  const trimmed = (reason ?? '').trim();
  if (trimmed.length < MIN_REASON) throw new Refusal('reason_required', `State why you need this, in at least ${String(MIN_REASON)} characters. The reason is recorded.`);
  return trimmed;
}

async function audit(engine: EngineCore, facilitationId: string, action: AccessAudit['action'], actor: string, reason: string): Promise<void> {
  await insert<AccessAudit>(engine.db(), 'plg_idaria_agent_facilitator_access_audit', { facilitationId, action, actor, reason, occurredAt: engine.now() });
}

/** Contents and protocol for an operator: audited, with a stated reason, and
 *  noted in the facilitation's own protocol. */
export async function operatorContent(engine: EngineCore, facilitationId: string, actor: string, reason: string | undefined): Promise<{ protocol: string; goal: string }> {
  const stated = requireReason(reason);
  const f = await store.getFacilitation(engine.db(), facilitationId);
  if (!f) throw new Refusal('not_found', 'No such facilitation.');
  // The audit row is written before anything is returned.
  await audit(engine, f.id, 'content_read', actor, stated);
  await store.appendEvent(engine.db(), { facilitationId: f.id, kind: 'operator_access', actor: 'operator', occurredAt: engine.now(), payload: { reason: stated } });
  return { protocol: await buildProtocol(engine.db(), f), goal: f.goal };
}

/** An operator ends a facilitation: audited, and reported in the group. */
export async function operatorTerminate(engine: EngineCore, facilitationId: string, actor: string, reason: string | undefined): Promise<Facilitation> {
  const stated = requireReason(reason);
  const f = await store.getFacilitation(engine.db(), facilitationId);
  if (!f) throw new Refusal('not_found', 'No such facilitation.');
  if (!LIVE_PHASES.includes(f.phase)) throw new Refusal('not_live', `The facilitation is already ${f.phase}.`);
  await audit(engine, f.id, 'terminate', actor, stated);
  return abortFacilitation(engine, f.id, { reason: texts(f.language).abortOperator(stated), actor: 'operator' });
}

export const listAudit = (q: Queryable, facilitationId: string): Promise<AccessAudit[]> =>
  rows<AccessAudit>(q, 'SELECT * FROM plg_idaria_agent_facilitator_access_audit WHERE facilitation_id = $1 ORDER BY id', [facilitationId]);

// ── quotas ──────────────────────────────────────────────────────────────────

/** May this facilitator start another facilitation? Refuses with the system
 *  notice the facilitator passes on to the conversation. */
export async function checkStartQuota(engine: EngineCore, facilitatorAgent: string, language: 'de' | 'en'): Promise<void> {
  const q = engine.db();
  const { config } = engine;
  const t = texts(language).system;
  const own = limitsOf(config, facilitatorAgent);
  if ((await store.countByPhase(q, LIVE_PHASES, facilitatorAgent)) >= own.active) throw new Refusal('quota_active', t.activeQuota(own.active));
  if ((await store.countByPhase(q, LIVE_PHASES)) >= config.maxActiveInstance) throw new Refusal('quota_instance', t.instanceQuota(config.maxActiveInstance));
  if ((await store.countStartsSince(q, facilitatorAgent, new Date(engine.now().getTime() - HOUR_MS))) >= own.startsPerHour) {
    throw new Refusal('quota_starts', t.startQuota(own.startsPerHour));
  }
}

// ── retention ───────────────────────────────────────────────────────────────

/** Facilitations deleted by one statement, and statements per pass. Each
 *  delete cascades through every table of a facilitation, so it is kept
 *  small: a backlog is worked off over several ticks, not in one transaction. */
export const PURGE_BATCH = 25;
export const PURGE_MAX_BATCHES = 8;

/** Delete what is past its retention, in bounded batches. Records and
 *  protocol go; the result in the chat stays where the channel keeps it. The
 *  access audit stays too. */
export async function purgeExpired(engine: EngineCore, opts: { maxBatches?: number } = {}): Promise<string[]> {
  const purged: string[] = [];
  for (let batch = 0; batch < (opts.maxBatches ?? PURGE_MAX_BATCHES); batch += 1) {
    const deleted = await engine.db().query<{ id: string }>(
      `DELETE FROM plg_idaria_agent_facilitator_facilitations
        WHERE id IN (
          SELECT id FROM plg_idaria_agent_facilitator_facilitations
           WHERE purge_after IS NOT NULL AND purge_after <= $1 AND phase IN ('closed', 'aborted') AND followup_state <> 'active'
             -- Never while a closing or a scope still runs: its documents
             -- may still go out (spec 5.8, criterion 61).
             AND NOT EXISTS (SELECT 1 FROM plg_idaria_agent_facilitator_closings c WHERE c.facilitation_id = plg_idaria_agent_facilitator_facilitations.id AND c.ended_at IS NULL)
             AND NOT EXISTS (SELECT 1 FROM plg_idaria_agent_facilitator_scopes s WHERE s.facilitation_id = plg_idaria_agent_facilitator_facilitations.id AND s.state = 'open')
           ORDER BY purge_after
           LIMIT ${String(PURGE_BATCH)}
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id`,
      [engine.now()],
    );
    purged.push(...deleted.rows.map((r) => r.id));
    // The scopes on record have no foreign key (0006); they go with their facilitation.
    if (deleted.rows.length > 0) await engine.db().query('DELETE FROM plg_idaria_agent_facilitator_scopes WHERE facilitation_id = ANY($1::uuid[])', [`{${deleted.rows.map((r) => r.id).join(',')}}`]);
    if (deleted.rows.length < PURGE_BATCH) break;
  }
  for (const id of purged) engine.log(`facilitation ${id}: records deleted after the retention period`);
  return purged;
}

export function installGovernance(): void {
  registerStartCheck(checkStartQuota);
  // No facilitation stays open forever: reaching the maximum duration ends
  // it with an abort report, never silently.
  // The time to set a facilitation up is bounded by its `configuring` scope
  // (72 hours unless the instance says otherwise). When it runs out the
  // facilitation ends with one short note and gives the conversation back.
  registerJobHandler('configuring_end', async (w) => {
    if (w.f.phase !== 'configuring') return;
    await abortInWork(w, { reason: texts(w.f.language).abortConfiguringExpired(), actor: 'engine' });
  });
  registerJobHandler('lifetime', async (w) => {
    // A concluding facilitation is bounded by its closing's own limits
    // (closing.ts), not by the maximum duration.
    if (w.f.phase !== 'configuring' && w.f.phase !== 'active') return;
    await abortInWork(w, { reason: texts(w.f.language).abortLifetime(w.config.maxLifetimeDays), actor: 'engine' });
  });
}
