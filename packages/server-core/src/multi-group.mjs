// Multi-master / multi-family-group router and scoped-table DB adapter for agy-family.
// Mounts the default group at "/" (existing unprefixed tables) and additional groups at
// "/g/<slug>" (prefixed tables in the same SQLite / D1 database), preserving 100%
// compatibility with the official unmodified agy-family CLI.

import { encodeInviteUri } from '../../core/src/invite.mjs';
import { randomHex, randomId, randomToken, sha256Hex } from './crypto.mjs';
import {
  adminJsonRes,
  HttpError,
  inferPublicOrigin,
  jsonRes,
  parseMemberEmailInput,
  parseQuotaPctInput,
  readJsonBody,
  runBatchedWrites,
  runBatchRead,
  safeDecodeURIComponent,
} from './http-utils.mjs';
import { createAuthHelpers } from './routes/auth.mjs';
import { ensureSchemaVersioned, MAX_FAMILY_MEMBERS } from './schema.mjs';
import { loadMasterSubscriptionQuota, loadSettings, syncServerPricingCache } from './stats.mjs';

export const DEFAULT_GROUP_SLUG = 'default';
export const GROUP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_GROUP_SLUGS = new Set([
  'default',
  'api',
  'auth',
  'health',
  'g',
  'favicon',
  'assets',
  'static',
]);

export const GROUP_SCOPED_TABLES = [
  'settings',
  'members',
  'usage_buckets',
  'credit_snapshots',
  'alert_log',
  'device_odometers',
  'quota_drop_snapshots',
  'quota_solo_baselines',
  'quota_solo_samples',
  'integrity_events',
  'member_devices',
  'device_sync_coverage',
  'quota_pool_changes',
  'subscription_quotas',
  'device_version_state',
  'web_tickets',
];

export const GROUP_SCOPED_INDEXES = [
  'idx_usage_buckets_hour',
  'idx_usage_buckets_member_hour',
  'idx_credit_snapshots_time',
  'idx_quota_drop_snapshots_time',
  'idx_quota_solo_samples_time',
  'idx_quota_solo_samples_pool_member',
  'idx_integrity_events_time',
  'idx_integrity_events_member',
  'idx_member_devices_member',
  'idx_subscription_quotas_updated',
  'idx_web_tickets_expires',
];

const TBL_ALT = GROUP_SCOPED_TABLES.join('|');
const IDX_ALT = GROUP_SCOPED_INDEXES.join('|');

const INDEX_ON_TABLE_RE = new RegExp(
  `(\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)(${IDX_ALT})(\\s+ON\\s+)(${TBL_ALT})\\b`,
  'gi',
);
const SQL_KEYWORD_TABLE_RE = new RegExp(
  `(\\b(?:FROM|JOIN|INTO|UPDATE|TABLE(?:\\s+IF\\s+(?:NOT\\s+)?EXISTS)?)\\s+)(${TBL_ALT})\\b`,
  'gi',
);
const QUALIFIED_TABLE_COL_RE = new RegExp(`(?<!\\.)\\b(${TBL_ALT})(?=\\s*\\.)`, 'gi');
const PRAGMA_TABLE_INFO_RE = new RegExp(`(\\bPRAGMA\\s+table_info\\s*\\(\\s*['"]?)(${TBL_ALT})(['"]?\\s*\\))`, 'gi');
const SQLITE_MASTER_NAME_RE = new RegExp(`(\\bname\\s*=\\s*['"])(${TBL_ALT})(['"])`, 'gi');
const STRING_LITERAL_RE = /'(?:''|[^'])*'/g;

export function isValidGroupSlug(slug) {
  return typeof slug === 'string' && GROUP_SLUG_RE.test(slug) && !RESERVED_GROUP_SLUGS.has(slug);
}

export function normalizeGroupSlug(rawSlug = '', fallbackTitle = '') {
  const source = String(rawSlug || '').trim() || String(fallbackTitle || '').trim();
  let slug = source
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32)
    .replace(/[-_]+$/g, '');
  if (!slug || !/^[a-z0-9]/.test(slug) || RESERVED_GROUP_SLUGS.has(slug)) {
    slug = `g-${randomHex(3)}`;
  }
  return slug;
}

