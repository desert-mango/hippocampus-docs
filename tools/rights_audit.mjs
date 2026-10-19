// Author: Kyle Nelson
// Project: https://hippocampus-docs.vercel.app/#/projects/docs-and-site
// Last substantive modification: 19 October 2026
// Affiliation: TUHH HippoCampus Robotics
// Purpose: Audit every push to main: was each change published by someone allowed to publish it?
/* The rights audit (per-project edit rights, plan D4 + A1, A7, A9-A13).

   GitHub lets any write collaborator merge or push to main; branch
   protection was declined. So the site's rule (js/cms-core.js: Admins and
   Maintainers publish everything, an Editor publishes only the story pages
   of projects they have commits in) is checked AFTER the fact, here, on
   every push to main (.github/workflows/rights.yml). A publish outside the
   rule turns the job red; the audit never writes anything to GitHub.

   The flow, in plain words:
     1. List the push's commits with local git:
        `git rev-list --reverse BEFORE..AFTER` (never the event payload).
     2. Read the rights as they were BEFORE the push, also with local git:
        `git show BEFORE:data/graph/contributors.json` and
        `git show BEFORE:data/projects.json`. A file that is missing or not
        JSON counts as "no data" (an Editor judged with no data is red, A7).
     3. For each commit, ask GitHub which pull requests contain it
        (GET commits/{sha}/pulls). A pull request CLAIMS the commit only when
        it is merged AND its merge commit is one of THIS push's commits
        (A12). A claimed commit's publisher is whoever merged that pull
        request (GET pulls/{n}, merged_by: the list answer lacks it), and the
        pull request is judged ONCE, on its net file list
        (GET pulls/{n}/files, page by page; A10, A13c). Every other commit is
        a direct push: its publisher is the pusher (GITHUB_ACTOR) and its
        files come from `git diff-tree --no-commit-id --name-only -r -m`.
     4. The publisher's role comes from
        GET collaborators/{login}/permission: role_name admin / maintain /
        write map to the permissions object roleFromPermissions reads (A1).
     5. The judgement is cms-core's own proposalRight (imported, never
        copied). Admin and Maintainer always pass. An Editor passes only when
        canPublish is true; anything else is "outside rights" and red.
     6. One resolved line per commit, e.g.
          0b09a6c PR #4 publisher someone: Editor — within rights
          1c91118 direct push publisher someone: Admin — outside rights: data/projects.json (project-facts)
        and a Markdown summary (a table, the API call count, the unjudged
        commits) for the job summary page.

   When GitHub fails:
     - the network fails or GitHub answers 5xx: that commit is UNJUDGED — a
       `::warning title=rights-audit: unjudged::` line, named in the summary.
       The run still passes only if no judged commit was outside rights.
     - 429, or a 403 that says rate limit: red (A12).
     - 401 / 403 / 404 (or any other failed read): red — "the audit could
       not read X — the audit itself is broken" (A1).

   `--role-only <login>` answers one question for the workflow's abnormal
   path (a forced push, an unreadable BEFORE; A11): is this login an Admin
   or Maintainer? Exit 0 yes, 3 no, 2 when the read failed.

   This file is run from a copy taken at BEFORE ($RUNNER_TEMP/audit/tools/,
   with js/cms-core.js beside it in $RUNNER_TEMP/audit/js/), so a push
   cannot change the code that judges it (A9). Only node's standard library.

     GITHUB_REPOSITORY=desert-mango/hippocampus-docs BEFORE=<sha> AFTER=<sha> \
       GITHUB_ACTOR=<login> GH_TOKEN=<token> node tools/rights_audit.mjs
     GH_TOKEN=<token> node tools/rights_audit.mjs --role-only <login>
*/
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const core = require('../js/cms-core.js');
const { roleFromPermissions, proposalRight, AUDIT_CHECK_NAME, UNJUDGED_TITLE, REPO_FULL, API_ROOT } = core;

