// Author: Kyle Nelson
// Project: https://hippocampus-docs.vercel.app/#/projects/docs-and-site
// Last substantive modification: 19 October 2026
// Affiliation: TUHH HippoCampus Robotics
// Purpose: Test the CMS shell's pure logic: roles, routes, PR lists, sign-in, session, API guard, preview host.
/* Unit tests for js/cms-core.js — everything in the signed-in area that is
   logic rather than DOM: the role badge, the hash routes, the proposal lists,
   the opener side of the sign-in (the `state` check), the session record, the
   one-repository GitHub client, the page-id -> file mapping for the github.com
   pencil link, and the parent side of the preview bridge (js/source.js's
   protocol, whose frame side tools/tests/test_preview_bridge.mjs pins).

   The Review tab (U8) has its own section: badges, the gate's check run ->
   status, annotations -> "file, line, what to fix", the Undo-on-GitHub URL,
   the review actions' exact requests and what their answers mean, and the
   client's write allowlist.

   The sections that ran the old /cms/ page in a vm context over a fake DOM
   moved, by name, to tools/tests/test_editor.mjs (U8). They pin what only the
   page can get wrong: a GitHub answer for a session that
   has since ended or been replaced changes nothing, "Recently merged" pages
   the closed PRs, and the Review tab lists, shows, previews and acts (each
   button sends exactly its one request to a fake GitHub).

   No browser, no network: every window, popup, frame and fetch is a FAKE, and
   every token below is an obvious placeholder.

     node --test tools/tests/test_cms_core.mjs
*/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(new URL('../..', import.meta.url).pathname);
const C = require(path.join(ROOT, 'js', 'cms-core.js'));
const SRC = require(path.join(ROOT, 'js', 'source.js'));

const ORIGIN = 'https://docs.example.org';
const TOKEN = '<yours>-planted-token';
const SHA = 'a'.repeat(40);
const REPO_API = 'https://api.github.com/repos/desert-mango/hippocampus-docs';

// ------------------------------------------------------------------ fakes --

let seed = 0;
function fakeRandom(arr) {            // deterministic, but different per call
  seed += 1;
  for (let i = 0; i < arr.length; i += 1) arr[i] = (seed * 31 + i * 7) & 0xff;
  return arr;
}

function reply(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/* A fetch that answers from a routing function and records every call. */
function fakeFetch(route) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    const r = route(String(url), init || {});
    if (r instanceof Error) throw r;
    return r;
  };
  return { fetch, calls };
}

function fakePopup() {
  return { closed: false, location: { href: 'about:blank' }, close() { this.closed = true; } };
}

const tick = () => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------ the module --

test('js/cms-core.js loads under plain node and names the one repository', () => {
  assert.equal(C.REPO_FULL, 'desert-mango/hippocampus-docs');
  assert.equal(C.REPO_API_PATH, '/repos/desert-mango/hippocampus-docs');
  assert.equal(C.API_ROOT, 'https://api.github.com');
  assert.equal(C.GITHUB_WEB, 'https://github.com/desert-mango/hippocampus-docs');
  assert.equal(C.CALLBACK_PATH, '/cms/callback.html');
  assert.equal(C.NO_ACCESS_TEXT, 'you do not have access to this site\'s repository');
  assert.ok(Object.isFrozen(C));
});

// ----------------------------------------------------------------- roles --

test('role badge: admin -> Admin, maintain -> Maintainer, push -> Editor, else Read-only', () => {
  const role = (p) => C.roleFromPermissions(p).label;
  assert.equal(role({ admin: true, maintain: true, push: true, triage: true, pull: true }), 'Admin');
  assert.equal(role({ admin: false, maintain: true, push: true, pull: true }), 'Maintainer');
  assert.equal(role({ admin: false, maintain: false, push: true, pull: true }), 'Editor');
  assert.equal(role({ admin: false, maintain: false, push: false, triage: true, pull: true }), 'Read-only');
  assert.equal(role({ pull: true }), 'Read-only');
  for (const junk of [undefined, null, {}, 'admin', [], 7]) assert.equal(role(junk), 'Read-only');
  // only a real boolean true grants: the string "true" is truthy but is not a grant
  assert.equal(role({ admin: 'true', push: 'yes' }), 'Read-only');
  assert.deepEqual(C.roleFromPermissions({ push: true }), { key: 'push', label: 'Editor', canPush: true });
  assert.equal(C.roleFromPermissions({ pull: true }).canPush, false);
  assert.equal(C.roleFromPermissions({ admin: true }).canPush, true);
});

// ---------------------------------------------------------------- routes --

test('routes: the plan\'s hash routes parse into {name, params}', () => {
  const cases = [
    ['', 'home', {}], ['#', 'home', {}], ['#/', 'home', {}],
    ['#/review', 'review', {}], ['#/review/', 'review', {}],
    ['#/review/1', 'review-pr', { number: 1 }], ['#/review/42', 'review-pr', { number: 42 }],
    ['#/help', 'help', {}],
    ['#/edit/about', 'edit', { pageId: 'about' }],
    ['#/edit/setup/lab-marker/design', 'edit', { pageId: 'setup/lab-marker/design' }],
    ['#/edit/project/uvms', 'edit', { pageId: 'project/uvms' }],
    ['#/edit/data/people', 'edit', { pageId: 'data/people' }],
    ['#/new/project', 'new', { kind: 'project' }], ['#/new/person', 'new', { kind: 'person' }],
    ['#/media', 'media', {}], ['#/private', 'private', {}],
  ];
  for (const [hash, name, params] of cases) {
    const r = C.parseRoute(hash);
    assert.equal(r.name, name, hash);
    assert.deepEqual(r.params, params, hash);
  }
});

test('routes: anything else is not-found, never a guessed page', () => {
  for (const hash of ['#/review/0', '#/review/-1', '#/review/1x', '#/review/1/2', '#/nope',
    '#/edit/', '#/edit', '#/new/', '#/new/Project', '#/help/me', '#review', '#//review',
    '#/edit/../x', '#/edit/a//b', `#/edit/a${'\u0000'}b`, '#/review/99999999999']) {
    assert.equal(C.parseRoute(hash).name, 'not-found', hash);
  }
});

test('routes: a query after the route is ignored, and the table names every owner', () => {
  assert.equal(C.parseRoute('#/review?x=1').name, 'review');
  const names = C.ROUTES.map((r) => r.name);
  assert.deepEqual(names, ['home', 'review', 'review-pr', 'help', 'pages', 'edit', 'new', 'media', 'private']);
  for (const r of C.ROUTES) assert.match(r.owner, /^U(7a|7b|8|9|10)$/, r.name);
  // U7b built the editor (#/pages, #/edit/…, #/new/…), U9 Media; Private waits for U10
  assert.deepEqual(C.ROUTES.filter((r) => r.placeholder).map((r) => r.name), ['private']);
  assert.deepEqual(C.parseRoute('#/pages'), { name: 'pages', params: {} });
});

// -------------------------------------------------------------- PR lists --

const pr = (number, login, extra) => Object.assign(
  { number, state: 'open', title: `PR ${number}`, user: { login } }, extra || {});

test('open proposals: all open PRs, mine first, newest first inside each group', () => {
  const input = [pr(3, 'someone'), pr(7, 'Kyle-Nelson-Berkeley'), pr(9, 'someone'),
    pr(2, 'kyle-nelson-berkeley'), pr(5, 'other'), pr(4, 'x', { state: 'closed' }),
    null, 'junk', { number: 'x' }];
  const before = JSON.stringify(input);
  const out = C.orderOpenPulls(input, 'kyle-nelson-berkeley');
  assert.deepEqual(out.map((p) => p.number), [7, 2, 9, 5, 3]);
  assert.equal(JSON.stringify(input), before, 'the input is not mutated');
  assert.deepEqual(C.orderOpenPulls(input, null).map((p) => p.number), [9, 7, 5, 3, 2]);
  assert.deepEqual(C.orderOpenPulls(null, 'x'), []);
});

test('recent merges: merged PRs only, latest merge first, capped', () => {
  const input = [
    pr(1, 'a', { state: 'closed', merged_at: '2026-09-01T10:00:00Z' }),
    pr(2, 'a', { state: 'closed', merged_at: null }),
    pr(3, 'a', { state: 'closed', merged_at: '2026-09-20T10:00:00Z' }),
    pr(4, 'a', { state: 'closed', merged_at: '2026-09-10T10:00:00Z' }),
    pr(5, 'a', { state: 'closed', merged_at: 'not a date' }),
  ];
  assert.deepEqual(C.recentMerges(input, 5).map((p) => p.number), [3, 4, 1]);
  assert.deepEqual(C.recentMerges(input, 2).map((p) => p.number), [3, 4]);
  assert.deepEqual(C.recentMerges(undefined), []);
});

/* "Recently merged" pages through the closed PRs. PR k+1 below was last
   updated k minutes before T0; merged(k) gives its merge time in minutes
   before T0, or null for a PR closed without merging. */
const T0 = Date.parse('2026-09-21T12:00:00Z');
const minutesAgo = (m) => new Date(T0 - m * 60000).toISOString();
function closedRows(from, to, merged) {
  const rows = [];
  for (let k = from; k < to; k += 1) {
    const m = merged ? merged(k) : null;
    rows.push(pr(k + 1, 'a', { state: 'closed', updated_at: minutesAgo(k),
      merged_at: m === null || m === undefined ? null : minutesAgo(m) }));
  }
  return rows;
}
const CLOSED_PATH = '/repos/desert-mango/hippocampus-docs/pulls'
  + '?state=closed&sort=updated&direction=desc&per_page=100';
const pagePaths = (n) => Array.from({ length: n }, (_, i) => `${CLOSED_PATH}&page=${i + 1}`);

/* A fake api(): answers page N of the closed-PR listing from `pages`
   (index 0 is page 1; past the end, an empty page) and records each path. */
function pagedGet(pages) {
  const paths = [];
  const get = async (p) => {
    paths.push(p);
    const m = /[?&]page=(\d+)(?:&|$)/.exec(p);
    return pages[(m ? Number(m[1]) : 1) - 1] || [];
  };
  return { get, paths };
}

test('recently merged: one short page is read once; merged PRs only, newest merge first', async () => {
  const rows = closedRows(0, 12, (k) => (k % 3 === 0 ? k : null));        // merged: PRs 1, 4, 7, 10
  rows.splice(4, 0, null, 'junk', { number: 'x' },
    pr(90, 'a', { state: 'closed', updated_at: minutesAgo(4), merged_at: 'not a date' }));
  const { get, paths } = pagedGet([rows]);
  const out = await C.loadRecentMerges(get, 5);
  assert.deepEqual(paths, pagePaths(1));
  assert.deepEqual(out.map((p) => p.number), [1, 4, 7, 10]);
  const byDefault = pagedGet([rows]);
  assert.deepEqual((await C.loadRecentMerges(byDefault.get)).map((p) => p.number), [1, 4, 7, 10],
    'five by default');
});

test('recently merged: nothing closed (or not a list) is an empty answer after one ask', async () => {
  for (const answer of [[], { message: 'odd' }, null]) {
    const { get, paths } = pagedGet([answer]);
    assert.deepEqual(await C.loadRecentMerges(get, 5), []);
    assert.deepEqual(paths, pagePaths(1));
  }
});

test('recently merged: stops once the 5th-newest merge is at or after the oldest update read', async () => {
  // PRs 1-5 were merged when last updated; everything on page 2 was updated
  // (so merged) earlier still, so page 2 cannot hold a newer merge
  const later = closedRows(100, 200, (k) => k);
  let run = pagedGet([closedRows(0, 100, (k) => (k < 5 ? k : null)), later]);
  assert.deepEqual((await C.loadRecentMerges(run.get, 5)).map((p) => p.number), [1, 2, 3, 4, 5]);
  assert.deepEqual(run.paths, pagePaths(1));
  // a tie is enough: the 5th merge happened exactly at the oldest update read
  run = pagedGet([closedRows(0, 100, (k) => (k < 4 || k === 99 ? k : null)), later]);
  assert.deepEqual((await C.loadRecentMerges(run.get, 5)).map((p) => p.number), [1, 2, 3, 4, 100]);
  assert.deepEqual(run.paths, pagePaths(1));
});

test('recently merged: pages on while a later page could still hold a newer merge', async () => {
  // page 1 holds five merges from long ago (the PRs were commented on since);
  // page 2 a PR merged 150 minutes ago; page 3 (short, the last) one at 220
  const oldMerges = closedRows(0, 100, (k) => (k < 5 ? 1000 + k : null));
  let run = pagedGet([oldMerges, closedRows(100, 200, (k) => (k === 150 ? 150 : null)),
    closedRows(200, 230, (k) => (k === 220 ? 220 : null))]);
  assert.deepEqual((await C.loadRecentMerges(run.get, 5)).map((p) => p.number), [151, 221, 1, 2, 3]);
  assert.deepEqual(run.paths, pagePaths(3));
  // several pages, then the early stop: page 2 settles it, page 3 is never asked
  run = pagedGet([oldMerges, closedRows(100, 200, (k) => (k < 105 ? k : null)),
    closedRows(200, 300, (k) => k)]);
  assert.deepEqual((await C.loadRecentMerges(run.get, 5)).map((p) => p.number), [101, 102, 103, 104, 105]);
  assert.deepEqual(run.paths, pagePaths(2));
});

test('recently merged: at most five pages (500 PRs), then the best of what was read', async () => {
  const pages = [0, 1, 2, 3, 4, 5, 6].map((i) =>
    closedRows(i * 100, i * 100 + 100, (k) => (k === 450 || k === 550 ? k : null)));
  const { get, paths } = pagedGet(pages);
  assert.deepEqual((await C.loadRecentMerges(get, 5)).map((p) => p.number), [451]);
  assert.deepEqual(paths, pagePaths(5));
});

test('recently merged: a PR seen on two pages (it moved while paging) counts once', async () => {
  const page1 = closedRows(0, 100, (k) => (k === 99 ? 99 : null));
  const page2 = [page1[99]].concat(closedRows(100, 120, (k) => (k === 110 ? 110 : null)));
  const { get } = pagedGet([page1, page2]);
  assert.deepEqual((await C.loadRecentMerges(get, 5)).map((p) => p.number), [100, 111]);
});

