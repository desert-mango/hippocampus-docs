// Author: Kyle Nelson
// Project: https://hippocampus-docs.vercel.app/#/projects/docs-and-site
// Last substantive modification: 19 October 2026
// Affiliation: TUHH HippoCampus Robotics
// Purpose: Test the rights audit (tools/rights_audit.mjs) and the shape of .github/workflows/rights.yml.
/* Unit tests for tools/rights_audit.mjs, the after-the-fact check that every
   push to main was published by someone allowed to publish it (per-project
   edit rights, plan D4 + A1/A7/A9-A13), and a structural test of the workflow
   that runs it.

   No network and no real git: every GitHub answer comes from a FAKE fetch (a
   route table keyed by the request path) and every git answer from a FAKE
   git runner. The two permission answers in fixtures/rights/ are REAL shapes
   recorded with gh on 19 October 2026 (scrubbed to the fields the audit
   reads); the PR fixtures are synthetic.

   Cases:
     - a merged PR inside the publisher's rights, published by an Editor with
       commits in the project -> pass; the line names the PR and "Editor"
     - an Editor's PR outside rights: another project's page, the project facts
       list, and the audit's own code (by name: .github/workflows/rights.yml,
       tools/rights_audit.mjs, js/cms-core.js, A9a) -> RED, files named
     - a Maintainer's PR outside an Editor's rights -> pass
     - an Admin's direct push -> pass ("direct push publisher")
     - an Editor's direct push of a commit that sits on an OPEN pull request
       -> judged against the pusher (A12)
     - a merged PR whose merge_commit_sha is NOT in this push -> per commit
     - a merge-commit PR whose middle commit touched data/projects.json and was
       reverted -> judged once on the PR's net files -> pass (A10)
     - a rebase-merged PR (2 commits, merge_commit_sha = the last): both
       commits take merged_by, the PR is judged once (A13c)
     - an Editor judged with no contributor data (old-shape contributors.json
       at BEFORE, or the file missing) -> RED (A7)
     - 5xx on the permission read -> an "unjudged" warning; pass when nothing
       else is outside, RED when another commit is outside
     - fetch throws (network down) -> the same
     - 401 / 403 / 404 on a read -> RED "the audit could not read …"
     - 429, and a 403 that says rate limit (header or message) -> RED
     - the recorded permission shapes: admin -> Admin, write -> Editor;
       role_name missing -> user.permissions
     - --role-only: admin -> exit 0, write -> 3, a failed read -> 2
     - GITHUB_STEP_SUMMARY unset -> the summary on stdout; set -> the file
     - another GITHUB_REPOSITORY -> refused
     - pulls/{n}/files paginated across two pages; a PR of exactly 3000
       files (GitHub's cap) is judged, one with more (changed_files) is red
     - every API call counted (apiCalls equals the fake's request count) and
       the token sent as a bearer header
     - rights.yml: job id and name == AUDIT_CHECK_NAME, the actor guard, the
       read-only permissions, fetch-depth 0, the BEFORE-copy `git show` lines,
       the bootstrap echo, the shell-side gh role check of the abnormal path (no
       --role-only, no pushed code there), FORCED / all-zeros handling
     - rights.yml's shell step run for real (bash, a scratch git repo, a stub
       node): a normal push runs the BEFORE copy; bootstrap only when BEFORE
       is readable and lacks the audit; a forced push, an unreadable BEFORE
       and an all-zeros BEFORE ask only gh for the pusher's role: red for an Editor or a
       failed read, pass for an Admin (A11)

     node --test tools/tests/test_rights_audit.mjs
*/
import test from 'node:test';
import { spawnSync as spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { audit, roleOnly, main, roleFromPermissionDoc, oneLine } from '../rights_audit.mjs';
const ERROR_PREFIX = '::error title=rights-audit::';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const require = createRequire(import.meta.url);
const C = require(path.join(ROOT, 'js', 'cms-core.js'));
const FIX = path.join(HERE, 'fixtures', 'rights');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));

const REPO = 'desert-mango/hippocampus-docs';
const R = `/repos/${REPO}`;
const sha = (c) => c.repeat(40);
const BEFORE = sha('0').replace(/^0/, 'b');
const AFTER = sha('f');

// ------------------------------------------------------------- data ---

const PROJECTS = {
  intro: '',
  projects: [
    { id: 'vehicle', name: 'HippoCampus vehicle', file: 'content/projects/vehicle.md', repos: [] },
    { id: 'swim', name: 'Learning to Swim', file: 'content/projects/swim.md', repos: [] },
  ],
};
const RIGHTS = {
  projects: {
    vehicle: { contributors: [{ login: 'ed-example', contributions: 3 }], repos: ['hardware'],
      commits: { 'ed-example': { hardware: 3 } } },
    swim: { contributors: [{ login: 'other-person', contributions: 1 }], repos: ['sim'],
      commits: { 'other-person': { sim: 1 } } },
  },
};
const OLD_RIGHTS = {
  projects: {
    vehicle: { contributors: [{ login: 'ed-example', contributions: 3 }] },
    swim: { contributors: [{ login: 'other-person', contributions: 1 }] },
  },
};

