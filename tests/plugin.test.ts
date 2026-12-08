import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PluginContext } from '@idaria/plugin-api';

import { ENGINE_SERVICE_NAME, NO_DATABASE_REASON, activate } from '../src/plugin.js';
import type { FacilitationEngineInfo } from '../src/plugin.js';
import { textOf } from './harness.js';

function bareContext(overrides: Partial<Record<string, unknown>> = {}) {
  const logs: string[] = [];
  const provided = new Map<string, unknown>();
  const tools: string[] = [];
  const routes: string[] = [];
  const routers: unknown[] = [];
  const ui: unknown[] = [];
  const nav: unknown[] = [];
  const ctx = {
    agentId: '@idaria/agent-facilitator',
    log: (...args: unknown[]) => logs.push(args.join(' ')),
    config: { get: () => undefined },
    routes: {
      register: (prefix: string, router: unknown) => {
        routes.push(prefix);
        routers.push(router);
        return () => undefined;
      },
    },
    jobs: { register: () => () => undefined },
    uiRoutes: {
      register: (descriptor: unknown) => {
        ui.push(descriptor);
        return () => undefined;
      },
      registerNav: (entry: unknown) => {
        nav.push(entry);
        return () => undefined;
      },
    },
    tools: {
      register: (spec: { name: string }) => {
        tools.push(spec.name);
        return () => undefined;
      },
    },
    services: {
      get: () => undefined,
      getOptional: () => undefined,
      has: () => false,
      provide: (name: string, impl: unknown) => {
        provided.set(name, impl);
        return () => provided.delete(name);
      },
    },
    ...overrides,
  } as unknown as PluginContext;
  return { ctx, logs, provided, tools, routes, routers, ui, nav };
}

test('without the SQL grant the engine activates, reports itself unavailable and says why', async () => {
  const { ctx, logs, provided } = bareContext();
  const handle = await activate(ctx);
  assert.equal(handle.info.available, false);
  assert.equal(handle.info.unavailableReason, NO_DATABASE_REASON);
  assert.ok(logs.some((l) => l.includes(NO_DATABASE_REASON)));
  assert.equal((provided.get(ENGINE_SERVICE_NAME) as FacilitationEngineInfo).available, false);
  await handle.close();
  assert.equal(provided.has(ENGINE_SERVICE_NAME), false, 'close() withdraws the engine capability');
});

test('every missing kernel service is logged once, none of them stops activation', async () => {
  const { ctx, logs } = bareContext();
  await activate(ctx);
  for (const name of ['executionAuthorization', 'executionGrants', 'conversationMessages@2', 'agentTurn@2', 'conversationSend@2', 'facilitation.followup']) {
    assert.equal(logs.filter((l) => l.includes(`'${name}'`)).length, 1, name);
  }
  // The first major of the message service is only asked to give back a
  // subscription from before 1.4.0: a kernel without it lacks nothing.
  assert.equal(logs.filter((l) => l.includes("'conversationMessages'")).length, 0);
});

test('a failing migration makes the engine unavailable instead of failing activation', async () => {
  const { ctx } = bareContext({
    // The database is there; the migration is what fails.
    sql: {
      ledger: 'plg_idaria_agent_facilitator_migrations',
      schema: 'plg_idaria_agent_facilitator',
      query: async () => ({ rows: [], rowCount: 0 }),
      transaction: async () => undefined,
      runMigrations: async () => {
        throw new Error('lock timeout');
      },
    },
  });
  const handle = await activate(ctx);
  assert.equal(handle.info.available, false);
  assert.match(handle.info.unavailableReason ?? '', /lock timeout/);
});

test('without a database the tools still exist and say that the engine is not available', async () => {
  const { ctx, tools } = bareContext();
  const handle = await activate(ctx);
  assert.ok(tools.includes('facilitation_start'));
  const { buildTools } = await import('../src/tools/index.js');
  const start = buildTools(handle.engine).find((t) => t.spec.name === 'facilitation_start');
  const answer = await start?.handler(
    { goal: 'g', definitionOfDone: 'd' },
    { agentSlug: 'mira', channelType: 'teams', conversationId: 'c1', callerPrincipalId: 'user:anna' },
  );
  assert.match(textOf(answer), /^Not available: facilitation is not set up completely/);
  const noContext = await start?.handler({ goal: 'g', definitionOfDone: 'd' });
  assert.match(textOf(noContext), /a facilitation is never guessed/);
});