test('recently merged: a failed ask rejects, and no later page is asked', async () => {
  const paths = [];
  const get = async (p) => {
    paths.push(p);
    if (paths.length === 2) throw new Error('GitHub answered HTTP 502');
    return closedRows(0, 100);
  };
  await assert.rejects(C.loadRecentMerges(get, 5), /HTTP 502/);
  assert.deepEqual(paths, pagePaths(2));
});

test('recently merged: through the one-repo client every ask is a GET on this repository', async () => {
  const gh = fakeFetch((url) => reply(200, /[?&]page=1(?:&|$)/.test(url)
    ? closedRows(0, 100) : closedRows(100, 110, (k) => k)));
  const client = C.createGitHubClient({ fetch: gh.fetch, token: TOKEN });
  const out = await C.loadRecentMerges(async (p) => (await client.get(p)).data, 5);
  assert.deepEqual(out.map((p) => p.number), [101, 102, 103, 104, 105]);
  assert.deepEqual(gh.calls.map((c) => c.url), pagePaths(2).map((p) => `https://api.github.com${p}`));
  for (const c of gh.calls) assert.equal(c.init.method, 'GET');
});

// ---------------------------------------------------------- stale answers --

test('generation: next() retires every earlier generation; current() starts none', () => {
  const g = C.createGeneration();
  assert.ok(Object.isFrozen(g));
  const a = g.next();
  assert.equal(g.isCurrent(a), true);
  assert.equal(g.current(), a);
  const b = g.next();
  assert.notEqual(a, b);
  assert.equal(g.isCurrent(a), false, 'an older generation is stale for good');
  assert.equal(g.isCurrent(b), true);
  assert.equal(g.current(), b);
  assert.equal(g.isCurrent(b), true, 'reading the generation retires nothing');
  for (const junk of [undefined, null, String(b), b + 1]) assert.equal(g.isCurrent(junk), false);
  assert.equal(C.createGeneration().isCurrent(b), false, 'each counter is its own');
});

test('generation: an answer that lands after a newer start is told apart and dropped', async () => {
  // the shape js/editor.js uses: take a generation, await, apply only if current
  const gen = C.createGeneration();
  const applied = [];
  const load = async (name, answer) => {
    const mine = gen.next();
    const value = await answer;
    if (gen.isCurrent(mine)) applied.push(`${name}:${value}`);
  };
  let releaseOld;
  const old = load('old', new Promise((r) => { releaseOld = r; }));
  gen.next();                                   // a sign-out in between
  await load('new', Promise.resolve('bob'));
  releaseOld('alice');
  await old;
  assert.deepEqual(applied, ['new:bob']);
});

// --------------------------------------------------------------- sign-in --

test('randomHex: 2 hex characters per byte from getRandomValues', () => {
  const h = C.randomHex(16, fakeRandom);
  assert.match(h, /^[0-9a-f]{32}$/);
  assert.notEqual(C.randomHex(16, fakeRandom), h);
  assert.throws(() => C.randomHex(16, null), /random/);
});

test('authorizeUrl: GitHub\'s authorize page with the fixed callback on this origin', () => {
  const url = new URL(C.authorizeUrl('Iv1.fake id', ORIGIN, 'f'.repeat(32)));
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'Iv1.fake id');
  assert.equal(url.searchParams.get('redirect_uri'), `${ORIGIN}/cms/callback.html`);
  assert.equal(url.searchParams.get('state'), 'f'.repeat(32));
});

function signInRig(opts) {
  const o = opts || {};
  const popup = o.popup === undefined ? fakePopup() : o.popup;
  const opened = [];
  const gh = fakeFetch((url, init) => {
    if (url === '/api/auth?app=editor') {
      return o.idReply || reply(200, { client_id: 'Iv1.fakeeditorid' });
    }
    if (url === '/api/auth' && init.method === 'POST') {
      return o.exchangeReply || reply(200, { token: TOKEN, expires_in: 28800 });
    }
    return reply(599, 'unexpected');
  });
  const signIn = C.createSignIn({
    origin: ORIGIN,
    getRandomValues: fakeRandom,
    openWindow: (url, name, features) => { opened.push({ url, name, features, calls: gh.calls.length }); return popup; },
    fetch: gh.fetch,
  });
  return { signIn, popup, opened, calls: gh.calls };
}

test('sign-in start: the popup opens inside the click, then goes to GitHub with a 32-hex state', async () => {
  const rig = signInRig();
  const started = rig.signIn.start();
  assert.equal(rig.opened.length, 1, 'opened synchronously, before any await');
  assert.equal(rig.opened[0].calls, 0, 'opened before the client id is fetched');
  assert.equal(rig.opened[0].name, 'hc-signin');
  const res = await started;
  assert.equal(res.ok, true);
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.calls[0].url, '/api/auth?app=editor');
  const url = new URL(rig.popup.location.href);
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'Iv1.fakeeditorid');
  assert.equal(url.searchParams.get('redirect_uri'), `${ORIGIN}/cms/callback.html`);
  assert.match(url.searchParams.get('state'), /^[0-9a-f]{32}$/);
  assert.equal(rig.signIn.pendingState(), url.searchParams.get('state'));
});

test('sign-in start: "not configured" closes the popup and says so, nothing pending', async () => {
  const rig = signInRig({ idReply: reply(400,
    { error: 'sign-in for the editor app is not configured on this host' }) });
  const res = await rig.signIn.start();
  assert.equal(res.ok, false);
  assert.match(res.message, /not configured/);
  assert.equal(rig.popup.closed, true);
  assert.equal(rig.signIn.pendingState(), null);
});

test('sign-in start: no /api/auth at all (a static host) is a clean message', async () => {
  for (const r of [reply(404, '404 /api/auth'), new Error('offline')]) {
    const rig = signInRig({ idReply: r });
    const res = await rig.signIn.start();
    assert.equal(res.ok, false);
    assert.equal(typeof res.message, 'string');
    assert.ok(res.message.length > 10);
    assert.equal(rig.popup.closed, true);
  }
});

test('sign-in start: a blocked popup asks nothing of the server', async () => {
  const rig = signInRig({ popup: null });
  const res = await rig.signIn.start();
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'blocked');
  assert.equal(rig.calls.length, 0);
});

test('opener state check: wrong source, wrong origin, mismatched state -> no call', async () => {
  const rig = signInRig();
  await rig.signIn.start();
  const state = rig.signIn.pendingState();
  const good = { type: 'hc-code', code: 'fake-code', state };
  const bad = [
    { source: fakePopup(), origin: ORIGIN, data: good },                   // wrong source
    { source: null, origin: ORIGIN, data: good },
    { source: rig.popup, origin: 'https://evil.example', data: good },      // wrong origin
    { source: rig.popup, origin: 'null', data: good },
    { source: rig.popup, origin: ORIGIN, data: Object.assign({}, good, { state: 'b'.repeat(32) }) },
    { source: rig.popup, origin: ORIGIN, data: Object.assign({}, good, { state: undefined }) },
    { source: rig.popup, origin: ORIGIN, data: Object.assign({}, good, { type: 'hc-file' }) },
    { source: rig.popup, origin: ORIGIN, data: Object.assign({}, good, { code: 42 }) },
    { source: rig.popup, origin: ORIGIN, data: 'hc-code' },
  ];
  for (const ev of bad) assert.equal(rig.signIn.handleMessage(ev), null);
  await tick();
  assert.equal(rig.calls.length, 1, 'only the client-id lookup; no exchange was attempted');
  assert.equal(rig.signIn.pendingState(), state, 'an ignored message leaves the sign-in pending');

  const done = rig.signIn.handleMessage({ source: rig.popup, origin: ORIGIN, data: good });
  assert.ok(done && typeof done.then === 'function');
  const out = await done;
  assert.deepEqual(out, { token: TOKEN, expiresIn: 28800 });
  assert.equal(rig.calls.length, 2);
  assert.equal(rig.calls[1].url, '/api/auth');
  assert.equal(rig.calls[1].init.method, 'POST');
  assert.deepEqual(JSON.parse(rig.calls[1].init.body), { code: 'fake-code', app: 'editor' });
  // the state is single use: a replay of the same message starts nothing
  assert.equal(rig.signIn.handleMessage({ source: rig.popup, origin: ORIGIN, data: good }), null);
  await tick();
  assert.equal(rig.calls.length, 2);
});

test('opener: the code message still lands inside the grace period after the popup closed', async () => {
  const rig = signInRig();
  await rig.signIn.start();
  rig.popup.closed = true;
  assert.equal(rig.signIn.popupClosed(500), false);
  const done = rig.signIn.handleMessage({ source: rig.popup, origin: ORIGIN,
    data: { type: 'hc-code', code: 'c', state: rig.signIn.pendingState() } });
  assert.deepEqual(await done, { token: TOKEN, expiresIn: 28800 });
  assert.equal(rig.signIn.popupClosed(500 + C.POPUP_CLOSE_GRACE_MS), false, 'nothing left to cancel');
});

test('opener: a message before any sign-in started is ignored', () => {
  const rig = signInRig();
  const ev = { source: rig.popup, origin: ORIGIN, data: { type: 'hc-code', code: 'c', state: 's' } };
  assert.equal(rig.signIn.handleMessage(ev), null);
  assert.equal(rig.calls.length, 0);
});

test('opener: a refused exchange rejects with the server\'s reason, never a token', async () => {
  const rig = signInRig({ exchangeReply: reply(502,
    { error: 'GitHub did not accept the sign-in — please sign in again', reason: 'bad_verification_code' }) });
  await rig.signIn.start();
  const ev = { source: rig.popup, origin: ORIGIN,
    data: { type: 'hc-code', code: 'c', state: rig.signIn.pendingState() } };
  await assert.rejects(rig.signIn.handleMessage(ev), /did not accept the sign-in.*bad_verification_code/);
  const empty = signInRig({ exchangeReply: reply(200, { token: '' }) });
  await empty.signIn.start();
  await assert.rejects(empty.signIn.handleMessage({ source: empty.popup, origin: ORIGIN,
    data: { type: 'hc-code', code: 'c', state: empty.signIn.pendingState() } }), /no token/);
});

test('opener: the popup closed with no message is a cancelled sign-in', async () => {
  const rig = signInRig();
  await rig.signIn.start();
  const state = rig.signIn.pendingState();
  assert.equal(rig.signIn.popupClosed(0), false);
  rig.popup.closed = true;
  // the callback posts, THEN closes: a closed popup gets a grace period in
  // which its message can still land, before it counts as a cancel
  assert.equal(rig.signIn.popupClosed(10_000), false);
  assert.equal(rig.signIn.popupClosed(10_000 + C.POPUP_CLOSE_GRACE_MS - 1), false);
  assert.equal(rig.signIn.pendingState(), state);
  assert.equal(rig.signIn.popupClosed(10_000 + C.POPUP_CLOSE_GRACE_MS), true);
  assert.equal(rig.signIn.pendingState(), null);
  assert.equal(rig.signIn.handleMessage({ source: rig.popup, origin: ORIGIN,
    data: { type: 'hc-code', code: 'c', state } }), null);
  assert.equal(rig.calls.length, 1);
});

// --------------------------------------------------------------- session --

function memoryStorage() {
  const m = new Map();
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
}

test('session: {token, expiresAt, login} round-trips through sessionStorage', () => {
  const s = memoryStorage();
  const rec = C.makeSession(TOKEN, 28800, 'kyle-nelson-berkeley', 1000);
  assert.deepEqual(rec, { token: TOKEN, expiresAt: 1000 + 28800 * 1000, login: 'kyle-nelson-berkeley' });
  assert.equal(C.writeSession(s, rec), true);
  assert.deepEqual([...s.m.keys()], [C.SESSION_KEY]);
  assert.deepEqual(C.readSession(s, 2000), rec);
  assert.deepEqual(C.makeSession(TOKEN, null, 'x', 5), { token: TOKEN, expiresAt: null, login: 'x' });
  assert.equal(C.readSession(s, rec.expiresAt + 1), null, 'an expired session is gone');
  assert.equal(s.m.size, 0, 'and removed');
});

