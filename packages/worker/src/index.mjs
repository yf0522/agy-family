// Cloudflare Workers + D1 entrypoint for agy-family.
// Zero npm runtime dependencies — runs cleanly on Cloudflare's free tier,
// including scheduled() Cron Triggers for proactive offline member alerts.

import { isHttpsRequest, isSameOriginOnlyPath, jsonRes } from '../../server-core/src/http-utils.mjs';
import {
  checkOfflineMembersAndAlert,
  createMultiGroupApp,
  createScopedDb,
  ensureGroupsMetaTable,
  listFamilyGroups,
  syncServerPricingCache,
} from '../../server-core/src/index.mjs';
import { ensureSchemaVersioned } from '../../server-core/src/schema.mjs';

// Cache schema initialization per D1 binding instance within a Worker isolate so we do NOT
// burn DDL round-trips against D1 on every single HTTP request.
// We intentionally do NOT share an in-flight promise between requests: with the
// handle_cross_request_promise_resolution compatibility flag (on since 2025-05-01) a
// promise created by one request can never settle in another, which is what turned
// concurrent cold starts into intermittent 1101s. Concurrent first requests each run the
// cheap schema_version lookup instead, and the first completed one flips the cache.
const migratedBindings = new WeakSet();
const migratedGroupSlugs = new WeakMap();

export function createD1Adapter(d1) {
  if (!d1 || typeof d1.prepare !== 'function') {
    throw new Error('Cloudflare D1 binding "DB" is missing. Check wrangler.jsonc.');
  }
  const bindStmt = (sql, params = []) => (params.length > 0 ? d1.prepare(sql).bind(...params) : d1.prepare(sql));

  return {
    d1Ref: d1,
    async all(sql, params = []) {
      const res = await bindStmt(sql, params).all();
      return Array.isArray(res?.results) ? res.results : [];
    },
    async get(sql, params = []) {
      const row = await bindStmt(sql, params).first();
      return row ?? null;
    },
    async run(sql, params = []) {
      return bindStmt(sql, params).run();
    },
    async batch(statements = []) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      if (typeof d1.batch === 'function') {
        const prepared = statements.map((s) => bindStmt(s.sql, s.params || []));
        return d1.batch(prepared);
      }
      const results = [];
      for (const s of statements) {
        results.push(await bindStmt(s.sql, s.params || []).run());
      }
      return results;
    },
    async batchRead(statements = []) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      if (typeof d1.batch === 'function') {
        const prepared = statements.map((s) => bindStmt(s.sql, s.params || []));
        const results = await d1.batch(prepared);
        if (
          Array.isArray(results) &&
          results.length === statements.length &&
          results.every((r) => Array.isArray(r?.results))
        ) {
          return results.map((r) => r.results);
        }
      }
      const out = [];
      for (const s of statements) {
        const res = await bindStmt(s.sql, s.params || []).all();
        out.push(Array.isArray(res?.results) ? res.results : []);
      }
      return out;
    },
  };
}

async function ensureMigratedOnce(rawD1, db) {
  if (migratedBindings.has(rawD1)) return;
  await ensureSchemaVersioned(db);
  await ensureGroupsMetaTable(db);
  migratedBindings.add(rawD1);
}

async function ensureGroupMigratedOnce(rawD1, slug, scopedDb) {
  let set = migratedGroupSlugs.get(rawD1);
  if (!set) {
    set = new Set();
    migratedGroupSlugs.set(rawD1, set);
  }
  if (set.has(slug)) return;
  await ensureSchemaVersioned(scopedDb);
  set.add(slug);
}

