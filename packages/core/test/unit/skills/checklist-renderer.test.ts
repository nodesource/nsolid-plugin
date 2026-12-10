import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const rendererPath = path.resolve(here, '../../../../../skill-assets/render-checklist-report.cjs')
const fixturesDir = path.resolve(here, '../../fixtures/checklist-run')
const {
  firstSentence,
  formatScoreLine,
  renderChecklistReport
} = require(rendererPath) as {
  firstSentence: (value: unknown) => string
  formatScoreLine: (entry: Record<string, any>) => string
  renderChecklistReport: (runDir: string) => Promise<{
    markdown: string
    reportPath: string
    run: Record<string, any>
    summary: string
  }>
}

const tempRoots: string[] = []

async function makeRunDir (options: { stamp?: string } = {}): Promise<{ root: string, runDir: string, stamp: string }> {
  // The renderer resolves the run directory with realpath, so compare against the resolved
  // path too: macOS's tmpdir is under the /var -> /private/var symlink, and Windows's can be
  // an 8.3 short name (RUNNER~1).
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'checklist-renderer-')))
  tempRoots.push(root)
  const stamp = options.stamp || '2026-10-23T15-00-00-000Z'
  const runDir = path.join(root, '.nsolid', 'checklist', 'runs', stamp)
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 })
  await fs.cp(fixturesDir, runDir, { recursive: true })
  return { root, runDir, stamp }
}

async function readJson (file: string): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function writeJson (file: string, value: unknown): Promise<void> {
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

function runCli (runDir: string) {
  return spawnSync(process.execPath, [rendererPath, runDir], { encoding: 'utf8' })
}

async function reportFiles (runDir: string): Promise<string[]> {
  const names = await fs.readdir(runDir)
  return names.filter(name => name.startsWith('checklist-audit-'))
}

after(async () => {
  for (const root of tempRoots) await fs.rm(root, { recursive: true, force: true })
})

test('report renders the sections in the design order', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.deepEqual(result.markdown.match(/^## .+$/gm), [
    '## Production readiness: critical gaps present',
    '## Verified — Source',
    '## Needs execution',
    '## Verified — Live',
    '## Live signal missing',
    '## Not checked live',
    '## Self-attested',
    '## Deployed vulnerabilities and the lockfile',
    '## What N|Solid would additionally verify',
    '## Alerts N|Solid can host',
    '## Not applicable',
    '## Carried forward'
  ])
  assert.ok(result.markdown.indexOf('### Critical gaps (4)') < result.markdown.indexOf('## Verified — Source'))
  assert.match(result.markdown, /^---$/m)
  assert.match(result.markdown, /applicability\.yaml/)
  assert.match(result.markdown, /runs\/\.gitignore/)
})

test('disagreements are counted in the scope line and listed before Not applicable', async () => {
  const { runDir } = await makeRunDir()
  const run = await readJson(path.join(runDir, 'run.json'))
  run.disagreements = [
    {
      question: 'applies_if:security-posture.multi-tenant-data-isolation-verified',
      answers: [
        { group: 'security', answer: 'yes', evidence: 'the tenant middleware scopes every query' },
        { group: 'delivery', answer: 'no', evidence: 'the shared schema has no tenant column' }
      ]
    },
    {
      question: 'applies_if:security-posture.http-header-hardening',
      answers: [
        { group: 'security', answer: 'yes', evidence: 'helmet is registered' },
        { group: 'operations', answer: 'no', evidence: 'the edge proxy strips it' }
      ]
    }
  ]
  await writeJson(path.join(runDir, 'run.json'), run)

  const result = await renderChecklistReport(runDir)
  assert.match(result.summary, /^Kept in scope, the groups disagreed: the service is multi-tenant, the service serves HTTP responses\.$/m)
  const section = result.markdown.split('## Answered differently by two groups')[1].split('## Not applicable')[0]
  assert.match(section, /^- the service is multi-tenant$/m)
  assert.match(section, /^ {2}- security: yes — the tenant middleware scopes every query$/m)
  assert.match(section, /^ {2}- delivery: no — the shared schema has no tenant column$/m)
  assert.match(section, /^- the service serves HTTP responses$/m)
  assert.ok(result.markdown.indexOf('## Answered differently by two groups') < result.markdown.indexOf('## Not applicable'))

  run.disagreements = Array.from({ length: 4 }, (_, index) => ({
    question: `applies_if:extra-section.extra-item-${index}`,
    answers: [
      { group: 'security', answer: 'yes', evidence: 'one reading' },
      { group: 'operations', answer: 'no', evidence: 'another reading' }
    ]
  }))
  await writeJson(path.join(runDir, 'run.json'), run)
  const counted = await renderChecklistReport(runDir)
  assert.match(counted.summary, /^Kept in scope, the groups disagreed: 4 questions, listed in the report\.$/m)
  for (let index = 0; index < 4; index++) {
    assert.match(counted.markdown, new RegExp(`^- extra-section\\.extra-item-${index}$`, 'm'))
  }
})

test('a carried verdict uses its own group for Verified — Source', async () => {
  const { runDir } = await makeRunDir()
  const operationsFile = path.join(runDir, 'verdicts', 'operations.json')
  const operations = await readJson(operationsFile)
  const carried = operations.verdicts.find((entry: Record<string, any>) => {
    return entry.id === 'incident-response-disaster-recovery.post-incident-reviews-blameless-with-tracked-actions'
  })
  operations.verdicts = operations.verdicts.filter((entry: Record<string, any>) => entry.id !== carried.id)
  await writeJson(operationsFile, operations)
  await writeJson(path.join(runDir, 'verdicts', 'carried.json'), {
    group: 'operations',
    verdicts: [{ ...carried, group: 'security' }]
  })

  const result = await renderChecklistReport(runDir)
  const verified = result.markdown.split('## Verified — Source')[1].split('## Needs execution')[0]
  const security = verified.split('### security')[1].split('###')[0]
  const operationsSection = verified.split('### operations')[1].split('###')[0]
  assert.match(security, /incident-response-disaster-recovery\.post-incident-reviews-blameless-with-tracked-actions/)
  assert.doesNotMatch(operationsSection, /incident-response-disaster-recovery\.post-incident-reviews-blameless-with-tracked-actions/)
  assert.match(result.markdown.split('## Carried forward')[1], /post-incident-reviews-blameless-with-tracked-actions/)
})

