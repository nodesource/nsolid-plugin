import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const script = join(import.meta.dirname, '..', '..', '..', '..', 'scripts', 'check-version-bump.mjs')

let temp: string
let repo: string
let env: NodeJS.ProcessEnv

function git (...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function write (path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), content)
}

function setVersion (version: unknown): void {
  write('bundle.json', JSON.stringify({ name: 'nsolid-plugin', version }))
}

function commit (): string {
  git('add', '-A')
  git('commit', '-q', '--allow-empty', '-m', 'test')
  return git('rev-parse', 'HEAD')
}

function check (base: string, candidate = 'HEAD', cwd = repo) {
  return spawnSync(process.execPath, [script, base, candidate], { cwd, env, encoding: 'utf8' })
}

function passes (base: string): void {
  const result = check(base)
  assert.equal(result.status, 0, result.stderr)
}

function fails (base: string, ...expected: string[]): void {
  const result = check(base)
  assert.equal(result.status, 1, result.stdout)
  for (const text of expected) assert.ok(result.stderr.includes(text), `missing ${text} in:\n${result.stderr}`)
}

describe('check-version-bump', () => {
  let base: string

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'nsolid-version-bump-'))
    repo = join(temp, 'repo')
    mkdirSync(repo)
    // The pre-commit hook runs these tests with GIT_DIR and friends set, which
    // would point every command here at the real repository.
    env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')))
    env.GIT_CONFIG_NOSYSTEM = '1'
    env.GIT_CONFIG_GLOBAL = join(temp, 'gitconfig')
    writeFileSync(env.GIT_CONFIG_GLOBAL,
      '[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n')

    git('init', '-q', '-b', 'main')
    setVersion('1.9.0')
    write('README.md', 'readme\n')
    write('skills/ns-demo/SKILL.md', 'skill\n')
    write('skills/ns-demo/helper.cjs', 'helper\n')
    write('packages/core/src/index.ts', 'export {}\n')
    base = commit()
  })

  afterEach(() => rmSync(temp, { recursive: true, force: true }))

  it('passes docs and test changes even when the base already differs from its tag', () => {
    git('tag', 'v1.9.0')
    write('skills/ns-demo/SKILL.md', 'drift\n')
    const drifted = commit()
    write('README.md', 'changed\n')
    write('packages/core/README.md', 'changed\n')
    write('packages/core/test/unit/a.test.ts', 'changed\n')
    write('skills-notes.md', 'changed\n')
    commit()
    passes(drifted)
  })

  for (const path of [
    '.agents/plugins/marketplace.json',
    '.claude-mcp.json',
    '.claude-plugin/marketplace.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    '.mcp.json',
    '.npmrc',
    'mcp_config.json',
    'package.json',
    'packages/core/bundle.json',
    'packages/core/package.json',
    'packages/core/scripts/setup.mjs',
    'packages/core/src/mcp/index.ts',
    'packages/core/tsconfig.json',
    'packages/pi-plugin/index.js',
    'packages/pi-plugin/package.json',
    'plugin.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'scripts/mcp-wrapper.js',
    'scripts/plugin-generators.mjs',
    'scripts/sync-plugin-assets.mjs',
    'skill-assets/wait.cjs',
    'skills/ns-demo/SKILL.md',
    'skills/ns-demo/référence 1.md',
    'tsconfig.json',
  ]) {
    it(`requires a new version for ${path}`, () => {
      write(path, 'changed\n')
      commit()
      fails(base, '1.9.0', JSON.stringify(path))
      setVersion('1.9.1')
      commit()
      passes(base)
    })
  }

  it('requires a new version when bundle.json changes', () => {
    write('bundle.json', JSON.stringify({ name: 'changed', version: '1.9.0' }))
    commit()
    fails(base, '1.9.0', '"bundle.json"')
  })

  it('reports a deleted shipped file', () => {
    rmSync(join(repo, 'skills/ns-demo/helper.cjs'))
    commit()
    fails(base, '"skills/ns-demo/helper.cjs"')
  })

  it('reports a file moved out of a shipped path', () => {
    mkdirSync(join(repo, 'docs'))
    renameSync(join(repo, 'skills/ns-demo/helper.cjs'), join(repo, 'docs/helper.cjs'))
    commit()
    fails(base, '"skills/ns-demo/helper.cjs"')
  })

  it('reports both sides of a move between shipped paths', () => {
    renameSync(join(repo, 'skills/ns-demo/helper.cjs'), join(repo, 'skills/ns-demo/moved.cjs'))
    commit()
    fails(base, '"skills/ns-demo/helper.cjs"', '"skills/ns-demo/moved.cjs"')
  })

  it('finds the same changes from a subdirectory', () => {
    write('skills/ns-demo/SKILL.md', 'changed\n')
    commit()
    const result = check(base, 'HEAD', join(repo, 'packages'))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /"skills\/ns-demo\/SKILL\.md"/)
  })

  it('compares versions as numbers', () => {
    setVersion('1.10.0')
    const newer = commit()
    passes(base)
    setVersion('1.9.9')
    commit()
    fails(newer, '1.9.9', '1.10.0')
  })

  it('rejects a downgrade of a more significant part', () => {
    setVersion('0.99.99')
    commit()
    fails(base, '0.99.99', '1.9.0')
  })

  it('accepts the largest version part npm accepts', () => {
    setVersion('1.9.9007199254740990')
    const previous = commit()
    setVersion('1.9.9007199254740991')
    commit()
    passes(previous)
  })

  for (const version of ['1.9.9007199254740992', '2.0.0-rc.1', '2.0', 'v2.0.0', '02.0.0', '2.0.0\n', 2, undefined]) {
    it(`rejects version ${JSON.stringify(version)}`, () => {
      setVersion(version)
      commit()
      fails(base, 'not a plain x.y.z')
    })
  }

  for (const annotated of [false, true]) {
    it(`rejects different files under an existing ${annotated ? 'annotated' : 'lightweight'} tag`, () => {
      setVersion('1.10.0')
      write('skills/ns-demo/SKILL.md', 'released\n')
      commit()
      git('tag', ...(annotated ? ['-a', '-m', 'release'] : []), 'v1.10.0')
      write('packages/core/src/index.ts', 'export const late = 1\n')
      commit()
      fails(base, 'version 1.10.0', 'v1.10.0', '"packages/core/src/index.ts"')
      // Only the files that differ from the release are offending.
      assert.doesNotMatch(check(base).stderr, /SKILL\.md/)
    })
  }

  it('accepts a squash commit with the same shipped files as the tag', () => {
    git('checkout', '-q', '-b', 'release')
    setVersion('1.10.0')
    write('skills/ns-demo/SKILL.md', 'released\n')
    commit()
    git('tag', '-a', '-m', 'release', 'v1.10.0')
    git('checkout', '-q', 'main')
    git('merge', '-q', '--squash', 'release')
    write('README.md', 'docs may differ\n')
    const squashed = commit()
    assert.notEqual(squashed, git('rev-parse', 'v1.10.0^{commit}'))
    passes(base)
  })

  it('checks a merge tree against its first parent, so a version taken by the base is rejected', () => {
    git('checkout', '-q', '-b', 'feature')
    setVersion('1.10.0')
    write('skills/ns-demo/SKILL.md', 'feature\n')
    commit()
    passes('main')

    git('checkout', '-q', 'main')
    setVersion('1.10.0')
    write('packages/core/src/index.ts', 'export const other = 1\n')
    commit()
    git('merge', '-q', '--no-ff', '-m', 'merge', 'feature')

    fails('HEAD^1', '1.10.0', '"skills/ns-demo/SKILL.md"')
    // The old merge base would have hidden the collision.
    passes(base)
  })

  it('fails when a commit cannot be resolved or an argument is missing', () => {
    fails('missing', 'cannot resolve commit "missing"')
    fails('--all', 'cannot resolve commit "--all"')
    fails('', 'usage:')
  })
})