const REPO_PATH = `/repos/${REPO_FULL}`;
const SHA_RE = /^[0-9a-f]{7,64}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 30; // GitHub lists at most 3000 files of a pull request
/* Every output line is one line: a file name or a GitHub string may hold a
   newline or a "%", and a newline could forge a "::warning" / "::error" /
   "::stop-commands" command of its own. The command prefix is ours; the rest
   is escaped the way GitHub escapes annotation data (%25, %0D, %0A). */
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
export function oneLine(s) {
  const m = /^(::[a-z-]+ title=[^:\r\n]*::)([\s\S]*)$/.exec(String(s));
  return m ? m[1] + escapeData(m[2]) : escapeData(s);
}
const ERROR = `::error title=${AUDIT_CHECK_NAME}::`;
const WARNING = `::warning title=${UNJUDGED_TITLE}::`;
const BROKEN = '— the audit itself is broken';

/* A read that went wrong. kind: 'unjudged' (network / 5xx: warn, the
   commit is not judged), 'rate' (rate limit: red), 'broken' (any other
   failed read: red). */
class ReadError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

/* A1: role_name -> the permissions object roleFromPermissions reads;
   `user.permissions` only when role_name is missing. */
export function roleFromPermissionDoc(doc) {
  const d = doc && typeof doc === 'object' ? doc : {};
  const user = d.user && typeof d.user === 'object' ? d.user : {};
  const roleName = typeof d.role_name === 'string' ? d.role_name
    : (typeof user.role_name === 'string' ? user.role_name : null);
  if (roleName === null) return roleFromPermissions(user.permissions);
  const map = { admin: { admin: true }, maintain: { maintain: true }, write: { push: true } };
  return roleFromPermissions(Object.prototype.hasOwnProperty.call(map, roleName) ? map[roleName] : {});
}

/* The one GitHub reader: GET only, counted, logged, every failure classed. */
function createReader({ fetch, env, log }) {
  const state = { calls: 0 };
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': `${REPO_FULL}-${AUDIT_CHECK_NAME}`,
  };
  if (env.GH_TOKEN) headers.Authorization = `Bearer ${env.GH_TOKEN}`;
  async function get(apiPath, what) {
    state.calls += 1;
    const n = state.calls;
    let res;
    try {
      res = await fetch(`${API_ROOT}${apiPath}`, { method: 'GET', headers, redirect: 'error' });
    } catch (err) {
      log(`api ${n}: GET ${apiPath} -> network failure (${err && err.message ? err.message : err})`);
      throw new ReadError('unjudged', `could not reach GitHub reading ${what} (network failure)`);
    }
    log(`api ${n}: GET ${apiPath} -> ${res.status}`);
    let text = '';
    try { text = await res.text(); } catch { text = ''; }
    const s = res.status;
    if (s >= 200 && s < 300) {
      try { return JSON.parse(text); } catch {
        throw new ReadError('broken', `the audit could not read ${what} (HTTP ${s}, not JSON) ${BROKEN}`);
      }
    }
    const remaining = res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-ratelimit-remaining') : null;
    if (s === 429 || (s === 403 && (remaining === '0' || /rate limit/i.test(text)))) {
      throw new ReadError('rate', `GitHub's rate limit stopped the audit reading ${what} (HTTP ${s})`);
    }
    if (s >= 500) throw new ReadError('unjudged', `GitHub failed reading ${what} (HTTP ${s})`);
    throw new ReadError('broken', `the audit could not read ${what} (HTTP ${s}) ${BROKEN}`);
  }
  return { get, state };
}

function repoProblem(env) {
  const repo = env.GITHUB_REPOSITORY || REPO_FULL;
  return repo === REPO_FULL ? null
    : `this audit is for ${REPO_FULL} only, not ${repo}`;
}

async function readRole(reader, login, cache) {
  const key = login.toLowerCase();
  if (!cache.has(key)) {
    cache.set(key, reader.get(`${REPO_PATH}/collaborators/${encodeURIComponent(login)}/permission`,
      `the role of ${login}`).then(roleFromPermissionDoc));
  }
  return cache.get(key);
}