const ADMIN = fixture('permission-admin.json');
const WRITE = fixture('permission-write.json');
const asLogin = (doc, login) => ({ ...doc, user: { ...doc.user, login } });
const MAINTAIN = {
  permission: 'maintain', role_name: 'maintain',
  user: { login: 'mia-maint', permissions: { admin: false, maintain: true, pull: true, push: true, triage: true } },
};

// ------------------------------------------------------------ fakes ---

/* commits: [{sha, files}] in push order; contributors / projects: the files
   at BEFORE, where MISSING means "not there" and a string is written
   verbatim (unparseable). */
const MISSING = Symbol('missing at BEFORE');
function fakeGit({ commits, contributors = RIGHTS, projects = PROJECTS, revListFails = false }) {
  const calls = [];
  const show = (v) => (v === MISSING ? { status: 128, stdout: '', stderr: 'fatal: path does not exist' }
    : { status: 0, stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '' });
  const git = (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'rev-list') {
      assert.deepEqual(args, ['rev-list', '--reverse', `${BEFORE}..${AFTER}`]);
      if (revListFails) return { status: 128, stdout: '', stderr: 'fatal: bad revision' };
      return { status: 0, stdout: commits.map((c) => c.sha).join('\n') + '\n', stderr: '' };
    }
    if (args[0] === 'diff-tree') {
      assert.deepEqual(args.slice(0, 5), ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m']);
      const c = commits.find((x) => x.sha === args[5]);
      assert.ok(c, `diff-tree of an unknown commit ${args[5]}`);
      return { status: 0, stdout: c.files.join('\n') + '\n', stderr: '' };
    }
    if (args[0] === 'show' && args[1] === `${BEFORE}:data/graph/contributors.json`) return show(contributors);
    if (args[0] === 'show' && args[1] === `${BEFORE}:data/projects.json`) return show(projects);
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };
  git.calls = calls;
  return git;
}

/* routes: {path: answer | [answers…] | (call) => answer}. An answer is
   {status, body, headers} or the string 'throw'. A path the table does not
   know is recorded in `unknown` and answered 404 (and the test checks it). */
function fakeFetch(routes) {
  const requests = [];
  const unknown = [];
  const seen = {};
  const fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(u.startsWith('https://api.github.com/'), u);
    const p = u.slice('https://api.github.com'.length);
    requests.push({ path: p, method: init.method || 'GET', headers: init.headers || {} });
    let a = routes[p];
    if (a === undefined) { unknown.push(p); return new Response('{"message":"Not Found"}', { status: 404 }); }
    if (Array.isArray(a) && !a.status) { seen[p] = (seen[p] || 0) + 1; a = a[Math.min(seen[p], a.length) - 1]; }
    if (typeof a === 'function') a = a(p);
    if (a === 'throw') throw new TypeError('fetch failed');
    const status = a.status || 200;
    const body = a.body === undefined ? '' : (typeof a.body === 'string' ? a.body : JSON.stringify(a.body));
    return new Response(body, { status, headers: a.headers || {} });
  };
  fetch.requests = requests;
  fetch.unknown = unknown;
  return fetch;
}

const ok = (body) => ({ status: 200, body });
const perm = (login, doc) => ({ [`${R}/collaborators/${login}/permission`]: ok(doc) });
const noPulls = (s) => ({ [`${R}/commits/${s}/pulls`]: ok([]) });
const mergedPull = (n, mergeSha, by) => ({
  number: n, state: 'closed', merged_at: '2026-10-13T14:58:31Z', merge_commit_sha: mergeSha, user: { login: by },
});
/* A merged PR, the way GitHub answers: the commits/{sha}/pulls list lacks
   merged_by, pulls/{n} carries it. */
function prRoutes({ n, commitShas, mergeSha, by, files }) {
  const routes = {};
  for (const s of commitShas) routes[`${R}/commits/${s}/pulls`] = ok([mergedPull(n, mergeSha, by)]);
  routes[`${R}/pulls/${n}`] = ok({ ...mergedPull(n, mergeSha, by), merged: true, merged_by: { login: by }, changed_files: files.length });
  routes[`${R}/pulls/${n}/files?per_page=100&page=1`] = ok(files.map((f) => ({ filename: f, status: 'modified' })));
  return routes;
}

const ENV = { GITHUB_REPOSITORY: REPO, BEFORE, AFTER, GITHUB_ACTOR: 'desert-mango-robotics', GH_TOKEN: '<test-token>' };

async function run({ commits, routes, env = {}, gitOpts = {} }) {
  const git = fakeGit({ commits, ...gitOpts });
  const fetch = fakeFetch(routes);
  const logged = [];
  const res = await audit({ fetch, git, env: { ...ENV, ...env }, log: (s) => logged.push(s) });
  assert.deepEqual(fetch.unknown, [], 'the audit asked GitHub for a path the test did not expect');
  return { ...res, fetch, git, logged, out: logged.join('\n') };
}

// ------------------------------------------------------------ cases ---

