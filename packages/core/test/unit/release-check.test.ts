import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// @ts-expect-error The script has no TypeScript declarations.
import { findReleaseBlockers, vendoredPackages } from '../../scripts/release-blockers.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CHECK_SCRIPT = join(__dirname, '..', '..', 'scripts', 'release-check.mjs')

// Synthetic names: the check reads the package name from the manifest, so none
// of these tests depend on the checklist module's final name.
const MANIFEST = {
  'shared.cjs': ['some-skill'],
  'module.mjs': { package: '@example/vendored', file: 'module.mjs', to: ['some-skill/vendor/module.mjs'] },
  'pack.json': { package: '@example/vendored', file: 'pack.json', to: ['other-skill/vendor/pack.json'] },
}

type Pkg = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  engines?: Record<string, string>
}

const READY: Pkg = {
  dependencies: { '@example/vendored': '1.2.3' },
  devDependencies: {},
  engines: { node: '>=22.13.0' },
}

function blockers (pkg: Pkg, manifest: unknown = MANIFEST): string[] {
  return findReleaseBlockers({ pkg, manifest })
}

describe('vendoredPackages', () => {
  it('reads unique package names from the vendor entries only', () => {
    assert.deepEqual(vendoredPackages(MANIFEST), ['@example/vendored'])
  })

  it('reads the real manifest without a hardcoded package name', () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'scripts', 'skill-assets.manifest.json'), 'utf8'))
    assert.ok(vendoredPackages(manifest).length > 0)
  })
})

describe('findReleaseBlockers', () => {
  it('passes for an exact stable runtime dependency and a >=22.13 floor', () => {
    assert.deepEqual(blockers(READY), [])
  })

  it('blocks a dev-only file: tarball', () => {
    const result = blockers({
      ...READY,
      dependencies: {},
      devDependencies: { '@example/vendored': 'file:vendor/example-vendored-0.1.0-dev.5.tgz' },
    })
    assert.equal(result.length, 1)
    assert.match(result[0], /is dev-only/)
  })

  it('blocks a dev-only exact stable version too', () => {
    const result = blockers({ ...READY, dependencies: {}, devDependencies: { '@example/vendored': '1.2.3' } })
    assert.match(result.join('\n'), /is dev-only/)
  })

  it('blocks a vendored package missing from both dependency lists', () => {
    const result = blockers({ ...READY, dependencies: {} })
    assert.equal(result.length, 1)
    assert.match(result[0], /is not listed in dependencies/)
  })

  for (const spec of [
    '^1.2.3',
    '~1.2.3',
    '>=1.2.3',
    '1.x',
    '*',
    'latest',
    'next',
    '1.2.3-rc.1',
    '0.1.0-dev.5',
    'v1.2.3',
    '=1.2.3',
    'file:vendor/example-vendored-1.2.3.tgz',
    'file:../vendored',
    'npm:@example/other@1.2.3',
    'github:example/vendored',
    'https://example.com/vendored-1.2.3.tgz',
  ]) {
    it(`blocks the runtime specifier "${spec}"`, () => {
      const result = blockers({ ...READY, dependencies: { '@example/vendored': spec } })
      assert.equal(result.length, 1)
      assert.match(result[0], /must be an exact stable version/)
    })
  }

  it('blocks a leftover devDependencies entry next to the runtime pin', () => {
    const result = blockers({
      ...READY,
      devDependencies: { '@example/vendored': 'file:vendor/example-vendored-0.1.0-dev.5.tgz' },
    })
    assert.equal(result.length, 1)
    assert.match(result[0], /also listed in devDependencies/)
  })

  for (const range of ['>=22.13.0', '>=22.13', '^22.13.0 || >=24', '>=24.0.0', '22.13.x || 24.x']) {
    it(`accepts the Node floor "${range}"`, () => {
      assert.deepEqual(blockers({ ...READY, engines: { node: range } }), [])
    })
  }

  for (const range of ['>=22.3.0', '>=22.12.9', '>=20', '>=22', '^22.0.0', '*', '>=18 <19 || >=22.13']) {
    it(`blocks the Node floor "${range}"`, () => {
      const result = blockers({ ...READY, engines: { node: range } })
      assert.equal(result.length, 1)
      assert.match(result[0], /admits Node\.js below 22\.13\.0/)
    })
  }

  it('blocks a missing engines.node', () => {
    const result = blockers({ ...READY, engines: {} })
    assert.match(result.join('\n'), /engines\.node is missing/)
  })

  it('blocks an invalid engines.node', () => {
    const result = blockers({ ...READY, engines: { node: 'not a range' } })
    assert.match(result.join('\n'), /not a valid semver range/)
  })

  for (const range of ['<0.0.0', '>=24 <23', '>=22.13.0 <22.13.0']) {
    it(`blocks the unsatisfiable Node range "${range}"`, () => {
      const result = blockers({ ...READY, engines: { node: range } })
      assert.equal(result.length, 1)
      assert.match(result[0], /matches no Node\.js version/)
    })
  }

  for (const [label, manifest] of [
    ['an empty manifest', {}],
    ['a manifest of shared files only', { 'shared.cjs': ['some-skill'] }],
  ] as const) {
    it(`fails closed for ${label}`, () => {
      const result = blockers(READY, manifest)
      assert.equal(result.length, 1)
      assert.match(result[0], /no package-backed skill assets/)
    })
  }

  for (const [label, manifest] of [
    ['null', null],
    ['an array', []],
    ['a string', 'manifest'],
  ] as const) {
    it(`blocks a manifest root that is ${label}`, () => {
      const result = blockers(READY, manifest)
      assert.equal(result.length, 1)
      assert.match(result[0], /must be a JSON object/)
    })
  }

  for (const [label, entry] of [
    ['a missing package', { file: 'module.mjs', to: ['some-skill/vendor/module.mjs'] }],
    ['an empty package', { package: '', file: 'module.mjs', to: ['some-skill/vendor/module.mjs'] }],
    ['a non-string package', { package: 7, file: 'module.mjs', to: ['some-skill/vendor/module.mjs'] }],
    ['a missing to list', { package: '@example/vendored', file: 'module.mjs' }],
    ['a null entry', null],
  ] as const) {
    it(`blocks a package declaration with ${label}`, () => {
      const result = blockers(READY, { 'module.mjs': entry })
      assert.equal(result.length, 1)
      assert.match(result[0], /invalid package declaration/)
    })
  }

  it('still checks the valid declarations next to an invalid one', () => {
    const result = blockers({ ...READY, dependencies: {} }, { ...MANIFEST, 'broken.mjs': { file: 'x.mjs', to: ['s/x.mjs'] } })
    assert.equal(result.length, 2)
    assert.match(result.join('\n'), /invalid package declaration/)
    assert.match(result.join('\n'), /@example\/vendored is not listed/)
  })

  it('reports every blocker of the current development shape', () => {
    const result = blockers({
      dependencies: {},
      devDependencies: { '@example/vendored': 'file:vendor/example-vendored-0.1.0-dev.5.tgz' },
      engines: { node: '>=22.3.0' },
    })
    assert.equal(result.length, 2)
  })
})

