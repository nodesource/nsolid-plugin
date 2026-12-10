import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

// The pre-commit hook runs this suite with GIT_DIR and GIT_INDEX_FILE pointing at the real
// repository. Left set, every git call here would use it instead of the scratch repositories.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX']) {
  delete process.env[name]
}

// Step 1 of ns-audit-checklist's SKILL.md tells the model how to update a copied inventory. No
// script does it, so these tests run the git commands that step names, as written, and check
// that they find what the step says they find.
const skillMd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../skills/ns-audit-checklist/SKILL.md')
const startFromLast = readFileSync(skillMd, 'utf8').split('**Start from the last inventory.**')[1]?.split('\n')[0] ?? ''
const commands = [...startFromLast.matchAll(/`(git [^`]+)`/g)].map(match => match[1])

function named (needle: string): string {
  const command = commands.find(candidate => candidate.includes(needle))
  assert.ok(command, `step 1 names no git command with ${needle}`)
  return command
}

const tempRoots: string[] = []
after(async () => {
  for (const root of tempRoots) await fs.rm(root, { recursive: true, force: true })
})

function git (root: string, args: string[]): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd: root, encoding: 'utf8' })
}

// Runs a command as step 1 writes it, with each placeholder replaced.
function run (root: string, command: string, values: Record<string, string>): string {
  const args = command.split(' ').slice(1).map(arg => arg.replace(/<([a-z]+)>/g, (whole, key: string) => values[key] ?? whole))
  return git(root, args)
}

async function makeRepo (files: Record<string, string>): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'checklist-inventory-')))
  tempRoots.push(root)
  git(root, ['init', '-q'])
  git(root, ['config', 'user.name', 'Checklist Test'])
  git(root, ['config', 'user.email', 'checklist@example.com'])
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, ...relative.split('/'))
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, contents)
  }
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'initial'])
  return root
}

test('step 1 finds a service added inside a submodule whose pointer moved', async () => {
  const lib = await makeRepo({ 'apps/api/main.js': 'module.exports = 1\n' })
  const repo = await makeRepo({ 'apps/web/main.js': 'module.exports = 1\n' })
  git(repo, ['submodule', 'add', '-q', lib, 'vendor/lib'])
  git(repo, ['commit', '-q', '-m', 'add the submodule'])
  const commit = git(repo, ['rev-parse', 'HEAD']).trim()
  const inner = path.join(repo, 'vendor', 'lib')
  git(inner, ['config', 'user.name', 'Checklist Test'])
  git(inner, ['config', 'user.email', 'checklist@example.com'])

  // The last run's inventory came from `commit`. Since then the submodule gained apps/ingest.
  await fs.mkdir(path.join(inner, 'apps', 'ingest'))
  await fs.writeFile(path.join(inner, 'apps', 'ingest', 'main.js'), 'module.exports = 1\n')
  await fs.writeFile(path.join(inner, 'apps', 'ingest', 'Dockerfile'), 'FROM node:22\n')
  git(inner, ['add', '-A'])
  git(inner, ['commit', '-q', '-m', 'add ingest'])
  git(repo, ['commit', '-q', '-am', 'bump the submodule'])
  // And a runbook was written there and not committed.
  await fs.writeFile(path.join(inner, 'apps', 'ingest', 'RUNBOOK.md'), '# runbook\n')

  // The name-status diff alone shows only the pointer, not the service.
  assert.equal(run(repo, named('--name-status <commit>'), { commit }), 'M\tvendor/lib\n')

  const raw = run(repo, named('--raw'), { commit })
  const [fields, file] = raw.split('\t')
  const [oldMode, newMode, old] = fields.replace(/^:/, '').split(' ')
  assert.equal(file, 'vendor/lib\n')
  assert.equal(oldMode, '160000')
  assert.equal(newMode, '160000')

  const submodule = 'vendor/lib'
  assert.equal(run(repo, named('diff --name-status <old>'), { submodule, old }), 'A\tapps/ingest/Dockerfile\nA\tapps/ingest/main.js\n')
  assert.equal(run(repo, named('ls-files --others'), { submodule }), 'apps/ingest/RUNBOOK.md\n')
})

test('step 1 shows a submodule added since, with old mode 000000', async () => {
  const lib = await makeRepo({ 'apps/api/main.js': 'module.exports = 1\n' })
  const repo = await makeRepo({ 'apps/web/main.js': 'module.exports = 1\n' })
  const commit = git(repo, ['rev-parse', 'HEAD']).trim()
  git(repo, ['submodule', 'add', '-q', lib, 'vendor/lib'])
  git(repo, ['commit', '-q', '-m', 'add the submodule'])

  const line = run(repo, named('--raw'), { commit }).split('\n').find(entry => entry.endsWith('\tvendor/lib'))
  assert.ok(line, 'the raw diff has no line for vendor/lib')
  assert.match(line, /^:000000 160000 /)
})

test('step 1 lists the inventory afresh when the last run was dirty and recorded no dirty_paths', () => {
  assert.match(startFromLast, /afresh, without `inventory_from`, only when [^.]*dirty state is unknown/)
  assert.match(startFromLast, /A fresh audit also starts from the last inventory, under the same rules\./)
})