test('a merged PR inside an Editor\'s rights passes; the line names the PR and the role', async () => {
  const c1 = sha('1');
  const m = sha('2');
  const r = await run({
    commits: [{ sha: c1, files: ['content/projects/vehicle.md'] }, { sha: m, files: ['content/projects/vehicle.md'] }],
    routes: { ...prRoutes({ n: 7, commitShas: [c1, m], mergeSha: m, by: 'ed-example', files: ['content/projects/vehicle.md'] }),
      ...perm('ed-example', asLogin(WRITE, 'ed-example')) },
  });
  assert.equal(r.exitCode, 0, r.out);
  assert.deepEqual(r.lines, [
    `${c1.slice(0, 7)} PR #7 publisher ed-example: Editor — within rights`,
    `${m.slice(0, 7)} PR #7 publisher ed-example: Editor — within rights`,
  ]);
  // judged once: one files read, one permission read, one pulls/{n} read
  const count = (frag) => r.fetch.requests.filter((q) => q.path.includes(frag)).length;
  assert.equal(count('/pulls/7/files'), 1);
  assert.equal(count('/pulls/7'), 2); // pulls/7 and pulls/7/files
  assert.equal(count('/permission'), 1);
  assert.match(r.summary, /\| PR #7 \|/);
});

test('an Editor publishing outside their rights is RED and the files are named', async () => {
  const m = sha('3');
  const files = ['content/projects/vehicle.md', 'content/projects/swim.md', 'data/projects.json'];
  const r = await run({
    commits: [{ sha: m, files }],
    routes: { ...prRoutes({ n: 9, commitShas: [m], mergeSha: m, by: 'ed-example', files }),
      ...perm('ed-example', asLogin(WRITE, 'ed-example')) },
  });
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.lines.filter((l) => !l.startsWith('::')), [
    `${m.slice(0, 7)} PR #9 publisher ed-example: Editor — outside rights: content/projects/swim.md (other-project), data/projects.json (project-facts)`,
  ]);
  assert.match(r.out, /::error title=rights-audit::/);
});

test('by name: an Editor touching the audit\'s own code is outside rights (A9a)', async () => {
  for (const file of ['.github/workflows/rights.yml', 'tools/rights_audit.mjs', 'js/cms-core.js']) {
    const m = sha('4');
    const r = await run({
      commits: [{ sha: m, files: [file] }],
      routes: { ...noPulls(m), ...perm('ed-example', asLogin(WRITE, 'ed-example')) },
      env: { GITHUB_ACTOR: 'ed-example' },
    });
    assert.equal(r.exitCode, 1, file);
    assert.ok(r.lines.includes(`${m.slice(0, 7)} direct push publisher ed-example: Editor — outside rights: ${file} (code)`), r.out);
  }
});

test('a Maintainer\'s PR outside an Editor\'s rights passes', async () => {
  const m = sha('5');
  const files = ['data/projects.json', 'js/app.js'];
  const r = await run({
    commits: [{ sha: m, files }],
    routes: { ...prRoutes({ n: 11, commitShas: [m], mergeSha: m, by: 'mia-maint', files }), ...perm('mia-maint', MAINTAIN) },
  });
  assert.equal(r.exitCode, 0, r.out);
  assert.deepEqual(r.lines, [`${m.slice(0, 7)} PR #11 publisher mia-maint: Maintainer — within rights`]);
});

test('an Admin\'s direct push passes', async () => {
  const a = sha('6');
  const r = await run({
    commits: [{ sha: a, files: ['js/app.js', 'data/projects.json'] }],
    routes: { ...noPulls(a), ...perm('desert-mango-robotics', ADMIN) },
  });
  assert.equal(r.exitCode, 0, r.out);
  assert.deepEqual(r.lines, [`${a.slice(0, 7)} direct push publisher desert-mango-robotics: Admin — within rights`]);
  assert.match(r.summary, /direct push/);
});

test('an Editor\'s direct push of a commit on an OPEN pull request is judged against the pusher (A12)', async () => {
  const x = sha('7');
  const r = await run({
    commits: [{ sha: x, files: ['data/projects.json'] }],
    routes: {
      [`${R}/commits/${x}/pulls`]: ok([{ number: 12, state: 'open', merged_at: null, merge_commit_sha: sha('9'), user: { login: 'mia-maint' } }]),
      ...perm('ed-example', asLogin(WRITE, 'ed-example')),
    },
    env: { GITHUB_ACTOR: 'ed-example' },
  });
  assert.equal(r.exitCode, 1);
  assert.ok(r.lines.includes(`${x.slice(0, 7)} direct push publisher ed-example: Editor — outside rights: data/projects.json (project-facts)`), r.out);
  assert.ok(!r.fetch.requests.some((q) => q.path.includes('/pulls/12')), 'an open PR is never read for files or merged_by');
});

test('a merged PR whose merge commit is not in this push does not claim the commit', async () => {
  const x = sha('8');
  const r = await run({
    commits: [{ sha: x, files: ['content/projects/vehicle.md'] }],
    routes: {
      // merged elsewhere, by a Maintainer: if it claimed the commit, the push would pass
      [`${R}/commits/${x}/pulls`]: ok([mergedPull(13, sha('c'), 'mia-maint')]),
      ...perm('other-person', asLogin(WRITE, 'other-person')),
    },
    env: { GITHUB_ACTOR: 'other-person' },
  });
  assert.equal(r.exitCode, 1);
  assert.ok(r.lines.includes(`${x.slice(0, 7)} direct push publisher other-person: Editor — outside rights: content/projects/vehicle.md (other-project)`), r.out);
});