export function groupTablePrefix(slug) {
  if (!slug || slug === DEFAULT_GROUP_SLUG) return '';
  if (!isValidGroupSlug(slug)) {
    throw new Error(`Invalid family group slug: ${slug}`);
  }
  return `grp_${slug.replace(/-/g, '_')}__`;
}

/**
 * Rewrite SQL identifiers for group-scoped tables and indexes without altering
 * column names or arbitrary string literal values.
 */
export function rewriteGroupSql(sql, slug) {
  const prefix = groupTablePrefix(slug);
  if (!prefix) return sql;

  const text = String(sql || '');
  // First rewrite explicit PRAGMA table_info('tbl') and sqlite_master name='tbl'
  let out = text
    .replace(PRAGMA_TABLE_INFO_RE, (_, a, tbl, b) => `${a}${prefix}${tbl.toLowerCase()}${b}`)
    .replace(SQLITE_MASTER_NAME_RE, (_, a, tbl, b) => `${a}${prefix}${tbl.toLowerCase()}${b}`);

  // Mask remaining SQL string literals while rewriting unquoted SQL keywords/identifiers
  const literals = [];
  out = out.replace(STRING_LITERAL_RE, (m) => {
    const idx = literals.push(m) - 1;
    return `__AGF_STR_${idx}__`;
  });

  out = out
    .replace(INDEX_ON_TABLE_RE, (_, a, idxName, onKw, tbl) => `${a}${prefix}${idxName.toLowerCase()}${onKw}${prefix}${tbl.toLowerCase()}`)
    .replace(SQL_KEYWORD_TABLE_RE, (_, kw, tbl) => `${kw}${prefix}${tbl.toLowerCase()}`)
    .replace(QUALIFIED_TABLE_COL_RE, (_, tbl) => `${prefix}${tbl.toLowerCase()}`);

  return out.replace(/__AGF_STR_(\d+)__/g, (_, i) => literals[Number(i)]);
}

/**
 * Create a scoped database adapter that isolates a non-default family group
 * into prefixed tables inside the same SQLite / D1 database.
 */
export function createScopedDb(rawDb, slug) {
  if (!slug || slug === DEFAULT_GROUP_SLUG) return rawDb;
  groupTablePrefix(slug);
  const rewrite = (sql) => rewriteGroupSql(sql, slug);
  const rewriteList = (stmts = []) =>
    stmts.map((s) => (typeof s === 'string' ? { sql: rewrite(s), params: [] } : { ...s, sql: rewrite(s.sql) }));

  return {
    rawDb,
    groupSlug: slug,
    ...(rawDb.d1Ref ? { d1Ref: rawDb.d1Ref } : {}),
    async all(sql, params = []) {
      return rawDb.all(rewrite(sql), params);
    },
    async get(sql, params = []) {
      return rawDb.get(rewrite(sql), params);
    },
    async run(sql, params = []) {
      return rawDb.run(rewrite(sql), params);
    },
    ...(typeof rawDb.batch === 'function'
      ? {
          async batch(statements = []) {
            return rawDb.batch(rewriteList(statements));
          },
        }
      : {}),
    ...(typeof rawDb.batchRead === 'function'
      ? {
          async batchRead(statements = []) {
            return rawDb.batchRead(rewriteList(statements));
          },
        }
      : {}),
  };
}

function isDuplicateColumnError(err) {
  return /duplicate column name/i.test(String(err?.message || err || ''));
}

export async function ensureGroupsMetaTable(rawDb) {
  await rawDb.run(
    `CREATE TABLE IF NOT EXISTS family_groups (
      slug TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    )`,
  );
  // Ensure global web_sessions supports optional group_slug for member session scoping
  if (typeof rawDb.all === 'function') {
    try {
      const info = await rawDb.all("PRAGMA table_info('web_sessions')");
      if (Array.isArray(info) && info.length > 0 && !info.some((c) => c?.name === 'group_slug')) {
        await rawDb.run('ALTER TABLE web_sessions ADD COLUMN group_slug TEXT');
      }
      return;
    } catch (err) {
      if (isDuplicateColumnError(err)) return;
    }
  }
  try {
    await rawDb.run('ALTER TABLE web_sessions ADD COLUMN group_slug TEXT');
  } catch (err) {
    if (!isDuplicateColumnError(err)) {
      // Ignore if web_sessions doesn't exist yet (schema.mjs creates it with group_slug)
      if (!/no such table/i.test(String(err?.message || err || ''))) throw err;
    }
  }
}