/* -> {exitCode, role, apiCalls, lines} for `--role-only <login>`. */
export async function roleOnly({ fetch = globalThis.fetch, env = {}, login, log = () => {} } = {}) {
  const lines = [];
  const say = (s) => { lines.push(oneLine(s)); log(oneLine(s)); };
  const problem = repoProblem(env);
  if (problem) { say(`${ERROR}${problem}`); return { exitCode: 2, role: null, apiCalls: 0, lines }; }
  if (typeof login !== 'string' || !LOGIN_RE.test(login)) {
    say(`${ERROR}--role-only needs a GitHub login`);
    return { exitCode: 2, role: null, apiCalls: 0, lines };
  }
  const reader = createReader({ fetch, env, log });
  try {
    const role = roleFromPermissionDoc(await reader.get(`${REPO_PATH}/collaborators/${encodeURIComponent(login)}/permission`,
      `the role of ${login}`));
    const yes = role.key === 'admin' || role.key === 'maintain';
    say(`role-only ${login}: ${role.label} — ${yes ? 'may' : 'may not'} push past the audit's abnormal-push rule`);
    return { exitCode: yes ? 0 : 3, role, apiCalls: reader.state.calls, lines };
  } catch (err) {
    say(`${ERROR}${err.message}`);
    return { exitCode: 2, role: null, apiCalls: reader.state.calls, lines };
  }
}