test('a PR whose middle commit touched projects.json and was reverted is judged on its net files (A10)', async () => {
  const c1 = sha('1'); const c2 = sha('2'); const c3 = sha('3'); const m = sha('4');
  const commits = [
    { sha: c1, files: ['content/projects/vehicle.md'] },
    { sha: c2, files: ['data/projects.json'] },
    { sha: c3, files: ['data/projects.json'] },
    { sha: m, files: ['content/projects/vehicle.md'] },
  ];
  const r = await run({
    commits,
    routes: { ...prRoutes({ n: 14, commitShas: [c1, c2, c3, m], mergeSha: m, by: 'ed-example', files: ['content/projects/vehicle.md'] }),
      ...perm('ed-example', asLogin(WRITE, 'ed-example')) },
  });
  assert.equal(r.exitCode, 0, r.out);
  assert.equal(r.lines.length, 4);
  assert.ok(r.lines.every((l) => l.endsWith('PR #14 publisher ed-example: Editor — within rights')), r.out);
  assert.ok(!r.git.calls.some((c) => c.startsWith('diff-tree')), 'claimed commits are never judged per commit');
});

test('a rebase-merged PR: both commits take merged_by and the PR is judged once (A13c)', async () => {
  const r1 = sha('5'); const r2 = sha('6');
  const r = await run({
    commits: [{ sha: r1, files: ['content/projects/vehicle.md'] }, { sha: r2, files: ['content/projects/vehicle.md'] }],
    routes: { ...prRoutes({ n: 15, commitShas: [r1, r2], mergeSha: r2, by: 'mia-maint', files: ['content/projects/vehicle.md'] }),
      ...perm('mia-maint', MAINTAIN) },
    env: { GITHUB_ACTOR: 'ed-example' },
  });
  assert.equal(r.exitCode, 0, r.out);
  assert.deepEqual(r.lines, [
    `${r1.slice(0, 7)} PR #15 publisher mia-maint: Maintainer — within rights`,
    `${r2.slice(0, 7)} PR #15 publisher mia-maint: Maintainer — within rights`,
  ]);
  assert.equal(r.fetch.requests.filter((q) => q.path.includes('/pulls/15/files')).length, 1);
  assert.equal(r.fetch.requests.filter((q) => q.path.endsWith('/permission')).length, 1);
});

test('an Editor judged with no contributor data is RED (A7): old shape, missing file, unparseable file', async () => {
  for (const contributors of [OLD_RIGHTS, MISSING, '{not json']) {
    const m = sha('7');
    const r = await run({
      commits: [{ sha: m, files: ['content/projects/vehicle.md'] }],
      routes: { ...prRoutes({ n: 16, commitShas: [m], mergeSha: m, by: 'ed-example', files: ['content/projects/vehicle.md'] }),
        ...perm('ed-example', asLogin(WRITE, 'ed-example')) },
      gitOpts: { contributors },
    });
    assert.equal(r.exitCode, 1, String(contributors));
    assert.ok(r.lines.includes(`${m.slice(0, 7)} PR #16 publisher ed-example: Editor — outside rights: content/projects/vehicle.md (other-project)`), r.out);
    assert.match(r.summary, /no-data/);
  }
});

test('an Admin passes whatever the data says (A7)', async () => {
  const a = sha('8');
  const r = await run({
    commits: [{ sha: a, files: ['content/projects/vehicle.md'] }],
    routes: { ...noPulls(a), ...perm('desert-mango-robotics', ADMIN) },
    gitOpts: { contributors: MISSING, projects: MISSING },
  });
  assert.equal(r.exitCode, 0, r.out);
});

for (const [label, failing] of [['a 5xx', { status: 502, body: { message: 'Bad Gateway' } }], ['a network failure', 'throw']]) {
  test(`${label} on the permission read leaves the commit unjudged: pass when nothing else is outside`, async () => {
    const a = sha('1'); const b = sha('2');
    const r = await run({
      commits: [{ sha: a, files: ['content/projects/vehicle.md'] }, { sha: b, files: ['js/app.js'] }],
      routes: {
        ...prRoutes({ n: 17, commitShas: [a], mergeSha: a, by: 'ed-example', files: ['content/projects/vehicle.md'] }),
        [`${R}/collaborators/ed-example/permission`]: failing,
        ...noPulls(b), ...perm('desert-mango-robotics', ADMIN),
      },
    });
    assert.equal(r.exitCode, 0, r.out);
    assert.ok(r.lines.some((l) => l.startsWith(`::warning title=${C.UNJUDGED_TITLE}::${a.slice(0, 7)} `)), r.out);
    assert.ok(r.lines.includes(`${b.slice(0, 7)} direct push publisher desert-mango-robotics: Admin — within rights`), r.out);
    assert.match(r.summary, /[Uu]njudged/);
    assert.ok(r.summary.includes(a.slice(0, 7)));
  });

  test(`${label} on a read leaves a commit unjudged, and another commit outside rights is still RED`, async () => {
    const a = sha('3'); const b = sha('4');
    const r = await run({
      commits: [{ sha: a, files: ['content/projects/vehicle.md'] }, { sha: b, files: ['data/projects.json'] }],
      routes: {
        [`${R}/commits/${a}/pulls`]: failing,
        ...noPulls(b), ...perm('ed-example', asLogin(WRITE, 'ed-example')),
      },
      env: { GITHUB_ACTOR: 'ed-example' },
    });
    assert.equal(r.exitCode, 1, r.out);
    assert.ok(r.lines.some((l) => l.startsWith(`::warning title=${C.UNJUDGED_TITLE}::${a.slice(0, 7)} `)), r.out);
    assert.ok(r.lines.includes(`${b.slice(0, 7)} direct push publisher ed-example: Editor — outside rights: data/projects.json (project-facts)`), r.out);
  });
}