test('the alerts section lists failures N|Solid can host and excludes the rest', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  const alerts = result.markdown.split('## Alerts N|Solid can host')[1].split('## Not applicable')[0]
  assert.match(alerts, /`ns-manage-alerts`/)
  assert.match(alerts, /security-posture\.redos-algorithmic-complexity-protection/)
  assert.match(alerts, /no alert rule watches event-loop delay for the service/)
  assert.match(alerts, /Runtime Metric \+ Alert — the same event-loop-delay\/ELU metric/)
  assert.doesNotMatch(alerts, /security-posture\.non-root-container-execution/)
  assert.doesNotMatch(alerts, /security-posture\.input-validation-on-every-boundary/)
  assert.ok(result.markdown.indexOf('## What N|Solid would additionally verify') < result.markdown.indexOf('## Alerts N|Solid can host'))

  const reportItemsFile = path.join(runDir, 'report-items.json')
  const reportItems = await readJson(reportItemsFile)
  const noSignalItem = reportItems.items.find((item: Record<string, any>) => {
    return item.id === 'security-posture.orphaned-handles-audited-for-unexplained-resources'
  })
  noSignalItem.observe.mechanisms = ['Runtime Metric + Alert']
  await writeJson(reportItemsFile, reportItems)
  const noSignal = await renderChecklistReport(runDir)
  const noSignalAlerts = noSignal.markdown.split('## Alerts N|Solid can host')[1].split('## Not applicable')[0]
  assert.match(noSignalAlerts, /security-posture\.orphaned-handles-audited-for-unexplained-resources/)

  for (const item of reportItems.items) delete item.observe
  await writeJson(reportItemsFile, reportItems)
  const withoutObserve = await renderChecklistReport(runDir)
  assert.doesNotMatch(withoutObserve.markdown, /## Alerts N|Solid can host/)
})

test('more than three exclusions are counted in the scope line, not listed', async () => {
  const { runDir } = await makeRunDir()
  const scope = await readJson(path.join(runDir, 'scope.json'))
  for (let index = 0; index < 4; index++) {
    scope.excluded.push({ id: `extra-section.extra-item-${index}`, question: `applies_if:extra-section.extra-item-${index}`, answer: 'no' })
  }
  await writeJson(path.join(runDir, 'scope.json'), scope)

  const result = await renderChecklistReport(runDir)
  const scopeLine = result.summary.split('\n').find(line => line.startsWith('Scope: '))
  assert.match(scopeLine ?? '', /Excluded on a strong signal: 6 conditions, listed under Not applicable in the report\.$/)
  assert.match(result.markdown, /extra-section\.extra-item-3/)
})

test('an unknown score name renders generically', async () => {
  assert.equal(
    formatScoreLine({
      name: 'observability',
      label: 'Observability',
      percent: 80,
      passed: 4,
      scored: 5,
      cap: null,
      notes: ['1 gap remains']
    }),
    'Observability: 80% (4/5 scored) · 1 gap remains'
  )
  assert.equal(
    formatScoreLine({ name: 'coverage', label: 'Coverage', percent: null, passed: 0, scored: 0, cap: null, notes: [] }),
    'Coverage: not scored this run (no items)'
  )

  const { runDir } = await makeRunDir()
  const score = await readJson(path.join(runDir, 'score.json'))
  score.scores.push({
    name: 'observability',
    label: 'Observability',
    percent: 80,
    passed: 4,
    scored: 5,
    cap: null,
    notes: ['1 gap remains']
  })
  await writeJson(path.join(runDir, 'score.json'), score)
  const result = await renderChecklistReport(runDir)
  assert.match(result.summary, /^Observability: 80% \(4\/5 scored\) · 1 gap remains$/m)
})

