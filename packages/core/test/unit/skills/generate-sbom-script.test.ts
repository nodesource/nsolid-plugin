import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)
const { summarize, renderHtml } = require('../../../../../skills/ns-generate-sbom/fetch-nsolid-sbom.cjs') as {
  summarize: (bom: Record<string, any>) => Record<string, any>
  renderHtml: (bom: Record<string, any>, app: string, summary: Record<string, any>) => string
}

function component (name: string, version: string, path: string, loaded = true): Record<string, any> {
  return {
    type: 'library',
    'bom-ref': `${name}@${version}|${path}`,
    name,
    version,
    purl: `pkg:npm/${name}@${version}`,
    properties: [
      { name: 'nsolid:path', value: path },
      { name: 'nsolid:loaded', value: String(loaded) }
    ]
  }
}

function advisory (id: string, severity: string, refs: string[], extra: Record<string, any> = {}): Record<string, any> {
  return {
    'bom-ref': id,
    id,
    source: { name: 'OSV', url: `https://osv.dev/vulnerability/${id}` },
    ratings: [{ source: { name: 'OSV' }, severity, method: 'other' }],
    description: `${id} description`,
    affects: refs.map((ref) => ({ ref, versions: [{ version: ref.split('|')[0].split('@').pop(), status: 'affected' }] })),
    ...extra
  }
}

const LODASH = 'lodash@4.17.20|/app/node_modules/lodash'
const TEMPLATE = 'lodash.template@4.5.0|/app/node_modules/lodash.template'
const SEMVER = 'semver@7.5.1|/app/node_modules/semver'

// orders-api with the statements of a hand QA run, as the Console writes
// them into CycloneDX's `analysis`, and one of each other state.
const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.6',
  metadata: {
    timestamp: '2026-12-07T12:00:00.000Z',
    component: { type: 'application', 'bom-ref': 'app', name: 'orders-api' }
  },
  components: [
    component('lodash', '4.17.20', '/app/node_modules/lodash'),
    component('lodash.template', '4.5.0', '/app/node_modules/lodash.template', false),
    component('semver', '7.5.1', '/app/node_modules/semver')
  ],
  vulnerabilities: [
    advisory('GHSA-35jh-r3h4-6jhm', 'high', [LODASH], {
      recommendation: 'Upgrade lodash to 4.17.21 or later.',
      analysis: { state: 'not_affected', justification: 'code_not_reachable', detail: 'orders-api imports only lodash/sumBy.js and never calls template.' }
    }),
    advisory('GHSA-29mw-wpgm-hmr9', 'medium', [LODASH], {
      recommendation: 'Upgrade lodash to 4.17.21 or later.',
      analysis: { state: 'not_affected', detail: 'vulnerable_code_cannot_be_controlled_by_adversary; Only our own config reaches it.' }
    }),
    advisory('GHSA-r5fr-rjxr-66jc', 'high', [LODASH], {
      recommendation: 'Upgrade lodash to 4.17.21 or later.',
      analysis: { state: 'exploitable', response: ['will_not_fix'], detail: 'Upgrade in the Q1 dependency sweep' }
    }),
    advisory('GHSA-c2qf-rxjj-qqgw', 'medium', [SEMVER], {
      recommendation: 'Upgrade semver to 7.5.2 or later.'
    }),
    advisory('GHSA-fp01-fals-posi', 'low', [SEMVER], {
      recommendation: 'Upgrade semver to 7.6.0 or later.',
      analysis: { state: 'false_positive', detail: '<script>alert(1)</script>' }
    }),
    advisory('GHSA-fx01-fixe-dinp', 'critical', [SEMVER], {
      recommendation: 'Upgrade semver to 7.7.0 or later.',
      analysis: { state: 'resolved', detail: 'Patched with patch-package.' }
    }),
    advisory('GHSA-tr01-both-pkgs', 'medium', [LODASH, TEMPLATE], {
      recommendation: 'Upgrade lodash to 4.17.21, lodash.template to 4.5.1 or later.',
      analysis: { state: 'in_triage', detail: 'Checking whether the template path is reachable' }
    })
  ]
}

// The page's section under the heading `title`, up to the next heading.
function section (html: string, title: string): string {
  const start = html.indexOf(`<h2>${title}</h2>`)
  assert.notEqual(start, -1, `no "${title}" section`)
  const end = html.indexOf('<h2>', start + 1)
  return html.slice(start, end === -1 ? undefined : end)
}