test('session: malformed, empty or unreadable storage is "signed out", never a throw', () => {
  const s = memoryStorage();
  for (const raw of ['nope', '{}', '{"token":""}', '[1]', 'null', '{"token":"t","login":5}']) {
    s.m.set(C.SESSION_KEY, raw);
    assert.equal(C.readSession(s, 1), null, raw);
  }
  const hostile = { getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceeded'); }, removeItem() { throw new Error('x'); } };
  assert.equal(C.readSession(hostile, 1), null);
  assert.equal(C.writeSession(hostile, C.makeSession('t', 1, 'x', 1)), false);
  assert.doesNotThrow(() => C.clearSession(hostile));
  assert.equal(C.readSession(null, 1), null);
  C.writeSession(s, C.makeSession('t', null, 'x', 1));
  C.clearSession(s);
  assert.equal(s.m.size, 0, 'sign out clears the record');
});

// ------------------------------------------------- the one-repo API client --

test('GitHub client: only /user and this repository', () => {
  for (const ok of ['/user', C.REPO_API_PATH, `${C.REPO_API_PATH}/pulls?state=open`,
    `${C.REPO_API_PATH}/contents/content/about.md?ref=${SHA}`,
    `${C.REPO_API_PATH}/contents/content/about.md?ref=cms%2Fkyle%2Ffix-typo`]) {
    assert.doesNotThrow(() => C.assertRepoPath(ok), ok);
  }
  for (const bad of ['/user/repos', '/user/installations', '/repos/desert-mango/other',
    '/repos/desert-mango/hippocampus-docs-evil', '/repos/desert-mango/hippocampus-docsx/pulls',
    `${C.REPO_API_PATH}/../other`, `${C.REPO_API_PATH}/%2e%2e/other`, `${C.REPO_API_PATH}/%2E./x`,
    `${C.REPO_API_PATH}%2F..%2Fother`, `${C.REPO_API_PATH}/pulls?x=1#frag`, `${C.REPO_API_PATH}/a b`,
    '//evil.example/x', 'https://api.github.com/user', '/orgs/desert-mango/repos', '/search/code',
    `${C.REPO_API_PATH}\\..\\x`, `${C.REPO_API_PATH}#x`, '', null, 42]) {
    assert.throws(() => C.assertRepoPath(bad), /this site's repository/, String(bad));
  }
});

test('GitHub client: get() sends the bearer token and parses JSON; errors are statuses', async () => {
  const gh = fakeFetch((url) => {
    if (url === `${REPO_API}`) return reply(200, { permissions: { push: true } });
    if (url === 'https://api.github.com/user') return reply(401, { message: 'Bad credentials' });
    if (url.endsWith('/pulls/9')) return reply(200, '<html>');
    return new Error('offline');
  });
  const client = C.createGitHubClient({ fetch: gh.fetch, token: TOKEN });
  const repo = await client.get(C.REPO_API_PATH);
  assert.deepEqual(repo, { ok: true, status: 200, data: { permissions: { push: true } } });
  const call = gh.calls[0];
  assert.equal(call.init.method, 'GET');
  assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(call.init.headers.Accept, 'application/vnd.github+json');
  assert.deepEqual(await client.get('/user'), { ok: false, status: 401, data: { message: 'Bad credentials' } });
  assert.deepEqual(await client.get(`${C.REPO_API_PATH}/pulls/9`), { ok: true, status: 200, data: null });
  assert.deepEqual(await client.get(`${C.REPO_API_PATH}/pulls/1`), { ok: false, status: 0, data: null });
  await assert.rejects(client.get('/repos/someone/else'), /this site's repository/);
  assert.equal(gh.calls.length, 4, 'the refused path never reached fetch');
  // GET, plus the verbs of the write allowlist (each scoped to exact paths)
  assert.deepEqual([...C.createGitHubClient({ fetch: gh.fetch, token: TOKEN }).methods],
    ['GET', 'POST', 'PUT', 'PATCH']);
});

// ------------------------------------------------ page id -> file on GitHub --

const REGS = {
  setup: { sections: [{ title: 'S', pages: [
    { id: 'start/index', title: 'Setup', file: 'content/setup/start/index.md' },
    { id: 'lab-marker/design', title: 'Design', file: 'content/setup/lab-marker/design.md' },
    { id: 'bad', title: 'Bad', file: '../../etc/passwd' }] }] },
  projects: { projects: [{ id: 'uvms', file: 'content/projects/uvms.md' }] },
  tools: { tools: [{ id: 'runpod-mcp', file: 'content/tools/runpod-mcp.md' }] },
};

test('editPath: page ids map to content files through the registries, like js/app.js', () => {
  assert.equal(C.editPath('about', REGS), 'content/about.md');
  assert.equal(C.editPath('setup/lab-marker/design', REGS), 'content/setup/lab-marker/design.md');
  assert.equal(C.editPath('setup/start/index', REGS), 'content/setup/start/index.md');
  assert.equal(C.editPath('project/uvms', REGS), 'content/projects/uvms.md');
  assert.equal(C.editPath('tool/runpod-mcp', REGS), 'content/tools/runpod-mcp.md');
  assert.equal(C.editPath('data/people', REGS), 'data/people.json');
  for (const miss of ['setup/nope', 'project/nope', 'tool/nope', 'setup/bad', 'data/../x',
    'data/Up', 'nope', '', 'about/x']) {
    assert.equal(C.editPath(miss, REGS), null, miss);
  }
  assert.equal(C.editPath('project/uvms', {}), null, 'no registry, no guess');
  assert.equal(C.editPath('setup/start/index', { setup: { sections: 'x' } }), null);
});

test('pencil links go to github.com\'s editor on main for this repository only', () => {
  assert.equal(C.pencilUrl('content/about.md'),
    'https://github.com/desert-mango/hippocampus-docs/edit/main/content/about.md');
  const route = (name, params) => ({ name, params: params || {} });
  assert.equal(C.placeholderLink(route('edit', { pageId: 'project/uvms' }), REGS),
    'https://github.com/desert-mango/hippocampus-docs/edit/main/content/projects/uvms.md');
  assert.equal(C.placeholderLink(route('edit', { pageId: 'project/nope' }), REGS),
    'https://github.com/desert-mango/hippocampus-docs/tree/main/content');
  assert.equal(C.placeholderLink(route('new', { kind: 'project' }), REGS),
    'https://github.com/desert-mango/hippocampus-docs/new/main/content/projects');
  assert.equal(C.placeholderLink(route('new', { kind: 'person' }), REGS),
    'https://github.com/desert-mango/hippocampus-docs/edit/main/data/people.json');
  assert.equal(C.placeholderLink(route('media'), REGS), C.GITHUB_WEB);
  assert.equal(C.placeholderLink(route('private'), REGS), C.GITHUB_WEB);
});

// ------------------------------------------------------- the preview host --

test('the bridge helpers agree with js/source.js (the frame side)', () => {
  assert.equal(C.BRIDGE_PATH_RE.source, SRC.BRIDGE_PATH_RE.source);
  const paths = ['content/about.md', 'data/setup.json', 'search/site.json', 'content/a/b/c.md',
    'content/../js/app.js', 'content/./x.md', 'content//x.md', 'js/app.js', 'api/librarian',
    'data/x.md', 'search/a/b.json', 'content/x.md?y', '/content/x.md', '', null, 7];
  for (const p of paths) assert.equal(C.isBridgePath(p), SRC.isBridgePath(p), String(p));
  for (const route of [undefined, '/', '/about', '/setup/x@h', '/search?q=a b', '//evil', 'x']) {
    assert.equal(C.previewFragment('n'.repeat(32), route), SRC.previewFragment('n'.repeat(32), route));
  }
  assert.throws(() => C.previewFragment('short', '/'), /nonce/);
});

function previewRig(opts) {
  const o = opts || {};
  const posts = [];
  const frameWin = { postMessage: (msg, target) => posts.push({ msg, target }) };
  let src = null;
  let current = frameWin;
  const host = C.createPreviewHost({
    getFrameWindow: () => current,
    setFrameSrc: (url) => { src = url; },
    getRandomValues: fakeRandom,
    base: o.base,
  });
  return {
    host, posts, frameWin,
    src: () => src,
    swapFrame: (w) => { current = w; },
    ask: (data, over) => host.handleMessage(Object.assign({ source: current, origin: 'null',
      data: Object.assign({ type: 'hc-fetch' }, data) }, over)),
  };
}

const files = (map) => (p) => (Object.prototype.hasOwnProperty.call(map, p)
  ? { ok: true, status: 200, text: map[p] } : { ok: false, status: 404, text: '' });

test('preview host: each load sets a fresh-nonce previewFragment URL on the frame', () => {
  const rig = previewRig();
  const n1 = rig.host.load('/about', files({}));
  assert.match(n1, /^[0-9a-f]{32}$/);
  assert.equal(rig.src(), `../index.html#preview=${n1}&route=%2Fabout`);
  const n2 = rig.host.load('/about', files({}));
  assert.notEqual(n2, n1, 'a new load never reuses a nonce');
  assert.equal(rig.host.nonce(), n2);
  const custom = previewRig({ base: '/index.html' });
  const n3 = custom.host.load(undefined, files({}));
  assert.equal(custom.src(), `/index.html#preview=${n3}`);
});

test('preview host: an allowlisted path at the current nonce is answered, nonce and id echoed', async () => {
  const rig = previewRig();
  const nonce = rig.host.load('/about', files({ 'content/about.md': '# About (draft)' }));
  const out = await rig.ask({ nonce, id: 3, path: 'content/about.md' });
  const expected = { type: 'hc-file', nonce, id: 3, ok: true, status: 200, text: '# About (draft)' };
  assert.deepEqual(out, expected);
  assert.deepEqual(rig.posts, [{ msg: expected, target: '*' }]);
  const missing = await rig.ask({ nonce, id: 4, path: 'content/nope.md' });
  assert.deepEqual(missing, { type: 'hc-file', nonce, id: 4, ok: false, status: 404, text: '' });
});

test('preview host: a wrong nonce or a path off the allowlist is 403, and the fetcher is never asked', async () => {
  const asked = [];
  const rig = previewRig();
  const nonce = rig.host.load('/', (p) => { asked.push(p); return { ok: true, status: 200, text: 'x' }; });
  const stale = await rig.ask({ nonce: 'f'.repeat(32), id: 1, path: 'content/about.md' });
  assert.deepEqual(stale, { type: 'hc-file', nonce: 'f'.repeat(32), id: 1, ok: false, status: 403, text: '' });
  for (const p of ['js/app.js', 'content/../js/app.js', 'api/librarian', 'index.html',
    '.env.local', 'content/x.md?ref=other', 42]) {
    const out = await rig.ask({ nonce, id: 2, path: p });
    assert.deepEqual(out, { type: 'hc-file', nonce, id: 2, ok: false, status: 403, text: '' }, String(p));
  }
  assert.deepEqual(asked, []);
});

test('preview host: messages that are not the frame\'s own hc-fetch are ignored, never answered', async () => {
  const rig = previewRig();
  const nonce = rig.host.load('/', files({ 'content/about.md': 'x' }));
  const ok = { nonce, id: 1, path: 'content/about.md' };
  assert.equal(rig.ask(ok, { source: {} }), null, 'another window');
  assert.equal(rig.ask(ok, { source: null }), null);
  assert.equal(rig.ask(Object.assign({}, ok, { type: 'hc-code' })), null);
  assert.equal(rig.ask(Object.assign({}, ok, { id: 0 })), null);
  assert.equal(rig.ask(Object.assign({}, ok, { id: '1' })), null);
  assert.equal(rig.host.handleMessage({ source: rig.frameWin, data: 'hc-fetch' }), null);
  await tick();
  assert.equal(rig.posts.length, 0);
});

test('preview host: fetcher failures become {ok:false, status}, never a crash or a hang', async () => {
  const cases = [
    [() => { throw new Error('boom'); }, 502],
    [() => Promise.reject(new Error('offline')), 502],
    [() => ({ ok: false, status: 404 }), 404],
    [() => ({ ok: false, status: 500, text: 'secret-ish error body' }), 500],
    [() => ({ ok: true, status: 200 }), 502],          // ok without a string body
    [() => ({ ok: true, status: 200, text: 7 }), 502],
    [() => null, 502],
    [() => ({ ok: false, status: 'x' }), 502],
    [() => ({ ok: false, status: 200 }), 502],         // not ok, yet a 2xx status
  ];
  for (const [fetcher, status] of cases) {
    const rig = previewRig();
    const nonce = rig.host.load('/', fetcher);
    const out = await rig.ask({ nonce, id: 1, path: 'content/about.md' });
    assert.deepEqual(out, { type: 'hc-file', nonce, id: 1, ok: false, status, text: '' }, fetcher.toString());
  }
});

test('preview host: an answer that lands after a re-load is dropped, not posted', async () => {
  let release;
  const slow = () => new Promise((r) => { release = r; });
  const rig = previewRig();
  const n1 = rig.host.load('/', slow);
  const pending = rig.ask({ nonce: n1, id: 1, path: 'content/about.md' });
  await tick();                       // the fetcher is now working on the old load
  assert.equal(typeof release, 'function');
  rig.host.load('/about', files({}));
  release({ ok: true, status: 200, text: 'old draft' });
  assert.equal(await pending, null);
  assert.equal(rig.posts.length, 0);
  rig.host.dispose();
  assert.equal(rig.ask({ nonce: rig.host.nonce(), id: 1, path: 'content/about.md' }), null);
});

test('refFetcher: the Contents API at the previewed sha, raw, with the token only in the header', async () => {
  const gh = fakeFetch((url) => {
    if (url.includes('/contents/content/about.md')) return reply(200, '# About');
    if (url.includes('/contents/content/nope.md')) return reply(404, '{"message":"Not Found"}');
    return new Error('offline');
  });
  const fetcher = C.refFetcher(TOKEN, SHA, gh.fetch);
  assert.deepEqual(await fetcher('content/about.md'), { ok: true, status: 200, text: '# About' });
  assert.equal(gh.calls[0].url, `${REPO_API}/contents/content/about.md?ref=${SHA}`);
  assert.equal(gh.calls[0].init.method, 'GET');
  assert.equal(gh.calls[0].init.headers.Accept, 'application/vnd.github.raw+json');
  assert.equal(gh.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(await fetcher('content/nope.md'), { ok: false, status: 404, text: '' });
  assert.deepEqual(await fetcher('data/setup.json'), { ok: false, status: 502, text: '' });
  assert.deepEqual(await fetcher('js/app.js'), { ok: false, status: 403, text: '' });
  assert.equal(gh.calls.length, 3, 'a refused path never reaches GitHub');
  for (const bad of ['', 'main..x', 'a b', '../main', null, 'x'.repeat(300)]) {
    assert.throws(() => C.refFetcher(TOKEN, bad, gh.fetch), /ref/, String(bad));
  }
  // a branch name rides URI-encoded in the query; its encoded slashes are fine there
  const branch = C.refFetcher(TOKEN, 'cms/kyle/fix-typo', gh.fetch);
  assert.deepEqual(await branch('content/about.md'), { ok: true, status: 200, text: '# About' });
  assert.equal(gh.calls[3].url, `${REPO_API}/contents/content/about.md?ref=cms%2Fkyle%2Ffix-typo`);
});

test('the token never reaches the frame: answers carry only the file text', async () => {
  const gh = fakeFetch(() => reply(200, '# About'));
  const rig = previewRig();
  const nonce = rig.host.load('/about', C.refFetcher(TOKEN, SHA, gh.fetch));
  await rig.ask({ nonce, id: 1, path: 'content/about.md' });
  await rig.ask({ nonce, id: 2, path: 'js/app.js' });
  assert.equal(rig.posts.length, 2);
  for (const p of rig.posts) {
    const s = JSON.stringify(p.msg);
    assert.ok(!s.includes(TOKEN), s);
    assert.ok(!/authorization|bearer/i.test(s), s);
    assert.deepEqual(Object.keys(p.msg).sort(), ['id', 'nonce', 'ok', 'status', 'text', 'type']);
  }
  assert.ok(!rig.src().includes(TOKEN), 'nor its URL');
});

test('draftFetcher: draft files first, a null draft entry is deleted, the rest falls back', async () => {
  const fallback = (p) => ({ ok: true, status: 200, text: `main:${p}` });
  const draft = C.draftFetcher({ 'content/about.md': '# New', 'content/old.md': null }, fallback);
  assert.deepEqual(await draft('content/about.md'), { ok: true, status: 200, text: '# New' });
  assert.deepEqual(await draft('content/old.md'), { ok: false, status: 404, text: '' });
  assert.deepEqual(await draft('data/setup.json'), { ok: true, status: 200, text: 'main:data/setup.json' });
  const alone = C.draftFetcher(new Map([['content/a.md', 'A']]));
  assert.deepEqual(await alone('content/a.md'), { ok: true, status: 200, text: 'A' });
  assert.deepEqual(await alone('content/b.md'), { ok: false, status: 404, text: '' });
});

// ---------------------------------------------------- the Review tab (U8) --

/* Shapes cut down from the real API, read-only, 2026-09-21: PR #1's head
   825bab4 (its `check` run is green) and GET /pulls/1/files. */
const HEAD_1 = '825bab4fa43bfb10964621d1e4d8476b5971dc78';
const RUN_URL = 'https://github.com/desert-mango/hippocampus-docs/actions/runs/35633224472/job/106444242358';
const ACTIONS_APP = { id: 15368, slug: 'github-actions', name: 'GitHub Actions' };
function gateRun(extra) {
  return Object.assign({
    id: 106444242358, name: 'check', head_sha: HEAD_1, status: 'completed', conclusion: 'success',
    html_url: RUN_URL, details_url: RUN_URL,
    started_at: '2026-09-21T17:37:49Z', completed_at: '2026-09-21T17:37:56Z',
    output: { title: null, summary: null, text: null, annotations_count: 0,
      annotations_url: `${REPO_API}/check-runs/106444242358/annotations` },
    app: ACTIONS_APP,
  }, extra || {});
}
const runs = (...rs) => ({ total_count: rs.length, check_runs: rs });
const fileRow = (filename, extra) => Object.assign({ sha: 'b'.repeat(40), filename, status: 'modified',
  additions: 1, deletions: 1, changes: 2, patch: '@@ -1 +1 @@\n-old\n+new' }, extra || {});
const PR1_FILES = ['concepts/colcon', 'concepts/pre-built-packages', 'getting-started/px4-setup',
  'getting-started/ros-installation', 'lab-cameras/event-cameras', 'raspberry-pi/ethernet',
  'raspberry-pi/uart-configuration', 'raspberry-pi/ubuntu-24-04-server', 'raspberry-pi/usb-configuration']
  .map((id) => fileRow(`content/setup/${id}.md`))
  .concat([fileRow('search/manifest.json'), fileRow('search/site.json')]);
const REAL_SETUP = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'setup.json'), 'utf8'));

test('badges: "machinery" for the site\'s code and gate, "derived files" for search/ and data/graph/', () => {
  const b = (...names) => C.pullBadges(names.map((n) => fileRow(n))).map((x) => x.key);
  for (const p of ['js/app.js', 'css/site.css', 'tools/check.py', 'api/auth.js', 'cms/index.html',
    '.github/workflows/check.yml', 'index.html', 'vercel.json']) {
    assert.deepEqual(b('content/about.md', p), ['machinery'], p);
  }
  assert.deepEqual(b('search/site.json'), ['derived']);
  assert.deepEqual(b('data/graph/wiki.json'), ['derived']);
  assert.deepEqual(b('js/app.js', 'search/site.json'), ['machinery', 'derived']);
  for (const p of ['content/about.md', 'data/tools.json', 'data/people.json', 'content/index.html',
    'jsx/app.js', 'tools.md', 'data/graphs.json', 'searches/x.json', 'docs/index.html', 'assets/vercel.json']) {
    assert.deepEqual(b(p), [], p);
  }
  // a rename counts on its old name too: moving the gate out of tools/ is machinery
  assert.deepEqual(C.pullBadges([fileRow('content/x.md', { status: 'renamed', previous_filename: 'tools/check.py' })])
    .map((x) => x.key), ['machinery']);
  assert.deepEqual(C.pullBadges(PR1_FILES).map((x) => x.key), ['derived']);
  const [m] = C.pullBadges([fileRow('js/cms.js')]);
  assert.deepEqual(m, { key: 'machinery', label: 'machinery', text: 'needs a code review by Desert Mango' });
  for (const junk of [null, 'js/app.js', [null, 42, { filename: 7 }], {}]) assert.deepEqual(C.pullBadges(junk), []);
});

test('preview scope: "content only" when a change is outside what the frame reads from the PR head', () => {
  // the frame runs the site's CURRENT code; only content/, data/ and search/ come from the head (D3)
  const s = (...names) => C.previewScope(names.map((n) => fileRow(n)));
  const full = { contentOnly: false, heading: 'Preview', text: null };
  assert.deepEqual(s('content/about.md', 'data/tools.json', 'search/site.json', 'data/graph/wiki.json'), full);
  assert.deepEqual(C.previewScope(PR1_FILES), full);
  assert.deepEqual(C.previewScope([]), full);
  for (const p of ['js/app.js', 'css/site.css', 'index.html', 'cms/index.html', 'vercel.json', 'api/auth.js',
    'tools/check.py', '.github/workflows/check.yml', 'assets/hippo.svg']) {
    assert.deepEqual(s('content/about.md', p),
      { contentOnly: true, heading: 'Preview (content only)', text: C.PREVIEW_CONTENT_ONLY_TEXT }, p);
  }
  // a removed or renamed-away code file changes the site too
  assert.equal(C.previewScope([fileRow('js/old.js', { status: 'removed' })]).contentOnly, true);
  assert.equal(C.previewScope([fileRow('content/x.md', { status: 'renamed', previous_filename: 'css/x.css' })])
    .contentOnly, true);
  // GitHub would not list the files: nobody knows what the frame misses, so say so
  for (const unknown of [null, undefined, 'js/app.js', {}]) {
    assert.deepEqual(C.previewScope(unknown),
      { contentOnly: true, heading: 'Preview (content only)', text: C.PREVIEW_UNLISTED_TEXT }, String(unknown));
  }
  assert.equal(C.PREVIEW_CONTENT_ONLY_TEXT, 'Content only: this preview shows the proposal\'s pages and data '
    + 'on the site\'s current code. Its changes to code, styles or files are not shown here; read them under '
    + '"Files changed".');
  assert.equal(C.PREVIEW_UNLISTED_TEXT, 'Content only: this preview shows the proposal\'s pages and data '
    + 'on the site\'s current code. GitHub did not list the changed files, so a change to code, styles or files '
    + 'would not show here.');
});

test('changed files: paged 100 at a time until a short page, GET only, this repository only', async () => {
  const page1 = Array.from({ length: 100 }, (_, i) => fileRow(`content/setup/p${i}.md`));
  const gh = fakeFetch((url) => (/&page=1$/.test(url) ? reply(200, page1)
    : reply(200, [fileRow('js/app.js'), 'junk'])));
  const client = C.createGitHubClient({ fetch: gh.fetch, token: TOKEN });
  const get = async (p) => (await client.get(p)).data;
  const files = await C.loadPullFiles(get, 7);
  assert.equal(files.length, 101, 'the junk row is dropped');
  assert.deepEqual(gh.calls.map((c) => [c.init.method, c.url]), [1, 2].map((k) =>
    ['GET', `${REPO_API}/pulls/7/files?per_page=100&page=${k}`]));
  await assert.rejects(C.loadPullFiles(get, 0), /PR number/);
  await assert.rejects(C.loadPullFiles(async () => { throw new Error('HTTP 502'); }, 7), /HTTP 502/);
});

test('age: minutes, hours, then days since the proposal was opened', () => {
  const now = Date.parse('2026-09-21T12:00:00Z');
  const ago = (ms) => C.ageText(new Date(now - ms).toISOString(), now);
  assert.equal(ago(20e3), 'just now');
  assert.equal(ago(60e3), '1 minute ago');
  assert.equal(ago(59 * 60e3), '59 minutes ago');
  assert.equal(ago(3600e3), '1 hour ago');
  assert.equal(ago(47 * 3600e3), '47 hours ago');
  assert.equal(ago(5 * 86400e3), '5 days ago');
  assert.equal(C.ageText('2026-09-16T10:44:36Z', now), '5 days ago');
  assert.equal(C.ageText('not a date', now), '');
  assert.equal(C.ageText(null, now), '');
});

test('check status: the gate\'s run (named "check", by GitHub Actions) -> pass / fail / still checking', () => {
  const pass = C.checkStatus(runs(gateRun()));
  assert.deepEqual(pass, { state: 'pass', text: 'site rules pass', conclusion: 'success',
    runId: 106444242358, runUrl: RUN_URL });
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const s = C.checkStatus(runs(gateRun({ conclusion })));
    assert.equal(s.state, 'fail', conclusion);
    assert.equal(s.text, 'site rules fail', conclusion);
  }
  // only success is green: a completed run that ended any other way is red, and says how
  const odd = C.checkStatus(runs(gateRun({ conclusion: 'action_required' })));
  assert.equal(odd.state, 'fail');
  assert.match(odd.text, /^site rules fail \(the check ended "action_required"\)$/);
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
    const s = C.checkStatus(runs(gateRun({ status, conclusion: null })));
    assert.deepEqual([s.state, s.text], ['checking', 'still checking'], status);
  }
  for (const none of [runs(), {}, null, 'x', { check_runs: 'x' }]) {
    assert.equal(C.checkStatus(none).state, 'checking', JSON.stringify(none));
  }
});

