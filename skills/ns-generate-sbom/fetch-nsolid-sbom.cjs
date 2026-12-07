#!/usr/bin/env node

// fetch-nsolid-sbom.cjs — Saves an app's runtime SBOM from N|Solid (or one
// process's) to .nsolid/sbom/: the CycloneDX 1.6 document N|Solid builds from what
// the processes installed and loaded, and with --html a page to read it in.
//
// Usage:
//   node fetch-nsolid-sbom.cjs <appName> [--agent <agentId>] [--html]
//
// Needs the N|Solid API URL and a token (see nsolid-api.cjs). Prints a short JSON
// summary; the document itself goes to the file, never to the agent's context.

'use strict'

const fs = require('fs')
const path = require('path')
const { createClient, slug } = require('./nsolid-api.cjs')

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info', 'unrated']

// Each `analysis.state` N|Solid writes from the VEX statement in force on an
// advisory, in the Console's words. `in_triage` stands for two statuses:
// under investigation, and needs review.
const STATE_WORDS = {
  not_affected: 'not affected',
  false_positive: 'false positive',
  resolved: 'fixed in place',
  exploitable: 'accepted risk',
  in_triage: 'under investigation or needs review'
}

// The states that take an advisory out of the open ones, as the Console's
// "Not affected" view does: not affected, a false positive, fixed in place.
const SETTLED = new Set(['not_affected', 'false_positive', 'resolved'])

// Each CycloneDX justification N|Solid writes, in the Console's words.
const JUSTIFICATION_WORDS = {
  code_not_reachable: 'the vulnerable code never runs in this app',
  code_not_present: "the installed version doesn't contain the vulnerable code",
  protected_by_mitigating_control: 'a mitigation already blocks it'
}

// The OpenVEX justification CycloneDX has no word for. N|Solid writes it
// first in a not-affected advisory's `detail`, which then has no
// `justification`.
const UNMAPPED = {
  vulnerable_code_cannot_be_controlled_by_adversary: "attackers can't control its input here"
}

function parseArgs (argv) {
  const args = { app: undefined, agent: undefined, html: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--html') args.html = true
    else if (a === '--agent') args.agent = argv[++i]
    else if (!a.startsWith('--') && !args.app) args.app = a
    else throw new Error(`unknown argument: ${a}`)
  }
  if (!args.app) throw new Error('usage: node fetch-nsolid-sbom.cjs <appName> [--agent <agentId>] [--html]')
  if (args.agent !== undefined && !/^[0-9a-f]{8,64}$/i.test(args.agent)) {
    throw new Error(`not an agent id: ${args.agent}`)
  }
  return args
}

function property (component, name) {
  return component.properties?.find((p) => p.name === name)?.value
}

function packageName (component) {
  return component.group ? `${component.group}/${component.name}` : component.name
}

function severityOf (vuln) {
  const s = vuln.ratings?.[0]?.severity
  return SEVERITIES.includes(s) ? s : 'unrated'
}

// "qs@6.11.0|/app/node_modules/qs" names the installed copy; its first part is enough here.
function affected (vuln) {
  return [...new Set((vuln.affects ?? []).map((a) => String(a.ref).split('|')[0]))]
}

// The packages an advisory affects, by name: "@babel/core@7.0.0" is @babel/core.
function packagesOf (vuln) {
  return [...new Set(affected(vuln).map((copy) => copy.slice(0, copy.lastIndexOf('@')) || copy))].sort()
}

// Whether a VEX statement took the advisory out of the open ones.
function settled (vuln) {
  return SETTLED.has(vuln.analysis?.state)
}

// What the tenant stated about an advisory: its state in the Console's words,
// why (the justification) and the rest of what they wrote. Undefined when
// nothing was stated.
function statementOf (vuln) {
  const a = vuln.analysis
  if (!a?.state) return undefined
  const state = STATE_WORDS[a.state] ?? a.state.replaceAll('_', ' ')
  const detail = a.detail ?? ''
  if (a.justification) return { state, why: JUSTIFICATION_WORDS[a.justification] ?? a.justification, detail }
  if (a.state === 'not_affected') {
    for (const [j, words] of Object.entries(UNMAPPED)) {
      if (detail === j || detail.startsWith(`${j}; `)) return { state, why: words, detail: detail.slice(j.length + 2) }
    }
  }
  return { state, why: '', detail }
}

