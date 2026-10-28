import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// @ts-expect-error The script has no TypeScript declarations.
import { findPinMismatches } from '../../scripts/skill-pins.mjs'

function withSkillsDir (run: (skillsDir: string) => void): void {
  const skillsDir = mkdtempSync(join(tmpdir(), 'nsolid-skill-assets-'))
  try {
    run(skillsDir)
  } finally {
    rmSync(skillsDir, { recursive: true, force: true })
  }
}

function writeSkillFile (skillsDir: string, relativePath: string, contents: string): void {
  const filePath = join(skillsDir, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, contents)
}

describe('findPinMismatches', () => {
  it('returns no mismatches when skills have no pins', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-example/SKILL.md', '# Example\n\nNo install command here.\n')
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [])
    })
  })

  it('accepts a pin that matches the package version', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-switch-org/SKILL.md', 'npx -y nsolid-plugin@1.0.3 switch-org\n')
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [])
    })
  })

  it('reports the relative file, 1-based line, and found version of a mismatched pin', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(
        skillsDir,
        'ns-switch-org/SKILL.md',
        '# Switch org\n\n```sh\nnpx -y nsolid-plugin@1.0.2 switch-org --harness <harness>\n```\n'
      )
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [
        { file: 'ns-switch-org/SKILL.md', line: 4, found: '1.0.2' },
      ])
    })
  })

  it('scans nested markdown files', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-example/references/setup.md', 'npx -y nsolid-plugin@1.0.1 install\n')
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [
        { file: 'ns-example/references/setup.md', line: 1, found: '1.0.1' },
      ])
    })
  })

  it('leaves a sentence-ending period out of the version', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-example/SKILL.md', 'Run `npx -y nsolid-plugin@1.0.3`, or npx -y nsolid-plugin@1.0.3.\n')
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [])
    })
  })

  it('compares a prerelease pin as a whole', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-example/SKILL.md', 'npx -y nsolid-plugin@1.1.0-rc.1.\n')
      assert.deepEqual(findPinMismatches(skillsDir, '1.1.0-rc.1'), [])
      assert.deepEqual(findPinMismatches(skillsDir, '1.1.0'), [
        { file: 'ns-example/SKILL.md', line: 1, found: '1.1.0-rc.1' },
      ])
    })
  })

  it('ignores files that are neither markdown nor scripts, and vendored copies', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-example/notes.txt', 'npx -y nsolid-plugin@1.0.2 install\n')
      writeSkillFile(skillsDir, 'ns-example/vendor/tool.mjs', "run('npx -y nsolid-plugin@1.0.2 install')\n")
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [])
    })
  })

  it('reports a pin that is not an exact version, such as latest or a range', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-example/SKILL.md', 'npx -y nsolid-plugin@latest setup\nnpx -y nsolid-plugin@^1.0.3 setup\n')
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [
        { file: 'ns-example/SKILL.md', line: 1, found: 'latest' },
        { file: 'ns-example/SKILL.md', line: 2, found: '^1.0.3' },
      ])
    })
  })

  it('checks pins in skill scripts too', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(skillsDir, 'ns-example/helper.cjs', "throw new Error('Run: npx -y nsolid-plugin@1.0.2 setup')\n")
      writeSkillFile(skillsDir, 'ns-example/ok.cjs', "throw new Error('Run: npx -y nsolid-plugin@1.0.3 setup')\n")
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [
        { file: 'ns-example/helper.cjs', line: 1, found: '1.0.2' },
      ])
    })
  })

  it('reports an npx call with no version, but not a pinned one or another package', () => {
    withSkillsDir((skillsDir) => {
      writeSkillFile(
        skillsDir,
        'ns-example/helper.cjs',
        "'Run: npx -y nsolid-plugin setup --harness <harness>'\n'npx -y nsolid-plugin@1.0.3 setup'\n'npx nsolid-plugin-private x'\n"
      )
      assert.deepEqual(findPinMismatches(skillsDir, '1.0.3'), [
        { file: 'ns-example/helper.cjs', line: 1, found: null, text: 'npx -y nsolid-plugin' },
      ])
    })
  })
})