test('check status: other runs never stand in for the gate; the newest gate run wins; URLs are guarded', () => {
  const vercel = gateRun({ id: 9e11, name: 'Vercel', app: { slug: 'vercel' } });
  const impostor = gateRun({ id: 9e11 + 1, conclusion: 'success', app: { slug: 'some-app' } });
  const advisory = gateRun({ id: 9e11 + 2, name: 'search-shard-advisory' });
  assert.equal(C.checkStatus(runs(vercel, impostor, advisory)).state, 'checking');
  assert.equal(C.checkStatus(runs(gateRun({ conclusion: 'failure' }), impostor)).state, 'fail');
  const older = gateRun({ id: 5, conclusion: 'failure' });
  const newer = gateRun({ id: 6, status: 'in_progress', conclusion: null });
  assert.equal(C.checkStatus(runs(newer, older)).state, 'checking');
  assert.equal(C.checkStatus(runs(older, newer)).runId, 6);
  const foreign = C.checkStatus(runs(gateRun({ html_url: 'javascript:alert(1)', details_url: 'https://evil.example/x' })));
  assert.equal(foreign.runUrl, null);
  const detailsOnly = C.checkStatus(runs(gateRun({ html_url: null })));
  assert.equal(detailsOnly.runUrl, RUN_URL);
});

test('annotations: "file, line, what to fix", and an annotation without a line still shows', () => {
  const rows = C.annotationRows([
    { path: 'data/tools.json', start_line: 12, end_line: 12, start_column: null, end_column: null,
      annotation_level: 'failure', title: null, message: 'Expecting property name enclosed in double quotes', raw_details: null },
    { path: 'content/setup/start/index.md', start_line: null, annotation_level: 'failure', message: 'no heading' },
    { path: '.github', start_line: 0, annotation_level: 'failure', message: '', title: 'Process completed with exit code 1.' },
    null, 'junk',
  ]);
  assert.deepEqual(rows, [
    { file: 'data/tools.json', line: 12, message: 'Expecting property name enclosed in double quotes' },
    { file: 'content/setup/start/index.md', line: null, message: 'no heading' },
    { file: '.github', line: null, message: 'Process completed with exit code 1.' },
  ]);
  assert.deepEqual(rows.map(C.annotationText), [
    'data/tools.json, line 12: Expecting property name enclosed in double quotes',
    'content/setup/start/index.md: no heading',
    '.github: Process completed with exit code 1.',
  ]);
  assert.deepEqual(C.annotationRows({ message: 'not a list' }), []);
});

test('annotations: every page is read (100 to a page) until a short one, GET only', async () => {
  const note = (i) => ({ path: `content/p${i}.md`, start_line: i + 1, annotation_level: 'failure', message: `m${i}` });
  const pages = [Array.from({ length: 100 }, (_, i) => note(i)), Array.from({ length: 100 }, (_, i) => note(100 + i)),
    [note(200), 'junk']];
  const gh = fakeFetch((url) => reply(200, pages[Number(/&page=(\d+)$/.exec(url)[1]) - 1] || []));
  const client = C.createGitHubClient({ fetch: gh.fetch, token: TOKEN });
  const get = async (p) => (await client.get(p)).data;
  const rows = await C.loadAnnotations(get, 222);
  assert.equal(rows.length, 201);
  assert.deepEqual(rows[200], { file: 'content/p200.md', line: 201, message: 'm200' });
  assert.deepEqual(gh.calls.map((c) => [c.init.method, c.url]), [1, 2, 3].map((k) =>
    ['GET', `${REPO_API}/check-runs/222/annotations?per_page=100&page=${k}`]));
  await assert.rejects(C.loadAnnotations(get, 'x'), /check run id/);
  await assert.rejects(C.loadAnnotations(async () => { throw new Error('HTTP 403'); }, 222), /HTTP 403/);
});

test('Undo on GitHub: the merged PR\'s own page, where GitHub\'s Revert button is', () => {
  assert.equal(C.undoOnGitHubUrl(1), 'https://github.com/desert-mango/hippocampus-docs/pull/1');
  assert.equal(C.undoOnGitHubUrl(4321), 'https://github.com/desert-mango/hippocampus-docs/pull/4321');
  assert.equal(C.UNDO_TEXT, 'Undo on GitHub');
  for (const bad of [0, -1, 1.5, '1', NaN, null, 1e10]) {
    assert.throws(() => C.undoOnGitHubUrl(bad), /PR number/, String(bad));
  }
});