test('capped, uncapped and not-scored lines render from the score entries', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.match(result.summary, /^Live: 83% \(2\/3 scored\)$/m)
  assert.match(result.summary, /^Static: 49% \(38\/43 scored; capped at 49%\) · 1 need execution, 1 of them critical$/m)
  assert.match(result.summary, /^Self-attested: not scored this run \(1 need the team's confirmation\)$/m)
})

// Scoring model 2: a partial counts for half its weight in the static tier, and a critical one is
// listed apart from the critical gaps.
async function makePartialRun (live?: Record<string, any>): Promise<{ runDir: string, id: string }> {
  const { runDir } = await makeRunDir()
  const id = 'security-posture.rate-limiting-brute-force-prevention'
  const file = path.join(runDir, 'verdicts', 'security.json')
  const group = await readJson(file)
  const verdict = group.verdicts.find((entry: Record<string, any>) => entry.id === id)
  Object.assign(verdict, {
    outcome: 'partial',
    summary: 'the login route is limited; the password reset route is not',
    checks: [{ result: 'pass' }, { result: 'fail', note: 'password reset has no limit' }]
  })
  if (live) verdict.live = live
  await writeJson(file, group)
  const score = await readJson(path.join(runDir, 'score.json'))
  score.scoring_model = '2'
  const staticScore = score.scores.find((entry: Record<string, any>) => entry.name === 'static')
  Object.assign(staticScore, { passed: 37, partial: 1 })
  score.critical_partial = live ? [] : [{ id }]
  await writeJson(path.join(runDir, 'score.json'), score)
  return { runDir, id }
}

test('a partial verdict renders in the score line, the source table and apart from the critical gaps', async () => {
  const { runDir, id } = await makePartialRun()
  const result = await renderChecklistReport(runDir)

  assert.match(result.summary, /^Static: 49% \(37\/43 scored, 1 partly met at half weight; capped at 49%\)/m)
  for (const text of [result.summary, result.markdown]) {
    const section = text.split('### Critical items partly met (1)\n')[1]
    assert.ok(section, 'the critical partial list is rendered')
    assert.match(section, /^- security-posture\.rate-limiting-brute-force-prevention: the login route is limited; the password reset route is not$/m)
    assert.ok(text.indexOf('### Critical gaps (4)') < text.indexOf('### Critical items partly met (1)'))
  }
  assert.doesNotMatch(result.markdown.split('### Critical items partly met')[0], /rate-limiting-brute-force-prevention/)
  assert.match(result.markdown, /^\| `security-posture\.rate-limiting-brute-force-prevention` \| partial \| /m)
  assert.match(result.markdown.split('Partly met:\n')[1], /^- `security-posture\.rate-limiting-brute-force-prevention`/)
  assert.equal(result.run.items.find((item: Record<string, any>) => item.id === id).outcome, 'partial')
})

test('a live result that overrules a partial says the source check partly met it', async () => {
  const observed = { tools: ['query_metric'], observed_at: '2026-10-27T15:00:00Z', note: 'checked' }
  const confirmed = await renderChecklistReport((await makePartialRun({ status: 'confirmed', ...observed })).runDir)
  assert.match(confirmed.summary, /^Live overrules static: 1 item partly met the source check but N\|Solid confirmed the control live, so it scores as a pass\.$/m)

  // The fixture already has a pass with no signal.
  const unseen = await renderChecklistReport((await makePartialRun({ status: 'no-signal', ...observed })).runDir)
  assert.match(unseen.summary, /^Live overrules static: 2 items passed or partly met the source check but N\|Solid saw no signal from the app, so they score as a fail\.$/m)
  assert.match(unseen.markdown, /^- `security-posture\.rate-limiting-brute-force-prevention` — Source check partly met, scored as a fail: /m)
})

test('a note that already says "not scored this run" is not repeated', () => {
  assert.equal(
    formatScoreLine({ name: 'live', label: 'Live', percent: null, passed: 0, scored: 0, cap: null, notes: ['not scored this run: no live results'] }),
    'Live: not scored this run (no live results)'
  )
})

test('a malformed score entry stops the render instead of printing as not scored', async () => {
  const cases: Array<[Record<string, any>, RegExp]> = [
    [{ label: 'Static', percent: '49', passed: 1, scored: 2, cap: null, notes: [] }, /scores\[\d+\]\.percent must be null or a number from 0 to 100/],
    [{ label: 'Static', percent: 120, passed: 1, scored: 2, cap: null, notes: [] }, /scores\[\d+\]\.percent/],
    [{ label: 'Static', percent: 50, passed: 1.5, scored: 2, cap: null, notes: [] }, /scores\[\d+\]\.passed must be a whole number/],
    [{ percent: 50, passed: 1, scored: 2, cap: null, notes: [] }, /scores\[\d+\] needs a label or a name/]
  ]
  for (const [entry, message] of cases) {
    const { runDir } = await makeRunDir()
    const score = await readJson(path.join(runDir, 'score.json'))
    score.scores.push(entry)
    await writeJson(path.join(runDir, 'score.json'), score)
    await assert.rejects(renderChecklistReport(runDir), message)
    assert.deepEqual(await reportFiles(runDir), [])
  }
})

test('an empty live tier shows every N|Solid pitch and no correlation section', async () => {
  const { runDir } = await makeRunDir()
  await fs.rm(path.join(runDir, 'correlation.json'))
  const liveItems = await readJson(path.join(runDir, 'live-items.json'))
  const result = await renderChecklistReport(runDir)
  assert.doesNotMatch(result.markdown, /## Deployed vulnerabilities and the lockfile/)

  const section = result.markdown.split('## What N|Solid would additionally verify')[1].split('## Alerts N|Solid can host')[0]
  assert.match(section, /N\|Solid wasn't connected this run/)
  for (const item of liveItems.items) {
    assert.match(section, new RegExp(item.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(section, new RegExp(item.nodesource.pitch.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
})

test("a failure's description and an N|Solid pitch print only their first sentence", async () => {
  const { runDir } = await makeRunDir()
  await fs.rm(path.join(runDir, 'correlation.json'))
  const reportItems = await readJson(path.join(runDir, 'report-items.json'))
  reportItems.items.find((item: Record<string, any>) => item.id === 'security-posture.http-header-hardening').description =
    'Headers set in `app.use()` cover every route, e.g. HSTS. Without them a browser falls back to its defaults.'
  await writeJson(path.join(runDir, 'report-items.json'), reportItems)
  const liveItems = await readJson(path.join(runDir, 'live-items.json'))
  const live = liveItems.items[0]
  live.nodesource.pitch = 'N|Solid counts forced kills vs. clean exits per rollout. It also keeps the exit code.'
  await writeJson(path.join(runDir, 'live-items.json'), liveItems)

  const lines = (await renderChecklistReport(runDir)).markdown.split('\n')
  assert.ok(lines.includes('- `security-posture.http-header-hardening` — Headers set in `app.use()` cover every route, e.g. HSTS.'))
  assert.ok(lines.includes(`- \`${live.id}\` — N|Solid counts forced kills vs. clean exits per rollout.`))
  assert.ok(!lines.some(line => /falls back to its defaults|keeps the exit code/.test(line)))
})

test('firstSentence ends at the first sentence, not at a code span, an abbreviation or a version', () => {
  assert.equal(firstSentence('Uses `fs.readFileSync` here. Then more.'), 'Uses `fs.readFileSync` here.')
  assert.equal(firstSentence('Pick a linter, e.g. Biome, i.e. one tool. Then more.'), 'Pick a linter, e.g. Biome, i.e. one tool.')
  assert.equal(firstSentence('Answer within one month, per Art. 12(3); more for complex requests. Then more.'), 'Answer within one month, per Art. 12(3); more for complex requests.')
  assert.equal(firstSentence('Node.js 22.13 is out. Then more.'), 'Node.js 22.13 is out.')
  assert.equal(firstSentence('It flags "this update reads env vars." Reviewing behavior catches it.'), 'It flags "this update reads env vars."')
  assert.equal(firstSentence('**Runtime Metric + Alert.** Track it.'), 'Runtime Metric + Alert.')
  assert.equal(firstSentence('One sentence\nover two lines, no period'), 'One sentence over two lines, no period')
  assert.equal(firstSentence(undefined), '')
})

test('the lifecycle line appears only for a not-deployed service', async () => {
  const { runDir } = await makeRunDir()
  const first = await renderChecklistReport(runDir)
  assert.match(first.summary, /^Not yet deployed: operational items \(alerting, on-call, runbooks, backups\) count as gaps until it is\.$/m)

  const profile = await readJson(path.join(runDir, 'profile.json'))
  profile.lifecycle = 'deployed'
  await writeJson(path.join(runDir, 'profile.json'), profile)
  const second = await renderChecklistReport(runDir)
  assert.doesNotMatch(second.summary, /^Not yet deployed:/m)
})

test('regulatory tags are undetermined without a profile scope and offered ns-decision-records', async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'profile.json'), { lifecycle: 'deployed' })
  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /PCI-DSS \(undetermined\)/)
  assert.match(result.markdown, /Regulatory scope is not recorded/)
  assert.match(result.markdown, /`ns-decision-records`/)
})

test('regulatory tags follow the profile scope map', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /PCI-DSS \(in scope\)/)
  assert.match(result.markdown, /GDPR \(EU\) \(out of scope\)/)
  assert.match(result.markdown, /Cyber Resilience Act \(EU\) \(undetermined\)/)
  assert.doesNotMatch(result.markdown, /Regulatory scope is not recorded/)
})

test('correlation findings are grouped by match with the lockfile caveat', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /### same-version/)
  assert.match(result.markdown, /### other-version/)
  assert.match(result.markdown, /### not-in-lockfile/)
  assert.match(result.markdown, /GHSA-9c4x-5h2m-7v3q/)
  assert.match(result.markdown, /GHSA-2f8r-1k6w-4p9z/)
  assert.match(result.markdown, /GHSA-7m3d-8q5t-2n6v/)
  assert.match(result.markdown, /Lockfile packages the app doesn't load weren't checked/)
  assert.match(result.markdown, /`ns-audit-dependencies`/)
})

test('each correlated package shows how far N|Solid saw it get, installed-only ones too', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  const section = result.markdown.split('## Deployed vulnerabilities and the lockfile')[1].split('\n## ')[0]
  assert.equal(section.match(/^\| Advisory \| Severity \| Evidence \| Package \| Deployed \| Lockfile \|$/gm)?.length, 3)
  assert.match(section, /^\| GHSA-9c4x-5h2m-7v3q \| high \| running \| undici \| 6\.21\.0 \| 6\.21\.0 \|$/m)
  assert.match(section, /^\| GHSA-2f8r-1k6w-4p9z \| moderate \| loaded \| cookie \| 0\.6\.0 \| 0\.7\.2 \|$/m)
  assert.match(section, /^\| GHSA-7m3d-8q5t-2n6v \| low \| installed \| left-pad \| 1\.3\.0 \| not in the lockfile \|$/m)
})

test('runtime advisories and packages with no lockfile get groups of their own', async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'correlation.json'), {
    tenant: 'dev',
    app: 'demo-loadbalancer',
    observed_at: '2026-11-03T16:47:00Z',
    lockfile: null,
    findings: [
      { advisory: 'GHSA-jqcg-44mw-7w3h', severity: 'critical', package: 'proxy-addr', deployed_version: '2.0.7', lockfile_versions: [], match: 'no-lockfile' },
      { advisory: 'NODE-CORE-196', severity: 'high', package: 'node', deployed_version: '24.19.0', lockfile_versions: [], match: 'runtime' }
    ]
  })

  const result = await renderChecklistReport(runDir)
  const section = result.markdown.split('## Deployed vulnerabilities and the lockfile')[1].split('\n## ')[0]
  assert.deepEqual(section.match(/^### .+$/gm), ['### no-lockfile', '### runtime'])
  assert.match(section, /^No lockfile was found from the audited directory up to the git root, so no deployed package was checked against one\.$/m)
  // A correlation.json written without evidence shows it as unknown.
  assert.match(section, /^\| GHSA-jqcg-44mw-7w3h \| critical \| unknown \| proxy-addr \| 2\.0\.7 \| not checked \|$/m)
  assert.match(section, /^\| NODE-CORE-196 \| high \| unknown \| node \| 24\.19\.0 \| the Node\.js runtime \|$/m)
  assert.doesNotMatch(section, /^### other$/m)
})

test("a lockfile that couldn't be read is named, with the reason", async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'correlation.json'), {
    app: 'demo-loadbalancer',
    lockfile: 'package-lock.json',
    lockfile_error: "couldn't be parsed (Unexpected token '<' | `x`)",
    findings: [
      { advisory: 'GHSA-jqcg-44mw-7w3h', severity: 'critical', package: 'proxy-addr', deployed_version: '2.0.7', lockfile_versions: [], match: 'no-lockfile' }
    ]
  })

  const result = await renderChecklistReport(runDir)
  const line = result.markdown.split('\n').find(text => text.startsWith('`package-lock.json`'))
  assert.equal(line, "`package-lock.json` couldn't be parsed (Unexpected token '&lt;' \\| \\`x\\`), so no deployed package was checked against a lockfile.")
  assert.doesNotMatch(result.markdown, /No lockfile was found/)
})