function defaultGit(args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/* JSON of a file at BEFORE, or null when it is missing or not JSON. */
function jsonAt(git, before, file, log) {
  const r = git(['show', `${before}:${file}`]);
  if (r.status !== 0) { log(`${file} is missing at ${before.slice(0, 7)}: judged as no data`); return null; }
  try { return JSON.parse(r.stdout); } catch {
    log(`${file} at ${before.slice(0, 7)} is not JSON: judged as no data`);
    return null;
  }
}

const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

function verdictOf(role, login, files, rights, projects) {
  if (role.key === 'admin' || role.key === 'maintain') return { within: true, why: role.key, outside: [] };
  const right = proposalRight(role, login, files, rights, projects);
  return { within: right.canPublish === true, why: right.why, outside: right.outside || [] };
}

function verdictText(v) {
  if (v.within) return 'within rights';
  const named = v.outside.map((o) => `${o.file} (${o.kind})`).join(', ');
  return `outside rights: ${named || `(${v.why})`}`;
}

/* -> {exitCode, lines, summary, apiCalls}. Never throws for GitHub or git
   trouble: every failure is a line and an exit code. */
export async function audit({ fetch = globalThis.fetch, git = defaultGit, env = {}, log = () => {} } = {}) {
  const lines = [];
  const say = (s) => { lines.push(oneLine(s)); log(oneLine(s)); }; // resolved lines and annotations, one line each
  const note = (s) => log(s); // progress, log only
  const red = [];
  const fail = (msg) => { red.push(msg); say(`${ERROR}${msg}`); };
  const rows = [];
  const unjudged = [];
  const reader = createReader({ fetch, env, log });
  const finish = () => {
    const exitCode = red.length ? 1 : 0;
    return { exitCode, lines, summary: summaryOf(), apiCalls: reader.state.calls };
  };
  const { BEFORE: before = '', AFTER: after = '', GITHUB_ACTOR: actor = '' } = env;
  function summaryOf() {
    const out = [`## Rights audit (${AUDIT_CHECK_NAME})`, ''];
    out.push(`Push ${before ? `\`${String(before).slice(0, 7)}\`` : '?'}..${after ? `\`${String(after).slice(0, 7)}\`` : '?'}`
      + ` by ${actor || '?'}. Result: **${red.length ? 'RED' : 'pass'}**.`, '');
    if (rows.length) {
      out.push('| Commit | Published by | Publisher | Role | Verdict | Why | Files |', '|---|---|---|---|---|---|---|');
      for (const r of rows) {
        out.push(`| \`${r.sha7}\` | ${cell(r.via)} | ${cell(r.login)} | ${cell(r.role)} | ${cell(r.verdict)} | ${cell(r.why)} | ${cell(r.files)} |`);
      }
      out.push('');
    } else out.push('No commit was judged.', '');
    out.push(`GitHub API calls: ${reader.state.calls}`, '');
    if (unjudged.length) {
      out.push('Unjudged commits (GitHub could not be read; guided, not enforced):', '');
      for (const u of unjudged) out.push(`- \`${u.sha7}\`: ${cell(u.why)}`);
      out.push('');
    }
    if (red.length) {
      out.push('Why it is red:', '');
      for (const m of red) out.push(`- ${cell(m)}`);
      out.push('');
    }
    return out.join('\n');
  }

  const problem = repoProblem(env);
  if (problem) { fail(problem); return finish(); }
  if (!SHA_RE.test(before) || /^0+$/.test(before)) { fail(`BEFORE is not a commit sha (${JSON.stringify(before)})`); return finish(); }
  if (!SHA_RE.test(after)) { fail(`AFTER is not a commit sha (${JSON.stringify(after)})`); return finish(); }
  if (!LOGIN_RE.test(actor)) { fail(`GITHUB_ACTOR is not a GitHub login (${JSON.stringify(actor)})`); return finish(); }

  const listed = git(['rev-list', '--reverse', `${before}..${after}`]);
  if (listed.status !== 0) {
    fail(`could not list the push's commits with git rev-list ${before.slice(0, 7)}..${after.slice(0, 7)} ${BROKEN}`);
    return finish();
  }
  const commits = listed.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (commits.some((s) => !SHA_RE.test(s))) { fail(`git rev-list answered something that is not a sha ${BROKEN}`); return finish(); }
  if (!commits.length) { note('nothing to judge: the push lists no new commits'); return finish(); }
  const inPush = new Set(commits);
  note(`judging ${commits.length} commit(s) of ${before.slice(0, 7)}..${after.slice(0, 7)} pushed by ${actor}`);

  const rights = jsonAt(git, before, 'data/graph/contributors.json', log);
  const projects = jsonAt(git, before, 'data/projects.json', log);
  const roles = new Map();
  const prs = new Map(); // number -> Promise<{login, role, verdict, files}>

  async function judgePull(pull) {
    const n = pull.number;
    if (!prs.has(n)) {
      prs.set(n, (async () => {
        const full = await reader.get(`${REPO_PATH}/pulls/${n}`, `pull request #${n}`);
        const login = full && full.merged_by && typeof full.merged_by.login === 'string' ? full.merged_by.login : '';
        if (!LOGIN_RE.test(login)) throw new ReadError('broken', `the audit could not read who merged pull request #${n} ${BROKEN}`);
        /* Page until a short page, or GitHub's 3000-file cap (30 full
           pages). `changed_files` from pulls/{n} tells a PR of exactly 3000
           files from a bigger one: a list shorter than it is incomplete, and
           an incomplete list is never judged (red, not a silent pass). */
        const files = [];
        for (let page = 1; page <= MAX_PAGES; page += 1) {
          const rowsOf = await reader.get(`${REPO_PATH}/pulls/${n}/files?per_page=${PAGE_SIZE}&page=${page}`,
            `the files of pull request #${n}`);
          if (!Array.isArray(rowsOf)) throw new ReadError('broken', `the audit could not read the files of pull request #${n} (not a list) ${BROKEN}`);
          files.push(...rowsOf);
          if (rowsOf.length < PAGE_SIZE) break;
        }
        const total = full.changed_files;
        const capped = files.length >= MAX_PAGES * PAGE_SIZE;
        if ((Number.isInteger(total) && total > files.length) || (capped && !Number.isInteger(total))) {
          throw new ReadError('broken', `the audit could not list every file of pull request #${n} `
            + `(${files.length} listed${Number.isInteger(total) ? ` of ${total}` : ''}) ${BROKEN}`);
        }
        const role = await readRole(reader, login, roles);
        return { login, role, files, verdict: verdictOf(role, login, files, rights, projects) };
      })());
    }
    return prs.get(n);
  }

  for (const sha of commits) {
    const sha7 = sha.slice(0, 7);
    try {
      const pulls = await reader.get(`${REPO_PATH}/commits/${sha}/pulls`, `the pull requests of ${sha7}`);
      if (!Array.isArray(pulls)) throw new ReadError('broken', `the audit could not read the pull requests of ${sha7} (not a list) ${BROKEN}`);
      const claim = pulls.find((p) => p && typeof p === 'object' && Number.isInteger(p.number) && p.number > 0
        && typeof p.merged_at === 'string' && p.merged_at && inPush.has(p.merge_commit_sha));
      let via; let judged;
      if (claim) {
        via = `PR #${claim.number}`;
        judged = await judgePull(claim);
      } else {
        via = 'direct push';
        const diff = git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', sha]);
        if (diff.status !== 0) throw new ReadError('broken', `could not list the files of ${sha7} with git diff-tree ${BROKEN}`);
        const files = [...new Set(diff.stdout.split('\n').map((s) => s.trim()).filter(Boolean))];
        const role = await readRole(reader, actor, roles);
        judged = { login: actor, role, files, verdict: verdictOf(role, actor, files, rights, projects) };
      }
      const { login, role, verdict } = judged;
      const fileNames = judged.files.map((f) => (typeof f === 'string' ? f : f && f.filename)).filter(Boolean);
      say(`${sha7} ${via} publisher ${login}: ${role.label} — ${verdictText(verdict)}`);
      rows.push({ sha7, via, login, role: role.label, verdict: verdict.within ? 'within rights' : 'OUTSIDE rights',
        why: verdict.why, files: verdict.within ? `${fileNames.length} file(s)` : verdict.outside.map((o) => `${o.file} (${o.kind})`).join(', ') || `(${verdict.why})` });
      if (!verdict.within) {
        red.push(`${sha7} ${via}: ${login} (${role.label}) published outside their rights`);
        say(`${ERROR}${sha7} ${via}: ${login} (${role.label}) published outside their rights: ${verdictText(verdict).replace(/^outside rights: /, '')}`);
      }
    } catch (err) {
      if (!(err instanceof ReadError)) throw err;
      if (err.kind === 'unjudged') {
        unjudged.push({ sha7, why: err.message });
        say(`${WARNING}${sha7} ${err.message}`);
        rows.push({ sha7, via: '?', login: '?', role: '?', verdict: 'unjudged', why: err.message, files: '' });
        continue;
      }
      fail(err.message);
      note(`stopped: the remaining commits are not judged because the run is already red`);
      return finish();
    }
  }
  if (unjudged.length) note(`${unjudged.length} commit(s) unjudged (GitHub unreachable); the run passes only if nothing judged was outside rights`);
  note(red.length ? 'rights audit: RED' : 'rights audit: pass');
  return finish();
}

/* The command line. -> the exit code. */
export async function main({ argv = process.argv.slice(2), env = process.env, fetch = globalThis.fetch, git = defaultGit,
  stdout = (s) => process.stdout.write(`${s}\n`), appendFile = (p, s) => fs.appendFileSync(p, s) } = {}) {
  if (argv[0] === '--role-only') {
    const res = await roleOnly({ fetch, env, login: argv[1], log: stdout });
    return res.exitCode;
  }
  if (argv.length) { stdout(`${ERROR}unknown arguments: ${argv.join(' ')}`); return 2; }
  const res = await audit({ fetch, git, env, log: stdout });
  if (env.GITHUB_STEP_SUMMARY) appendFile(env.GITHUB_STEP_SUMMARY, `${res.summary}\n`);
  else stdout(res.summary);
  stdout(`GitHub API calls: ${res.apiCalls}`);
  return res.exitCode;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stdout.write(`${ERROR}the audit crashed: ${err && err.stack ? err.stack : err}\n`);
    process.exitCode = 1;
  });
}
