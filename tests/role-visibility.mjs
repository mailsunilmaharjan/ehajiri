/* Role test: who sees which Leave / Office Visit applications, and what they
 * may do with them. Runs in a real browser against a built frontend with a
 * fake API and made-up staff - it never touches a database or a live site.
 *
 *   npm run test:roles              build into a temporary folder, then test
 *   npm run test:roles -- dist      test an already built folder
 *
 * `npm run build` runs this first (the "prebuild" script) and stops, leaving
 * the live dist/ untouched, if any role fails.
 *
 * Needs Playwright from .claude/skills/run-ehajiri (npm install there, then
 * `npx playwright install chromium`). On a machine without it the test is
 * SKIPPED with a warning.
 *
 * If you change a role rule on purpose, update EXPECTED below in the same change.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = (why) => {
  console.warn(`\n*** ROLE TEST SKIPPED - NOTHING WAS CHECKED: ${why}\n`);
  process.exit(0);
};

let chromium;
try {
  ({ chromium } = createRequire(path.join(ROOT, '.claude/skills/run-ehajiri/package.json'))('playwright'));
} catch {
  skip('Playwright is not installed in .claude/skills/run-ehajiri');
}

/* ───────── made-up company ───────── */
const ME = 1;               // the person logged in
const OTHER_RECO = 5;       // another recommender
const APPROVER = 9;
const emp = (id, fullName, role, branch, department) =>
  ({ id, employeeId: String(1000 + id), fullName, username: 'u' + id, role, branch, department, active: true });
// One application each. "Assigned Staff" names ME as recommender; all others name someone else.
const PEOPLE = [
  { id: ME, name: 'Own Login',          branch: 'Main',  department: 'Sales'  },
  { id: 2,  name: 'Same Dept Staff',    branch: 'Main',  department: 'Sales'  },
  { id: 3,  name: 'Assigned Staff',     branch: 'Main',  department: 'Sales'  },
  { id: 4,  name: 'Other Dept Staff',   branch: 'Main',  department: 'Stores' },
  { id: 6,  name: 'Other Branch Staff', branch: 'Other', department: 'Sales'  },
  { id: 7,  name: 'Blank Dept Staff',   branch: 'Main',  department: ''       },
];
const records = PEOPLE.map((p, i) => ({
  id: i + 1, employeeId: p.id, leaveTypeCode: 'CL', fromDate: `2026-01-0${i + 1}`, toDate: `2026-01-0${i + 1}`, days: 1,
  status: 'pending', appliedDate: '2026-01-01', recoId: p.id === 3 ? ME : OTHER_RECO, approvalId: APPROVER,
  recommendedBy: null, approvedBy: null,
  purpose: 'Meeting', location: 'Office', description: 'x', reason: 'x', visitType: 'National',
}));
const assignments = Object.fromEntries([2, 3].map(id => [id, { reco: [String(ME), String(OTHER_RECO)], approval: [String(APPROVER)] }]));

/* ───────── the rules being protected ───────── */
const ALL = PEOPLE.map(p => p.name);
const BRANCH = ALL.filter(n => n !== 'Other Branch Staff');
const DEPT = ['Own Login', 'Same Dept Staff', 'Assigned Staff'];
const OWN = ['Own Login'];
const coverage = { coverageDepartments: [{ department: 'Sales', branch: 'Main' }] };
// edit: what Edit does on an application that does not name this user
const EXPECTED = [
  { who: 'Admin',                     role: 'admin',              sees: ALL,    edit: 'status editable', del: true },
  { who: 'Branch Manager',            role: 'branchManager',      sees: BRANCH, edit: 'status locked',   del: true },
  { who: 'Branch Area Manager',       role: 'branchAreaManager',  sees: BRANCH, edit: 'status locked',   del: true, extra: { coverageBranches: ['Main'] } },
  { who: 'Department Head',           role: 'departmentHead',     sees: DEPT,   edit: 'blocked',         del: false },
  { who: 'Department Incharge',       role: 'departmentIncharge', sees: DEPT,   edit: 'blocked',         del: false, extra: coverage },
  { who: 'Employee',                  role: 'employee',           sees: OWN },
  { who: 'Dept Head, no department',  role: 'departmentHead',     sees: OWN,    extra: { department: '' } },
];
const PAGES = [['/leave', 'Leave'], ['/office-visit', 'Office Visit']];