export async function listFamilyGroups(rawDb, { defaultTitle = 'Antigravity 家庭组' } = {}) {
  let rows = [];
  try {
    rows = await rawDb.all('SELECT slug, title, created_at, sort_order FROM family_groups ORDER BY sort_order ASC, created_at ASC');
  } catch {
    rows = [];
  }
  let resolvedDefaultTitle = defaultTitle;
  try {
    const row = await rawDb.get("SELECT value FROM settings WHERE key = 'boardTitle'");
    if (row?.value) {
      try {
        resolvedDefaultTitle = JSON.parse(row.value) || defaultTitle;
      } catch {
        resolvedDefaultTitle = String(row.value) || defaultTitle;
      }
    }
  } catch {
    // Keep fallback title if settings table not initialized yet.
  }

  return [
    {
      slug: DEFAULT_GROUP_SLUG,
      title: String(resolvedDefaultTitle || 'Antigravity 家庭组'),
      isDefault: true,
      basePath: '',
      createdAt: 0,
    },
    ...(rows || []).map((r) => ({
      slug: r.slug,
      title: r.title,
      isDefault: false,
      basePath: `/g/${r.slug}`,
      createdAt: Number(r.created_at) || 0,
    })),
  ];
}

export async function getFamilyGroup(rawDb, slug) {
  if (!slug || slug === DEFAULT_GROUP_SLUG) return { slug: DEFAULT_GROUP_SLUG, isDefault: true, basePath: '' };
  if (!isValidGroupSlug(slug)) return null;
  try {
    const row = await rawDb.get('SELECT slug, title, created_at FROM family_groups WHERE slug = ?', [slug]);
    if (!row) return null;
    return {
      slug: row.slug,
      title: row.title,
      isDefault: false,
      basePath: `/g/${row.slug}`,
      createdAt: Number(row.created_at) || 0,
    };
  } catch {
    return null;
  }
}

export async function createFamilyGroup(rawDb, { slug, title, now = Date.now() }) {
  const cleanTitle = String(title || '').trim().slice(0, 60);
  if (!cleanTitle) throw new HttpError(400, '请输入主号家庭组名称。');

  const rawSlug = String(slug || '').trim().toLowerCase();
  if (rawSlug && !isValidGroupSlug(rawSlug)) {
    throw new HttpError(400, '组标识仅支持小写字母、数字、连字符或下划线（1-32 位，不能使用保留字）。');
  }

  await ensureGroupsMetaTable(rawDb);

  let finalSlug = rawSlug || normalizeGroupSlug('', cleanTitle);
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await rawDb.get('SELECT slug FROM family_groups WHERE slug = ?', [finalSlug]);
    if (!existing) break;
    if (rawSlug) {
      throw new HttpError(409, `家庭组标识 "${finalSlug}" 已存在，请换一个名称或标识。`);
    }
    finalSlug = normalizeGroupSlug('', `${cleanTitle}-${randomHex(2)}`);
  }
  const collision = await rawDb.get('SELECT slug FROM family_groups WHERE slug = ?', [finalSlug]);
  if (collision) {
    throw new HttpError(409, `家庭组标识 "${finalSlug}" 已存在，请重试。`);
  }

  const maxOrderRow = await rawDb.get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM family_groups');
  const nextOrder = Number(maxOrderRow?.m || 0) + 1;

  await rawDb.run(
    'INSERT INTO family_groups (slug, title, created_at, sort_order) VALUES (?, ?, ?, ?)',
    [finalSlug, cleanTitle, now, nextOrder],
  );

  const scopedDb = createScopedDb(rawDb, finalSlug);
  await ensureSchemaVersioned(scopedDb);
  await scopedDb.run(
    `INSERT INTO settings (key, value, updated_at) VALUES ('boardTitle', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [JSON.stringify(cleanTitle), now],
  );

  return {
    slug: finalSlug,
    title: cleanTitle,
    isDefault: false,
    basePath: `/g/${finalSlug}`,
    createdAt: now,
  };
}

export async function renameFamilyGroup(rawDb, { slug, title, now = Date.now() }) {
  const cleanTitle = String(title || '').trim().slice(0, 60);
  if (!cleanTitle) throw new HttpError(400, '请输入新的家庭组名称。');
  if (slug !== DEFAULT_GROUP_SLUG) {
    const existing = await getFamilyGroup(rawDb, slug);
    if (!existing) throw new HttpError(404, '未找到该家庭组。');
    await rawDb.run('UPDATE family_groups SET title = ? WHERE slug = ?', [cleanTitle, slug]);
  }
  const scopedDb = createScopedDb(rawDb, slug);
  await ensureSchemaVersioned(scopedDb);
  await scopedDb.run(
    `INSERT INTO settings (key, value, updated_at) VALUES ('boardTitle', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [JSON.stringify(cleanTitle), now],
  );
  return { slug, title: cleanTitle };
}

