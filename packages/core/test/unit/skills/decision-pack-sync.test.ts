import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  'sourcerer-decision-pack.json'
)
const CHECKLIST_ITEM_URI = 'urn:sourcerer:checklist-item:'

const require = createRequire(import.meta.url)
const CHECKLIST_PATH = require.resolve('@nodesource/checklist/checklist.mjs')
const PACKAGE_PACK_PATH = require.resolve('@nodesource/checklist/pack.json')

interface Pack {
  adrs: Array<{ source_uri?: string }>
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
      'skills/ns-decision-records/vendor/sourcerer-decision-pack.json differs from @nodesource/checklist/pack.json'
    )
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
    // Profile entries (urn:sourcerer:profile:*) are not checklist items.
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