test('findings the correlation skipped are counted by reason', async () => {
  const { runDir } = await makeRunDir()
  const correlation = await readJson(path.join(runDir, 'correlation.json'))
  correlation.skipped = [
    { advisory: 'GHSA-a', reason: 'resolved' },
    { advisory: 'GHSA-b', reason: 'resolved' },
    { advisory: 'GHSA-c', reason: 'other-app', app: 'demo-uiserver' },
    { advisory: 'GHSA-d', reason: 'no-package' }
  ]
  await writeJson(path.join(runDir, 'correlation.json'), correlation)

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^The listing also had 4 findings the correlation skipped: 2 resolved, 1 for another app, 1 naming no installed package\.$/m)
  assert.match(result.markdown, /### same-version/)
})

test('run.json records every in-scope item, the report path and complete status', async () => {
  const { runDir, stamp } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  const run = await readJson(path.join(runDir, 'run.json'))
  const scope = await readJson(path.join(runDir, 'scope.json'))
  const verdicts = (await Promise.all(
    (await fs.readdir(path.join(runDir, 'verdicts'))).map(name => readJson(path.join(runDir, 'verdicts', name)))
  )).flatMap(file => file.verdicts)
  const outcomeById = new Map(verdicts.map(verdict => [verdict.id, verdict.outcome]))

  assert.equal(run.status, 'complete')
  assert.equal(run.report, result.reportPath)
  assert.equal(path.basename(result.reportPath), `checklist-audit-${stamp}.md`)
  assert.equal(path.dirname(run.report), runDir)
  assert.equal(run.items.length, scope.items.length)
  for (let index = 0; index < scope.items.length; index++) {
    assert.deepEqual(run.items[index], {
      id: scope.items[index].id,
      hash: scope.items[index].hash,
      outcome: outcomeById.get(scope.items[index].id)
    })
  }
})