export async function deleteFamilyGroup(rawDb, { slug }) {
  if (!slug || slug === DEFAULT_GROUP_SLUG) {
    throw new HttpError(400, '默认主号家庭组不能删除。');
  }
  const existing = await getFamilyGroup(rawDb, slug);
  if (!existing) throw new HttpError(404, '未找到该家庭组。');

  const prefix = groupTablePrefix(slug);
  const stmts = [
    ...GROUP_SCOPED_TABLES.map((tbl) => ({ sql: `DROP TABLE IF EXISTS ${prefix}${tbl}`, params: [] })),
    { sql: 'DELETE FROM web_sessions WHERE group_slug = ?', params: [slug] },
    { sql: 'DELETE FROM family_groups WHERE slug = ?', params: [slug] },
  ];
  await runBatchedWrites(rawDb, stmts);
  return { ok: true, deletedSlug: slug };
}

export async function summarizeGroupForSwitcher(rawDb, group, envDefaults = {}, now = Date.now(), origin = '') {
  const scopedDb = createScopedDb(rawDb, group.slug);
  try {
    const [settingsRows, memberRows, quotaRows] = await runBatchRead(scopedDb, [
      { sql: 'SELECT key, value FROM settings' },
      { sql: 'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1 ORDER BY created_at ASC' },
      { sql: 'SELECT * FROM subscription_quotas', optional: true },
    ]);
    let title = group.title || envDefaults.boardTitle || 'Antigravity 家庭组';
    for (const r of settingsRows || []) {
      if (r?.key === 'boardTitle' && r.value) {
        try {
          title = JSON.parse(r.value) || title;
        } catch {
          title = String(r.value) || title;
        }
      }
    }
    const members = memberRows || [];
    const manager = members.find((m) => m.role === 'manager') || null;
    const masterQuota = await loadMasterSubscriptionQuota(scopedDb, now, members);
    const g5 = masterQuota?.gemini?.fiveHourPct ?? null;
    const gw = masterQuota?.gemini?.weeklyPct ?? null;
    const c5 = masterQuota?.thirdParty?.fiveHourPct ?? null;
    const cw = masterQuota?.thirdParty?.weeklyPct ?? null;
    const boardUrl = origin ? `${origin}${group.basePath || ''}` : group.basePath || '/';

    return {
      slug: group.slug,
      title,
      isDefault: Boolean(group.isDefault),
      basePath: group.basePath || '',
      boardUrl,
      memberCount: members.length,
      maxMembers: MAX_FAMILY_MEMBERS,
      managerName: manager?.name || null,
      managerEmailHint: manager?.email_hint || null,
      gemini5hPct: g5,
      geminiWeeklyPct: gw,
      claude5hPct: c5,
      claudeWeeklyPct: cw,
      quotaConfigured: Boolean(masterQuota?.configured),
    };
  } catch {
    return {
      slug: group.slug,
      title: group.title || envDefaults.boardTitle || 'Antigravity 家庭组',
      isDefault: Boolean(group.isDefault),
      basePath: group.basePath || '',
      boardUrl: origin ? `${origin}${group.basePath || ''}` : group.basePath || '/',
      memberCount: 0,
      maxMembers: MAX_FAMILY_MEMBERS,
      managerName: null,
      managerEmailHint: null,
      gemini5hPct: null,
      geminiWeeklyPct: null,
      claude5hPct: null,
      claudeWeeklyPct: null,
      quotaConfigured: false,
    };
  }
}

