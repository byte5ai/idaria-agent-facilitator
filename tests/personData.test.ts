// byte5ai/idaria ADR 0426: the user purge reaches the facilitation tables
// through `permissions.sql.tables` in the manifest. The kernel stores the
// declaration at activation and executes it itself, also after an uninstall,
// so a wrong declaration is only noticed when a person is erased. This suite
// reads the declaration with the kernel's own reader, checks it against the
// tables the migrations create, and runs it against a real facilitation the
// way the kernel's plugin layer does (pluginPersonDataSql.ts).

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { parsePersonPathsDeclaration, parseSqlTablesDeclaration } from '@idaria/plugin-api';
import type { PersonKeyDeclaration, PersonRowDeclaration, SqlTableDeclaration } from '@idaria/plugin-api';
import { parse } from 'yaml';

import * as store from '../src/db/store.js';
import { ANNA, BERT, CARA, createHarness, startActive } from './harness.js';
import type { Harness } from './harness.js';
import { LEDGER, MIGRATIONS_DIR, PG_SKIP } from './pg.js';

interface Manifest {
  permissions: { sql: { ledger: string; tables?: unknown }; memory?: { person_paths?: unknown } };
}

const manifest = parse(readFileSync(join(process.cwd(), 'manifest.yaml'), 'utf8')) as Manifest;
const declared = parseSqlTablesDeclaration(manifest.permissions.sql.tables);
const tables: readonly SqlTableDeclaration[] = declared.tables;
const keyed = tables.filter((t): t is SqlTableDeclaration & { person: PersonRowDeclaration } => t.person !== 'none');

/** Every table the migrations create. */
const migratedTables = (): string[] =>
  readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .flatMap((f) => [...readFileSync(join(MIGRATIONS_DIR, f), 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1] ?? ''));

test('the declaration passes the kernel reader without an issue', () => {
  assert.deepEqual(declared.issues, []);
  assert.deepEqual(parsePersonPathsDeclaration(manifest.permissions.memory?.person_paths).issues, []);
});

test('every table the migrations create is declared, the ledger without person keys, and nothing else', () => {
  const names = tables.map((t) => t.name).sort();
  assert.deepEqual(names, [...migratedTables(), LEDGER].sort());
  assert.equal(tables.find((t) => t.name === LEDGER)?.person, 'none');
  for (const name of names) assert.match(name, /^plg_idaria_agent_facilitator_/);
});

test('the memory trees are empty, so no per-person path is declared', () => {
  assert.equal(manifest.permissions.memory?.person_paths, undefined);
});

// ── against the live schema, as the kernel plans and runs a purge ──────────

let h: Harness;
before(async () => {
  if (!PG_SKIP) h = await createHarness();
});
after(async () => {
  if (!PG_SKIP) await h.close();
});

interface Column {
  type: string;
  nullable: boolean;
}

async function columnsOf(table: string): Promise<Map<string, Column>> {
  const result = await h.db.admin.query<{ column_name: string; udt_name: string; is_nullable: string }>(
    'SELECT column_name, udt_name, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2',
    [h.db.schema, table],
  );
  return new Map(result.rows.map((r) => [r.column_name, { type: r.udt_name, nullable: r.is_nullable === 'YES' }]));
}

/** Key columns of every unique index (primary keys and unique constraints included). */
async function uniqueIndexes(table: string): Promise<string[][]> {
  const result = await h.db.admin.query<{ columns: string[] }>(
    `SELECT array_agg(a.attname ORDER BY k.ord)::text[] AS columns
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
      WHERE i.indisunique AND n.nspname = $1 AND c.relname = $2
      GROUP BY i.indexrelid`,
    [h.db.schema, table],
  );
  return result.rows.map((r) => r.columns);
}

const TEXT = new Set(['text', 'varchar', 'bpchar']);

test('every key and replacement fits its live column, and no fixed value lands in a unique index', { skip: PG_SKIP }, async () => {
  for (const table of keyed) {
    const columns = await columnsOf(table.name);
    assert.ok(columns.size > 0, `${table.name} exists`);
    for (const key of table.person.keys) {
      const column = columns.get(key.column);
      assert.ok(column, `${table.name}.${key.column} exists`);
      assert.ok(TEXT.has(column.type), `${table.name}.${key.column} is text, matched without a json_path`);
    }
    for (const [name, replacement] of Object.entries(table.person.set ?? {})) {
      const column = columns.get(name);
      assert.ok(column, `${table.name}.${name} exists`);
      if (replacement === null) assert.ok(column.nullable, `${table.name}.${name} takes null`);
      else assert.ok(TEXT.has(column.type), `${table.name}.${name} takes a text`);
    }
    for (const columnsOfIndex of await uniqueIndexes(table.name)) {
      const set = table.person.set ?? {};
      const fixed = columnsOfIndex.filter((c) => Object.hasOwn(set, c) && set[c] !== null && set[c] !== 'pseudonym');
      const pseudonym = columnsOfIndex.some((c) => set[c] === 'pseudonym');
      assert.ok(fixed.length === 0 || pseudonym, `${table.name}: unique index (${columnsOfIndex.join(', ')}) gets a fixed value without a pseudonym`);
    }
  }
});

/** The values of one person per form (ADR 0426 D3); lower-case where the kernel compares without case. */
const ANNA_VALUES: Partial<Record<PersonKeyDeclaration['form'], string[]>> = {
  principal: [`user:${ANNA.id}`],
  channel_user_id: [ANNA.id],
  email: [(ANNA.email ?? '').toLowerCase()],
};
const CASE_INSENSITIVE = new Set(['principal', 'routing_principal', 'email', 'aad_object_id']);
const PSEUDONYM = `purged:${'x'.repeat(22)}`;

