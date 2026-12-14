import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// @ts-expect-error The script has no TypeScript declarations.
import { parseVendorEntry, resolveVendorSource, vendorDestinations } from '../../scripts/skill-vendor.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCRIPTS_DIR = join(__dirname, '..', '..', 'scripts')

type VendorValue = {
  package: string
  file: string
  to: string[]
}

type FakeRepo = {
  root: string
  coreDir: string
  skillsDir: string
}

function writeText (filePath: string, contents: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, contents)
}

function writeJson (filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function withFakeRepo (run: (repo: FakeRepo) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'nsolid-skill-vendor-'))
  try {
    const coreDir = join(root, 'packages', 'core')
    mkdirSync(coreDir, { recursive: true })
    writeJson(join(coreDir, 'package.json'), {
      name: 'nsolid-plugin',
      version: '1.0.3',
      dependencies: {},
    })
    run({ root, coreDir, skillsDir: join(root, 'skills') })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function setDependencies (repo: FakeRepo, dependencies: Record<string, string>): void {
  writeJson(join(repo.coreDir, 'package.json'), {
    name: 'nsolid-plugin',
    version: '1.0.3',
    dependencies,
  })
}

function setDevDependencies (repo: FakeRepo, devDependencies: Record<string, string>): void {
  writeJson(join(repo.coreDir, 'package.json'), {
    name: 'nsolid-plugin',
    version: '1.0.3',
    dependencies: {},
    devDependencies,
  })
}

// The exports map deliberately omits "./package.json", so resolving it with
// require.resolve would fail and only walking node_modules can find it.
function addPackage (
  repo: FakeRepo,
  location: 'root' | 'core',
  name: string,
  version: string,
  files: Record<string, string>
): void {
  const packageDir = location === 'root'
    ? join(repo.root, 'node_modules', name)
    : join(repo.coreDir, 'node_modules', name)
  writeJson(join(packageDir, 'package.json'), {
    name,
    version,
    exports: { '.': './index.js' },
  })
  for (const [relativePath, contents] of Object.entries(files)) {
    writeText(join(packageDir, relativePath), contents)
  }
}

function addSyncScripts (repo: FakeRepo, manifest: unknown): void {
  const scriptsDir = join(repo.coreDir, 'scripts')
  mkdirSync(scriptsDir, { recursive: true })
  for (const file of ['sync-shared-skill-assets.mjs', 'skill-pins.mjs', 'skill-vendor.mjs']) {
    cpSync(join(SCRIPTS_DIR, file), join(scriptsDir, file))
  }
  writeJson(join(scriptsDir, 'skill-assets.manifest.json'), manifest)
}

function runSyncScript (repo: FakeRepo, args: string[] = []): ReturnType<typeof spawnSync> {
  return spawnSync(
    process.execPath,
    [join(repo.coreDir, 'scripts', 'sync-shared-skill-assets.mjs'), ...args],
    { cwd: repo.coreDir, encoding: 'utf8' }
  )
}

function outputText (output: string | Buffer | null | undefined): string {
  return typeof output === 'string' ? output : output?.toString('utf8') ?? ''
}

function vendorValue (overrides: Partial<VendorValue> = {}): VendorValue {
  return {
    package: 'vendor-pkg',
    file: 'dist/checklist.mjs',
    to: ['ns-audit-checklist/vendor/checklist.mjs'],
    ...overrides,
  }
}

describe('parseVendorEntry', () => {
  it('returns the label, package, file, and destinations', () => {
    assert.deepEqual(
      parseVendorEntry('checklist.mjs', {
        package: 'vendor-pkg',
        file: 'dist/checklist.mjs',
        to: ['ns-audit-checklist/vendor/checklist.mjs', 'ns-audit-checklist/references/copy.mjs'],
      }),
      {
        label: 'checklist.mjs',
        package: 'vendor-pkg',
        file: 'dist/checklist.mjs',
        to: ['ns-audit-checklist/vendor/checklist.mjs', 'ns-audit-checklist/references/copy.mjs'],
      }
    )
  })

  it('rejects an entry that is not an object', () => {
    assert.throws(
      () => parseVendorEntry('checklist.mjs', ['ns-audit-checklist']),
      /VENDOR: checklist\.mjs: entry must be an object with package, file, and to/
    )
  })

  it('rejects a file with a .. segment', () => {
    assert.throws(
      () => parseVendorEntry('checklist.mjs', {
        package: 'vendor-pkg',
        file: 'dist/../checklist.mjs',
        to: ['ns-audit-checklist/vendor/checklist.mjs'],
      }),
      /VENDOR: checklist\.mjs: file "dist\/\.\.\/checklist\.mjs" must be a relative path inside the package/
    )
  })

  it('rejects an absolute file path', () => {
    assert.throws(
      () => parseVendorEntry('checklist.mjs', {
        package: 'vendor-pkg',
        file: '/tmp/checklist.mjs',
        to: ['ns-audit-checklist/vendor/checklist.mjs'],
      }),
      /VENDOR: checklist\.mjs: file "\/tmp\/checklist\.mjs" must be a relative path inside the package/
    )
  })

  it('rejects a to with a .. segment', () => {
    assert.throws(
      () => parseVendorEntry('checklist.mjs', {
        package: 'vendor-pkg',
        file: 'dist/checklist.mjs',
        to: ['ns-audit-checklist/../checklist.mjs'],
      }),
      /VENDOR: checklist\.mjs: to "ns-audit-checklist\/\.\.\/checklist\.mjs" must be a relative path inside a skill/
    )
  })

  it('rejects an absolute to', () => {
    assert.throws(
      () => parseVendorEntry('checklist.mjs', {
        package: 'vendor-pkg',
        file: 'dist/checklist.mjs',
        to: ['/tmp/checklist.mjs'],
      }),
      /VENDOR: checklist\.mjs: to "\/tmp\/checklist\.mjs" must be a relative path inside a skill/
    )
  })

  it('rejects a to with a backslash', () => {
    assert.throws(
      () => parseVendorEntry('checklist.mjs', {
        package: 'vendor-pkg',
        file: 'dist/checklist.mjs',
        to: ['ns-audit-checklist\\vendor\\checklist.mjs'],
      }),
      /VENDOR: checklist\.mjs: to "ns-audit-checklist\\vendor\\checklist\.mjs" must be a relative path inside a skill/
    )
  })

  it('rejects a to with a drive letter or a colon', () => {
    for (const to of ['C:/x/y.mjs', 'C:foo/y.mjs', 'skill/a:b.mjs']) {
      assert.throws(() => parseVendorEntry('x', vendorValue({ to: [to] })), /must be a relative path inside a skill/)
    }
  })

  it('rejects a single-segment to', () => {
    assert.throws(
      () => parseVendorEntry('checklist.mjs', {
        package: 'vendor-pkg',
        file: 'dist/checklist.mjs',
        to: ['checklist.mjs'],
      }),
      /VENDOR: checklist\.mjs: to "checklist\.mjs" must be "<skill>\/<path>" with at least 2 segments/
    )
  })
})

describe('resolveVendorSource', () => {
  it('resolves through an exports map that blocks <package>/package.json', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '1.2.3' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3', {
        'dist/checklist.mjs': 'export const checklist = true\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      const requireFromCore = createRequire(join(repo.coreDir, 'package.json'))
      assert.throws(
        () => requireFromCore.resolve('vendor-pkg/package.json'),
        /ERR_PACKAGE_PATH_NOT_EXPORTED/
      )

      const { source, version } = resolveVendorSource({
        coreDir: repo.coreDir,
        repoRoot: repo.root,
        entry,
      })
      assert.equal(version, '1.2.3')
      assert.equal(source, join(repo.root, 'node_modules', 'vendor-pkg', 'dist', 'checklist.mjs'))
      assert.equal(readFileSync(source, 'utf8'), 'export const checklist = true\n')
    })
  })

  it('prefers a package installed under packages/core over the repo root', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '1.2.3' })
      addPackage(repo, 'core', 'vendor-pkg', '1.2.3', {
        'dist/checklist.mjs': 'core copy\n',
      })
      addPackage(repo, 'root', 'vendor-pkg', '9.9.9', {
        'dist/checklist.mjs': 'root copy\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      const { source, version } = resolveVendorSource({
        coreDir: repo.coreDir,
        repoRoot: repo.root,
        entry,
      })
      assert.equal(version, '1.2.3')
      assert.equal(source, join(repo.coreDir, 'node_modules', 'vendor-pkg', 'dist', 'checklist.mjs'))
      assert.equal(readFileSync(source, 'utf8'), 'core copy\n')
    })
  })

  it('accepts an exact prerelease pin', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '1.2.3-rc.1' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3-rc.1', {
        'dist/checklist.mjs': 'prerelease\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      const { version } = resolveVendorSource({
        coreDir: repo.coreDir,
        repoRoot: repo.root,
        entry,
      })
      assert.equal(version, '1.2.3-rc.1')
    })
  })

  it('accepts an exact devDependency pin', () => {
    withFakeRepo((repo) => {
      setDevDependencies(repo, { 'vendor-pkg': '1.2.3' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3', {
        'dist/checklist.mjs': 'dev dependency\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      const { source, version } = resolveVendorSource({
        coreDir: repo.coreDir,
        repoRoot: repo.root,
        entry,
      })
      assert.equal(version, '1.2.3')
      assert.equal(readFileSync(source, 'utf8'), 'dev dependency\n')
    })
  })

  it('accepts a file: tarball devDependency and pins the version in its file name', () => {
    withFakeRepo((repo) => {
      setDevDependencies(repo, { 'vendor-pkg': 'file:vendor/vendor-pkg-1.2.3-dev.1.tgz' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3-dev.1', {
        'dist/checklist.mjs': 'tarball\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      const { version } = resolveVendorSource({
        coreDir: repo.coreDir,
        repoRoot: repo.root,
        entry,
      })
      assert.equal(version, '1.2.3-dev.1')
    })
  })

  it('rejects a file: tarball in dependencies, where a published install cannot resolve it', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': 'file:vendor/vendor-pkg-1.2.3-dev.1.tgz' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3-dev.1', {
        'dist/checklist.mjs': 'tarball\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: vendor-pkg must be an exact version in packages\/core dependencies or devDependencies, or a file:vendor\/<file>-<version>\.tgz tarball in devDependencies \(found "file:vendor\/vendor-pkg-1\.2\.3-dev\.1\.tgz" in dependencies\)/
      )
    })
  })

  it('rejects a tarball whose installed version differs from the file name', () => {
    withFakeRepo((repo) => {
      setDevDependencies(repo, { 'vendor-pkg': 'file:vendor/vendor-pkg-1.2.3-dev.1.tgz' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3-dev.2', {
        'dist/checklist.mjs': 'different tarball version\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: installed vendor-pkg@1\.2\.3-dev\.2 but packages\/core pins 1\.2\.3-dev\.1\. Run pnpm install\./
      )
    })
  })

  it('rejects a file: spec to a directory', () => {
    withFakeRepo((repo) => {
      setDevDependencies(repo, { 'vendor-pkg': 'file:vendor/vendor-pkg' })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: vendor-pkg must be an exact version in packages\/core dependencies or devDependencies, or a file:vendor\/<file>-<version>\.tgz tarball in devDependencies \(found "file:vendor\/vendor-pkg"\)/
      )
    })
  })

  it('rejects a file: spec outside vendor/', () => {
    withFakeRepo((repo) => {
      setDevDependencies(repo, { 'vendor-pkg': 'file:../x-1.0.0.tgz' })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: vendor-pkg must be an exact version in packages\/core dependencies or devDependencies, or a file:vendor\/<file>-<version>\.tgz tarball in devDependencies \(found "file:\.\.\/x-1\.0\.0\.tgz"\)/
      )
    })
  })

  it('rejects a range version', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '^1.2.0' })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: vendor-pkg must be an exact version in packages\/core dependencies or devDependencies, or a file:vendor\/<file>-<version>\.tgz tarball in devDependencies \(found "\^1\.2\.0"\)/
      )
    })
  })

  it('rejects a package that is not listed in dependencies or devDependencies', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, {})
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: vendor-pkg must be an exact version in packages\/core dependencies or devDependencies, or a file:vendor\/<file>-<version>\.tgz tarball in devDependencies \(not listed\)/
      )
    })
  })

  it('rejects an installed version that differs from the pin', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '1.2.3' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.4', {
        'dist/checklist.mjs': 'different version\n',
      })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: installed vendor-pkg@1\.2\.4 but packages\/core pins 1\.2\.3\. Run pnpm install\./
      )
    })
  })

  it('rejects a package that is not installed', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '1.2.3' })
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: vendor-pkg is not installed\. Run pnpm install\./
      )
    })
  })

  it('rejects a source file that does not exist in the package', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '1.2.3' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3', {})
      const entry = parseVendorEntry('checklist.mjs', vendorValue())

      assert.throws(
        () => resolveVendorSource({ coreDir: repo.coreDir, repoRoot: repo.root, entry }),
        /VENDOR: checklist\.mjs: vendor-pkg@1\.2\.3 does not contain dist\/checklist\.mjs/
      )
    })
  })
})

