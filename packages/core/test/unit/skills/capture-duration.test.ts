import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SkillRef } from '../../../src/types.js'

// #371: the capture skills default to 30 s captures inside the tools' durationMs range, the leak
// hunter's peak matches its baseline, and removed recovery copies are not packaged.
// The recovery prose itself is reviewed against the server contracts, not by wording tests.

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(here, '../../../../..')
const fixture = path.join(REPO_ROOT, 'packages/core/test/fixtures/nsolid-mcp/tools-list.json')
const { tools } = JSON.parse(readFileSync(fixture, 'utf8')) as {
  tools: { name: string, inputSchema: { properties: Record<string, { type?: string, minimum?: number, maximum?: number }> } }[]
}
const durationSchema = (tool: string) => {
  const schema = tools.find(t => t.name === tool)?.inputSchema.properties.durationMs
  assert.ok(schema, `${tool} has no durationMs in the recorded tools/list`)
  return schema
}

const DEFAULT_MS = 30_000
const RECOVERY = 'capture-recovery.md'

// The timed capture tools each skill calls.
const CAPTURES: Record<string, string[]> = {
  'ns-cpu-spike-analysis': ['take_cpu_profile'],
  'ns-generate-asset': ['take_cpu_profile', 'take_heap_sampling', 'take_heap_profile'],
  'ns-memory-spike-analysis': ['take_heap_sampling'],
  'ns-advanced-memory-leak-hunter': ['take_heap_sampling'],
}
const SKILLS = Object.keys(CAPTURES)

/**
 * Every `durationMs: <value>` in `text`, read as the whole literal up to the closing backtick or
 * separator, so `30000.5` reads as 30000.5 (and `30_000` or `30s` as NaN), never as its digits.
 */