/* ───────── build + serve ───────── */
let temp = null;
let dist = process.argv[2] ? path.resolve(ROOT, process.argv[2]) : null;
if (!dist) {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ehajiri-roletest-'));
  dist = temp;
  console.log('Role test: building into a temporary folder...');
  const built = spawnSync(process.execPath,
    [path.join(ROOT, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', dist, '--emptyOutDir', '--logLevel', 'error'],
    { cwd: ROOT, stdio: 'inherit' });
  if (built.status !== 0) { console.error('Role test: the build failed.'); process.exit(1); }
}
if (!fs.existsSync(path.join(dist, 'index.html'))) { console.error(`Role test: no index.html in ${dist}`); process.exit(1); }

const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  let file = path.join(dist, decodeURIComponent(req.url.split('?')[0]));
  if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const cleanup = () => { server.close(); if (temp) fs.rmSync(temp, { recursive: true, force: true }); };

let browser;
try {
  browser = await chromium.launch();
} catch (e) {
  cleanup();
  if (/Executable doesn't exist/.test(e.message)) skip('the Playwright browser is not installed (npx playwright install chromium)');
  throw e;
}

/* ───────── checks ───────── */
async function checkPage(spec, route) {
  const me = { ...emp(ME, 'Own Login', spec.role, 'Main', 'Sales'), ...spec.extra };
  const employees = [
    me,
    ...PEOPLE.slice(1).map(p => emp(p.id, p.name, 'employee', p.branch, p.department)),
    emp(OTHER_RECO, 'Other Recommender', 'branchManager', 'Elsewhere', 'Office'),
    emp(APPROVER, 'Approver Person', 'admin', 'Elsewhere', 'Office'),
  ];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const problems = [];
  page.on('pageerror', e => problems.push('page error: ' + e.message));
  try {
    // Nothing leaves this machine: only the local server and the fake API answer.
    await page.route(url => url.hostname !== '127.0.0.1', r => r.abort());
    await page.route('**/api/**', r => {
      const p = new URL(r.request().url()).pathname.replace(/^\/api/, '');
      let body = [];
      if (p === '/employees') body = employees;
      else if (p === '/leaves' || p === '/visits') body = records;
      else if (p === '/reco-approval') body = assignments;
      else if (p === '/license/status') body = { licensed: true, expired: false };
      else if (p === '/auth/me') body = me;
      else if (p.startsWith('/settings') || p.startsWith('/license') || p.startsWith('/app-info')) body = {};
      r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.addInitScript(u => {
      localStorage.setItem('auth_token', 'role-test');
      localStorage.setItem('current_user', JSON.stringify(u));
    }, me);
    await page.goto(`http://127.0.0.1:${server.address().port}${route}`);

    const rowOf = name => page.locator('tr.dg-row', { hasText: name }).first();
    await rowOf('Own Login').waitFor({ timeout: 20000 });
    await page.waitForTimeout(1200);          // let late data settle, so extra rows are caught too

    // 1. which applications are listed
    const seen = [];
    for (const name of ALL) if (await page.locator('tr.dg-row', { hasText: name }).count()) seen.push(name);
    const missing = spec.sees.filter(n => !seen.includes(n));
    const extra = seen.filter(n => !spec.sees.includes(n));
    if (missing.length) problems.push('missing: ' + missing.join(', '));
    if (extra.length) problems.push('should be hidden: ' + extra.join(', '));

    // 2. what can be done with another person's application
    if (spec.edit && !missing.length) {
      const panel = page.locator('div[style*="width: 440px"]');
      const decide = panel.locator('button', { hasText: /👍|✓\s*Approve/ });
      const openPanel = async (name) => {
        await rowOf(name).getByText(name).first().click();
        await panel.getByText(name).first().waitFor({ timeout: 5000 });
      };
      const closePanel = async () => { await page.keyboard.press('Escape'); await panel.waitFor({ state: 'detached', timeout: 5000 }); };

      await openPanel('Assigned Staff');
      if (!(await decide.count())) problems.push('assigned recommender has no Recommend button');
      await closePanel();
      await openPanel('Same Dept Staff');
      if (await decide.count()) problems.push('Recommend/Approve shown on an application assigned to someone else');
      await closePanel();

      await rowOf('Same Dept Staff').click({ button: 'right' });
      await page.locator('.dg-ctx-menu').getByText(/Edit/).first().click();
      await page.waitForTimeout(600);
      const status = page.locator('.modal select', { has: page.locator('option[value="rejected"]') });
      const edit = !(await status.count()) ? 'blocked' : (await status.first().isDisabled()) ? 'status locked' : 'status editable';
      if (edit !== spec.edit) problems.push(`Edit on others: expected "${spec.edit}", got "${edit}"`);
      if (edit !== 'blocked') await page.locator('.modal-close').first().click();
      if (await panel.count()) await closePanel();

      await rowOf('Same Dept Staff').locator('input[type="checkbox"]').check();
      await page.waitForTimeout(400);
      const del = (await page.locator('button.btn-outline', { hasText: /Delete \(1\)/ }).count()) > 0;
      if (del !== spec.del) problems.push(`Delete button on others: expected ${spec.del ? 'shown' : 'hidden'}, got ${del ? 'shown' : 'hidden'}`);
    }
  } catch (e) {
    problems.push(e.message.split('\n')[0]);
  }
  if (problems.length) {
    const file = path.join(os.tmpdir(), `ehajiri-roletest-${(spec.who + route).replace(/[^a-z0-9]+/gi, '-')}.png`);
    await page.screenshot({ path: file }).then(() => problems.push('screenshot: ' + file)).catch(() => {});
  }
  await page.close();
  return problems;
}

let failed = 0;
try {
  for (const spec of EXPECTED) {
    for (const [route, title] of PAGES) {
      const problems = await checkPage(spec, route);
      console.log(`${problems.length ? 'FAIL' : 'pass'}  ${spec.who} - ${title}`);
      for (const p of problems) console.log('        ' + p);
      if (problems.length) failed++;
    }
  }
} finally {
  await browser.close();
  cleanup();
}
console.log(failed
  ? `\nRole test FAILED: ${failed} of ${EXPECTED.length * PAGES.length} checks. The live build was not changed.`
  : `\nRole test passed: ${EXPECTED.length * PAGES.length} checks.`);
process.exit(failed ? 1 : 0);
