/**
 * Wave 2.5B cross-repository helper — runs the REAL Head Office Portal edge
 * handlers (branch-sync-ingest, branch-sync-watermarks, branch-feedback-sync,
 * branch-revoke, branch-rotate-key) over loopback HTTP, backed by an ephemeral
 * PostgreSQL with the Portal's full migration chain. The Portal repository is
 * only READ (imports); nothing in it is modified.
 *
 * Run with:  node --experimental-strip-types tests/helpers/portalLifecycleGateway.ts
 * Env:       PORTAL_ROOT, GATEWAY_API_KEY, GATEWAY_BRANCH_ID, GATEWAY_INSTALLATION_ID
 * Prints:    GATEWAY_READY {"baseUrl": "..."} once listening.
 *
 * Local admin controls (call the Portal's real admin RPCs as a super admin):
 *   POST /__admin/suspend | /__admin/reactivate | /__admin/revoke
 *   GET  /__state
 */

import http from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';

const PORTAL_ROOT = resolve(process.env.PORTAL_ROOT ?? join(import.meta.dirname, '..', '..', '..', 'QMS Head Office Portal'));
const API_KEY = String(process.env.GATEWAY_API_KEY);
const BRANCH_ID = String(process.env.GATEWAY_BRANCH_ID);
const INST_ID = String(process.env.GATEWAY_INSTALLATION_ID);
const ADMIN_ID = 'a0a0a0a0-0000-4000-8000-0000000000ad';

const imp = (rel: string) => import(pathToFileURL(join(PORTAL_ROOT, rel)).href);
const lib = await imp('scripts/lib/localSupabase.ts');
const { createBranchSyncIngestHandler } = await imp('supabase/functions/branch-sync-ingest/handler.ts');
const { createBranchSyncWatermarksHandler } = await imp('supabase/functions/branch-sync-watermarks/handler.ts');
const { createBranchFeedbackSyncHandler } = await imp('supabase/functions/branch-feedback-sync/handler.ts');
const { createBranchRevokeHandler } = await imp('supabase/functions/branch-revoke/handler.ts');
const { createBranchRotateKeyHandler } = await imp('supabase/functions/branch-rotate-key/handler.ts');
const { sqlLiteral } = lib;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const pg = await lib.EphemeralLocalPostgres.create('qms-w25b-portal-');
pg.start();
lib.bootstrapSupabaseShims(pg);
lib.replayMigrationChain(pg);
pg.execSql(`
  insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data)
  values ('${ADMIN_ID}', 'w25b-admin@qms.test', now(), '{}'::jsonb) on conflict do nothing;
  insert into public.global_user_roles (user_id, role) values ('${ADMIN_ID}', 'super_admin') on conflict do nothing;
  insert into public.branches (id, code, name, status, timezone)
  values ('${BRANCH_ID}', 'W25B', 'Wave 2.5B Branch', 'active', 'Asia/Karachi');
  insert into public.branch_installations (
    id, branch_id, installation_code, display_name, status, api_key_prefix, api_key_hash, sync_protocol_version
  ) values ('${INST_ID}', '${BRANCH_ID}', 'w25b-main', 'W25B Main Server', 'active',
            '${API_KEY.slice(0, 16)}', '${sha256(API_KEY)}', 1);
`);

const findInstallation = async (hash: string) => pg.queryJsonWithPgError(`
  begin;
  set local role service_role;
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
  select coalesce((select row_to_json(t)::text from (
    select id, branch_id, installation_code, display_name, status::text as status,
           revoked_at, sync_protocol_version, sync_protocol_upgraded_at
    from public.branch_installations where api_key_hash = ${sqlLiteral(hash)}) t), 'null');
  commit;
`);
const svc = (callSql: string) => pg.queryJsonWithPgError(`
  begin;
  set local role service_role;
  select set_config('request.jwt.claims', '{"role":"service_role"}', true);
  do $$
  declare v_res jsonb;
  begin
    v_res := ${callSql};
    perform set_config('app.last_rpc_json', v_res::text, true);
  exception when others then
    raise exception 'SQLSTATE %: %', SQLSTATE, SQLERRM;
  end;
  $$;
  select current_setting('app.last_rpc_json');
  commit;
`);
const lit = (v: unknown, cast = '') => (v === null || v === undefined || v === '' ? 'NULL' : `${sqlLiteral(String(v))}${cast}`);
const keyedRpc = (fn: string) => async (p: Record<string, unknown>) => svc(`public.${fn}(
  ${lit(p.p_api_key_hash)}, ${lit(p.p_expected_branch_id, '::uuid')}, ${lit(p.p_expected_installation_id, '::uuid')},
  ${lit(p.p_reason)}, ${lit(p.p_client_ip)})`);