test('Vercel\'s preview comment: a link to the bot\'s comment on this repository, or none', () => {
  const bot = { user: { login: 'vercel[bot]' },
    html_url: 'https://github.com/desert-mango/hippocampus-docs/pull/1#issuecomment-5696197254' };
  assert.equal(C.vercelCommentUrl([{ user: { login: 'kyle' }, html_url: bot.html_url.replace('5696', '1111') }, bot]),
    bot.html_url);
  assert.equal(C.vercelCommentUrl([{ user: { login: 'vercel' }, html_url: bot.html_url }]), null, 'a person named vercel');
  assert.equal(C.vercelCommentUrl([{ user: { login: 'vercel[bot]' }, html_url: 'https://evil.example/x' }]), null);
  assert.equal(C.vercelCommentUrl([]), null);
  assert.equal(C.vercelCommentUrl(null), null);
});

test('actions by role: Read-only none, Editor no Merge, Maintainer and Admin all; merged -> Undo only', () => {
  const open = { state: 'open', merged: false, merged_at: null };
  const role = (perms) => C.roleFromPermissions(perms);
  assert.deepEqual(C.reviewActionsFor(role({ pull: true }), open), []);
  assert.deepEqual(C.reviewActionsFor(null, open), []);
  assert.deepEqual(C.reviewActionsFor(role({ push: true }), open), ['approve', 'request-changes', 'update', 'close']);
  const all = ['approve', 'request-changes', 'merge', 'update', 'close'];
  assert.deepEqual(C.reviewActionsFor(role({ maintain: true, push: true }), open), all);
  assert.deepEqual(C.reviewActionsFor(role({ admin: true }), open), all);
  const merged = { state: 'closed', merged: true, merged_at: '2026-09-20T10:00:00Z' };
  assert.deepEqual(C.reviewActionsFor(role({ admin: true }), merged), ['undo']);
  assert.deepEqual(C.reviewActionsFor(role({ pull: true }), merged), []);
  assert.deepEqual(C.reviewActionsFor(role({ admin: true }), { state: 'closed', merged: false, merged_at: null }), []);
});

test('action requests: one exact write each, pinned to the head sha that was shown', () => {
  const ctx = { number: 7, sha: HEAD_1, comment: '  Please fix the heading.  ', checkState: 'pass' };
  const P = '/repos/desert-mango/hippocampus-docs/pulls/7';
  assert.deepEqual(C.reviewRequest('approve', ctx),
    { method: 'POST', path: `${P}/reviews`, body: { event: 'APPROVE', commit_id: HEAD_1 } });
  assert.deepEqual(C.reviewRequest('request-changes', ctx), { method: 'POST', path: `${P}/reviews`,
    body: { event: 'REQUEST_CHANGES', body: 'Please fix the heading.', commit_id: HEAD_1 } });
  assert.deepEqual(C.reviewRequest('merge', ctx),
    { method: 'PUT', path: `${P}/merge`, body: { merge_method: 'squash', sha: HEAD_1 } });
  assert.deepEqual(C.reviewRequest('update', ctx),
    { method: 'PUT', path: `${P}/update-branch`, body: { expected_head_sha: HEAD_1 } });
  assert.deepEqual(C.reviewRequest('close', ctx), { method: 'PATCH', path: P, body: { state: 'closed' } });
  assert.throws(() => C.reviewRequest('request-changes', Object.assign({}, ctx, { comment: '   ' })), /what should change/);
  for (const a of ['approve', 'merge', 'update']) {
    assert.throws(() => C.reviewRequest(a, { number: 7, sha: 'main', checkState: 'pass' }), /head commit/, a);
  }
  assert.throws(() => C.reviewRequest('merge', { number: 0, sha: HEAD_1, checkState: 'pass' }), /number/);
  // not green: a merge needs one explicit confirmation (never a lock: confirmed, it goes)
  for (const checkState of ['fail', 'checking', 'unknown', undefined]) {
    assert.equal(C.mergeNeedsConfirm(checkState), true, String(checkState));
    assert.throws(() => C.reviewRequest('merge', { number: 7, sha: HEAD_1, checkState }), /needs your confirmation/,
      String(checkState));
    assert.deepEqual(C.reviewRequest('merge', { number: 7, sha: HEAD_1, checkState, confirmed: true }),
      { method: 'PUT', path: '/repos/desert-mango/hippocampus-docs/pulls/7/merge',
        body: { merge_method: 'squash', sha: HEAD_1 } }, String(checkState));
  }
  assert.equal(C.mergeNeedsConfirm('pass'), false);
  assert.equal(C.MERGE_CONFIRM_TEXT, 'Site rules do not pass on this commit (or are still checking). '
    + 'A merge deploys nothing until main is green. Merge anyway?');
  assert.equal(C.reviewRequest('approve', { number: 7, sha: HEAD_1, checkState: 'fail' }).method, 'POST',
    'reviewing a red proposal is fine; only merging waits');
  assert.throws(() => C.reviewRequest('delete', ctx), /no such action/);
});

test('write allowlist: the client sends a write verb only to the exact paths listed', async () => {
  const gh = fakeFetch(() => reply(200, {}));
  const client = C.createGitHubClient({ fetch: gh.fetch, token: TOKEN });
  assert.deepEqual([...client.methods], ['GET', 'POST', 'PUT', 'PATCH']);
  assert.ok(C.WRITE_METHODS.every((w) => w.unit && w.path instanceof RegExp));
  const R = C.REPO_API_PATH;
  const allowed = [['POST', `${R}/pulls/7/reviews`], ['PUT', `${R}/pulls/7/merge`],
    ['PUT', `${R}/pulls/123456789/update-branch`], ['PATCH', `${R}/pulls/7`],
    // U7b Propose: blobs, one tree, one commit, a new ref, a fast-forward of MY cms/ branch, the PR
    ['POST', `${R}/git/blobs`], ['POST', `${R}/git/trees`], ['POST', `${R}/git/commits`], ['POST', `${R}/git/refs`],
    ['PATCH', `${R}/git/refs/heads/cms/bob/fix-typo-260921`], ['PATCH', `${R}/git/refs/heads/cms/bob/a.b/c_d-2`],
    ['POST', `${R}/pulls`]];
  for (const [m, p] of allowed) {
    assert.equal(C.isAllowedWrite(m, p), true, `${m} ${p}`);
    await client.send(m, p, { body: { x: 1 } });
  }
  const refused = [
    ['POST', `${R}/pulls/7/merge`], ['PUT', `${R}/pulls/7/reviews`],
    ['PATCH', `${R}/pulls/7/merge`], ['PUT', `${R}/pulls/07/merge`], ['PUT', `${R}/pulls/7/merge/`],
    ['PUT', `${R}/pulls/7/merge?x=1`], ['PATCH', `${R}/pulls/0`], ['PATCH', `${R}`],
    ['PUT', `${R}/contents/content/about.md`], ['POST', `${R}/issues/7/comments`],
    // never main, never a ref outside refs/heads/cms/<login>/…, never a tag or an update of a blob
    ['PATCH', `${R}/git/refs/heads/main`], ['PATCH', `${R}/git/refs/heads/cms`], ['PATCH', `${R}/git/refs/heads/cms/bob`],
    ['PATCH', `${R}/git/refs/heads/feature/x`], ['PATCH', `${R}/git/refs/tags/cms/bob/x`], ['POST', `${R}/git/refs/heads/cms/bob/x`],
    ['PUT', `${R}/git/refs/heads/cms/bob/x`], ['PATCH', `${R}/git/refs/heads/cms/bob/x?force=true`],
    ['PATCH', `${R}/git/refs/heads/cms/bob/%2e%2e/main`], ['POST', `${R}/git/tags`], ['POST', `${R}/git/blobs/abc`],
    ['PATCH', `${R}/git/blobs`], ['POST', `${R}/pulls/`], ['POST', `${R}/forks`],
    ['PATCH', `${R}/issues/7`], ['POST', `${R}/merges`], ['PUT', `${R}/pulls/1234567890/merge`],
    ['POST', '/user'], ['PUT', '/repos/desert-mango/other/pulls/7/merge'],
    ['PUT', `${R}/pulls/7/../../other/pulls/7/merge`], ['POST', `${R}/pulls/7/reviews#x`],
  ];
  for (const [m, p] of refused) {
    assert.equal(C.isAllowedWrite(m, p), false, `${m} ${p}`);
    await assert.rejects(client.send(m, p, { body: {} }), /does not send|this site's repository/, `${m} ${p}`);
  }
  for (const m of ['DELETE', 'get', 'OPTIONS']) {
    await assert.rejects(client.send(m, `${R}/pulls/7`), /does not send/, m);
  }
  await assert.rejects(client.get(`${R}/pulls/7`, { body: {} }), /no body/);
  assert.equal(gh.calls.length, allowed.length, 'only the allowed writes reached fetch');
  const merge = gh.calls[1];
  assert.equal(merge.init.method, 'PUT');
  assert.equal(merge.init.headers['Content-Type'], 'application/json');
  assert.equal(merge.init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(merge.init.body, '{"x":1}');
});

test('action outcomes: self-approval 422, merge 409, update conflict 422 in the tab\'s words', () => {
  const res = (status, data) => ({ ok: status >= 200 && status < 300, status, data });
  const self = res(422, { message: 'Unprocessable Entity',
    errors: ['Review Can not approve your own pull request'], status: '422' });
  assert.equal(C.actionOutcome('approve', self, {}).message, 'GitHub does not let you approve your own proposal.');
  assert.equal(C.actionOutcome('approve', res(422, { message: 'Unprocessable Entity' }), { isAuthor: true }).message,
    'GitHub does not let you approve your own proposal.');
  assert.equal(C.actionOutcome('request-changes', res(422, { message: 'Unprocessable Entity',
    errors: ['Review Can not request changes on your own pull request'] }), {}).message,
  'GitHub does not let you request changes on your own proposal.');
  assert.equal(C.actionOutcome('merge', res(409, { message: 'Head branch was modified. Review and try the merge again.' }))
    .message, 'Not merged: it changed since you looked, reload.');
  assert.equal(C.actionOutcome('update', res(422, { message: 'merge conflict between base and head' })).message,
    'This branch needs a human — ask Desert Mango.');
  assert.equal(C.actionOutcome('update', res(422, { message: 'expected head sha didn’t match current head ref.' }))
    .message, 'Not updated: it changed since you looked, reload.');
  assert.match(C.actionOutcome('merge', res(405, { message: 'Pull Request is not mergeable' })).message,
    /^GitHub cannot merge this proposal: Pull Request is not mergeable$/);
  assert.match(C.actionOutcome('close', res(403, { message: 'Resource not accessible by integration' })).message,
    /^GitHub says you may not do this: Resource not accessible by integration$/);
  assert.match(C.actionOutcome('approve', res(422, { message: 'Pull request is closed' }), {}).message,
    /^GitHub refused \(HTTP 422\): Pull request is closed$/);
  assert.equal(C.actionOutcome('merge', res(200, { merged: true })).ok, true);
  assert.equal(C.actionOutcome('merge', res(200, { merged: true })).message, 'Merged.');
  assert.equal(C.actionOutcome('update', res(202, { message: 'Updating pull request branch.' })).ok, true);
  assert.match(C.actionOutcome('merge', { ok: false, status: 0, data: null }).message, /could not be reached/);
  // GitHub's words arrive as text, one line, bounded
  const long = C.actionOutcome('close', res(500, { message: `a\nb${'x'.repeat(900)}` })).message;
  assert.ok(!long.includes('\n') && long.length < 340);
});

test('runReviewAction: an unbuildable request sends nothing; a sent one reports GitHub\'s answer', async () => {
  const gh = fakeFetch((url, init) => (init.method === 'PUT' ? reply(409, { message: 'Head branch was modified.' })
    : reply(200, { id: 1 })));
  const client = C.createGitHubClient({ fetch: gh.fetch, token: TOKEN });
  const empty = await C.runReviewAction(client, 'request-changes', { number: 7, sha: HEAD_1, comment: '' });
  assert.deepEqual([empty.ok, empty.sent], [false, false]);
  assert.match(empty.message, /^Nothing was sent: write what should change/);
  assert.equal(gh.calls.length, 0);
  const red = await C.runReviewAction(client, 'merge', { number: 7, sha: HEAD_1, checkState: 'fail' });
  assert.deepEqual([red.ok, red.sent], [false, false]);
  assert.match(red.message, /^Nothing was sent: a merge while site rules do not pass needs your confirmation/);
  assert.equal(gh.calls.length, 0);
  const merged = await C.runReviewAction(client, 'merge', { number: 7, sha: HEAD_1, checkState: 'fail', confirmed: true });
  assert.deepEqual([merged.ok, merged.status, merged.sent], [false, 409, true]);
  assert.equal(merged.message, 'Not merged: it changed since you looked, reload.');
  const approved = await C.runReviewAction(client, 'approve', { number: 7, sha: HEAD_1 });
  assert.deepEqual([approved.ok, approved.message], [true, 'Approved.']);
  assert.deepEqual(gh.calls.map((c) => [c.init.method, c.url, JSON.parse(c.init.body)]), [
    ['PUT', `${REPO_API}/pulls/7/merge`, { merge_method: 'squash', sha: HEAD_1 }],
    ['POST', `${REPO_API}/pulls/7/reviews`, { event: 'APPROVE', commit_id: HEAD_1 }],
  ]);
});

test('preview pages: changed files -> the site routes that show them, via the PR head\'s registries', () => {
  const regs = { setup: REAL_SETUP,
    projects: { projects: [{ id: 'uvms', name: 'UVMS', file: 'content/projects/uvms.md' }] },
    tools: { tools: [{ id: 'runpod-mcp', name: 'runpod-mcp', file: 'content/tools/runpod-mcp.md' }] } };
  const pr1 = C.previewPages(PR1_FILES, regs);
  assert.equal(pr1.length, 9, 'nine changed setup pages; search/ shows no page');
  assert.deepEqual(pr1[0], { route: '/setup/concepts/colcon', label: 'Colcon', file: 'content/setup/concepts/colcon.md' });
  const mixed = C.previewPages([fileRow('js/app.js'), fileRow('content/projects/uvms.md'),
    fileRow('content/tools/gone.md', { status: 'removed' }), fileRow('content/tools/runpod-mcp.md'),
    fileRow('data/people.json'), fileRow('content/about.md'), fileRow('data/site.json'),
    fileRow('content/setup/not-in-registry.md')], regs);
  assert.deepEqual(mixed.map((x) => x.route), ['/projects/uvms', '/tools/runpod-mcp', '/about', '/']);
  // a PR's registries are not checked yet: every shape is guarded
  for (const bad of [null, {}, { setup: 'x', projects: { projects: 'abc' }, tools: { tools: [null, 7] } },
    { setup: { sections: [{ pages: [{ id: '../x', file: 'content/setup/concepts/colcon.md' }] }] } },
    { projects: { projects: [{ id: 'a/b', file: 'content/projects/uvms.md' }] } }]) {
    assert.deepEqual(C.previewPages([fileRow('content/setup/concepts/colcon.md'),
      fileRow('content/projects/uvms.md')], bad), [], JSON.stringify(bad));
  }
  assert.deepEqual(C.previewPages('junk', regs), []);
});

test('head registries: only those a changed content file needs, read through the fetcher; broken is null', async () => {
  const asked = [];
  const fetcher = async (p) => {
    asked.push(p);
    if (p === 'data/setup.json') return { ok: true, status: 200, text: JSON.stringify(REAL_SETUP) };
    if (p === 'data/projects.json') return { ok: true, status: 200, text: '{"projects": [,]}' };
    return { ok: false, status: 404, text: '' };
  };
  const regs = await C.loadHeadRegistries(fetcher, PR1_FILES);
  assert.deepEqual(asked, ['data/setup.json']);
  assert.equal(regs.setup.sections.length, REAL_SETUP.sections.length);
  const more = await C.loadHeadRegistries(fetcher, [fileRow('content/projects/x.md'), fileRow('content/tools/y.md')]);
  assert.deepEqual(more, { setup: null, projects: null, tools: null });
  assert.deepEqual(await C.loadHeadRegistries(async () => { throw new Error('x'); }, PR1_FILES),
    { setup: null, projects: null, tools: null });
});

// ------------------------------------------- the org reader (U5, D-A) --
/* The ONE stated exception to the ONE-REPOSITORY rule: createOrgReader, a
   GET-only reader with an exact allowlist. The existing client stays
   one-repository: assertRepoPath still refuses every HippoCampusRobotics
   path, including every path the reader itself accepts. */

const ORG_REPOS = ['docs', 'hippocampus_common', 'mavros'];
const ORG_FIX = path.join(ROOT, 'tools', 'tests', 'fixtures', 'github-data');
const orgIndex = JSON.parse(fs.readFileSync(path.join(ORG_FIX, 'index.json'), 'utf8'));
const qs = (q) => (q && Object.keys(q).length
  ? `?${Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}` : '');
const fixturePaths = orgIndex.requests.map((r) => r.path + qs(r.query));

function orgStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    keys: () => [...m.keys()],
  };
}