function summarize (bom) {
  const components = bom.components ?? []
  const versions = new Map()
  for (const c of components) {
    const name = packageName(c)
    if (!versions.has(name)) versions.set(name, new Set())
    versions.get(name).add(c.version)
  }
  const vulns = bom.vulnerabilities ?? []
  const open = vulns.filter((v) => !settled(v))
  const openBySeverity = {}
  for (const v of open) {
    const s = severityOf(v)
    openBySeverity[s] = (openBySeverity[s] ?? 0) + 1
  }
  return {
    subject: property(bom.metadata ?? {}, 'nsolid:subject') ?? bom.metadata?.component?.name,
    components: components.length,
    loaded: components.filter((c) => property(c, 'nsolid:loaded') === 'true').length,
    packagesAtSeveralVersions: [...versions.values()].filter((v) => v.size > 1).length,
    openAdvisories: open.length,
    openBySeverity,
    notAffected: vulns.length - open.length
  }
}

function escape (value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

// What was stated about an advisory: its state as a chip, why, and the note.
// CycloneDX has one `analysis` per advisory, so for an advisory over several
// packages N|Solid writes the statement that most needs someone, without
// saying which package's it is. The page says it is advisory-wide.
function statementHtml (vuln) {
  const s = statementOf(vuln)
  if (!s) return ''
  const packages = packagesOf(vuln)
  const scope = packages.length > 1
    ? `<div class="note">${escape(`Advisory-wide: the most pressing of the statements on ${packages.join(', ')}; the SBOM doesn't say which package's it is.`)}</div>`
    : ''
  return `<div class="vex"><span class="chip${settled(vuln) ? ' settled' : ''}">${escape(s.state)}</span>${s.why ? ` ${escape(s.why)}` : ''}${s.detail ? `<div class="note">${escape(s.detail)}</div>` : ''}${scope}</div>`
}

// One advisory's row. A settled one has no fix to make, so it leaves it out.
function advisoryRow (vuln) {
  const fix = !settled(vuln) && vuln.recommendation ? `<div class="fix">${escape(vuln.recommendation)}</div>` : ''
  return `<tr><td><a href="${escape(vuln.source?.url)}">${escape(vuln.id)}</a></td><td class="sev ${severityOf(vuln)}">${severityOf(vuln)}</td><td>${affected(vuln).map(escape).join('<br>')}</td><td>${escape(vuln.description)}${fix}${statementHtml(vuln)}</td></tr>`
}

function advisoryTable (vulns, last) {
  return `<div class="wrap"><table><thead><tr><th>Advisory</th><th>Severity</th><th>Affects</th><th>${last}</th></tr></thead><tbody>\n${vulns.map(advisoryRow).join('\n')}\n</tbody></table></div>`
}

function renderHtml (bom, app, summary) {
  const vulns = [...(bom.vulnerabilities ?? [])].sort((a, b) => SEVERITIES.indexOf(severityOf(a)) - SEVERITIES.indexOf(severityOf(b)))
  const open = vulns.filter((v) => !settled(v))
  const notAffected = vulns.filter(settled)
  const components = [...(bom.components ?? [])].sort((a, b) => packageName(a).localeCompare(packageName(b)) || String(a.version).localeCompare(String(b.version)))
  const counts = SEVERITIES.filter((s) => summary.openBySeverity[s]).map((s) => `${summary.openBySeverity[s]} ${s}`).join(', ')
  const componentRows = components.map((c) => `<tr><td>${escape(packageName(c))}</td><td>${escape(c.version)}</td><td>${property(c, 'nsolid:loaded') === 'true' ? 'yes' : 'no'}</td><td class="path">${escape(property(c, 'nsolid:path'))}</td></tr>`).join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Runtime SBOM: ${escape(app)}</title>
<style>
  :root { color-scheme: light dark; --fg: #1d2421; --muted: #5d6964; --line: #d5dcd9; --bg: #ffffff; --settled: #2f7d4f; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e2e8e5; --muted: #9aa7a1; --line: #303a36; --bg: #141a18; --settled: #6cc790; } }
  body { margin: 0; padding: 32px 24px; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
  main { max-width: 1200px; margin: 0 auto; }
  h1 { margin: 0 0 6px; font-size: 26px; }
  h2 { margin: 32px 0 10px; font-size: 19px; }
  .meta { margin: 0; color: var(--muted); }
  .stats { display: flex; flex-wrap: wrap; gap: 8px 24px; margin: 16px 0 0; padding: 0; list-style: none; }
  .stats b { font-size: 20px; margin-right: 4px; }
  .wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 6px; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; }
  th, td { text-align: left; vertical-align: top; padding: 7px 10px; border-bottom: 1px solid var(--line); }
  th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  .path { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; color: var(--muted); }
  .fix { margin-top: 4px; color: var(--muted); }
  .sev { font-weight: 600; white-space: nowrap; }
  .sev.critical, .sev.high { color: #c0392b; }
  .sev.medium { color: #b7791f; }
  .vex { margin-top: 6px; }
  .chip { display: inline-block; padding: 0 8px; border: 1px solid currentColor; border-radius: 10px; font-size: 12px; font-weight: 600; color: #b7791f; }
  .chip.settled { color: var(--settled); }
  .note { margin-top: 2px; color: var(--muted); }
  a { color: inherit; }
</style>
</head>
<body>
<main>
<h1>Runtime SBOM: ${escape(app)}</h1>
<p class="meta">${escape(summary.subject ?? app)} · built by the N|Solid Console ${escape(bom.metadata?.timestamp)} · CycloneDX ${escape(bom.specVersion)} · what the processes installed and loaded, not the project's lockfile</p>
<ul class="stats">
  <li><b>${summary.components}</b>packages installed</li>
  <li><b>${summary.loaded}</b>loaded</li>
  <li><b>${summary.packagesAtSeveralVersions}</b>at several versions</li>
  <li><b>${summary.openAdvisories}</b>open advisories${counts ? ` (${escape(counts)})` : ''}</li>
  <li><b>${summary.notAffected}</b>marked not affected</li>
</ul>
<h2>Open advisories</h2>
${open.length ? advisoryTable(open, 'What and how to fix') : `<p class="meta">${vulns.length ? 'None open.' : 'None matched.'}</p>`}
${notAffected.length ? `<h2>Not affected</h2>\n<p class="meta">VEX statements in N|Solid say these don't affect the app: not affected, a false positive, or fixed in place. They have no fix to make, and they aren't counted with the open ones.</p>\n${advisoryTable(notAffected, 'What and why')}` : ''}
<h2>Packages</h2>
<div class="wrap"><table><thead><tr><th>Package</th><th>Version</th><th>Loaded</th><th>Installed at</th></tr></thead><tbody>
${componentRows}
</tbody></table></div>
</main>
</body>
</html>
`
}

async function main () {
  const args = parseArgs(process.argv.slice(2))
  const api = createClient()
  const tenant = encodeURIComponent(await api.tenant())
  const pathname = args.agent
    ? `/v1/tenants/${tenant}/agents/${args.agent}/sbom`
    : `/v1/tenants/${tenant}/apps/${encodeURIComponent(args.app)}/sbom`
  const bom = await api.get(pathname)
  const dir = path.join(process.cwd(), '.nsolid', 'sbom')
  fs.mkdirSync(dir, { recursive: true })
  const base = args.agent ? `${slug(args.app)}-${args.agent.slice(0, 8)}_sbom` : `${slug(args.app)}_sbom`
  const file = path.join(dir, `${base}.cdx.json`)
  fs.writeFileSync(file, `${JSON.stringify(bom, null, 2)}\n`, 'utf8')
  const summary = summarize(bom)
  let htmlFile
  if (args.html) {
    htmlFile = path.join(dir, `${base}.html`)
    fs.writeFileSync(htmlFile, renderHtml(bom, args.app, summary), 'utf8')
  }
  console.log(JSON.stringify({ file, htmlFile, ...summary }, null, 2))
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`)
    process.exit(1)
  })
}

module.exports = { summarize, renderHtml, parseArgs }
