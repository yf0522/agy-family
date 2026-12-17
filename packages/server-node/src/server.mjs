#!/usr/bin/env node
// Zero-dependency Node.js HTTP server for Docker & self-hosted deployments.

import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomToken } from '../../server-core/src/crypto.mjs';
import {
  checkOfflineMembersAndAlert,
  createMultiGroupApp,
  createScopedDb,
  ensureGroupsMetaTable,
  listFamilyGroups,
  syncServerPricingCache,
} from '../../server-core/src/index.mjs';
import { ensureSchemaVersioned } from '../../server-core/src/schema.mjs';
import { createSqliteAdapter } from './db-sqlite.mjs';

const PROXY_HEADERS_ALL = new Set([
  'cf-connecting-ip',
  'cf-ipcountry',
  'x-forwarded-for',
  'x-real-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
]);
const CLOUDFLARE_ONLY_HEADERS = new Set(['cf-connecting-ip', 'cf-ipcountry']);
const SAFE_HOST_RE = /^[A-Za-z0-9.\-:\[\]]{1,255}$/;

export function startNodeServer({
  port = Number(process.env.PORT || 8787),
  host = process.env.HOST || '0.0.0.0',
  dbPath = process.env.DB_PATH || resolve(process.cwd(), 'data', 'agy-family.db'),
  adminKey = String(process.env.AGY_FAMILY_ADMIN_KEY || '').trim(),
  publicBaseUrl = String(process.env.PUBLIC_BASE_URL || '').trim(),
  trustProxy = process.env.TRUST_PROXY || '',
  envDefaults = {},
  disableBackgroundJobs = dbPath === ':memory:',
} = {}) {
  const effectiveAdminKey = adminKey || randomToken('adm');
  const generatedAdminKey = !adminKey;
  const trustProxyMode = String(trustProxy === true ? 'true' : trustProxy || '').trim().toLowerCase();
  const trustProxyEnabled = ['1', 'true', 'yes', 'cloudflare'].includes(trustProxyMode);
  const trustCloudflare = trustProxyMode === 'cloudflare';

  const db = createSqliteAdapter(dbPath);
  const mergedDefaults = {
    ...(process.env.BOARD_TITLE ? { boardTitle: process.env.BOARD_TITLE } : {}),
    ...(process.env.BOARD_VIEW_KEY ? { boardViewKey: process.env.BOARD_VIEW_KEY } : {}),
    ...(process.env.DEFAULT_DAILY_CAP_USD ? { defaultDailyCapUsd: Number(process.env.DEFAULT_DAILY_CAP_USD) } : {}),
    ...(process.env.DEFAULT_WEEKLY_CAP_USD ? { defaultWeeklyCapUsd: Number(process.env.DEFAULT_WEEKLY_CAP_USD) } : {}),
    ...(process.env.DEFAULT_CYCLE_CAP_USD ? { defaultCycleCapUsd: Number(process.env.DEFAULT_CYCLE_CAP_USD) } : {}),
    ...(process.env.DEPLOY_HOOK_URL ? { deployHookUrl: String(process.env.DEPLOY_HOOK_URL).trim() } : {}),
    ...(process.env.DEPLOY_HOOK_TOKEN ? { deployHookToken: String(process.env.DEPLOY_HOOK_TOKEN).trim() } : {}),
    ...(['1', 'true', 'yes'].includes(String(process.env.DISABLE_UPDATE_CHECK || '').trim().toLowerCase())
      ? { disableUpdateCheck: true }
      : {}),
    ...envDefaults,
  };

  const app = createMultiGroupApp({
    db,
    adminKey: effectiveAdminKey,
    publicBaseUrl,
    envDefaults: mergedDefaults,
    runtime: 'node-sqlite',
    autoMigrate: true,
  });

  const server = createServer(async (req, res) => {
    try {
      const rawPath = req.url || '/';
      if (!rawPath.startsWith('/') || rawPath.startsWith('//') || /[\r\n\0]/.test(rawPath)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request URL' }));
        return;
      }

      const rawProto = trustProxyEnabled
        ? String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
        : '';
      const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : 'http';
      const candidateHost = String(
        (trustProxyEnabled ? req.headers['x-forwarded-host'] : '') || req.headers.host || '',
      )
        .split(',')[0]
        .trim();
      const reqHost = SAFE_HOST_RE.test(candidateHost) ? candidateHost : `127.0.0.1:${port}`;
      const url = new URL(rawPath, `${proto}://${reqHost}`);

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        const lk = k.toLowerCase();
        if (!trustProxyEnabled && PROXY_HEADERS_ALL.has(lk)) continue;
        if (trustProxyEnabled && !trustCloudflare && CLOUDFLARE_ONLY_HEADERS.has(lk)) continue;
        headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      }
      if (!headers.has('cf-connecting-ip') && !headers.has('x-forwarded-for') && !headers.has('x-real-ip')) {
        const rawAddr = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '').trim();
        if (rawAddr) headers.set('x-real-ip', rawAddr);
      }

      let body = undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 1024 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }

      const webReq = new Request(url.toString(), {
        method: req.method,
        headers,
        body,
      });

      const webRes = await app(webReq);
      const outHeaders = {};
      webRes.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      res.writeHead(webRes.status, outHeaders);
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      console.error('[agy-family] unhandled server error', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal server error' }));
    }
  });

  let offlineCheckTimer = null;
  if (!disableBackgroundJobs) {
    setTimeout(async () => {
      try {
        await ensureSchemaVersioned(db);
        await ensureGroupsMetaTable(db);
        const groups = await listFamilyGroups(db, { defaultTitle: mergedDefaults.boardTitle });
        for (const g of groups) {
          const gdb = createScopedDb(db, g.slug);
          await ensureSchemaVersioned(gdb);
          await syncServerPricingCache(gdb, { force: false });
        }
      } catch {
        // Ignore startup pricing sync errors cleanly.
      }
    }, 2_000).unref?.();

    offlineCheckTimer = setInterval(async () => {
      try {
        await ensureSchemaVersioned(db);
        await ensureGroupsMetaTable(db);
        const groups = await listFamilyGroups(db, { defaultTitle: mergedDefaults.boardTitle });
        for (const g of groups) {
          const gdb = createScopedDb(db, g.slug);
          await ensureSchemaVersioned(gdb);
          await checkOfflineMembersAndAlert(gdb, { envDefaults: mergedDefaults });
          await syncServerPricingCache(gdb, { force: false });
        }
      } catch {
        // Ignore transient offline-check failures in background loop.
      }
    }, 6 * 60 * 60 * 1000);
    offlineCheckTimer.unref?.();
  }

  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolveStart({
        server,
        db,
        port: actualPort,
        host,
        adminKey: effectiveAdminKey,
        generatedAdminKey,
        close: () =>
          new Promise((done) => {
            if (offlineCheckTimer) {
              clearInterval(offlineCheckTimer);
              offlineCheckTimer = null;
            }
            server.close(() => {
              try {
                db.close();
              } catch {
                // Ignore close errors.
              }
              done();
            });
          }),
      });
    });
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  startNodeServer()
    .then((inst) => {
      console.log(`agy-family server listening on http://${inst.host}:${inst.port}`);
      if (inst.generatedAdminKey) {
        console.log(`Generated temporary Admin Key (set AGY_FAMILY_ADMIN_KEY in production): ${inst.adminKey}`);
      }
      const shutdown = async () => {
        await inst.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start agy-family server:', err);
      process.exit(1);
    });
}