test('the chat summary on stdout matches the design shape and ends with the absolute report path', async () => {
  const { runDir } = await makeRunDir()
  const cli = runCli(runDir)
  assert.equal(cli.status, 0, cli.stderr)
  const lines = cli.stdout.trimEnd().split('\n')
  assert.equal(lines[0], '## Production readiness: critical gaps present')
  assert.equal(lines[1], '')
  assert.match(lines[2], /^Live: /)
  assert.match(lines[3], /^Static: /)
  assert.match(lines[4], /^Self-attested: /)
  assert.match(lines[5], /^Scope: 48 of 50 items apply\. Excluded on a strong signal: /)
  assert.match(lines[6], /^Kept in scope, unconfirmed: /)
  assert.match(lines[7], /^Not yet deployed: /)
  assert.match(lines[8], /^Live overrules static: 1 item passed the source check /)
  assert.equal(lines[9], '')
  assert.equal(lines[10], '### Critical gaps (4)')
  assert.match(lines[11], /^- secrets-management\.no-hardcoded-secrets: /)
  assert.equal(lines[15], '')
  const reportLine = lines[lines.length - 1]
  assert.match(reportLine, /^Full report: /)
  const reportPath = reportLine.slice('Full report: '.length)
  assert.ok(path.isAbsolute(reportPath))
  assert.ok(reportPath.startsWith(`${runDir}${path.sep}`))
  assert.equal(path.dirname(reportPath), runDir)
  assert.match(await fs.readFile(reportPath, 'utf8'), /^## Production readiness:/)
})

test('the saved report is 0o600 in a 0o700 run directory', { skip: process.platform === 'win32' }, async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.equal((await fs.stat(result.reportPath)).mode & 0o777, 0o600)
  assert.equal((await fs.stat(runDir)).mode & 0o777, 0o700)
})

test('an unsafe evidence path is rejected before anything is written', async () => {
  const { runDir } = await makeRunDir()
  const verdictFile = path.join(runDir, 'verdicts', 'security.json')
  const verdicts = await readJson(verdictFile)
  const verdict = verdicts.verdicts.find((entry: Record<string, any>) => entry.id === 'security-posture.http-header-hardening')
  verdict.evidence[0].path = '../outside.txt'
  await writeJson(verdictFile, verdicts)
  const before = await fs.readFile(path.join(runDir, 'run.json'), 'utf8')

  const cli = runCli(runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /security-posture\.http-header-hardening/)
  assert.match(cli.stderr, /evidence\[0\]\.path/)
  assert.match(cli.stderr, /must not contain a '\.\.' segment/)
  assert.equal(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'), before)
  assert.deepEqual(await reportFiles(runDir), [])
})

test('absolute and drive-letter evidence paths are rejected', async () => {
  const cases: Array<[string, RegExp]> = [
    ['/etc/passwd', /must not be absolute/],
    ['C:/secrets', /must not start with a drive letter/]
  ]
  for (const [unsafePath, expected] of cases) {
    const { runDir } = await makeRunDir()
    const verdictFile = path.join(runDir, 'verdicts', 'security.json')
    const verdicts = await readJson(verdictFile)
    const verdict = verdicts.verdicts.find((entry: Record<string, any>) => entry.id === 'security-posture.http-header-hardening')
    verdict.evidence[0].path = unsafePath
    await writeJson(verdictFile, verdicts)

    const cli = runCli(runDir)
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /security-posture\.http-header-hardening/)
    assert.match(cli.stderr, /evidence\[0\]\.path/)
    assert.match(cli.stderr, expected)
    assert.deepEqual(await reportFiles(runDir), [])
  }
})

test('an unsafe searched entry is rejected before anything is written', async () => {
  const { runDir } = await makeRunDir()
  const verdictFile = path.join(runDir, 'verdicts', 'operations.json')
  const verdicts = await readJson(verdictFile)
  const verdict = verdicts.verdicts.find((entry: Record<string, any>) => entry.id === 'incident-response-disaster-recovery.incident-response-runbook-exists-per-common-failure-mode')
  verdict.searched[0] = 'C:\\secrets'
  await writeJson(verdictFile, verdicts)
  const before = await fs.readFile(path.join(runDir, 'run.json'), 'utf8')

  const cli = runCli(runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /incident-response-disaster-recovery\.incident-response-runbook-exists-per-common-failure-mode/)
  assert.match(cli.stderr, /searched\[0\]/)
  assert.match(cli.stderr, /must not contain a backslash/)
  assert.equal(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'), before)
  assert.deepEqual(await reportFiles(runDir), [])
})

test('verdict HTML and table pipes are neutralized in the report and summary', async () => {
  const { runDir } = await makeRunDir()
  const verdictFile = path.join(runDir, 'verdicts', 'security.json')
  const verdicts = await readJson(verdictFile)
  const verdict = verdicts.verdicts.find((entry: Record<string, any>) => entry.id === 'security-posture.http-header-hardening')
  verdict.summary = '<script>alert("x")</script> | injected'
  await writeJson(verdictFile, verdicts)

  const result = await renderChecklistReport(runDir)
  assert.doesNotMatch(result.markdown, /<script>/)
  assert.match(result.markdown, /&lt;script&gt;alert\("x"\)&lt;\/script&gt; \\\| injected/)
  assert.match(result.summary, /&lt;script&gt;alert\("x"\)&lt;\/script&gt; \\\| injected/)
})

test('a failed save leaves run.json unchanged and exits non-zero', {
  skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)
}, async () => {
  const { runDir } = await makeRunDir()
  const before = await fs.readFile(path.join(runDir, 'run.json'), 'utf8')
  await fs.chmod(runDir, 0o500)
  try {
    const cli = runCli(runDir)
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /audit is incomplete/)
    assert.match(cli.stderr, /could not save the report/)
    assert.equal(await fs.readFile(path.join(runDir, 'run.json'), 'utf8'), before)
    assert.deepEqual(await reportFiles(runDir), [])
  } finally {
    await fs.chmod(runDir, 0o700)
  }
})

test('a missing required input names the file and exits non-zero', async () => {
  const { runDir } = await makeRunDir()
  await fs.rm(path.join(runDir, 'score.json'))
  const cli = runCli(runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /missing required input: score\.json/)
  assert.deepEqual(await reportFiles(runDir), [])
})

test('a run file that resolves outside the run directory is refused', { skip: process.platform === 'win32' }, async () => {
  const { root, runDir } = await makeRunDir()
  const outside = path.join(root, 'outside-facts.json')
  await fs.writeFile(outside, '{"checklist_version":"0.1.0-dev.1","answers":{}}\n')
  await fs.rm(path.join(runDir, 'facts.json'))
  await fs.symlink(outside, path.join(runDir, 'facts.json'))

  const cli = runCli(runDir)
  assert.equal(cli.status, 1)
  assert.match(cli.stderr, /facts\.json resolves outside the run directory/)
  assert.deepEqual(await reportFiles(runDir), [])
})