describe('vendorDestinations', () => {
  it('returns nested destinations that may rename the file', () => {
    withFakeRepo((repo) => {
      mkdirSync(join(repo.skillsDir, 'ns-audit-checklist'), { recursive: true })
      const entry = parseVendorEntry('checklist.mjs', vendorValue({
        to: [
          'ns-audit-checklist/vendor/checklist.mjs',
          'ns-audit-checklist/references/renamed-checklist.mjs',
        ],
      }))

      assert.deepEqual(vendorDestinations({ skillsDir: repo.skillsDir, entry }), [
        {
          to: 'ns-audit-checklist/vendor/checklist.mjs',
          dest: join(repo.skillsDir, 'ns-audit-checklist', 'vendor', 'checklist.mjs'),
        },
        {
          to: 'ns-audit-checklist/references/renamed-checklist.mjs',
          dest: join(repo.skillsDir, 'ns-audit-checklist', 'references', 'renamed-checklist.mjs'),
        },
      ])
    })
  })

  it('rejects a destination whose skill directory does not exist', () => {
    withFakeRepo((repo) => {
      const entry = parseVendorEntry('checklist.mjs', vendorValue({
        to: ['ns-missing/vendor/checklist.mjs'],
      }))

      assert.throws(
        () => vendorDestinations({ skillsDir: repo.skillsDir, entry }),
        /VENDOR: checklist\.mjs: skills\/ns-missing\/ does not exist/
      )
    })
  })
})