let baseUrl = '';
const handlers: Record<string, (req: Request) => Promise<Response>> = {};
const buildHandlers = () => {
  handlers['branch-sync-ingest'] = createBranchSyncIngestHandler({
    createDbClient: () => ({
      findInstallationByKeyHash: findInstallation,
      rpc: async (fn: string, a: Record<string, unknown>) => fn === 'record_branch_heartbeat'
        ? svc(`public.record_branch_heartbeat(${lit(a.p_installation_id, '::uuid')}, ${lit(a.p_client_ip)}, ${Number(a.p_protocol_version ?? 1)})`)
        : svc(`public.ingest_branch_event_batch(${lit(a.p_installation_id, '::uuid')}, ${sqlLiteral(JSON.stringify(a.p_events ?? []))}::jsonb, ${lit(a.p_client_ip)}, ${Number(a.p_protocol_version ?? 1)})`),
    }),
    logger: { error: () => {}, warn: () => {} },
  });
  handlers['branch-sync-watermarks'] = createBranchSyncWatermarksHandler({
    createDbClient: () => ({
      findInstallationByKeyHash: findInstallation,
      getWatermarks: async (id: string) => svc(`public.get_branch_sync_watermarks(${lit(id, '::uuid')})`),
    }),
  });
  handlers['branch-feedback-sync'] = createBranchFeedbackSyncHandler({
    createDbClient: () => ({
      findInstallationByKeyHash: findInstallation,
      getFeedbackSyncPayload: async (p: Record<string, unknown>) => svc(`public.get_branch_feedback_sync_payload(
        ${lit(p.p_installation_id, '::uuid')}, ${lit(p.p_templates_since, '::timestamptz')}, ${lit(p.p_qr_since, '::timestamptz')}, ${Math.trunc(Number(p.p_limit))})`),
    }),
    logger: { error: () => {}, warn: () => {} },
  });
  handlers['branch-revoke'] = createBranchRevokeHandler({
    createDbClient: () => ({ findInstallationByKeyHash: findInstallation, revokeInstallationByKeyHash: keyedRpc('branch_revoke_installation_by_key_hash') }),
    logger: { error: () => {}, warn: () => {} },
  });
  handlers['branch-rotate-key'] = createBranchRotateKeyHandler({
    supabaseUrl: baseUrl,
    createDbClient: () => ({ findInstallationByKeyHash: findInstallation, rotateInstallationKeyByHash: keyedRpc('branch_rotate_installation_key_by_hash') }),
    logger: { error: () => {}, warn: () => {} },
  });
};

function adminRpc(callSql: string) {
  const claims = JSON.stringify({ sub: ADMIN_ID, role: 'authenticated', aal: 'aal2' });
  return pg.queryJsonWithPgError(`
    begin;
    set local role authenticated;
    select set_config('request.jwt.claims', ${sqlLiteral(claims)}, true);
    select coalesce(to_jsonb(${callSql}), 'null'::jsonb)::text;
    commit;
  `);
}

const hits: Array<{ fn: string; keyHash: string | null; status: number; code: string | null; at: number }> = [];

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', async () => {
    const url = new URL(req.url ?? '/', baseUrl);
    const body = Buffer.concat(chunks).toString('utf8');
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };
    try {
      const admin = url.pathname.match(/^\/__admin\/(suspend|reactivate|revoke)$/);
      if (admin) {
        const r = admin[1] === 'suspend'
          ? adminRpc(`public.admin_suspend_branch_installation(${lit(INST_ID, '::uuid')}, 'Wave 2.5B suspension test')`)
          : admin[1] === 'reactivate'
            ? adminRpc(`public.admin_reactivate_branch_installation(${lit(INST_ID, '::uuid')}, 'Wave 2.5B reactivation test')`)
            : adminRpc(`public.admin_revoke_branch_installation(${lit(INST_ID, '::uuid')}, 'Wave 2.5B revocation test')`);
        return send(r.error ? 400 : 200, r.error ? { error: r.error } : { ok: true, result: r.data });
      }
      if (url.pathname === '/__state') {
        const st = pg.queryJson(`select jsonb_build_object(
          'status', status::text, 'revoked_at', revoked_at, 'last_heartbeat_at', last_heartbeat_at,
          'api_key_hash', api_key_hash, 'sync_protocol_version', sync_protocol_version,
          'ingested_events', (select count(*) from public.ingested_events where branch_id = '${BRANCH_ID}'),
          'distinct_event_ids', (select count(distinct event_id) from public.ingested_events where branch_id = '${BRANCH_ID}'),
          'event_ids', (select coalesce(jsonb_agg(event_id), '[]'::jsonb) from public.ingested_events where branch_id = '${BRANCH_ID}'),
          'revoked_key_hashes', (select coalesce(jsonb_agg(api_key_hash), '[]'::jsonb) from private.revoked_branch_api_keys)
        )::text from public.branch_installations where id = '${INST_ID}';`);
        return send(200, { ...(st as object), hits });
      }
      const fn = url.pathname.replace(/^\/functions\/v1\//, '');
      const handler = handlers[fn];
      if (!handler) return send(404, { success: false, code: 'NOT_FOUND' });
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const response = await handler(new Request(url.toString(), {
        method: req.method, headers, body: req.method === 'POST' ? body : undefined,
      }));
      const text = await response.text();
      let code: string | null = null;
      try { code = JSON.parse(text).code ?? null; } catch { /* ignore */ }
      const key = req.headers['x-branch-key'];
      hits.push({ fn, keyHash: typeof key === 'string' ? sha256(key) : null, status: response.status, code, at: Date.now() });
      return send(response.status, text);
    } catch (err) {
      return send(500, { success: false, code: 'GATEWAY_ERROR', error: String((err as Error).message ?? err) });
    }
  });
});

await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const addr = server.address() as { port: number };
baseUrl = `http://127.0.0.1:${addr.port}`;
buildHandlers();
console.log(`GATEWAY_READY ${JSON.stringify({ baseUrl })}`);

const shutdown = () => {
  server.close();
  try { pg.stop(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.on('end', shutdown);
process.stdin.resume();