test('a static fail overruled by a live confirmation is explained in the summary', async () => {
  const { runDir } = await makeRunDir()
  const file = path.join(runDir, 'verdicts', 'security.json')
  const group = await readJson(file)
  const verdict = group.verdicts.find((entry: Record<string, any>) => entry.id === 'security-posture.http-header-hardening')
  verdict.live = { status: 'confirmed', tools: ['list_alert_rules'], observed_at: '2026-10-27T15:00:00Z', note: 'rule healthy' }
  await writeJson(file, group)

  const result = await renderChecklistReport(runDir)
  assert.match(result.summary, /^Live overrules static: 1 item failed the source check but N\|Solid confirmed the control live, so it scores as a pass\.$/m)
})

test('needs-execution and self-attested items with a live result are listed only in the live tier', async () => {
  const { runDir } = await makeRunDir()
  const file = path.join(runDir, 'verdicts', 'security.json')
  const group = await readJson(file)
  const live = { status: 'confirmed', tools: ['list_apps'], observed_at: '2026-10-27T15:00:00Z', note: 'seen live' }
  for (const id of ['security-posture.dependency-confusion-prevention', 'security-posture.multi-tenant-data-isolation-verified']) {
    group.verdicts.find((entry: Record<string, any>) => entry.id === id).live = live
  }
  await writeJson(file, group)

  const result = await renderChecklistReport(runDir)
  assert.doesNotMatch(result.markdown, /^## Needs execution$/m)
  assert.doesNotMatch(result.markdown, /^## Self-attested$/m)
  const section = result.markdown.split('## Verified — Live')[1].split('\n## ')[0]
  assert.match(section, /security-posture\.dependency-confusion-prevention/)
  assert.match(section, /security-posture\.multi-tenant-data-isolation-verified/)
})

test('a failed vulnerability listing is reported as an error, not as no findings or no connection', async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'correlation.json'), {
    tenant: 'acme-prod',
    app: 'orders-api',
    observed_at: '2026-10-27T15:00:00Z',
    error: 'list_vulnerabilities timed out',
    findings: [],
  })

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^N\|Solid couldn't list deployed vulnerabilities for tenant `acme-prod`, app `orders-api`, observed `2026-10-27T15:00:00Z`: list_vulnerabilities timed out$/m)
  assert.doesNotMatch(result.markdown, /No deployed vulnerability findings were returned/)
  assert.doesNotMatch(result.markdown, /N\|Solid wasn't connected this run/)

  // failed_step names the listing explicitly: the same sentence.
  await writeJson(path.join(runDir, 'correlation.json'), {
    tenant: 'acme-prod',
    app: 'orders-api',
    failed_step: 'list_vulnerabilities',
    error: 'list_vulnerabilities timed out',
  })
  const named = await renderChecklistReport(runDir)
  assert.match(named.markdown, /^N\|Solid couldn't list deployed vulnerabilities for tenant `acme-prod`, app `orders-api`: list_vulnerabilities timed out$/m)
  assert.doesNotMatch(named.markdown, /correlation script/)
})

test('a failed correlation script is reported as its own error, not as a failed listing', async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'correlation.json'), {
    tenant: 'acme-prod',
    app: 'orders-api',
    failed_step: 'checklist-correlate',
    error: 'could not read /work/orders/.nsolid/checklist/runs/x/vulnerabilities.json: ERR_ACCESS_DENIED',
  })

  const result = await renderChecklistReport(runDir)
  const section = result.markdown.split('## Deployed vulnerabilities and the lockfile')[1].split('\n## ')[0]
  assert.match(section, /^N\|Solid listed deployed vulnerabilities for tenant `acme-prod`, app `orders-api`, but the correlation script couldn't check them against the lockfile: could not read \/work\/orders\/\.nsolid\/checklist\/runs\/x\/vulnerabilities\.json: ERR_ACCESS_DENIED$/m)
  assert.match(section, /^The `ns-audit-dependencies` skill audits the lockfile without N\|Solid\.$/m)
  assert.doesNotMatch(section, /couldn't list/)
  assert.doesNotMatch(section, /No deployed vulnerability findings were returned/)
  assert.doesNotMatch(result.markdown, /N\|Solid wasn't connected this run/)
})

test('a partial vulnerability listing keeps its observed findings and says why it is partial', async () => {
  const { runDir } = await makeRunDir()
  const correlation = await readJson(path.join(runDir, 'correlation.json'))
  correlation.partial = 'list_vulnerabilities filled its limit of 200'
  await writeJson(path.join(runDir, 'correlation.json'), correlation)

  const result = await renderChecklistReport(runDir)
  const section = result.markdown.split('## Deployed vulnerabilities and the lockfile')[1].split('\n## ')[0]
  assert.match(section, /^The listing was partial \(`list_vulnerabilities filled its limit of 200`\): other deployed findings may exist, so this is not a complete or clean result\.$/m)
  assert.match(section, /GHSA-9c4x-5h2m-7v3q/)
  assert.match(section, /GHSA-2f8r-1k6w-4p9z/)
  assert.match(section, /GHSA-7m3d-8q5t-2n6v/)
  assert.match(section, /### same-version/)
  assert.doesNotMatch(section, /No deployed vulnerability findings were returned/)
  assert.match(section, /Lockfile packages the app doesn't load weren't checked/)
})

test('an empty partial vulnerability listing is not rendered as a clean result', async () => {
  const { runDir } = await makeRunDir()
  const correlation = await readJson(path.join(runDir, 'correlation.json'))
  correlation.findings = []
  correlation.partial = 'output cut at 20,000 bytes'
  await writeJson(path.join(runDir, 'correlation.json'), correlation)

  const result = await renderChecklistReport(runDir)
  const section = result.markdown.split('## Deployed vulnerabilities and the lockfile')[1].split('\n## ')[0]
  assert.doesNotMatch(section, /No deployed vulnerability findings were returned/)
  assert.match(section, /^The listing was partial \(`output cut at 20,000 bytes`\): other deployed findings may exist, so this is not a complete or clean result\.$/m)
  assert.match(section, /^No findings were observed in the partial listing\.$/m)
  assert.doesNotMatch(section, /^### /m)
  assert.doesNotMatch(result.markdown, /N\|Solid wasn't connected this run/)
})

for (const [label, partial] of [
  ['boolean flag', true],
  ['blank reason', '  '],
  ['empty reason', ''],
  ['numeric flag', 1],
  ['zero flag', 0],
  ['object reason', { reason: 'filled its limit of 200' }],
  ['null reason', null],
]) {
  test(`an empty partial listing with a ${label} is never reported as clean`, async () => {
    const { runDir } = await makeRunDir()
    const correlation = await readJson(path.join(runDir, 'correlation.json'))
    correlation.findings = []
    correlation.partial = partial
    await writeJson(path.join(runDir, 'correlation.json'), correlation)

    const result = await renderChecklistReport(runDir)
    assert.match(result.markdown, /^The listing was partial \(reason not recorded\):/m)
    assert.match(result.markdown, /^No findings were observed in the partial listing\.$/m)
    assert.doesNotMatch(result.markdown, /No deployed vulnerability findings were returned/)
  })
}

test('an explicit false partial flag keeps a complete empty listing complete', async () => {
  const { runDir } = await makeRunDir()
  const correlation = await readJson(path.join(runDir, 'correlation.json'))
  correlation.findings = []
  correlation.partial = false
  await writeJson(path.join(runDir, 'correlation.json'), correlation)

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^No deployed vulnerability findings were returned\.$/m)
  assert.doesNotMatch(result.markdown, /The listing was partial/)
})

test("the partial listing's reason keeps link, code and table syntax inside a literal code span", async () => {
  const { runDir } = await makeRunDir()
  const correlation = await readJson(path.join(runDir, 'correlation.json'))
  correlation.findings = []
  correlation.partial = 'cut: see [the docs](https://evil.example) | `rm -rf` <b>'
  await writeJson(path.join(runDir, 'correlation.json'), correlation)

  const result = await renderChecklistReport(runDir)
  const line = result.markdown.split('\n').find(text => text.startsWith('The listing was partial'))
  assert.equal(line, 'The listing was partial (``cut: see [the docs](https://evil.example) | `rm -rf` <b>``): other deployed findings may exist, so this is not a complete or clean result.')
})

test('a bare URL in a partial reason stays inside a literal code span', async () => {
  const { runDir } = await makeRunDir()
  const correlation = await readJson(path.join(runDir, 'correlation.json'))
  correlation.findings = []
  correlation.partial = 'cut: see https://evil.example/a now'
  await writeJson(path.join(runDir, 'correlation.json'), correlation)

  const result = await renderChecklistReport(runDir)
  const line = result.markdown.split('\n').find(text => text.startsWith('The listing was partial'))
  assert.equal(line, 'The listing was partial (`cut: see https://evil.example/a now`): other deployed findings may exist, so this is not a complete or clean result.')
})

test("the vulnerability listing's error can't add a link, code or table cell to the report", async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'correlation.json'), {
    app: 'orders-api',
    error: 'denied: see [the docs](https://evil.example) | `rm -rf` <b>',
    findings: [],
  })

  const result = await renderChecklistReport(runDir)
  const line = result.markdown.split('\n').find(text => text.startsWith("N|Solid couldn't list"))
  assert.equal(line, "N|Solid couldn't list deployed vulnerabilities for app `orders-api`: denied: see \\[the docs\\](https://evil.example) \\| \\`rm -rf\\` &lt;b&gt;")
})