describe('sync-shared-skill-assets vendor entries', () => {
  it('syncs renamed and nested copies, then detects equal, different, and missing destinations', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '1.2.3' })
      addPackage(repo, 'root', 'vendor-pkg', '1.2.3', {
        'dist/checklist.mjs': 'export const checklist = true\n',
      })
      writeText(join(repo.skillsDir, 'ns-audit-checklist', 'SKILL.md'), '# Audit checklist\n')
      addSyncScripts(repo, {
        'checklist.mjs': {
          package: 'vendor-pkg',
          file: 'dist/checklist.mjs',
          to: [
            'ns-audit-checklist/vendor/checklist.mjs',
            'ns-audit-checklist/references/renamed-checklist.mjs',
          ],
        },
      })

      const sync = runSyncScript(repo)
      assert.equal(sync.status, 0, outputText(sync.stderr))
      assert.match(
        outputText(sync.stdout),
        /2 files synced from skill-assets\/; materialized package skills\//
      )
      const vendorCopy = join(repo.skillsDir, 'ns-audit-checklist', 'vendor', 'checklist.mjs')
      const renamedCopy = join(repo.skillsDir, 'ns-audit-checklist', 'references', 'renamed-checklist.mjs')
      assert.equal(readFileSync(vendorCopy, 'utf8'), 'export const checklist = true\n')
      assert.equal(readFileSync(renamedCopy, 'utf8'), 'export const checklist = true\n')
      assert.equal(
        readFileSync(join(repo.coreDir, 'skills', 'ns-audit-checklist', 'vendor', 'checklist.mjs'), 'utf8'),
        'export const checklist = true\n'
      )

      const equal = runSyncScript(repo, ['--check'])
      assert.equal(equal.status, 0, outputText(equal.stderr))
      assert.match(outputText(equal.stdout), /check: OK/)

      writeText(vendorCopy, 'locally changed\n')
      const different = runSyncScript(repo, ['--check'])
      assert.equal(different.status, 1)
      assert.match(
        outputText(different.stderr),
        /DRIFT: skills\/ns-audit-checklist\/vendor\/checklist\.mjs differs from vendor-pkg@1\.2\.3\/dist\/checklist\.mjs/
      )
      assert.equal(readFileSync(vendorCopy, 'utf8'), 'locally changed\n')

      rmSync(renamedCopy)
      const missing = runSyncScript(repo, ['--check'])
      assert.equal(missing.status, 1)
      assert.match(
        outputText(missing.stderr),
        /DRIFT: skills\/ns-audit-checklist\/references\/renamed-checklist\.mjs differs from vendor-pkg@1\.2\.3\/dist\/checklist\.mjs/
      )
      assert.equal(existsSync(renamedCopy), false)
    })
  })

  it('fails sync and check on a range version without copying anything', () => {
    withFakeRepo((repo) => {
      setDependencies(repo, { 'vendor-pkg': '^1.2.3' })
      writeText(join(repo.skillsDir, 'ns-audit-checklist', 'SKILL.md'), '# Audit checklist\n')
      addSyncScripts(repo, {
        'checklist.mjs': {
          package: 'vendor-pkg',
          file: 'dist/checklist.mjs',
          to: ['ns-audit-checklist/vendor/checklist.mjs'],
        },
      })

      for (const args of [[], ['--check']]) {
        const result = runSyncScript(repo, args)
        assert.equal(result.status, 1)
        assert.match(
          outputText(result.stderr),
          /VENDOR: checklist\.mjs: vendor-pkg must be an exact version in packages\/core dependencies or devDependencies, or a file:vendor\/<file>-<version>\.tgz tarball in devDependencies \(found "\^1\.2\.3"\)/
        )
      }
      assert.equal(
        existsSync(join(repo.skillsDir, 'ns-audit-checklist', 'vendor', 'checklist.mjs')),
        false
      )
    })
  })
})
