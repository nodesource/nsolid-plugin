import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..')
const PACK_PATH = join(
  REPO_ROOT,
  'skills',
  'ns-decision-records',
  'vendor',
  'checklist-decision-pack.json'
)
const CHECKLIST_ITEM_URI = 'urn:nodesource:checklist-item:'
const PROFILE_URI = 'urn:nodesource:profile:'

const require = createRequire(import.meta.url)
const CHECKLIST_PATH = require.resolve('@nodesource/checklist/checklist.mjs')
const PACKAGE_PACK_PATH = require.resolve('@nodesource/checklist/pack.json')

interface Pack {
  tool?: { name?: string, version?: string }
  repository?: { name?: string }
  adrs: Array<{ source_uri?: string, custom_sections?: Record<string, string> }>
}

interface VersionOutput {
  checklist_version: string
}

interface ScopeOutput {
  items: Array<{ id: string }>
}

interface RunResult {
  status: number
  stdout: string
  stderr: string
}

function readJson<T> (file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

function outputText (output: string | Buffer | null | undefined): string {
  return typeof output === 'string' ? output : output?.toString('utf8') ?? ''
}

function runChecklist (args: string[]): RunResult {
  const result = spawnSync(process.execPath, [CHECKLIST_PATH, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return {
    status: result.status ?? 1,
    stdout: outputText(result.stdout),
    stderr: outputText(result.stderr),
  }
}

describe('decision pack sync', () => {
  let tmpDir: string

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-decision-pack-'))
  })

  after(() => {
    if (tmpDir !== undefined) rmSync(tmpDir, { recursive: true, force: true })
  })

  it('matches the pinned package pack.json byte for byte', () => {
    const vendored = readFileSync(PACK_PATH)
    const pinned = readFileSync(PACKAGE_PACK_PATH)

    assert.ok(
      vendored.equals(pinned),
      'skills/ns-decision-records/vendor/checklist-decision-pack.json differs from @nodesource/checklist/pack.json'
    )
  })

  // nodesource/sourcerer#15: what an imported ADR keeps (its source, source-pack and More
  // Information) must name the public package, never an internal repository.
  it('names its entries with urn:nodesource URNs and the package, never an internal name', () => {
    const pack = readJson<Pack>(PACK_PATH)
    assert.strictEqual(pack.tool?.name, '@nodesource/checklist')
    assert.strictEqual(pack.repository?.name, '@nodesource/checklist')
    assert.ok(pack.adrs.length > 0)
    for (const adr of pack.adrs) {
      const uri = adr.source_uri ?? ''
      assert.ok(
        uri.startsWith(CHECKLIST_ITEM_URI) || uri.startsWith(PROFILE_URI),
        `source_uri "${uri}" is not a urn:nodesource checklist-item or profile URN`
      )
    }
    assert.doesNotMatch(readFileSync(PACK_PATH, 'utf8'), /sourcerer/i)
  })

  // skills/ ships in the public package, so no file there may name the private repository
  // the checklist comes from, not even to describe an older URN.
  it('keeps the internal repository name out of every file under skills/', () => {
    const skillsDir = join(REPO_ROOT, 'skills')
    const files = readdirSync(skillsDir, { recursive: true, encoding: 'utf8' })
      .filter((name) => statSync(join(skillsDir, name)).isFile())
    assert.ok(files.length > 0)
    for (const name of files) {
      assert.doesNotMatch(name, /sourcerer/i, `skills/${name}`)
      assert.doesNotMatch(readFileSync(join(skillsDir, name), 'utf8'), /sourcerer/i, `skills/${name}`)
    }
  })

  // ADRs seeded by pre-release builds keep a source with an older urn: prefix, so the skills
  // that find ADRs by source name the new URN and still accept the old one by its ending,
  // without spelling out the old prefix (skills/ ships in the public package).
  it('has the skills find ADRs by the new URN and still accept the old one', () => {
    const read = (...parts: string[]): string => readFileSync(join(REPO_ROOT, 'skills', ...parts), 'utf8').replace(/\s+/g, ' ')
    const decisionRecords = read('ns-decision-records', 'SKILL.md')
    assert.ok(decisionRecords.includes('vendor/checklist-decision-pack.json'))
    assert.ok(decisionRecords.includes('`urn:nodesource:checklist-item:<id>`'))
    assert.ok(decisionRecords.includes('`urn:nodesource:profile:regulatory-scope`'))
    assert.ok(decisionRecords.includes('an older `urn:` prefix that still ends in `:checklist-item:<id>` or `:profile:<id>`'))
    for (const file of [['ns-audit-checklist', 'SKILL.md'], ['ns-audit-checklist', 'references', 'applicability.md']]) {
      const text = read(...file)
      assert.ok(text.includes('`urn:nodesource:profile:regulatory-scope`'), file.join('/'))
      assert.ok(text.includes('in an ADR seeded by a pre-release build, a `source` ending in `:profile:regulatory-scope`'), file.join('/'))
    }
  })

  it('references only checklist items the pinned module knows', () => {
    const versionFile = join(tmpDir, 'version.json')
    const versionResult = runChecklist(['version', '--out', versionFile])
    assert.strictEqual(versionResult.status, 0, versionResult.stderr)
    const { checklist_version: checklistVersion } = readJson<VersionOutput>(versionFile)

    const factsFile = join(tmpDir, 'facts.json')
    writeFileSync(factsFile, JSON.stringify({
      checklist_version: checklistVersion,
      answers: {},
    }))

    const itemsFile = join(tmpDir, 'items.json')
    const applicableResult = runChecklist([
      'applicable',
      '--facts', factsFile,
      '--fields', 'id',
      '--out', itemsFile,
    ])
    assert.strictEqual(applicableResult.status, 0, applicableResult.stderr)
    const known = new Set(readJson<ScopeOutput>(itemsFile).items.map((item) => item.id))

    const pack = readJson<Pack>(PACK_PATH)
    // Profile entries (urn:nodesource:profile:*) are not checklist items.
    const referenced = pack.adrs
      .map((adr) => adr.source_uri)
      .filter((uri): uri is string => typeof uri === 'string' && uri.startsWith(CHECKLIST_ITEM_URI))
      .map((uri) => uri.slice(CHECKLIST_ITEM_URI.length))

    assert.ok(referenced.length > 0, 'the pack must reference at least one checklist item')
    for (const id of referenced) {
      assert.ok(known.has(id), `pack source_uri names an unknown checklist item "${id}"`)
    }
  })
})
