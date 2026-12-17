import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeInviteInput } from '../packages/core/src/invite.mjs';
import { fetchMemberIdentity, pushSyncPayload } from '../packages/core/src/sync.mjs';
import { createMultiGroupApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';

function makeApp(adminKey = 'adm_multi_test_secret') {
  const db = createSqliteAdapter(':memory:');
  const app = createMultiGroupApp({
    db,
    adminKey,
    envDefaults: { boardTitle: '主号 1 家庭组' },
    runtime: 'node-sqlite',
    autoMigrate: true,
  });
  return { db, app, adminKey };
}

test('multi-group single board: isolated usage, official CLI invite/sync, cross-group admin cookie, and scoped member cookie', async (t) => {
  const { db, app, adminKey } = makeApp();
  t.after(() => db.close());

  // 1. Create a member in the default group
  const createM1 = await app(
    new Request('https://board.test/api/admin/members', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': adminKey,
        'X-Requested-With': 'agy-family',
      },
      body: JSON.stringify({ name: 'MasterOne', role: 'manager', email: 'm1@gmail.com' }),
    }),
  );
  assert.equal(createM1.status, 201);
  const m1 = await createM1.json();
  assert.equal(decodeInviteInput(m1.inviteUri).url, 'https://board.test');

  // 2. Create a 2nd master family group with initial manager via POST /api/groups
  const createG2 = await app(
    new Request('https://board.test/api/groups', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': adminKey,
        'X-Requested-With': 'agy-family',
      },
      body: JSON.stringify({
        title: '主号 2 家庭组',
        slug: 'team2',
        masterName: 'MasterTwo',
        masterEmail: 'm2@gmail.com',
      }),
    }),
  );
  assert.equal(createG2.status, 201);
  const g2 = await createG2.json();
  assert.equal(g2.group.slug, 'team2');
  assert.equal(g2.group.basePath, '/g/team2');
  assert.equal(g2.manager.name, 'MasterTwo');
  const decodedG2 = decodeInviteInput(g2.manager.inviteUri);
  assert.equal(decodedG2.url, 'https://board.test/g/team2');

  // 3. Official CLI verifyInvite + pushClientSync against /g/team2
  const srv = await startNodeServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    adminKey,
    envDefaults: { boardTitle: '主号 1 家庭组' },
  });
  t.after(() => srv.close());
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  const createGroupHttp = await fetch(`${baseUrl}/api/groups`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': adminKey,
      'X-Requested-With': 'agy-family',
    },
    body: JSON.stringify({
      title: '主号 2 家庭组',
      slug: 'team2',
      masterName: 'MasterTwo',
      masterEmail: 'm2@gmail.com',
    }),
  });
  assert.equal(createGroupHttp.status, 201);
  const g2Http = await createGroupHttp.json();
  const inv2 = decodeInviteInput(g2Http.manager.inviteUri);
  assert.equal(inv2.url, `${baseUrl}/g/team2`);

  const verified = await fetchMemberIdentity({ url: inv2.url, token: inv2.token, deviceId: 'dev_g2' });
  assert.equal(verified.memberName, 'MasterTwo');

  const hourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const synced = await pushSyncPayload({
    url: inv2.url,
    token: inv2.token,
    payload: {
      deviceId: 'dev_g2',
      client: { kind: 'cli', version: '0.7.16' },
      account: { emailHash: inv2.expectedEmailHash, status: 'verified' },
      buckets: [
        {
          hourMs,
          source: 'cli',
          model: 'Claude Sonnet 4.6',
          inputTokens: 400_000,
          outputTokens: 40_000,
          cacheReadTokens: 0,
          steps: 3,
        },
      ],
      subscriptionQuota: {
        planTier: 'ULTRA',
        source: 'agy-usage',
        emailHash: inv2.expectedEmailHash,
        observedAt: Date.now(),
        buckets: {
          'gemini-5h': { remainingFraction: 0.91, resetTime: new Date(Date.now() + 3 * 3_600_000).toISOString() },
          'gemini-weekly': { remainingFraction: 0.72, resetTime: new Date(Date.now() + 4 * 86_400_000).toISOString() },
          '3p-5h': { remainingFraction: 1 },
          '3p-weekly': { remainingFraction: 0.84, resetTime: new Date(Date.now() + 5 * 86_400_000).toISOString() },
        },
      },
    },
  });
  assert.equal(synced.ok, true);

  // Confirm isolation: default group has 0 usage & 0 members, group 2 has MasterTwo + usage + quota
  const defBoard = await (await fetch(`${baseUrl}/api/board?period=today`)).json();
  const g2Board = await (await fetch(`${baseUrl}/g/team2/api/board?period=today`)).json();
  assert.equal(defBoard.members.length, 0);
  assert.equal(defBoard.summary.totalUsd, 0);
  assert.equal(g2Board.boardTitle, '主号 2 家庭组');
  assert.equal(g2Board.members.length, 1);
  assert.equal(g2Board.members[0].name, 'MasterTwo');
  assert.ok(g2Board.summary.totalUsd > 0);
  assert.equal(g2Board.masterSubscriptionQuota.gemini.weeklyPct, 72);
  assert.equal(g2Board.masterSubscriptionQuota.thirdParty.weeklyPct, 84);

  // 4. Admin session cookie on "/" unlocks "/g/team2/api/admin/overview" and "/api/groups"
  const adminSessRes = await fetch(`${baseUrl}/api/auth/admin-session`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Admin-Key': adminKey,
      'X-Requested-With': 'agy-family',
    },
    body: '{}',
  });
  assert.equal(adminSessRes.status, 200);
  const adminCookie = adminSessRes.headers.get('set-cookie').split(';')[0];

  const g2AdminOverview = await fetch(`${baseUrl}/g/team2/api/admin/overview`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(g2AdminOverview.status, 200);

  const groupsAdmin = await (
    await fetch(`${baseUrl}/api/groups`, { headers: { Cookie: adminCookie } })
  ).json();
  assert.equal(groupsAdmin.isAdmin, true);
  assert.equal(groupsAdmin.groups.length, 2);
  assert.equal(groupsAdmin.groups[1].geminiWeeklyPct, 72);
  assert.equal(groupsAdmin.groups[1].memberCount, 1);

  // Non-admin caller on /g/team2/api/groups sees ONLY team2 (no cross-group leak)
  const groupsPublic = await (await fetch(`${baseUrl}/g/team2/api/groups`)).json();
  assert.equal(groupsPublic.isAdmin, false);
  assert.equal(groupsPublic.groups.length, 1);
  assert.equal(groupsPublic.groups[0].slug, 'team2');

  // 5. Member session cookie from team2 is scoped strictly to team2 and stays valid after visiting "/"
  const ticketRes = await fetch(`${baseUrl}/g/team2/api/auth/ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${inv2.token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const ticketJson = await ticketRes.json();
  assert.ok(ticketJson.enterUrl.startsWith(`${baseUrl}/g/team2/auth/enter?t=`));
  const enterRes = await fetch(ticketJson.enterUrl, { redirect: 'manual' });
  assert.equal(enterRes.status, 302);
  assert.equal(enterRes.headers.get('location'), '/g/team2/');
  const memberCookie = enterRes.headers.get('set-cookie').split(';')[0];

  const meOnDefault = await (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: memberCookie } })).json();
  assert.equal(meOnDefault.authenticated, false);
  const meOnTeam2 = await (await fetch(`${baseUrl}/g/team2/api/auth/me`, { headers: { Cookie: memberCookie } })).json();
  assert.equal(meOnTeam2.authenticated, true);
  assert.equal(meOnTeam2.memberName, 'MasterTwo');

  // 6. Rendered HTML on /g/team2/ injects __AGY_BASE_PATH__ and UI elements
  const html = await (await fetch(`${baseUrl}/g/team2/`)).text();
  assert.ok(html.includes('window.__AGY_BASE_PATH__ = "/g/team2";'));
  assert.ok(html.includes('window.__AGY_GROUP_SLUG__ = "team2";'));
  assert.ok(html.includes('id="quickInviteBtn"'));
  assert.ok(html.includes('id="groupSwitcherBar"'));
  assert.ok(html.includes('id="quickInviteOverlay"'));
  assert.ok(html.includes('id="newGroupOverlay"'));
  const scriptBody = html.match(/<script>([\s\S]*)<\/script>/)?.[1] || '';
  assert.doesNotThrow(() => new Function(scriptBody));

  // 7. Rename and delete group (cannot delete default)
  const renameRes = await fetch(`${baseUrl}/api/groups/team2`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Cookie: adminCookie,
      'X-Requested-With': 'agy-family',
    },
    body: JSON.stringify({ title: '主号二号组' }),
  });
  assert.equal(renameRes.status, 200);
  const renamedBoard = await (await fetch(`${baseUrl}/g/team2/api/board`)).json();
  assert.equal(renamedBoard.boardTitle, '主号二号组');

  const delDefault = await fetch(`${baseUrl}/api/groups/default`, {
    method: 'DELETE',
    headers: { Cookie: adminCookie, 'X-Requested-With': 'agy-family' },
  });
  assert.equal(delDefault.status, 400);

  const delTeam2 = await fetch(`${baseUrl}/api/groups/team2`, {
    method: 'DELETE',
    headers: { Cookie: adminCookie, 'X-Requested-With': 'agy-family' },
  });
  assert.equal(delTeam2.status, 200);

  const afterDel = await fetch(`${baseUrl}/g/team2/api/board`);
  assert.equal(afterDel.status, 404);
});