async function createInitialGroupManager({
  scopedDb,
  groupOrigin,
  envDefaults,
  name,
  email,
  quotaPct = null,
  now = Date.now(),
}) {
  const cleanName = String(name || '').trim().slice(0, 40);
  if (!cleanName) return null;

  const parsedEmail = await parseMemberEmailInput(email);
  const expectedEmailHash = parsedEmail.action === 'set' ? parsedEmail.hash : null;
  const emailHint = parsedEmail.action === 'set' ? parsedEmail.hint : null;
  const emailAddress = parsedEmail.action === 'set' ? parsedEmail.email : null;
  const initAccountStatus = expectedEmailHash ? 'unknown' : 'unbound';

  const parsedQuota =
    quotaPct !== undefined && quotaPct !== null && String(quotaPct).trim() !== ''
      ? parseQuotaPctInput(Number(quotaPct))
      : null;

  const id = randomId('mem');
  const token = randomToken('agf');
  const tokenHash = await sha256Hex(token);

  await scopedDb.run(
    `INSERT INTO members (id, name, role, color, token_hash, expected_email_hash, email_hint, email_address, last_account_status, quota_pct, quota_pct_gemini, quota_pct_3p, daily_cap_usd, weekly_cap_usd, cycle_cap_usd, active, created_at, usage_since)
     VALUES (?, ?, 'manager', '#0891b2', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 1, ?, NULL)`,
    [id, cleanName, tokenHash, expectedEmailHash, emailHint, emailAddress, initAccountStatus, parsedQuota, now],
  );

  const settings = await loadSettings(scopedDb, envDefaults);
  const inviteUri = encodeInviteUri({
    url: groupOrigin,
    token,
    memberName: cleanName,
    boardTitle: settings.boardTitle,
    viewKey: settings.boardViewKey || '',
    expectedEmailHash: expectedEmailHash || '',
  });

  return {
    id,
    name: cleanName,
    role: 'manager',
    emailHint,
    emailAddress,
    accountBound: Boolean(expectedEmailHash),
    inviteUri,
  };
}

/**
 * Wrap createApp() with path-based multi-family-group routing:
 *   "/"            -> default group (existing unprefixed D1/SQLite tables)
 *   "/g/<slug>/..." -> isolated group using prefixed tables in the same database
 */