describe('release-check CLI', () => {
  function runCheck (pkg: Pkg, manifest: unknown = MANIFEST): ReturnType<typeof spawnSync> {
    const coreDir = mkdtempSync(join(tmpdir(), 'nsolid-release-check-'))
    try {
      mkdirSync(join(coreDir, 'scripts'))
      writeFileSync(join(coreDir, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0', ...pkg }))
      writeFileSync(join(coreDir, 'scripts', 'skill-assets.manifest.json'), JSON.stringify(manifest))
      return spawnSync(process.execPath, [CHECK_SCRIPT, '--core-dir', coreDir], { encoding: 'utf8' })
    } finally {
      rmSync(coreDir, { recursive: true, force: true })
    }
  }

  it('exits 0 for a ready fixture and states what it cannot show', () => {
    const result = runCheck(READY)
    assert.equal(result.status, 0, String(result.stderr))
    assert.match(String(result.stdout), /no local release blockers/)
    assert.match(String(result.stdout), /does not show that the dependency is published/)
  })

  it('exits 1 and lists blockers for a blocked fixture', () => {
    const result = runCheck({
      devDependencies: { '@example/vendored': 'file:vendor/example-vendored-0.1.0-dev.5.tgz' },
      engines: { node: '>=22.3.0' },
    })
    assert.equal(result.status, 1)
    assert.match(String(result.stderr), /2 local release blocker/)
    assert.match(String(result.stderr), /does not show that the dependency is published/)
  })

  it('exits 2 when the package directory cannot be read', () => {
    const parent = mkdtempSync(join(tmpdir(), 'nsolid-release-check-'))
    try {
      const result = spawnSync(process.execPath, [CHECK_SCRIPT, '--core-dir', join(parent, 'missing')], { encoding: 'utf8' })
      assert.equal(result.status, 2)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  for (const range of ['<0.0.0', '>=24 <23']) {
    it(`exits 1 for the unsatisfiable Node range "${range}"`, () => {
      const result = runCheck({ ...READY, engines: { node: range } })
      assert.equal(result.status, 1)
      assert.match(String(result.stderr), /matches no Node\.js version/)
    })
  }

  it('exits 1 for a manifest with no package-backed assets', () => {
    const result = runCheck(READY, {})
    assert.equal(result.status, 1)
    assert.match(String(result.stderr), /no package-backed skill assets/)
  })

  for (const args of [
    ['--core-dir'],
    ['--core-dir', ''],
    ['--core-dir', '--verbose'],
    ['--verbose'],
    ['extra'],
    ['--core-dir', '.', 'extra'],
    ['--core-dir=.'],
  ]) {
    it(`exits 2 with usage for the arguments ${JSON.stringify(args)}`, () => {
      const result = spawnSync(process.execPath, [CHECK_SCRIPT, ...args], { encoding: 'utf8' })
      assert.equal(result.status, 2)
      assert.match(String(result.stderr), /invalid arguments/)
      assert.match(String(result.stderr), /usage: node scripts\/release-check\.mjs \[--core-dir <dir>\]/)
    })
  }
})