function extractEnvDefaults(env = {}) {
  const envDefaults = {};
  if (env.BOARD_TITLE) envDefaults.boardTitle = env.BOARD_TITLE;
  if (env.BOARD_VIEW_KEY) envDefaults.boardViewKey = env.BOARD_VIEW_KEY;
  if (env.DEFAULT_DAILY_CAP_USD) envDefaults.defaultDailyCapUsd = Number(env.DEFAULT_DAILY_CAP_USD);
  if (env.DEFAULT_WEEKLY_CAP_USD) envDefaults.defaultWeeklyCapUsd = Number(env.DEFAULT_WEEKLY_CAP_USD);
  if (env.DEFAULT_CYCLE_CAP_USD) envDefaults.defaultCycleCapUsd = Number(env.DEFAULT_CYCLE_CAP_USD);
  if (env.TIMEZONE_OFFSET_MIN) envDefaults.timezoneOffsetMin = Number(env.TIMEZONE_OFFSET_MIN);
  if (env.CREDITS_PER_USD) envDefaults.creditsPerUsd = Number(env.CREDITS_PER_USD);
  if (env.DEPLOY_HOOK_URL) envDefaults.deployHookUrl = String(env.DEPLOY_HOOK_URL).trim();
  if (env.DEPLOY_HOOK_TOKEN) envDefaults.deployHookToken = String(env.DEPLOY_HOOK_TOKEN).trim();
  if (['1', 'true', 'yes'].includes(String(env.DISABLE_UPDATE_CHECK || '').trim().toLowerCase())) {
    envDefaults.disableUpdateCheck = true;
  }
  return envDefaults;
}

// A failed prologue used to surface as an opaque Cloudflare 1101 with no body and no log.
// Always answer with a retryable 503 and a structured log line instead, honoring the same
// security headers and same-origin CORS boundary as server-core.
function dbInitErrorResponse(request, publicBaseUrl = '') {
  let path = '/';
  let isHttps = false;
  try {
    const url = new URL(request.url);
    path = url.pathname.replace(/\/+$/, '') || '/';
    isHttps = isHttpsRequest(request, url, publicBaseUrl);
  } catch {
    // Fallback to strictest same-origin headers if request.url is malformed.
    path = '/api/admin';
  }
  const extraHeaders = {
    'Retry-After': '5',
    ...(isHttps ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
  };
  return jsonRes(
    { error: '数据库初始化失败，请稍后重试' },
    503,
    extraHeaders,
    { allowCors: !isSameOriginOnlyPath(path) },
  );
}

export default {
  async fetch(request, env) {
    const publicBaseUrl = String(env?.PUBLIC_BASE_URL || '').trim();
    // Preflight never touches D1, so it must keep answering 204 even while the database
    // is unbound/unavailable or a cold isolate is still migrating.
    if (request.method === 'OPTIONS') {
      try {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, '') || '/';
        const extraHeaders = isHttpsRequest(request, url, publicBaseUrl)
          ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' }
          : {};
        return jsonRes(null, 204, extraHeaders, { allowCors: !isSameOriginOnlyPath(path) });
      } catch {
        return jsonRes(null, 204, {}, { allowCors: false });
      }
    }

    let db;
    try {
      db = createD1Adapter(env?.DB);
      await ensureMigratedOnce(env.DB, db);
    } catch (err) {
      console.error('[agy-family] init failed', err);
      return dbInitErrorResponse(request, publicBaseUrl);
    }

    const app = createMultiGroupApp({
      db,
      adminKey: String(env?.AGY_FAMILY_ADMIN_KEY || '').trim(),
      publicBaseUrl,
      envDefaults: extractEnvDefaults(env),
      runtime: 'cloudflare-workers',
      autoMigrate: false,
      ensureGroupMigratedFn: (slug, scopedDb) => ensureGroupMigratedOnce(env.DB, slug, scopedDb),
    });
    return app(request);
  },

  async scheduled(_event, env, ctx) {
    try {
      const db = createD1Adapter(env.DB);
      await ensureMigratedOnce(env.DB, db);
      const envDefaults = extractEnvDefaults(env);
      const groups = await listFamilyGroups(db, { defaultTitle: envDefaults.boardTitle });
      const tasks = [];
      for (const g of groups) {
        const gdb = createScopedDb(db, g.slug);
        if (g.slug !== 'default') {
          await ensureGroupMigratedOnce(env.DB, g.slug, gdb);
        }
        tasks.push(checkOfflineMembersAndAlert(gdb, { envDefaults }));
        tasks.push(syncServerPricingCache(gdb, { force: false }));
      }
      const work = Promise.allSettled(tasks);
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(work);
      } else {
        await work;
      }
    } catch (err) {
      console.error('[agy-family] init failed', err);
    }
  },
};
