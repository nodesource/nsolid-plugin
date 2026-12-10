import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..')
const ADRCTL = join(REPO_ROOT, 'skills', 'ns-decision-records', 'vendor', 'adrctl.mjs')

// The pre-commit hook runs this suite with GIT_DIR and GIT_INDEX_FILE pointing at the real
// repository. Left set, adrctl's `git init` re-initializes that repository (and marks it
// bare) instead of creating one in the scratch folder.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) {
  delete process.env[name]
}

function adrctl (cwd: string, args: string[]): { status: number, output: string } {
  const result = spawnSync(process.execPath, [ADRCTL, ...args], { cwd, encoding: 'utf8' })
  if (result.error) throw result.error
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` }
}

// SKILL.md tells the agent to run `adrctl init` for a new shared decision repository.
// adrctl reads the repository template from ../templates/adr-repo, next to vendor/.
describe('bundled adrctl init', () => {
  let tmpDir: string

  before(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'nsolid-adrctl-init-'))
  })

  after(() => {
    if (tmpDir !== undefined) rmSync(tmpDir, { recursive: true, force: true })
  })

  it('scaffolds a decision repository from the skill folder', () => {
    const init = adrctl(tmpDir, ['init', 'decisions-repo'])
    assert.strictEqual(init.status, 0, init.output)

    const repo = join(tmpDir, 'decisions-repo')
    for (const file of [
      'README.md',
      'decisions/README.md',
      'decisions/0001-record-architecture-decisions-with-madr.md',
      '.github/pull_request_template.md',
      '.github/workflows/adr-validate.yml',
      'tools/adrctl.mjs',
      '.adr.json',
      '.git',
    ]) {
      assert.ok(existsSync(join(repo, file)), `init did not create ${file}`)
    }
    assert.doesNotMatch(readFileSync(join(repo, 'README.md'), 'utf8'), /\{\{(date|dir)\}\}/)

    const validate = adrctl(repo, ['validate', '--strict'])
    assert.strictEqual(validate.status, 0, validate.output)
  })
})