for (const status of [401, 403, 404]) {
  test(`HTTP ${status} on a read is RED: the audit itself is broken`, async () => {
    const a = sha('5');
    const r = await run({
      commits: [{ sha: a, files: ['js/app.js'] }],
      routes: { ...noPulls(a), [`${R}/collaborators/desert-mango-robotics/permission`]: { status, body: { message: 'Nope' } } },
    });
    assert.equal(r.exitCode, 1);
    assert.match(r.out, new RegExp(`::error title=rights-audit::.*could not read .*\\(HTTP ${status}\\) — the audit itself is broken`));
  });
}

for (const [label, answer] of [
  ['HTTP 429', { status: 429, body: { message: 'Too Many Requests' } }],
  ['a 403 whose header says the rate limit is spent', { status: 403, body: { message: 'Forbidden' }, headers: { 'x-ratelimit-remaining': '0' } }],
  ['a 403 whose message says rate limit', { status: 403, body: { message: 'API rate limit exceeded for user' } }],
]) {
  test(`${label} is RED`, async () => {
    const a = sha('6');
    const r = await run({
      commits: [{ sha: a, files: ['js/app.js'] }],
      routes: { [`${R}/commits/${a}/pulls`]: answer },
    });
    assert.equal(r.exitCode, 1);
    assert.match(r.out, /::error title=rights-audit::.*rate limit/);
  });
}

test('the recorded permission shapes map admin -> Admin and write -> Editor; role_name missing -> user.permissions', () => {
  assert.equal(roleFromPermissionDoc(ADMIN).label, 'Admin');
  assert.equal(roleFromPermissionDoc(WRITE).label, 'Editor');
  assert.equal(roleFromPermissionDoc(MAINTAIN).label, 'Maintainer');
  assert.equal(roleFromPermissionDoc({ role_name: 'triage', user: { permissions: { push: true } } }).label, 'Read-only');
  assert.equal(roleFromPermissionDoc({ role_name: 'read' }).label, 'Read-only');
  const { role_name: _a, ...noRole } = WRITE;
  const { role_name: _b, ...userNoRole } = noRole.user;
  assert.equal(roleFromPermissionDoc({ ...noRole, user: userNoRole }).label, 'Editor');
  assert.equal(roleFromPermissionDoc(null).label, 'Read-only');
});

test('--role-only answers "is this login Admin or Maintainer?": 0 yes, 3 no, 2 on a read error', async () => {
  const f = fakeFetch({ ...perm('desert-mango-robotics', ADMIN), ...perm('kyle-nelson-berkeley', WRITE),
    [`${R}/collaborators/broken-login/permission`]: { status: 502, body: {} } });
  assert.equal((await roleOnly({ fetch: f, env: ENV, login: 'desert-mango-robotics' })).exitCode, 0);
  assert.equal((await roleOnly({ fetch: f, env: ENV, login: 'kyle-nelson-berkeley' })).exitCode, 3);
  assert.equal((await roleOnly({ fetch: f, env: ENV, login: 'broken-login' })).exitCode, 2);
  assert.equal((await roleOnly({ fetch: f, env: ENV, login: '' })).exitCode, 2);
  const out = [];
  const code = await main({ argv: ['--role-only', 'kyle-nelson-berkeley'], env: ENV, fetch: f, git: fakeGit({ commits: [] }),
    stdout: (s) => out.push(s), appendFile: () => assert.fail('no summary in role-only mode') });
  assert.equal(code, 3);
  assert.match(out.join('\n'), /kyle-nelson-berkeley: Editor/);
});