test('critical items that need execution are named in the report', async () => {
  const { runDir } = await makeRunDir()
  const score = await readJson(path.join(runDir, 'score.json'))
  score.critical_needs_execution = [{ id: 'security-posture.dependency-confusion-prevention' }]
  await writeJson(path.join(runDir, 'score.json'), score)

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^Critical, not yet checked: `security-posture\.dependency-confusion-prevention`\.$/m)
})

test('a static pass the live check found no signal for is explained in the summary and its section', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.match(result.summary, /^Live overrules static: 1 item passed the source check but N\|Solid saw no signal from the app, so it scores as a fail\.$/m)
  const section = result.markdown.split('## Live signal missing')[1].split('\n## ')[0]
  assert.match(section, /^- `security-posture\.orphaned-handles-audited-for-unexplained-resources` — Source check passed, scored as a fail: /m)
})

test('an excluded item\'s verdict is checked only for its id, as the checklist module does', async () => {
  const { runDir } = await makeRunDir()
  const file = path.join(runDir, 'verdicts', 'security.json')
  const group = await readJson(file)
  group.verdicts.push({
    id: 'security-posture.child-processes-spawned-without-a-shell',
    outcome: 'pass',
    summary: 'Judged before the item was excluded.',
    evidence: [{ path: '/etc/passwd', note: 'stale' }],
    searched: ['../outside']
  })
  await writeJson(file, group)

  const result = await renderChecklistReport(runDir)
  assert.equal(result.run.status, 'complete')
  assert.doesNotMatch(result.markdown, /etc\/passwd/)
})

test('rendering a run again replaces its report instead of adding a second one', async () => {
  const { runDir } = await makeRunDir()
  const first = await renderChecklistReport(runDir)
  // The live tier finishing after the first render is the usual reason to render again.
  const second = await renderChecklistReport(runDir)

  assert.equal(second.reportPath, first.reportPath)
  const reports = (await fs.readdir(runDir)).filter(name => /^checklist-audit-.*\.md$/.test(name))
  assert.deepEqual(reports, [path.basename(first.reportPath)])
  assert.equal((await readJson(path.join(runDir, 'run.json'))).report, first.reportPath)
})

test('the report says which commit, checklist and N|Solid app it audited', async () => {
  const { runDir } = await makeRunDir()
  const run = await readJson(path.join(runDir, 'run.json'))
  run.dirty = true
  await writeJson(path.join(runDir, 'run.json'), run)

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^Audited: commit `23613d2f9a4c` with uncommitted changes · checklist `0\.1\.0-dev\.1` · scoring model `1` · N\|Solid tenant `acme-prod`, app `checkout-api`\.$/m)
  assert.doesNotMatch(result.summary, /^Audited:/m)
})