function durationLiterals (text: string): number[] {
  return [...text.matchAll(/durationMs:\s*([^\s`,;)]+)/g)].map(m => Number(m[1]))
}

/** Every `durationMs: <value>` a line naming `tool` passes. */
function durationsFor (md: string, tool: string): number[] {
  return md.split('\n')
    .filter(line => line.includes(`\`${tool}\``))
    .flatMap(durationLiterals)
}

function section (md: string, startHeading: RegExp, endHeading: RegExp): string {
  const start = md.search(startHeading)
  assert.ok(start >= 0, `missing section ${startHeading}`)
  const rest = md.slice(start)
  const end = rest.slice(1).search(endHeading)
  return end < 0 ? rest : rest.slice(0, end + 1)
}

const read = (...segments: string[]) => readFileSync(path.join(...segments), 'utf8')
const source = (name: string) => read(REPO_ROOT, 'skills', name, 'SKILL.md')

/** A shipped skill tree carries the corrected source without a duplicated recovery guide. */
function assertShipped (skillsDir: string, label: string): void {
  for (const name of SKILLS) {
    assert.equal(read(skillsDir, name, 'SKILL.md'), source(name), `${label}: ${name}/SKILL.md differs from source`)
    assert.ok(!existsSync(path.join(skillsDir, name, RECOVERY)), `${label}: ${name} still ships ${RECOVERY}`)
  }
}

function run (script: string, cwd: string, env: NodeJS.ProcessEnv = {}, args: string[] = []): void {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `${path.basename(script)} failed:\n${result.stdout}\n${result.stderr}`)
}

function withTempRoot (prefix: string, body: (root: string) => void | Promise<void>) {
  return async () => {
    const root = mkdtempSync(path.join(tmpdir(), prefix))
    try {
      await body(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

describe('capture duration contract (#371)', () => {
  it('the 30 s default is inside every capture tool\'s durationMs range', () => {
    for (const tool of new Set(Object.values(CAPTURES).flat())) {
      const { type, minimum, maximum } = durationSchema(tool)
      assert.equal(type, 'integer', tool)
      assert.equal(minimum, 1_000, tool)
      assert.equal(maximum, 60_000, tool)
      assert.ok(DEFAULT_MS >= minimum! && DEFAULT_MS <= maximum!, tool)
    }
  })

  for (const name of SKILLS) {
    it(`${name} passes the 30 s default to every timed capture`, () => {
      const md = source(name)
      for (const tool of CAPTURES[name]) {
        const found = durationsFor(md, tool)
        assert.ok(found.length > 0, `${tool} is called without a durationMs`)
        assert.deepEqual([...new Set(found)], [DEFAULT_MS], `${tool} durations ${found}`)
      }
      const every = durationLiterals(md)
      assert.deepEqual([...new Set(every)], [DEFAULT_MS], `stray durations ${every}`)
      assert.deepEqual(durationsFor(md, 'take_heap_snapshot'), [], 'a snapshot takes no durationMs')
    })
  }

  it('the leak hunter defaults baseline and peak to the same duration', () => {
    const md = source('ns-advanced-memory-leak-hunter')
    const baseline = durationsFor(section(md, /^### Phase 1/m, /^### /m), 'take_heap_sampling')
    const peak = durationsFor(section(md, /^### Phase 3/m, /^### /m), 'take_heap_sampling')
    assert.deepEqual(baseline, [DEFAULT_MS])
    assert.deepEqual(peak, baseline)
  })

  it('does not package the removed duplicate recovery guide', () => {
    const manifest = JSON.parse(read(REPO_ROOT, 'packages/core/scripts/skill-assets.manifest.json')) as Record<string, unknown>
    assert.ok(!(RECOVERY in manifest), `${RECOVERY} remains in the shared asset manifest`)
    assert.ok(!existsSync(path.join(REPO_ROOT, 'skill-assets', RECOVERY)))
    for (const name of SKILLS) {
      assert.ok(!existsSync(path.join(REPO_ROOT, 'skills', name, RECOVERY)), `${name} still bundles ${RECOVERY}`)
    }
  })
})

describe('capture skills as shipped (#371)', () => {
  it('installing the skills ships the corrected source', withTempRoot('capture-install-', async (dest) => {
    const { installSkillsToDirectory } = await import('../../../src/skills/skill-copier.js')
    const bundle = JSON.parse(read(REPO_ROOT, 'bundle.json')) as { skills: SkillRef[] }
    const refs = SKILLS.map(name => {
      const ref = bundle.skills.find(s => s.name === name)
      assert.ok(ref, `${name} is not in bundle.json`)
      return ref
    })
    await installSkillsToDirectory(refs, REPO_ROOT, dest)
    assertShipped(dest, 'installed')
  }))

  it('the Pi package materializes the corrected skills', withTempRoot('capture-pi-', (root) => {
    // The Pi materializer takes its workspace root from NSOLID_PLUGIN_SYNC_ROOT.
    cpSync(path.join(REPO_ROOT, 'bundle.json'), path.join(root, 'bundle.json'))
    cpSync(path.join(REPO_ROOT, 'skills'), path.join(root, 'skills'), { recursive: true })
    mkdirSync(path.join(root, 'packages', 'pi-plugin'), { recursive: true })
    run(path.join(REPO_ROOT, 'scripts', 'sync-plugin-assets.mjs'), root, { NSOLID_PLUGIN_SYNC_ROOT: root }, ['--materialize-skills'])
    assertShipped(path.join(root, 'packages', 'pi-plugin', 'skills'), 'pi-plugin')
  }))

  it('the npm core package materializes the corrected skills from skill-assets/', withTempRoot('capture-core-', (root) => {
    // The core sync resolves the repository from its own location, so it runs from a copy of the
    // core package's scripts directory and the sources. Its vendored dependency resolves through
    // the real node_modules.
    const coreDir = path.join(root, 'packages', 'core')
    const scriptsDir = path.join(coreDir, 'scripts')
    cpSync(path.join(REPO_ROOT, 'packages/core/scripts'), scriptsDir, { recursive: true })
    cpSync(path.join(REPO_ROOT, 'packages/core/package.json'), path.join(coreDir, 'package.json'))
    symlinkSync(path.join(REPO_ROOT, 'packages/core/node_modules'), path.join(coreDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    cpSync(path.join(REPO_ROOT, 'skill-assets'), path.join(root, 'skill-assets'), { recursive: true })
    cpSync(path.join(REPO_ROOT, 'skills'), path.join(root, 'skills'), { recursive: true })
    run(path.join(scriptsDir, 'sync-shared-skill-assets.mjs'), coreDir)
    assertShipped(path.join(coreDir, 'skills'), 'core package')
  }))
})