test('GITHUB_STEP_SUMMARY unset -> the summary goes to stdout; set -> it is written to that file', async () => {
  const a = sha('7');
  const routes = { ...noPulls(a), ...perm('desert-mango-robotics', ADMIN) };
  const out = [];
  const code = await main({ argv: [], env: ENV, fetch: fakeFetch(routes), git: fakeGit({ commits: [{ sha: a, files: ['js/app.js'] }] }),
    stdout: (s) => out.push(s), appendFile: () => assert.fail('no file when unset') });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /## Rights audit/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rights-audit-'));
  const file = path.join(dir, 'summary.md');
  const out2 = [];
  const code2 = await main({ argv: [], env: { ...ENV, GITHUB_STEP_SUMMARY: file }, fetch: fakeFetch(routes),
    git: fakeGit({ commits: [{ sha: a, files: ['js/app.js'] }] }), stdout: (s) => out2.push(s),
    appendFile: (p, s) => fs.appendFileSync(p, s) });
  assert.equal(code2, 0);
  assert.match(fs.readFileSync(file, 'utf8'), /## Rights audit/);
  assert.doesNotMatch(out2.join('\n'), /## Rights audit/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('another repository is refused: this audit is for one repository', async () => {
  const r = await audit({ fetch: fakeFetch({}), git: fakeGit({ commits: [] }), env: { ...ENV, GITHUB_REPOSITORY: 'someone/else' }, log: () => {} });
  assert.equal(r.exitCode, 1);
  assert.match(r.lines.join('\n'), /::error title=rights-audit::.*desert-mango\/hippocampus-docs/);
  assert.equal(r.apiCalls, 0);
  const ro = await roleOnly({ fetch: fakeFetch({}), env: { ...ENV, GITHUB_REPOSITORY: 'someone/else' }, login: 'x' });
  assert.equal(ro.exitCode, 2);
});

test('missing or malformed BEFORE / AFTER / actor is RED, and a failed rev-list is RED', async () => {
  for (const env of [{ BEFORE: '' }, { AFTER: '--all' }, { GITHUB_ACTOR: '' }]) {
    const r = await audit({ fetch: fakeFetch({}), git: fakeGit({ commits: [] }), env: { ...ENV, ...env }, log: () => {} });
    assert.equal(r.exitCode, 1, JSON.stringify(env));
  }
  const r = await run({ commits: [], routes: {}, gitOpts: { revListFails: true } });
  assert.equal(r.exitCode, 1);
});

test('pulls/{n}/files is read page by page until a short page', async () => {
  const m = sha('8');
  const page1 = Array.from({ length: 100 }, () => ({ filename: 'content/projects/vehicle.md', status: 'modified' }));
  const page2 = [{ filename: 'data/projects.json', status: 'modified' }];
  const routes = {
    ...prRoutes({ n: 18, commitShas: [m], mergeSha: m, by: 'ed-example', files: [] }),
    ...perm('ed-example', asLogin(WRITE, 'ed-example')),
  };
  routes[`${R}/pulls/18`].body.changed_files = 101;
  routes[`${R}/pulls/18/files?per_page=100&page=1`] = ok(page1);
  routes[`${R}/pulls/18/files?per_page=100&page=2`] = ok(page2);
  const r = await run({ commits: [{ sha: m, files: [] }], routes });
  assert.equal(r.exitCode, 1);
  assert.ok(r.lines.includes(`${m.slice(0, 7)} PR #18 publisher ed-example: Editor — outside rights: data/projects.json (project-facts)`), r.out);
});

test('a PR of exactly 3000 files (30 full pages) is judged; one GitHub cannot list in full is red', async () => {
  const m = sha('8');
  const full = Array.from({ length: 100 }, () => ({ filename: 'content/projects/vehicle.md', status: 'modified' }));
  for (const [changed, code] of [[3000, 0], [3001, 1], [undefined, 1]]) {
    const routes = {
      ...prRoutes({ n: 19, commitShas: [m], mergeSha: m, by: 'ed-example', files: [] }),
      ...perm('ed-example', asLogin(WRITE, 'ed-example')),
    };
    routes[`${R}/pulls/19`].body.changed_files = changed;
    for (let page = 1; page <= 30; page += 1) routes[`${R}/pulls/19/files?per_page=100&page=${page}`] = ok(full);
    const r = await run({ commits: [{ sha: m, files: [] }], routes });
    assert.equal(r.exitCode, code, `${changed}: ${r.out}`);
    assert.equal(r.fetch.requests.filter((q) => q.path.includes('/pulls/19/files')).length, 30);
    if (code) assert.match(r.out, /could not list every file of pull request #19/);
    else assert.deepEqual(r.lines, [`${m.slice(0, 7)} PR #19 publisher ed-example: Editor — within rights`]);
  }
});

test('the synthetic PR fixtures read like GitHub: the list lacks merged_by, pulls/{n} has it', async () => {
  const m = sha('9');
  const pulls = fixture('commit-pulls.json').map((p) => ({ ...p, merge_commit_sha: m }));
  assert.equal('merged_by' in pulls[0], false);
  const r = await run({
    commits: [{ sha: m, files: ['content/projects/vehicle.md'] }],
    routes: {
      [`${R}/commits/${m}/pulls`]: ok(pulls),
      [`${R}/pulls/7`]: ok({ ...fixture('pull.json'), merge_commit_sha: m }),
      [`${R}/pulls/7/files?per_page=100&page=1`]: ok(fixture('pr-files-page.json')),
      ...perm('ed-example', asLogin(WRITE, 'ed-example')),
    },
  });
  assert.equal(r.exitCode, 0, r.out);
  assert.deepEqual(r.lines, [`${m.slice(0, 7)} PR #7 publisher ed-example: Editor — within rights`]);
});

test('every API call is counted and logged, and the token goes as a bearer header', async () => {
  const a = sha('a'); const b = sha('b');
  const r = await run({
    commits: [{ sha: a, files: ['js/app.js'] }, { sha: b, files: ['css/site.css'] }],
    routes: { ...noPulls(a), ...noPulls(b), ...perm('desert-mango-robotics', ADMIN) },
  });
  assert.equal(r.exitCode, 0, r.out);
  assert.equal(r.apiCalls, 3); // two PR lookups, one (cached) permission read
  assert.equal(r.apiCalls, r.fetch.requests.length);
  assert.equal(r.logged.filter((l) => /^api \d+: GET /.test(l)).length, 3);
  assert.match(r.summary, /GitHub API calls: 3/);
  for (const q of r.fetch.requests) {
    assert.equal(q.method, 'GET');
    assert.equal(q.headers.Authorization, 'Bearer <test-token>');
  }
});

test('an empty push (BEFORE..AFTER lists no commits) passes with nothing to judge', async () => {
  const r = await run({ commits: [], routes: {} });
  assert.equal(r.exitCode, 0);
  assert.equal(r.apiCalls, 0);
});

test('output lines are one line each: a file name holding a newline cannot forge an annotation', () => {
  assert.equal(oneLine('plain'), 'plain');
  assert.equal(oneLine('a\nb%c\r'), 'a%0Ab%25c%0D');
  const forged = `${ERROR_PREFIX}x content/evil.md\n::warning title=rights-audit: unjudged::fake`;
  const out = oneLine(forged);
  assert.ok(out.startsWith(ERROR_PREFIX), out);
  assert.doesNotMatch(out, /\n/);
  assert.ok(out.includes('%0A::warning title=rights-audit: unjudged::fake'), out);
});

// ------------------------------------------------------- rights.yml ---

test('rights.yml: the job, its guard and permissions, and the BEFORE-copy / bootstrap / role-only branches', () => {
  const y = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'rights.yml'), 'utf8');
  const code = y.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.match(code, /^name: rights$/m);
  assert.match(code, /^on:\n {2}push:\n {4}branches: \[main\]$/m);
  const job = /^jobs:\n {2}([a-z-]+):\n {4}name: ([a-z-]+)$/m.exec(code);
  assert.ok(job, 'jobs: <id>: name: <name>');
  assert.equal(job[1], C.AUDIT_CHECK_NAME);
  assert.equal(job[2], C.AUDIT_CHECK_NAME);
  assert.match(code, /^ {4}if: github\.actor != 'github-actions\[bot\]'$/m);
  // read-only, at the top level and on the job
  assert.match(code, /^permissions:\n {2}contents: read\n {2}pull-requests: read$/m);
  assert.match(code, /^ {4}permissions:\n {6}contents: read\n {6}pull-requests: read$/m);
  assert.doesNotMatch(code, /: write/);
  const derive = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'derive.yml'), 'utf8');
  const checkout = /uses: (actions\/checkout@[0-9a-f]{40})/.exec(derive)[1];
  assert.ok(code.includes(`uses: ${checkout}`), 'the same SHA-pinned checkout as derive.yml');
  assert.match(code, /fetch-depth: 0/);
  assert.match(code, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(code, /BEFORE: \$\{\{ github\.event\.before \}\}/);
  assert.match(code, /AFTER: \$\{\{ github\.sha \}\}/);
  assert.match(code, /FORCED: \$\{\{ github\.event\.forced \}\}/);
  assert.match(code, /set -euo pipefail/);
  // abnormal: forced, all zeros, unfetchable
  assert.match(code, /"\$FORCED" = "true"/);
  assert.match(code, /0{40}/);
  assert.match(code, /git cat-file -e "\$BEFORE\^\{commit\}"/);
  // the BEFORE copies judge
  assert.ok(code.includes('git show "$BEFORE:tools/rights_audit.mjs" > "$RUNNER_TEMP/audit/tools/rights_audit.mjs"'));
  assert.ok(code.includes('git show "$BEFORE:js/cms-core.js" > "$RUNNER_TEMP/audit/js/cms-core.js"'));
  assert.match(code, /echo "bootstrap: judged by the pushed audit code"/);
  // the abnormal path asks GitHub from the shell (the job token), never pushed code
  assert.match(code, /role=\$\(gh api "repos\/\$GITHUB_REPOSITORY\/collaborators\/\$GITHUB_ACTOR\/permission" --jq \.role_name/);
  assert.match(code, /^ {14}admin\|maintain\)$/m);
  assert.doesNotMatch(code, /--role-only/);
  assert.ok(code.includes("main's history was rewritten or the audit could not read the previous commit"));
  assert.match(code, /^ {10}node "\$RUNNER_TEMP\/audit\/tools\/rights_audit\.mjs"$/m);
  // ONE shell step after the checkout
  assert.equal((code.match(/^ {6}- /gm) || []).length, 2);
});