test('org reader: assertRepoPath (the one-repository client) still refuses EVERY HippoCampusRobotics path', () => {
  const org = fixturePaths.filter((p) => /HippoCampusRobotics/.test(p));
  assert.ok(org.length >= 10);
  const built = [C.orgCommitsPath('docs', { since: '2025-09-29T00:00:00Z', per_page: 100 }),
    C.orgCommitsPath('mavros'), '/repos/HippoCampusRobotics/docs', '/orgs/HippoCampusRobotics/repos'];
  for (const p of org.concat(built)) {
    assert.throws(() => C.assertRepoPath(p), /this site's repository/, p);
  }
  const client = C.createGitHubClient({ token: TOKEN, fetch: async () => { throw new Error('never called'); } });
  return Promise.all(built.map((p) => assert.rejects(client.get(p), /this site's repository/)));
});

test('org reader: the allowlist accepts exactly the commits reads (fixture paths) and this repo\'s commits?path= and compare', () => {
  const names = new Set(ORG_REPOS);
  const allowed = fixturePaths.filter((p) => C.orgReadAllowed(p, names));
  assert.deepEqual(allowed.sort(), fixturePaths.filter((p) => /\/commits\?|\/compare\//.test(p)
    && !/check-runs/.test(p)).sort());
  for (const p of fixturePaths.filter((x) => !allowed.includes(x))) {
    assert.equal(C.orgReadAllowed(p, names), false, p);
  }
  assert.equal(C.orgReadAllowed(C.pageCommitsPath('content/setup/raspberry-pi/ubuntu-24-04-server.md', { per_page: 100 }), names), true);
  assert.equal(C.orgReadAllowed(C.comparePath('main', 'd'.repeat(40)), names), true);
  assert.equal(C.orgReadAllowed('/repos/HippoCampusRobotics/docs/commits', names), true);
});

test('org reader: prefix tricks, dot segments, encodings, other owners, list calls and other endpoints are refused', () => {
  const names = ['docs', 'mavros'];
  const bad = [
    '/repos/HippoCampusRobotics/docs-evil/commits', '/repos/HippoCampusRobotics/doc/commits',
    '/repos/HippoCampusRobotics/docs/commits/', '/repos/HippoCampusRobotics/docs/commits/abc1234',
    '/repos/HippoCampusRobotics/docs/../mavros/commits', '/repos/HippoCampusRobotics/docs/%2e%2e/x/commits',
    '/repos/HippoCampusRobotics%2Fdocs/commits', '/repos/HippoCampusRobotics//docs/commits',
    '/repos/hippocampusrobotics/docs/commits', '/repos/HippoCampusRobotics/Docs/commits',
    '/repos/HippoCampusRobotics/private-thing/commits', '/repos/someone-else/docs/commits',
    '/repos/HippoCampusRobotics/docs/releases', '/repos/HippoCampusRobotics/docs/pulls',
    '/repos/HippoCampusRobotics/docs', '/orgs/HippoCampusRobotics/repos?type=public', '/user',
    '/users/somebody', '/repos/desert-mango/hippocampus-docs/pulls', '/repos/desert-mango/hippocampus-docs/commits',
    '/repos/desert-mango/hippocampus-docs/commits?per_page=100', '/repos/desert-mango/other/commits?path=a.md',
    '/repos/desert-mango/hippocampus-docs/compare/main...x?per_page=1', '/repos/desert-mango/hippocampus-docs/compare/a..b',
    '/repos/desert-mango/hippocampus-docs/compare/a...b...c', '/repos/desert-mango/hippocampus-docs/compare/../x...y',
    'https://api.github.com/repos/HippoCampusRobotics/docs/commits', '//api.github.com/repos/HippoCampusRobotics/docs/commits',
    'repos/HippoCampusRobotics/docs/commits', '/repos/HippoCampusRobotics/docs/commits#x',
    '/repos/HippoCampusRobotics/docs/commits?since=2025-09-29T00:00:00Z',               // not the canonical spelling
    '/repos/HippoCampusRobotics/docs/commits?per_page=100&per_page=1',                   // twice
    '/repos/HippoCampusRobotics/docs/commits?author=x', '/repos/HippoCampusRobotics/docs/commits?',
    '/repos/HippoCampusRobotics/docs/commits?path=a%26per_page%3D1', '/repos/HippoCampusRobotics/docs/commits?path=..%2Fx',
    '/repos/HippoCampusRobotics/docs/commits?path=%2Fetc', '/repos/HippoCampusRobotics/docs/commits?per_page=101',
    '/repos/HippoCampusRobotics/docs/commits?per_page=0', '/repos/HippoCampusRobotics/docs/commits?since=yesterday',
    '/repos/HippoCampusRobotics/docs/commits?path', '/repos/HippoCampusRobotics/docs/commits?path=a b',
    '/repos/HippoCampusRobotics/docs/commits\\', '/repos/HippoCampusRobotics/docs/commits?path=a%0Ab',
    `/repos/HippoCampusRobotics/docs/commits?path=${'a'.repeat(2100)}`, 42, null,
  ];
  for (const p of bad) assert.equal(C.orgReadAllowed(p, names), false, String(p).slice(0, 90));
  assert.equal(C.orgReadAllowed('/repos/HippoCampusRobotics/docs/commits', ['..', '.', 'docs/x', '']), false,
    'junk names never enter the allowlist');
});

test('org reader: the builders spell the one canonical form and refuse injection', () => {
  assert.equal(C.pageCommitsPath('content/setup/x.md', { per_page: 100 }),
    '/repos/desert-mango/hippocampus-docs/commits?path=content%2Fsetup%2Fx.md&per_page=100');
  assert.equal(C.orgCommitsPath('docs', { since: '2025-09-29T00:00:00Z', per_page: 100 }),
    '/repos/HippoCampusRobotics/docs/commits?since=2025-09-29T00%3A00%3A00Z&per_page=100');
  assert.equal(C.comparePath('75f09dd', 'd0bdc64'), '/repos/desert-mango/hippocampus-docs/compare/75f09dd...d0bdc64');
  assert.throws(() => C.pageCommitsPath('a.md&per_page=1'));
  assert.throws(() => C.pageCommitsPath('../secret.md'));
  assert.throws(() => C.orgCommitsPath('docs/../x'));
  assert.throws(() => C.orgCommitsPath('docs', { author: 'x' }));
  assert.throws(() => C.orgCommitsPath('docs', { since: '2025-09-29T00:00:00Z&x=1' }));
  assert.throws(() => C.comparePath('a..b', 'c'));
});

test('org reader: GET only, the token on allowed reads, and a refused path never reaches fetch (403-shaped)', async () => {
  const f = fakeFetch(() => reply(200, [{ sha: 'x' }]));
  const r = C.createOrgReader(TOKEN, f.fetch, orgStorage(), ORG_REPOS);
  assert.deepEqual(Object.keys(r).sort(), ['allowed', 'get', 'repoNames']);
  const out = await r.get(C.orgCommitsPath('docs', { per_page: 100 }));
  assert.equal(out.ok, true);
  assert.deepEqual(out.data, [{ sha: 'x' }]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://api.github.com/repos/HippoCampusRobotics/docs/commits?per_page=100');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(f.calls[0].init.body, undefined);
  for (const p of ['/orgs/HippoCampusRobotics/repos', '/repos/HippoCampusRobotics/secret/commits',
    '/repos/desert-mango/hippocampus-docs/git/refs', '/user']) {
    assert.deepEqual(await r.get(p), { ok: false, status: 403, data: null, refused: true });
  }
  assert.equal(f.calls.length, 1, 'nothing refused was fetched');
});

test('org reader: a 403 or 404 with the token is retried ONCE with no Authorization header', async () => {
  for (const first of [403, 404]) {
    let n = 0;
    const f = fakeFetch(() => { n += 1; return n === 1 ? reply(first, { message: 'no' }) : reply(200, []); });
    const r = C.createOrgReader(TOKEN, f.fetch, orgStorage(), ORG_REPOS);
    const out = await r.get(C.orgCommitsPath('mavros'));
    assert.equal(out.ok, true);
    assert.equal(out.anonymous, true);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(!('Authorization' in f.calls[1].init.headers), 'the retry carries no token');
    assert.equal(f.calls[1].init.method, 'GET');
    assert.equal(f.calls[1].url, f.calls[0].url);
  }
  const both = fakeFetch(() => reply(403, { message: 'rate limited' }));
  const r2 = C.createOrgReader(TOKEN, both.fetch, orgStorage(), ORG_REPOS);
  const out2 = await r2.get(C.orgCommitsPath('docs'));
  assert.deepEqual([out2.ok, out2.status, out2.data], [false, 403, null]);
  assert.equal(both.calls.length, 2, 'one retry, never more');
  const five = fakeFetch(() => reply(500, {}));
  await C.createOrgReader(TOKEN, five.fetch, orgStorage(), ORG_REPOS).get(C.orgCommitsPath('docs'));
  assert.equal(five.calls.length, 1, 'a 500 is not retried');
  const net = fakeFetch(() => new Error('offline'));
  const out3 = await C.createOrgReader(TOKEN, net.fetch, orgStorage(), ORG_REPOS).get(C.orgCommitsPath('docs'));
  assert.deepEqual([out3.ok, out3.status], [false, 0]);
  const anon = fakeFetch(() => reply(404, {}));
  await C.createOrgReader('', anon.fetch, orgStorage(), ORG_REPOS).get(C.orgCommitsPath('docs'));
  assert.equal(anon.calls.length, 1, 'no token: one anonymous read, nothing to retry');
  assert.ok(!('Authorization' in anon.calls[0].init.headers));
});

test('org reader: a good answer is kept 15 minutes in storage, keyed by URL; failures are not kept', async () => {
  let t = 1_000_000;
  const store = orgStorage();
  const f = fakeFetch((url) => (/mavros/.test(url) ? reply(502, {}) : reply(200, [{ sha: 'y' }])));
  const r = C.createOrgReader(TOKEN, f.fetch, store, ORG_REPOS, { now: () => t });
  const p = C.orgCommitsPath('docs', { per_page: 100 });
  await r.get(p);
  const again = await r.get(p);
  assert.equal(again.cached, true);
  assert.deepEqual(again.data, [{ sha: 'y' }]);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(store.keys(), [`hc-org-cache:https://api.github.com${p}`]);
  assert.ok(!store.keys().some((k) => /Bearer|planted/.test(store.getItem(k))), 'the token is never stored');
  await r.get(C.orgCommitsPath('docs', { per_page: 50 }));
  assert.equal(f.calls.length, 2, 'another URL is another read');
  t += 15 * 60 * 1000 - 1;
  await r.get(p);
  assert.equal(f.calls.length, 2, 'still fresh just before 15 minutes');
  t += 1;
  await r.get(p);
  assert.equal(f.calls.length, 3, 'stale at 15 minutes');
  await r.get(C.orgCommitsPath('mavros'));
  await r.get(C.orgCommitsPath('mavros'));
  assert.equal(f.calls.length, 5, 'a failure is read again');
  const boom = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() {} };
  const r2 = C.createOrgReader(TOKEN, fakeFetch(() => reply(200, [])).fetch, boom, ORG_REPOS);
  assert.equal((await r2.get(p)).ok, true, 'a throwing storage costs the cache, not the read');
});

test('org reader: the allowlist is fixed when the reader is made', async () => {
  const names = ['docs'];
  const f = fakeFetch(() => reply(200, []));
  const r = C.createOrgReader(TOKEN, f.fetch, orgStorage(), names);
  names.push('mavros');
  assert.equal((await r.get(C.orgCommitsPath('mavros'))).refused, true);
  assert.deepEqual(r.repoNames, ['docs']);
  assert.ok(Object.isFrozen(r.repoNames));
});

/* Security-pass hardenings (U5 fixup). */

test('org reader: every fetch refuses redirects (redirect: "error"), with the token and on the anonymous retry', async () => {
  let n = 0;
  const f = fakeFetch(() => { n += 1; return n === 1 ? reply(404, {}) : reply(200, []); });
  const out = await C.createOrgReader(TOKEN, f.fetch, orgStorage(), ORG_REPOS).get(C.orgCommitsPath('docs'));
  assert.equal(out.ok, true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(f.calls[0].init.redirect, 'error', 'a 301 can never carry the token to an unchecked URL');
  assert.equal(f.calls[1].init.redirect, 'error', 'the anonymous retry refuses redirects too');
});

test('org reader: a cached answer is ok only for a 2xx status, and keeps its real anonymous flag', async () => {
  const t = 5_000_000;
  const p = C.orgCommitsPath('docs');
  const url = `https://api.github.com${p}`;
  const store = orgStorage();
  store.setItem(`hc-org-cache:${url}`, JSON.stringify({ t, status: 500, data: [{ sha: 'planted' }] }));
  const f = fakeFetch(() => reply(200, []));
  const planted = await C.createOrgReader(TOKEN, f.fetch, store, ORG_REPOS, { now: () => t }).get(p);
  assert.equal(planted.ok, false, 'a stored 500 is never served as ok');
  assert.equal(planted.data, null);

  let n = 0;
  const anonStore = orgStorage();
  const g = fakeFetch(() => { n += 1; return n === 1 ? reply(403, {}) : reply(200, [{ sha: 'a' }]); });
  const r = C.createOrgReader(TOKEN, g.fetch, anonStore, ORG_REPOS, { now: () => t });
  assert.equal((await r.get(p)).anonymous, true);
  const hit = await r.get(p);
  assert.deepEqual([hit.cached, hit.ok, hit.anonymous], [true, true, true], 'an anonymous answer stays anonymous from the cache');
  const authStore = orgStorage();
  const h = C.createOrgReader(TOKEN, fakeFetch(() => reply(200, [])).fetch, authStore, ORG_REPOS, { now: () => t });
  await h.get(p);
  const hit2 = await h.get(p);
  assert.deepEqual([hit2.cached, hit2.anonymous], [true, false]);
});

test('sign-out: clearSession also removes every hc-org-cache:* key, and nothing else', () => {
  const m = new Map();
  const s = {
    get length() { return m.size; },
    key: (i) => ([...m.keys()][i] ?? null),
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
  };
  C.writeSession(s, C.makeSession(TOKEN, null, 'x', 1));
  s.setItem('hc-org-cache:https://api.github.com/repos/HippoCampusRobotics/docs/commits', '{}');
  s.setItem('hc-org-cache:https://api.github.com/repos/HippoCampusRobotics/mavros/commits', '{}');
  s.setItem('hc-draft:content/about.md', 'keep me');
  C.clearSession(s);
  assert.deepEqual([...m.keys()], ['hc-draft:content/about.md'], 'the session and every org-cache answer are gone');
  const hostile = { get length() { throw new Error('x'); }, key() { throw new Error('x'); }, removeItem() { throw new Error('x'); } };
  assert.doesNotThrow(() => C.clearSession(hostile));
});

// ------------------------------------------------- per-project rights ---
/* The rule (per-project edit rights, D1/A4/A5/A7/A8; orchestration contract
   "S1"): projectRight, proposalRight, rightsText, whoCanPublishText,
   reviewActionsFor's third argument, and auditLines over the Review tab's
   three fixed GETs. The audit (tools/rights_audit.mjs) and the Editor both
   call these, so the truth table lives here. */

const R_ROLE = {
  admin: C.roleFromPermissions({ admin: true }),
  maintain: C.roleFromPermissions({ maintain: true }),
  push: C.roleFromPermissions({ push: true }),
  read: C.roleFromPermissions({ pull: true }),
  out: null,
};
const RIGHTS = {
  generated: 'x', org: 'HippoCampusRobotics', note: 'n',
  projects: {
    vehicle: {
      contributors: [{ login: 'Ada', contributions: 7 }],
      repos: ['firmware', 'hardware', 'sim'],
      commits: { Ada: { hardware: 5, firmware: 2 }, bob: { sim: 1 } },
    },
    acoustics: { contributors: [], repos: ['acoustics'], commits: { bob: { acoustics: 3 } } },
    paper: { contributors: [], repos: [], commits: {} },
    solo: { contributors: [], repos: ['solo'], commits: { ada: { solo: 4 } } },
  },
};
const OLD_RIGHTS = { projects: { vehicle: { contributors: [{ login: 'Ada', contributions: 7 }] } } };
const PROJECTS = { projects: [
  { id: 'vehicle', name: 'HippoCampus vehicle', file: 'content/projects/vehicle.md' },
  { id: 'acoustics', name: 'Acoustics', file: 'content/projects/acoustics.md' },
  { id: 'paper', name: 'Paper', file: 'content/projects/paper.md' },
  { id: 'solo', file: 'content/projects/solo.md' },
] };

test('projectRight: admin and maintain can, whatever the data', () => {
  for (const key of ['admin', 'maintain']) {
    for (const rights of [RIGHTS, null, OLD_RIGHTS, 'junk']) {
      const r = C.projectRight(R_ROLE[key], 'nobody', 'vehicle', rights);
      assert.equal(r.can, true);
      assert.equal(r.why, key);
      assert.equal(r.projectId, 'vehicle');
    }
  }
});

test('projectRight: Editor with commits is a contributor; repos, commits, total over the bucket repos only', () => {
  const r = C.projectRight(R_ROLE.push, 'ada', 'vehicle', RIGHTS);
  assert.deepEqual(r, { can: true, why: 'contributor', projectId: 'vehicle',
    repos: ['firmware', 'hardware', 'sim'], commits: { firmware: 2, hardware: 5 }, total: 7 });
  assert.equal(C.projectRight(R_ROLE.push, '  ADA ', 'vehicle', RIGHTS).why, 'contributor', 'case-insensitive, trimmed');
  const stray = { projects: { v: { repos: ['a'], commits: { ada: { a: 1, b: 9 } } } } };
  const s = C.projectRight(R_ROLE.push, 'ada', 'v', stray);
  assert.deepEqual([s.commits, s.total], [{ a: 1 }, 1], 'a repo outside `repos` is not counted');
  const outside = { projects: { v: { repos: ['a'], commits: { ada: { b: 9 } } } } };
  assert.equal(C.projectRight(R_ROLE.push, 'ada', 'v', outside).why, 'no-commits');
});

test('projectRight: no commits -> no-commits (push) or read; commits without push -> contributor-read-only', () => {
  const nc = C.projectRight(R_ROLE.push, 'carol', 'vehicle', RIGHTS);
  assert.deepEqual([nc.can, nc.why, nc.total, nc.commits], [false, 'no-commits', 0, {}]);
  assert.deepEqual([C.projectRight(R_ROLE.read, 'carol', 'vehicle', RIGHTS).why], ['read']);
  const ro = C.projectRight(R_ROLE.read, 'Ada', 'vehicle', RIGHTS);
  assert.deepEqual([ro.can, ro.why, ro.total], [false, 'contributor-read-only', 7]);
  const out = C.projectRight(null, null, 'vehicle', RIGHTS);
  assert.deepEqual([out.can, out.why], [false, 'read'], 'signed out');
  assert.equal(C.projectRight(null, 'ada', 'vehicle', RIGHTS).why, 'contributor-read-only');
  assert.equal(C.projectRight(R_ROLE.push, '', 'vehicle', RIGHTS).why, 'no-commits');
});

test('projectRight: no-lab-repos, unknown-project, no-data (missing doc, old shape, junk)', () => {
  assert.deepEqual([C.projectRight(R_ROLE.push, 'ada', 'paper', RIGHTS).why,
    C.projectRight(R_ROLE.push, 'ada', 'paper', RIGHTS).can], ['no-lab-repos', false]);
  assert.equal(C.projectRight(R_ROLE.read, 'ada', 'paper', RIGHTS).why, 'no-lab-repos');
  assert.equal(C.projectRight(R_ROLE.push, 'ada', 'nope', RIGHTS).why, 'unknown-project');
  assert.equal(C.projectRight(R_ROLE.push, 'ada', 'v', { projects: { v: 'junk' } }).why, 'unknown-project',
    'a non-object bucket is missing');
  for (const doc of [null, undefined, 'x', 7, [], { projects: 'x' }]) {
    const r = C.projectRight(R_ROLE.push, 'ada', 'vehicle', doc);
    assert.deepEqual([r.can, r.why, r.repos, r.commits, r.total], [false, 'no-data', [], {}, 0]);
  }
  assert.equal(C.projectRight(R_ROLE.push, 'ada', 'vehicle', OLD_RIGHTS).why, 'no-data', 'old shape');
  assert.equal(C.projectRight(R_ROLE.push, 'ada', 'v', { projects: { v: { repos: ['a'], commits: [] } } }).why, 'no-data');
  assert.equal(C.projectRight(R_ROLE.push, 'ada', 'v', { projects: { v: { repos: 'a', commits: {} } } }).why, 'no-data');
  const odd = C.projectRight(R_ROLE.push, 'ada', 'v', { projects: { v: { repos: ['b', 3, 'a'], commits: { ada: { a: 'x', b: -1 } } } } });
  assert.deepEqual([odd.why, odd.repos, odd.total], ['no-commits', ['a', 'b'], 0], 'bad counts are not commits');
  assert.doesNotThrow(() => C.projectRight('junk', 42, {}, RIGHTS));
});

test('proposalRight: admin/maintain always publish, outside empty', () => {
  for (const key of ['admin', 'maintain']) {
    const r = C.proposalRight(R_ROLE[key], 'x', ['js/app.js', 'content/projects/vehicle.md'], null, PROJECTS);
    assert.deepEqual(r, { canPublish: true, why: key, projects: ['vehicle'], outside: [] });
  }
});

test('proposalRight: an Editor publishes only their own projects\' story pages (paths and file rows)', () => {
  const ok = C.proposalRight(R_ROLE.push, 'ada', ['content/projects/vehicle.md', 'content/projects/solo.md'], RIGHTS, PROJECTS);
  assert.deepEqual(ok, { canPublish: true, why: 'contributor', projects: ['vehicle', 'solo'], outside: [] });
  const rows = C.proposalRight(R_ROLE.push, 'ada', [{ filename: 'content/projects/vehicle.md' }], RIGHTS, PROJECTS);
  assert.deepEqual([rows.canPublish, rows.why], [true, 'contributor']);
  const mixed = C.proposalRight(R_ROLE.push, 'ada', ['content/projects/vehicle.md', 'content/projects/acoustics.md'], RIGHTS, PROJECTS);
  assert.deepEqual(mixed, { canPublish: false, why: 'outside', projects: ['vehicle', 'acoustics'],
    outside: [{ file: 'content/projects/acoustics.md', kind: 'other-project', projectId: 'acoustics', why: 'no-commits' }] });
});

test('proposalRight: each outside kind', () => {
  const kinds = (files) => C.proposalRight(R_ROLE.push, 'ada', files, RIGHTS, PROJECTS).outside.map((o) => o.kind);
  assert.deepEqual(kinds(['data/cloudinary-manifest.json']), ['picture-list']);
  assert.deepEqual(kinds(['data/projects.json']), ['project-facts']);
  assert.deepEqual(kinds(['js/cms-core.js', 'tools/rights_audit.mjs', '.github/workflows/rights.yml', 'index.html']),
    ['code', 'code', 'code', 'code']);
  assert.deepEqual(kinds(['data/graph/contributors.json', 'search/site.json']), ['derived', 'derived']);
  assert.deepEqual(kinds(['content/projects/unregistered.md', 'content/about.md', 'data/people.json']),
    ['other-page', 'other-page', 'other-page']);
  assert.deepEqual(kinds(['content/projects/paper.md']), ['other-project']);
  const r = C.proposalRight(R_ROLE.push, 'ada', [{ filename: 'content/projects/vehicle.md', previous_filename: 'content/projects/acoustics.md' }],
    RIGHTS, PROJECTS);
  assert.equal(r.canPublish, false, 'a rename counts on its old name too');
  assert.equal(r.outside[0].projectId, 'acoustics');
});

test('proposalRight: why order read -> no-files -> no-data -> outside -> contributor', () => {
  const files = ['content/projects/vehicle.md'];
  assert.deepEqual(C.proposalRight(R_ROLE.read, 'ada', files, RIGHTS, PROJECTS).why, 'read');
  assert.equal(C.proposalRight(R_ROLE.read, 'ada', files, RIGHTS, PROJECTS).canPublish, false);
  assert.equal(C.proposalRight(null, null, files, RIGHTS, PROJECTS).why, 'read', 'signed out');
  assert.equal(C.proposalRight(R_ROLE.read, 'ada', [], RIGHTS, PROJECTS).why, 'read');
  for (const empty of [[], null, 'x', [7, {}, { name: 'x' }]]) {
    const r = C.proposalRight(R_ROLE.push, 'ada', empty, RIGHTS, PROJECTS);
    assert.deepEqual([r.canPublish, r.why, r.outside], [false, 'no-files', []]);
  }
  assert.equal(C.proposalRight(R_ROLE.push, 'ada', files, null, PROJECTS).why, 'no-data');
  // ANY old-shape bucket makes the whole doc unusable, even for a story page whose own bucket is new.
  const halfOld = { projects: Object.assign({}, RIGHTS.projects, { legacy: { contributors: [] } }) };
  assert.equal(C.proposalRight(R_ROLE.push, 'ada', files, halfOld, PROJECTS).why, 'no-data');
  const row = C.proposalRight(R_ROLE.push, 'ada', ['data/projects.json', 'content/projects/learning-to-swim.md'], OLD_RIGHTS, PROJECTS);
  assert.deepEqual(row, { canPublish: false, why: 'no-data', projects: [],
    outside: [{ file: 'data/projects.json', kind: 'project-facts' },
      { file: 'content/projects/learning-to-swim.md', kind: 'other-page' }] },
  'old-shape doc + data/projects.json + an unregistered story page');
  const noData = C.proposalRight(R_ROLE.push, 'ada', files, OLD_RIGHTS, PROJECTS);
  assert.deepEqual(noData.outside, [{ file: 'content/projects/vehicle.md', kind: 'other-project', projectId: 'vehicle', why: 'no-data' }]);
  assert.equal(C.proposalRight(R_ROLE.push, 'ada', ['data/projects.json'], RIGHTS, PROJECTS).why, 'outside');
  assert.equal(C.proposalRight(R_ROLE.push, 'ada', files, RIGHTS, PROJECTS).why, 'contributor');
  assert.doesNotThrow(() => C.proposalRight('x', 5, files, 'x', 'x'));
  assert.equal(C.proposalRight(R_ROLE.push, 'ada', files, RIGHTS, null).why, 'outside', 'no projects list: no story page matches');
});

test('reviewActionsFor: two-arg unchanged; an Editor with canPublish gets Merge where Maintainers do', () => {
  const open = { state: 'open', merged: false, merged_at: null };
  const merged = { state: 'closed', merged: true, merged_at: '2026-09-20T10:00:00Z' };
  const closed = { state: 'closed', merged: false, merged_at: null };
  const all = ['approve', 'request-changes', 'merge', 'update', 'close'];
  const expect2 = {
    admin: [all, ['undo'], []], maintain: [all, ['undo'], []],
    push: [['approve', 'request-changes', 'update', 'close'], ['undo'], []], read: [[], [], []], out: [[], [], []],
  };
  for (const [key, want] of Object.entries(expect2)) {
    assert.deepEqual([open, merged, closed].map((p) => C.reviewActionsFor(R_ROLE[key], p)), want, key);
    assert.deepEqual([open, merged, closed].map((p) => C.reviewActionsFor(R_ROLE[key], p, undefined)), want, key);
  }
  const yes = { canPublish: true };
  assert.deepEqual(C.reviewActionsFor(R_ROLE.push, open, yes), all);
  assert.equal(C.reviewActionsFor(R_ROLE.push, open, yes).indexOf('merge'), C.reviewActionsFor(R_ROLE.maintain, open).indexOf('merge'));
  for (const no of [{ canPublish: false }, { canPublish: 'true' }, {}, null]) {
    assert.deepEqual(C.reviewActionsFor(R_ROLE.push, open, no), ['approve', 'request-changes', 'update', 'close']);
  }
  assert.deepEqual(C.reviewActionsFor(R_ROLE.read, open, yes), []);
  assert.deepEqual(C.reviewActionsFor(R_ROLE.push, merged, yes), ['undo']);
  assert.deepEqual(C.reviewActionsFor(R_ROLE.push, closed, yes), []);
  assert.deepEqual(C.reviewActionsFor(R_ROLE.admin, open, { canPublish: false }), all, 'a Maintainer never loses Merge');
});

test('rightsText: one sentence for every why', () => {
  const t = (role, login, id, rights = RIGHTS) => C.rightsText(C.projectRight(R_ROLE[role], login, id, rights));
  assert.equal(t('admin', 'x', 'vehicle'), 'You can edit every page as an Admin.');
  assert.equal(t('maintain', 'x', 'vehicle'), 'You can edit every page as a Maintainer.');
  assert.equal(t('push', 'ada', 'vehicle'), 'You can edit this project: you have commits in 2 of its 3 lab repos (firmware, hardware).');
  assert.equal(t('push', 'bob', 'vehicle'), 'You can edit this project: you have commits in 1 of its 3 lab repos (sim).');
  assert.equal(t('push', 'ada', 'solo'), 'You can edit this project: you have commits in its one lab repo (solo).');
  assert.equal(t('push', 'carol', 'vehicle'),
    'You have no commits in this project\'s lab repos yet, so a Maintainer publishes your changes. You can still propose one.');
  assert.equal(t('push', 'ada', 'paper'),
    'This project\'s code lives outside the lab\'s GitHub, so a Maintainer publishes changes to it.');
  assert.equal(t('read', 'ada', 'vehicle'),
    'You have commits in this project\'s lab repos. Once a Maintainer adds you as a collaborator on this site, you can publish changes here.');
  assert.equal(t('read', 'carol', 'vehicle'), 'Read-only: ask a Maintainer for write access.');
  const nodata = 'The site has no contributor data for this project yet, so a Maintainer publishes changes to it.';
  assert.equal(t('push', 'ada', 'nope'), nodata);
  assert.equal(t('push', 'ada', 'vehicle', null), nodata);
  assert.equal(C.rightsText(null), '');
  assert.equal(C.rightsText({ why: 'weird' }), '');
});

test('whoCanPublishText: the Review tab line for every kind', () => {
  const w = (role, files, rights = RIGHTS) => C.whoCanPublishText(C.proposalRight(R_ROLE[role], 'ada', files, rights, PROJECTS), PROJECTS);
  assert.equal(w('push', ['content/projects/vehicle.md']), 'Contributors of HippoCampus vehicle and Maintainers can publish this.');
  assert.equal(w('push', ['content/projects/vehicle.md', 'content/projects/solo.md']),
    'Contributors of HippoCampus vehicle and solo and Maintainers can publish this.', 'a name falls back to the id');
  assert.equal(w('admin', ['content/projects/vehicle.md', 'content/projects/acoustics.md', 'content/projects/solo.md']),
    'Contributors of HippoCampus vehicle, Acoustics and solo and Maintainers can publish this.');
  const because = (s) => `A Maintainer publishes this because it changes ${s}.`;
  assert.equal(w('push', ['content/projects/vehicle.md', 'data/cloudinary-manifest.json']), because('the shared picture list'));
  assert.equal(w('push', ['data/projects.json']), because('the project facts list'));
  assert.equal(w('push', ['content/projects/acoustics.md']), because('the page of Acoustics, a project you cannot publish changes to'));
  assert.equal(w('push', ['content/about.md']), because('a page that is not a project page'));
  assert.equal(w('push', ['js/app.js']), because('the site\'s code'));
  assert.equal(w('push', ['search/site.json']), because('derived files'));
  assert.equal(w('push', []), 'A Maintainer publishes this.');
  assert.equal(w('push', ['content/projects/vehicle.md'], null), 'A Maintainer publishes this.');
  assert.equal(w('admin', ['content/about.md']), 'A Maintainer publishes this.');
  assert.equal(C.whoCanPublishText(null, null), 'A Maintainer publishes this.');
});

test('audit constants: the three fixed GETs, the check name, the unjudged title, the workflow page', () => {
  const R = '/repos/desert-mango/hippocampus-docs';
  assert.equal(C.AUDIT_RUNS_PATH, `${R}/actions/workflows/rights.yml/runs?branch=main&per_page=10`);
  assert.equal(C.AUDIT_FAILURES_PATH, `${R}/actions/workflows/rights.yml/runs?branch=main&status=failure&per_page=5`);
  assert.equal(C.MAIN_COMMITS_PATH, `${R}/commits?sha=main&per_page=5`);
  for (const p of [C.AUDIT_RUNS_PATH, C.AUDIT_FAILURES_PATH, C.MAIN_COMMITS_PATH]) assert.equal(C.assertRepoPath(p), p);
  assert.equal(C.AUDIT_CHECK_NAME, 'rights-audit');
  assert.equal(C.UNJUDGED_TITLE, 'rights-audit: unjudged');
  assert.equal(C.AUDIT_WORKFLOW_URL, 'https://github.com/desert-mango/hippocampus-docs/actions/workflows/rights.yml');
});

const NOW = Date.parse('2026-10-19T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const AUDIT_RUN_URL = (id) => `https://github.com/desert-mango/hippocampus-docs/actions/runs/${id}`;
const sha = (c) => c.repeat(40);
const commitRow = (s, { bot = false, message = 'docs: a change', at = ago(DAY) } = {}) => ({
  sha: s, committer: bot ? { login: 'github-actions[bot]' } : { login: 'kyle-nelson-berkeley' },
  commit: { message, committer: { date: at }, author: { date: at } },
});
const DERIVE_MSG = 'derive: regenerate derived data after 0b09a6c';

test('auditLines: a breach within 14 days shows (even under 10 newer green runs), older ones do not', () => {
  const fail = { id: 9, created_at: ago(3 * DAY), html_url: AUDIT_RUN_URL(9), conclusion: 'failure' };
  const green = Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, head_sha: sha('a'), conclusion: 'success', created_at: ago(DAY) }));
  const lines = C.auditLines({ runs: green, failures: [fail], commits: [commitRow(sha('a'))], annotations: null, now: NOW });
  assert.deepEqual(lines, [{ kind: 'breach', text: 'Published outside the rules: 2026-10-16 — see the audit', url: AUDIT_RUN_URL(9) }]);
  const old = { id: 8, created_at: ago(15 * DAY), html_url: AUDIT_RUN_URL(8) };
  assert.deepEqual(C.auditLines({ runs: [], failures: [old], commits: [], annotations: null, now: NOW }), []);
  const foreign = { id: 7, created_at: ago(DAY), html_url: 'https://evil.example/run/7' };
  assert.deepEqual(C.auditLines({ runs: [], failures: [foreign], commits: [], annotations: null, now: NOW }),
    [{ kind: 'breach', text: 'Published outside the rules: 2026-10-18 — see the audit', url: null }]);
  assert.equal(C.auditLines({ failures: { workflow_runs: [fail] }, now: NOW }).length, 1, 'the API envelope is accepted too');
});

test('auditLines: missing audit on the newest judged commit (derive commits skipped only when bot AND prefix)', () => {
  const MISSING = { kind: 'missing', text: 'The rights audit did not run on main\'s latest push — tell Desert Mango',
    url: 'https://github.com/desert-mango/hippocampus-docs/actions/workflows/rights.yml' };
  const human = commitRow(sha('b'), { at: ago(30 * MIN) });
  assert.deepEqual(C.auditLines({ runs: [], failures: [], commits: [human], annotations: null, now: NOW }), [MISSING]);
  assert.deepEqual(C.auditLines({ runs: [{ head_sha: sha('b') }], failures: [], commits: [human], now: NOW }), [], 'a run exists');
  const young = commitRow(sha('b'), { at: ago(10 * MIN) });
  assert.deepEqual(C.auditLines({ runs: [], failures: [], commits: [young], now: NOW }), [], 'younger than 15 minutes');
  const bot = commitRow(sha('c'), { bot: true, message: DERIVE_MSG, at: ago(20 * MIN) });
  assert.deepEqual(C.auditLines({ runs: [{ head_sha: sha('b') }], failures: [], commits: [bot, human], now: NOW }), [],
    'the bot derive commit is skipped; the human commit under it was audited');
  assert.deepEqual(C.auditLines({ runs: [{ head_sha: sha('b') }], failures: [], commits: [bot, commitRow(sha('d'), { at: ago(2 * DAY) })], now: NOW }),
    [MISSING]);
  const fake = commitRow(sha('e'), { message: DERIVE_MSG, at: ago(20 * MIN) });
  assert.deepEqual(C.auditLines({ runs: [{ head_sha: sha('b') }], failures: [], commits: [fake, human], now: NOW }), [MISSING],
    'a human commit with the derive prefix IS judged');
  const botOther = commitRow(sha('f'), { bot: true, message: 'chore: other', at: ago(20 * MIN) });
  assert.deepEqual(C.auditLines({ runs: [{ head_sha: sha('b') }], failures: [], commits: [botOther, human], now: NOW }), [MISSING],
    'a bot commit without the prefix IS judged');
  assert.deepEqual(C.auditLines({ runs: null, failures: [], commits: [human], now: NOW }), [], 'no runs list: cannot judge');
  assert.deepEqual(C.auditLines({ runs: [], failures: [], commits: [bot], now: NOW }), [], 'only derive commits');
});

test('auditLines: unjudged annotations, and the line order', () => {
  const notes = [
    { title: 'rights-audit: unjudged', message: 'abc1234 GitHub answered 502' },
    { title: 'something else', message: 'x' },
    { title: 'rights-audit: unjudgedX', message: '' },
  ];
  const lines = C.auditLines({ runs: [], failures: [{ created_at: ago(DAY), html_url: AUDIT_RUN_URL(1) }],
    commits: [commitRow(sha('b'), { at: ago(DAY) })], annotations: notes, now: NOW });
  assert.deepEqual(lines.map((l) => l.kind), ['breach', 'missing', 'unjudged', 'unjudged']);
  assert.deepEqual(lines[2], { kind: 'unjudged',
    text: 'The audit could not judge a recent publish (GitHub was unreachable): abc1234 GitHub answered 502',
    url: 'https://github.com/desert-mango/hippocampus-docs/actions/workflows/rights.yml' });
  assert.equal(lines[3].text, 'The audit could not judge a recent publish (GitHub was unreachable).');
});

test('auditLines: malformed input -> []', () => {
  for (const bad of [null, undefined, 'x', 5, [], {}, { now: 'never' },
    { runs: 'x', failures: 'x', commits: 'x', annotations: 'x', now: NOW },
    { runs: [null, 5], failures: [null, 'x', { created_at: 'nope' }], commits: [null, 'x', { sha: 5 }], annotations: [null, 7], now: NOW }]) {
    assert.deepEqual(C.auditLines(bad), [], JSON.stringify(bad));
  }
});

test('proposalRight for Read-only: outside names only what no contributor may publish', () => {
  const r = C.proposalRight(R_ROLE.read, 'ada', ['content/projects/acoustics.md', 'js/app.js'], RIGHTS, PROJECTS);
  assert.deepEqual(r, { canPublish: false, why: 'read', projects: ['acoustics'], outside: [{ file: 'js/app.js', kind: 'code' }] });
  assert.equal(C.whoCanPublishText(C.proposalRight(R_ROLE.read, 'x', ['content/projects/acoustics.md'], RIGHTS, PROJECTS), PROJECTS),
    'Contributors of Acoustics and Maintainers can publish this.');
});