export function createMultiGroupApp({
  createAppFn,
  db,
  adminKey = '',
  publicBaseUrl = '',
  envDefaults = {},
  runtime = 'node',
  serverVersion,
  fetchFn = globalThis.fetch,
  nowFn = () => Date.now(),
  autoMigrate = true,
  authRateLimit = { maxFailures: 5, windowMs: 120_000, lockMs: 60_000 },
  ensureGroupMigratedFn = null,
}) {
  const defaultApp = createAppFn({
    db,
    adminKey,
    publicBaseUrl,
    envDefaults,
    runtime,
    serverVersion,
    fetchFn,
    nowFn,
    autoMigrate,
    authRateLimit,
    basePath: '',
    groupSlug: DEFAULT_GROUP_SLUG,
  });

  let metaEnsured = false;
  async function initMetaIfNeeded() {
    if (autoMigrate && !metaEnsured) {
      await ensureSchemaVersioned(db);
      await ensureGroupsMetaTable(db);
      metaEnsured = true;
    }
  }

  return async function fetch(request) {
    const url = new URL(request.url);
    const rawPath = url.pathname.replace(/\/+$/, '') || '/';
    const now = nowFn();

    if (request.method === 'OPTIONS') {
      const groupMatch = rawPath.match(/^\/g\/([^/]+)(\/.*)?$/);
      if (groupMatch) {
        const subPath = groupMatch[2] || '/';
        const rewrittenUrl = new URL(request.url);
        rewrittenUrl.pathname = subPath;
        const slug = safeDecodeURIComponent(groupMatch[1]);
        const scopedApp = createAppFn({
          db: createScopedDb(db, isValidGroupSlug(slug) ? slug : DEFAULT_GROUP_SLUG),
          adminKey,
          publicBaseUrl,
          envDefaults,
          runtime,
          serverVersion,
          fetchFn,
          nowFn,
          autoMigrate: false,
          authRateLimit,
          basePath: `/g/${slug}`,
          groupSlug: slug,
        });
        return scopedApp(new Request(rewrittenUrl.toString(), { method: 'OPTIONS', headers: request.headers }));
      }
      return defaultApp(request);
    }

    try {
      await initMetaIfNeeded();
    } catch (err) {
      console.error('[agy-family] multi-group meta init failed', err);
      return jsonRes({ error: '数据库初始化失败，请稍后重试' }, 503, { 'Retry-After': '5' });
    }

    // Parse optional /g/<slug> prefix
    const groupMatch = rawPath.match(/^\/g\/([^/]+)(\/.*)?$/);
    let activeSlug = DEFAULT_GROUP_SLUG;
    let subPath = rawPath;

    if (groupMatch) {
      const candidate = safeDecodeURIComponent(groupMatch[1]);
      if (!isValidGroupSlug(candidate)) {
        return jsonRes({ error: 'Family group not found.' }, 404, {}, { allowCors: false });
      }
      activeSlug = candidate;
      subPath = groupMatch[2] || '/';
      if (!(await getFamilyGroup(db, activeSlug))) {
        return jsonRes({ error: `Family group "${activeSlug}" not found.` }, 404, {}, { allowCors: false });
      }
    }

    // Group Management APIs (accessible at /api/groups* and /g/<slug>/api/groups*)
    if (subPath === '/api/groups' || subPath.startsWith('/api/groups/')) {
      const origin = inferPublicOrigin(request, publicBaseUrl);
      const activeScopedDb = createScopedDb(db, activeSlug);
      if (ensureGroupMigratedFn && activeSlug !== DEFAULT_GROUP_SLUG) {
        await ensureGroupMigratedFn(activeSlug, activeScopedDb);
      }
      const auth = createAuthHelpers({
        db: activeScopedDb,
        adminKey,
        publicBaseUrl: activeSlug === DEFAULT_GROUP_SLUG ? origin : `${origin}/g/${activeSlug}`,
        authRateLimit,
        groupSlug: activeSlug,
        basePath: activeSlug === DEFAULT_GROUP_SLUG ? '' : `/g/${activeSlug}`,
      });

      if (request.method === 'GET' && subPath === '/api/groups') {
        const caller = await auth.resolveCallerAuth(request, now);
        if (caller.rateLimited) {
          return adminJsonRes(
            { error: `Too many failed auth attempts. Retry in ${caller.retrySec}s.` },
            429,
            { 'Retry-After': String(caller.retrySec) },
          );
        }
        const groups = await listFamilyGroups(db, { defaultTitle: envDefaults.boardTitle || 'Antigravity 家庭组' });
        const visibleGroups = caller.isAdmin
          ? groups
          : groups.filter((g) => g.slug === activeSlug);
        let allowActiveDetails = Boolean(caller.isAdmin);
        if (!allowActiveDetails) {
          const activeSettings = await loadSettings(activeScopedDb, envDefaults).catch(() => ({}));
          const access = await auth.requireBoardAccess(request, url, activeSettings, now);
          allowActiveDetails = Boolean(access.ok);
        }
        const summaries = [];
        for (const g of visibleGroups) {
          if (ensureGroupMigratedFn && g.slug !== DEFAULT_GROUP_SLUG) {
            await ensureGroupMigratedFn(g.slug, createScopedDb(db, g.slug));
          }
          if (!allowActiveDetails) {
            summaries.push({
              slug: g.slug,
              title: g.title,
              isDefault: Boolean(g.isDefault),
              basePath: g.basePath || '',
              boardUrl: origin ? `${origin}${g.basePath || ''}` : g.basePath || '/',
            });
          } else {
            summaries.push(await summarizeGroupForSwitcher(db, g, envDefaults, now, origin));
          }
        }
        return adminJsonRes({
          ok: true,
          isAdmin: Boolean(caller.isAdmin),
          currentSlug: activeSlug,
          groups: summaries,
        });
      }

      if (request.method === 'POST' && subPath === '/api/groups') {
        const authErr = await auth.requireAdmin(request, now, url);
        if (authErr) return authErr;
        try {
          const body = await readJsonBody(request);
          const created = await createFamilyGroup(db, {
            slug: body.slug,
            title: body.title,
            now,
          });
          const scopedDb = createScopedDb(db, created.slug);
          if (ensureGroupMigratedFn) {
            await ensureGroupMigratedFn(created.slug, scopedDb);
          }
          // Warm pricing cache for new group (non-fatal offline)
          await syncServerPricingCache(scopedDb, { fetchFn, now, force: false }).catch(() => {});

          let manager = null;
          if (String(body.masterName || '').trim()) {
            manager = await createInitialGroupManager({
              scopedDb,
              groupOrigin: `${origin}/g/${created.slug}`,
              envDefaults,
              name: body.masterName,
              email: body.masterEmail,
              quotaPct: body.quotaPct,
              now,
            });
          }
          const summary = await summarizeGroupForSwitcher(db, created, envDefaults, now, origin);
          return adminJsonRes({ ok: true, group: summary, manager }, 201);
        } catch (err) {
          if (err instanceof HttpError) return adminJsonRes({ error: err.message }, err.status);
          throw err;
        }
      }

      const targetMatch = subPath.match(/^\/api\/groups\/([^/]+)$/);
      if (targetMatch) {
        const targetSlug = safeDecodeURIComponent(targetMatch[1]);
        if (targetSlug !== DEFAULT_GROUP_SLUG && !isValidGroupSlug(targetSlug)) {
          return adminJsonRes({ error: 'Invalid family group slug.' }, 400);
        }
        if (request.method === 'PATCH') {
          const authErr = await auth.requireAdmin(request, now, url);
          if (authErr) return authErr;
          try {
            const body = await readJsonBody(request);
            const renamed = await renameFamilyGroup(db, { slug: targetSlug, title: body.title, now });
            return adminJsonRes({ ok: true, ...renamed });
          } catch (err) {
            if (err instanceof HttpError) return adminJsonRes({ error: err.message }, err.status);
            throw err;
          }
        }
        if (request.method === 'DELETE') {
          const authErr = await auth.requireAdmin(request, now, url);
          if (authErr) return authErr;
          try {
            const res = await deleteFamilyGroup(db, { slug: targetSlug });
            return adminJsonRes(res);
          } catch (err) {
            if (err instanceof HttpError) return adminJsonRes({ error: err.message }, err.status);
            throw err;
          }
        }
      }

      return adminJsonRes({ error: 'Not found.' }, 404);
    }

    if (activeSlug === DEFAULT_GROUP_SLUG) {
      return defaultApp(request);
    }

    const group = await getFamilyGroup(db, activeSlug);
    if (!group) {
      return jsonRes({ error: `Family group "${activeSlug}" not found.` }, 404, {}, { allowCors: false });
    }

    const scopedDb = createScopedDb(db, activeSlug);
    if (ensureGroupMigratedFn) {
      await ensureGroupMigratedFn(activeSlug, scopedDb);
    }

    const origin = inferPublicOrigin(request, publicBaseUrl);
    const basePath = `/g/${activeSlug}`;
    const rewrittenUrl = new URL(request.url);
    rewrittenUrl.pathname = subPath;
    const forwardedReq = new Request(rewrittenUrl.toString(), request);

    const scopedApp = createAppFn({
      db: scopedDb,
      adminKey,
      publicBaseUrl: `${origin}${basePath}`,
      envDefaults,
      runtime,
      serverVersion,
      fetchFn,
      nowFn,
      autoMigrate,
      authRateLimit,
      basePath,
      groupSlug: activeSlug,
    });
    return scopedApp(forwardedReq);
  };
}