test('the operator API is mounted and the facilitations view is in the navigation with English and German labels', async () => {
  const { ctx, routes, ui, nav } = bareContext();
  await activate(ctx);
  assert.deepEqual(routes, ['/api/v1/facilitation']);
  assert.deepEqual(nav, [{ navId: 'facilitations', pluginUi: true, order: 40, label: { en: 'Facilitations', de: 'Moderationen' } }]);
  assert.equal((ui[0] as { path: string }).path, '/ui/');
});

type OperatorHandler = (req: Record<string, unknown>, res: unknown) => void;

/** One request through the mounted operator API. */
function callOperatorApi(handler: OperatorHandler, method: string, path: string): Promise<{ status: number; body: { error: { code: string; message: string } | null } }> {
  return new Promise((resolve) => {
    const res = {
      code: 200,
      status(code: number) {
        this.code = code;
        return this;
      },
      json(payload: unknown) {
        resolve({ status: this.code, body: payload as { error: { code: string; message: string } | null } });
        return undefined;
      },
    };
    handler({ method, path, query: {}, body: { reason: 'Complaint from a participant' }, headers: { cookie: 'session=x' } }, res);
  });
}

const CONTENT_PATH = '/facilitations/00000000-0000-4000-8000-000000000001/content';

test('ADR 0424: contents open only when the kernel says the caller holds facilitation.content', async () => {
  const asked: Array<{ req: unknown; scope: string }> = [];
  let held = false;
  const accessScopes = {
    routeCallerHolds: async (req: unknown, scope: string) => {
      asked.push({ req, scope });
      return held ? { outcome: 'held', via: 'binding' } : { outcome: 'refused', reason: 'not_held' };
    },
    turnAudienceHolds: async () => ({ outcome: 'refused', reason: 'unattributed' }),
  };
  const { ctx, routers } = bareContext({
    accessScopes,
    operatorAuth: { sessionPrincipal: async () => ({ email: 'ops@example.com' }) },
  });
  await activate(ctx);
  const api = routers[0] as OperatorHandler;

  const refused = await callOperatorApi(api, 'POST', CONTENT_PATH);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error?.code, 'access.scope_required');
  assert.doesNotMatch(JSON.stringify(refused.body), /facilitation\.content/, 'the refusal names no scope');
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.scope, 'facilitation.content');

  held = true;
  // Past the scope the request reaches the engine, which has no database here.
  assert.equal((await callOperatorApi(api, 'POST', CONTENT_PATH)).body.error?.code, 'engine_unavailable');

  // Metadata and termination are not behind the scope.
  held = false;
  asked.length = 0;
  assert.equal((await callOperatorApi(api, 'GET', '/facilitations')).body.error?.code, 'engine_unavailable');
  assert.equal((await callOperatorApi(api, 'POST', '/facilitations/00000000-0000-4000-8000-000000000001/terminate')).body.error?.code, 'engine_unavailable');
  assert.equal(asked.length, 0);
});

test('ADR 0424: a scope check that throws refuses contents and is logged without content', async () => {
  const accessScopes = {
    routeCallerHolds: async () => {
      throw new TypeError('kernel unavailable: secret detail');
    },
    turnAudienceHolds: async () => ({ outcome: 'refused', reason: 'unattributed' }),
  };
  const { ctx, routers, logs } = bareContext({
    accessScopes,
    operatorAuth: { sessionPrincipal: async () => ({ email: 'ops@example.com' }) },
  });
  await activate(ctx);
  const refused = await callOperatorApi(routers[0] as OperatorHandler, 'POST', CONTENT_PATH);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error?.code, 'access.scope_required');
  assert.ok(logs.some((l) => l.includes('access scope check failed (TypeError)')), 'the failure is logged');
  assert.ok(!logs.some((l) => l.includes('secret detail')), 'the error message stays out of the log');
});

test('ADR 0424: without ctx.accessScopes contents stay closed, the rest of the operator API works', async () => {
  const { ctx, routers } = bareContext({ operatorAuth: { sessionPrincipal: async () => ({ email: 'ops@example.com' }) } });
  await activate(ctx);
  const api = routers[0] as OperatorHandler;
  const refused = await callOperatorApi(api, 'POST', CONTENT_PATH);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error?.code, 'access.scope_required');
  assert.equal((await callOperatorApi(api, 'GET', '/facilitations')).body.error?.code, 'engine_unavailable');
});