test('the report names each linked repository at the commit it read, without its local path', async () => {
  const { runDir } = await makeRunDir()
  const run = await readJson(path.join(runDir, 'run.json'))
  run.linked = [
    { name: 'infra', path: '/checkouts/infra', include: ['clusters/*/api/**'], commit: 'abcdef0123456789abcdef0123456789abcdef01', dirty: false, dirty_paths: [] },
    { name: 'charts', path: '/checkouts/charts', include: ['api/**'], commit: '0123456789ab0123456789ab0123456789ab0123', dirty: true, dirty_paths: ['api/values.yaml'] }
  ]
  await writeJson(path.join(runDir, 'run.json'), run)

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^Audited: commit `23613d2f9a4c` · `infra` at `abcdef012345` · `charts` at `0123456789ab` with uncommitted changes · checklist `0\.1\.0-dev\.1`/m)
  assert.doesNotMatch(result.markdown, /checkouts/)
})

test('the report lists the services every check counted, and what it left out', async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'inventory.json'), {
    services: [
      { name: 'api', path: 'apps/api', kind: 'server', language: 'typescript', entrypoints: ['apps/api/src/main.ts'] },
      { name: 'profiling-ingress', path: 'apps/profiling-ingress', kind: 'server', language: 'javascript', entrypoints: ['apps/profiling-ingress/src/index.mjs'] }
    ],
    excluded: [{ path: 'apps/ctl', reason: "an operators' CLI, not a running service" }]
  })

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^Services audited \(2\): `api`, `profiling-ingress`\.$/m)
  assert.match(result.markdown, /^Not counted as services: `apps\/ctl` \(an operators' CLI, not a running service\)\.$/m)
  assert.doesNotMatch(result.summary, /Services audited/)
  assert.doesNotMatch(result.markdown, /Inventory copied from/)
})

test('the report names the run a copied inventory came from, and how to rebuild it', async () => {
  const { runDir } = await makeRunDir()
  const run = await readJson(path.join(runDir, 'run.json'))
  run.inventory_from = '2026-11-20T09-15-00-000Z'
  await writeJson(path.join(runDir, 'run.json'), run)
  await writeJson(path.join(runDir, 'inventory.json'), {
    services: [{ name: 'api', path: 'apps/api', kind: 'server', language: 'typescript', entrypoints: ['apps/api/src/main.ts'] }],
    excluded: []
  })

  const result = await renderChecklistReport(runDir)
  assert.match(result.markdown, /^Services audited \(1\): `api`\.\nInventory copied from run `2026-11-20T09-15-00-000Z`; ask to list the inventory afresh to rebuild it\.$/m)
  assert.doesNotMatch(result.summary, /Inventory copied from/)
})

test('a run without a service inventory renders no services line', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.doesNotMatch(result.markdown, /Services audited|Not counted as services/)
})

test('the summary says how the second look went, and the report lists each overturned gap', async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'second-look.json'), {
    checked: [
      { id: 'security-posture.ssrf-protection', result: 'overturned', outcome: 'pass', reason: 'the guard is in apps/rules-worker/src/http.ts, a BlockList checked inside DNS lookup' },
      { id: 'incident-response-disaster-recovery.on-call-rotation-and-escalation-path-defined', result: 'confirmed', outcome: 'fail', reason: 'no rotation in the repository or its docs' },
      { id: 'authentication-authorization.jwt-claims-validated-not-just-signature', result: 'overturned', outcome: 'pass', reason: 'no clockTolerance means none, stricter than the check asks' }
    ]
  })

  const result = await renderChecklistReport(runDir)
  const line = /^Second look: 3 critical fails checked again by a judge that didn't write them; 2 overturned, listed under Second look\.$/m
  assert.match(result.summary, line)
  assert.match(result.markdown, line)
  assert.match(result.markdown, /^## Second look$/m)
  assert.match(result.markdown, /^- `security-posture\.ssrf-protection` — `fail` → `pass`: the guard is in apps\/rules-worker\/src\/http\.ts, a BlockList checked inside DNS lookup$/m)
  // The section lists only what was overturned; a fail that held stays among the critical gaps.
  const section = result.markdown.split('## Second look\n')[1].split('\n## ')[0]
  assert.match(section, /jwt-claims-validated-not-just-signature/)
  assert.doesNotMatch(section, /on-call-rotation/)
})

test('a second look where every fail held says so, and adds no section', async () => {
  const { runDir } = await makeRunDir()
  await writeJson(path.join(runDir, 'second-look.json'), {
    checked: [{ id: 'incident-response-disaster-recovery.on-call-rotation-and-escalation-path-defined', result: 'confirmed', outcome: 'fail', reason: 'no rotation' }]
  })

  const result = await renderChecklistReport(runDir)
  assert.match(result.summary, /^Second look: 1 critical fail checked again by a judge that didn't write it; it held\.$/m)
  assert.doesNotMatch(result.markdown, /^## Second look$/m)
})

test('a run without a second look renders no second-look line', async () => {
  const { runDir } = await makeRunDir()
  const result = await renderChecklistReport(runDir)
  assert.doesNotMatch(result.markdown, /Second look/)
})

test('linked evidence renders as code while local evidence keeps its relative link', async () => {
  const { runDir } = await makeRunDir()
  const verdictFile = path.join(runDir, 'verdicts', 'security.json')
  const group = await readJson(verdictFile)
  const verdict = group.verdicts.find((entry: Record<string, any>) => entry.id === 'security-posture.http-header-hardening')
  verdict.evidence = [
    { path: 'infra:clusters/prod/api/values.yaml', lines: '12-15', note: 'the edge proxy sets the headers' },
    { path: 'src/server.ts', lines: '8', note: 'the app registers the middleware' }
  ]
  await writeJson(verdictFile, group)

  const result = await renderChecklistReport(runDir)
  assert.ok(result.markdown.includes('`infra:clusters/prod/api/values.yaml`:12-15 — the edge proxy sets the headers'))
  assert.ok(result.markdown.includes('[src/server.ts](<../../../../src/server.ts>):8 — the app registers the middleware'))
  assert.doesNotMatch(result.markdown, /\[infra:|\.\.\/infra:/)
})

test('a name the re-audit refuses is not rendered as linked evidence', async () => {
  const { runDir } = await makeRunDir()
  const verdictFile = path.join(runDir, 'verdicts', 'security.json')
  const group = await readJson(verdictFile)
  const verdict = group.verdicts.find((entry: Record<string, any>) => entry.id === 'security-posture.http-header-hardening')
  verdict.evidence = [{ path: '_infra:clusters/prod/api/values.yaml', lines: '12-15', note: 'a leading underscore' }]
  await writeJson(verdictFile, group)

  const result = await renderChecklistReport(runDir)
  assert.doesNotMatch(result.markdown, /`_infra:clusters\/prod\/api\/values\.yaml`/)
})