// The table row of one advisory in a section.
function row (html: string, id: string): string {
  const start = html.indexOf(`>${id}</a>`)
  assert.notEqual(start, -1, `no row for ${id}`)
  return html.slice(html.lastIndexOf('<tr>', start), html.indexOf('</tr>', start))
}

describe('fetch-nsolid-sbom.cjs summarize', () => {
  it('counts the advisories marked not affected, false positive or fixed in place apart from the open ones', () => {
    const summary = summarize(bom)
    assert.equal(summary.openAdvisories, 3)
    assert.deepEqual(summary.openBySeverity, { high: 1, medium: 2 })
    assert.equal(summary.notAffected, 4)
    assert.equal(summary.vulnerabilities, undefined)
    assert.equal(summary.bySeverity, undefined)
  })

  it('counts every advisory as open when none carries a statement', () => {
    const plain = { ...bom, vulnerabilities: bom.vulnerabilities.map(({ analysis, ...v }) => v) }
    const summary = summarize(plain)
    assert.equal(summary.openAdvisories, 7)
    assert.equal(summary.notAffected, 0)
  })
})

describe('fetch-nsolid-sbom.cjs renderHtml', () => {
  const html = renderHtml(bom, 'orders-api', summarize(bom))
  const open = section(html, 'Open advisories')
  const settled = section(html, 'Not affected')

  it('lists the advisories marked not affected apart, with their reason instead of the fix', () => {
    for (const id of ['GHSA-35jh-r3h4-6jhm', 'GHSA-29mw-wpgm-hmr9', 'GHSA-fp01-fals-posi', 'GHSA-fx01-fixe-dinp']) {
      assert.ok(!open.includes(`>${id}</a>`), `${id} is listed as open`)
    }
    const never = row(settled, 'GHSA-35jh-r3h4-6jhm')
    assert.match(never, /class="chip settled">not affected</)
    assert.match(never, /the vulnerable code never runs in this app/)
    assert.match(never, /orders-api imports only lodash\/sumBy\.js and never calls template\./)
    assert.doesNotMatch(never, /Upgrade lodash/)
    assert.match(row(settled, 'GHSA-fp01-fals-posi'), /class="chip settled">false positive</)
    assert.match(row(settled, 'GHSA-fx01-fixe-dinp'), /class="chip settled">fixed in place</)
  })

  it('reads the justification CycloneDX has no word for back from the start of the detail', () => {
    const input = row(settled, 'GHSA-29mw-wpgm-hmr9')
    assert.match(input, /attackers can&#39;t control its input here/)
    assert.match(input, /Only our own config reaches it\./)
    assert.doesNotMatch(input, /vulnerable_code_cannot_be_controlled_by_adversary/)
  })

  it('keeps an open advisory\'s fix and shows the statement it carries', () => {
    const accepted = row(open, 'GHSA-r5fr-rjxr-66jc')
    assert.match(accepted, /Upgrade lodash to 4\.17\.21 or later\./)
    assert.match(accepted, /class="chip">accepted risk</)
    assert.match(accepted, /Upgrade in the Q1 dependency sweep/)
    const none = row(open, 'GHSA-c2qf-rxjj-qqgw')
    assert.match(none, /Upgrade semver to 7\.5\.2 or later\./)
    assert.doesNotMatch(none, /class="chip/)
  })

  it('says a statement over several packages is advisory-wide, without naming whose it is', () => {
    const both = row(open, 'GHSA-tr01-both-pkgs')
    assert.match(both, /class="chip">under investigation or needs review</)
    assert.match(both, /Advisory-wide: the most pressing of the statements on lodash, lodash\.template; the SBOM doesn&#39;t say which package&#39;s it is\./)
    assert.doesNotMatch(row(open, 'GHSA-r5fr-rjxr-66jc'), /Advisory-wide/)
  })

  it('escapes what the tenant wrote', () => {
    const fp = row(settled, 'GHSA-fp01-fals-posi')
    assert.match(fp, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
    assert.ok(!html.includes('<script>'))
  })

  it('counts the open advisories and the ones marked not affected apart in the stats', () => {
    assert.match(html, /<b>3<\/b>open advisories \(1 high, 2 medium\)/)
    assert.match(html, /<b>4<\/b>marked not affected/)
  })

  it('leaves the not-affected section out when nothing was marked', () => {
    const plain = { ...bom, vulnerabilities: bom.vulnerabilities.map(({ analysis, ...v }) => v) }
    const page = renderHtml(plain, 'orders-api', summarize(plain))
    assert.ok(!page.includes('<h2>Not affected</h2>'))
    assert.match(page, /<b>0<\/b>marked not affected/)
  })
})