function match(person: PersonRowDeclaration, values: unknown[]): string {
  return person.keys
    .filter((key) => (ANNA_VALUES[key.form] ?? []).length > 0)
    .map((key) => {
      values.push(ANNA_VALUES[key.form]);
      const column = `t.${key.column}::text`;
      return `(${CASE_INSENSITIVE.has(key.form) ? `lower(${column})` : column} = ANY($${String(values.length)}::text[]))`;
    })
    .join(' OR ');
}

/** The plugin layer of a user purge: every declared table in list order, in one transaction, as the migration role. */
async function purge(): Promise<void> {
  const client = await h.db.admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${h.db.migrationRole}`);
    for (const table of keyed) {
      const values: unknown[] = [];
      const where = match(table.person, values);
      const relation = `${h.db.schema}.${table.name} AS t`;
      if (table.person.action === 'delete') {
        await client.query(`DELETE FROM ${relation} WHERE ${where}`, values);
        continue;
      }
      const assignments = Object.entries(table.person.set ?? {}).map(([column, replacement]) => {
        if (replacement === null) return `${column} = NULL`;
        values.push(replacement === 'pseudonym' ? PSEUDONYM : replacement.value);
        return `${column} = $${String(values.length)}`;
      });
      await client.query(`UPDATE ${relation} SET ${assignments.join(', ')} WHERE ${where}`, values);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function counts(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const table of tables) {
    const result = await h.db.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${h.db.schema}.${table.name}`);
    out.set(table.name, result.rows[0]?.n ?? 0);
  }
  return out;
}

async function matching(table: SqlTableDeclaration & { person: PersonRowDeclaration }): Promise<number> {
  const values: unknown[] = [];
  const result = await h.db.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${h.db.schema}.${table.name} AS t WHERE ${match(table.person, values)}`, values);
  return result.rows[0]?.n ?? 0;
}

test('a purge of one participant runs through, keeps the group rows and leaves the facilitation working', { skip: PG_SKIP }, async () => {
  const conv = h.kernel.conversation('pd-purge', [ANNA, BERT, CARA]);
  const f = await startActive(h, conv, { method: 'single', options: ['Harbour', 'Old Town'] });
  await h.kernel.say(conv, 'anna', 'A');
  await h.kernel.say(conv, 'bert', 'B');
  await h.settle();
  assert.equal((await store.listContributions(h.db.pool, f.id)).filter((c) => c.status === 'valid').length, 2);
  for (const table of keyed.filter((t) => ['events', 'participants', 'facilitations', 'contributions'].some((n) => t.name === `plg_idaria_agent_facilitator_${n}`))) {
    assert.ok((await matching(table)) > 0, `${table.name} holds the person before the purge`);
  }
  const before = await counts();

  await purge();

  const after = await counts();
  for (const table of keyed) {
    assert.equal(await matching(table), 0, `${table.name} no longer names the person`);
    if (table.person.action === 'anonymize') assert.equal(after.get(table.name), before.get(table.name), `${table.name} keeps its rows`);
  }
  const participants = await store.listParticipants(h.db.pool, f.id);
  assert.equal(participants.length, 3);
  const removed = participants.find((p) => p.principalId === PSEUDONYM);
  assert.equal(removed?.status, 'left');
  assert.equal(removed?.email, null);
  const fresh = await h.facilitation(conv);
  assert.equal(fresh.initiatorPrincipal, PSEUDONYM);
  const votes = (await store.listContributions(h.db.pool, f.id)).filter((c) => c.status === 'valid');
  assert.equal(votes.length, 2, 'the vote stays and counts');
  assert.ok(votes.some((c) => c.participantPrincipal === PSEUDONYM));

  // The others go on, and the erased vote still counts. A person who is
  // still a member of the conversation is a participant again under their
  // own key once the engine reads the member list: the purge erases data,
  // not a membership.
  await h.kernel.say(conv, 'cara', 'A');
  await h.settle();
  const status = await h.tool('facilitation_status', {}, { conversation: conv });
  assert.match(status, /Provisional tally: Harbour 2, Old Town 1/);
});

test('the event log stays append-only for everything but the purge pseudonym', { skip: PG_SKIP }, async () => {
  const conv = h.kernel.conversation('pd-append-only', [ANNA, BERT]);
  const f = await startActive(h, conv, { method: 'single', options: ['Harbour', 'Old Town'] });
  const events = 'plg_idaria_agent_facilitator_events';
  await assert.rejects(h.db.pool.query(`UPDATE ${events} SET kind = 'edited' WHERE facilitation_id = $1`, [f.id]), /append-only/);
  await assert.rejects(h.db.pool.query(`UPDATE ${events} SET actor = 'somebody' WHERE facilitation_id = $1`, [f.id]), /append-only/);
  await assert.rejects(h.db.pool.query(`UPDATE ${events} SET actor = $2, payload = payload || '{"edited": true}'::jsonb WHERE facilitation_id = $1`, [f.id, PSEUDONYM]), /append-only/);
  const updated = await h.db.pool.query(`UPDATE ${events} SET actor = $2 WHERE facilitation_id = $1`, [f.id, PSEUDONYM]);
  assert.ok((updated.rowCount ?? 0) > 0);
});