/* The workflow's one shell step, run for real (bash + a scratch git repo),
   with a stub `node` that records how it was called and a stub `gh` that
   answers the permission read with ROLE (a role_name, or 'FAIL' for a failed
   read). Pins A11: forced push by an Editor -> red; an unreadable BEFORE ->
   red for an Editor; all zeros -> red for an Editor; an Admin passes those;
   on every abnormal path NO node (no pushed code) runs — the shell asks gh;
   bootstrap only when the audit is missing at a readable BEFORE; otherwise
   the BEFORE copy judges. */
function runStep({ before, forced = 'false', role = 'write', setup }) {
  const y = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'rights.yml'), 'utf8');
  const lines = y.split('\n');
  const at = lines.findIndex((l) => /^ {8}run: \|$/.test(l));
  assert.ok(at > 0, 'the step has a run: | block');
  const body = [];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() && !l.startsWith('          ')) break;
    body.push(l.slice(10));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rights-step-'));
  const repo = path.join(dir, 'repo');
  const tmp = path.join(dir, 'runner');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(repo); fs.mkdirSync(tmp); fs.mkdirSync(bin);
  const g = (...a) => {
    const r = spawn('git', a, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  g('init', '-q'); g('config', 'user.email', 'test@example.invalid'); g('config', 'user.name', 'test');
  const shas = setup({ repo, g, write: (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  } });
  const calls = path.join(dir, 'node-calls');
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho "$*" >> "${calls}"\nexit 0\n`);
  fs.chmodSync(path.join(bin, 'node'), 0o755);
  const ghCalls = path.join(dir, 'gh-calls');
  fs.writeFileSync(path.join(bin, 'gh'), role === 'FAIL'
    ? `#!/bin/sh\necho "$*" >> "${ghCalls}"\necho "gh: HTTP 404" >&2\nexit 1\n`
    : `#!/bin/sh\necho "$*" >> "${ghCalls}"\necho "${role}"\n`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  fs.writeFileSync(path.join(dir, 'step.sh'), body.join('\n'));
  const r = spawn('bash', [path.join(dir, 'step.sh')], {
    cwd: repo, encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: tmp, GITHUB_ACTOR: 'someone',
      GITHUB_REPOSITORY: 'desert-mango/hippocampus-docs',
      BEFORE: typeof before === 'function' ? before(shas) : before, FORCED: forced },
  });
  const called = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
  const gh = fs.existsSync(ghCalls) ? fs.readFileSync(ghCalls, 'utf8').trim().split('\n') : [];
  const copy = (rel) => (fs.existsSync(path.join(tmp, 'audit', rel)) ? fs.readFileSync(path.join(tmp, 'audit', rel), 'utf8') : null);
  const res = { status: r.status, out: r.stdout + r.stderr, called, gh, copy, tmp };
  return { ...res, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const twoCommits = ({ g, write }) => {
  write('tools/rights_audit.mjs', 'OLD AUDIT\n'); write('js/cms-core.js', 'OLD CORE\n');
  g('add', '-A'); g('commit', '-qm', 'before');
  const b = g('rev-parse', 'HEAD');
  write('tools/rights_audit.mjs', 'NEW AUDIT\n'); write('js/cms-core.js', 'NEW CORE\n');
  g('add', '-A'); g('commit', '-qm', 'after');
  return { before: b };
};
const bootstrapCommits = ({ g, write }) => {
  write('README', 'x\n'); g('add', '-A'); g('commit', '-qm', 'before');
  const b = g('rev-parse', 'HEAD');
  write('tools/rights_audit.mjs', 'NEW AUDIT\n'); write('js/cms-core.js', 'NEW CORE\n');
  g('add', '-A'); g('commit', '-qm', 'after');
  return { before: b };
};

test('rights.yml step, normal push: the BEFORE copy judges', () => {
  const r = runStep({ before: (s) => s.before, setup: twoCommits });
  try {
    assert.equal(r.status, 0, r.out);
    assert.equal(r.copy('tools/rights_audit.mjs'), 'OLD AUDIT\n');
    assert.equal(r.copy('js/cms-core.js'), 'OLD CORE\n');
    assert.deepEqual(r.called, [`${r.tmp}/audit/tools/rights_audit.mjs`]);
    assert.doesNotMatch(r.out, /bootstrap/);
  } finally { r.cleanup(); }
});

test('rights.yml step, bootstrap only when BEFORE is readable and lacks the audit', () => {
  const r = runStep({ before: (s) => s.before, setup: bootstrapCommits });
  try {
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /bootstrap: judged by the pushed audit code/);
    assert.equal(r.copy('tools/rights_audit.mjs'), 'NEW AUDIT\n');
    assert.deepEqual(r.called, [`${r.tmp}/audit/tools/rights_audit.mjs`]);
  } finally { r.cleanup(); }
});

for (const [label, opts] of [
  ['a forced push', { before: (s) => s.before, forced: 'true' }],
  ['an unreadable BEFORE', { before: 'deadbeef'.repeat(5) }],
  ['an all-zeros BEFORE', { before: '0'.repeat(40) }],
]) {
  test(`rights.yml step, ${label}: red for an Editor, pass for an Admin or Maintainer, never any node`, () => {
    for (const [role, status] of [['write', 1], ['read', 1], ['FAIL', 1], ['admin', 0], ['maintain', 0]]) {
      const r = runStep({ ...opts, role, setup: twoCommits });
      try {
        assert.equal(r.status, status, `${label} role ${role}: ${r.out}`);
        // the pusher's role comes from gh in the shell; NO pushed code runs (B1 of the ship review)
        assert.deepEqual(r.called, [], `node ran on the abnormal path: ${r.called.join('\n')}`);
        assert.deepEqual(r.gh, ['api repos/desert-mango/hippocampus-docs/collaborators/someone/permission --jq .role_name']);
        assert.equal(r.copy('tools/rights_audit.mjs'), null, 'no audit copy is made on the abnormal path');
        assert.doesNotMatch(r.out, /bootstrap/);
        if (status) assert.match(r.out, /::error title=rights-audit::main's history was rewritten or the audit could not read the previous commit/);
      } finally { r.cleanup(); }
    }
  });
}
