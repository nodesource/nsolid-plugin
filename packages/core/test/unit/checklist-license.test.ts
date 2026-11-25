import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The checklist module's code is MIT and its content is CC BY-ND 4.0, both
// © NodeSource. Every copy the plugin ships carries that notice, and every
// package that ships the plugin declares both licenses.

const here = dirname(fileURLToPath(import.meta.url))
const coreDir = join(here, '..', '..')
const repoRoot = join(coreDir, '..', '..')

const LEGAL_CODE = 'https://creativecommons.org/licenses/by-nd/4.0/legalcode.en'
const LICENSE = 'MIT AND CC-BY-ND-4.0'

type VendorEntry = { package: string, file: string, to: string[] }

function checklistCopies (): string[] {
  const manifest = JSON.parse(readFileSync(join(coreDir, 'scripts', 'skill-assets.manifest.json'), 'utf8')) as Record<string, unknown>
  const skills = new Set<string>()
  for (const value of Object.values(manifest)) {
    const entry = value as VendorEntry
    if (entry && !Array.isArray(entry) && entry.package === '@nodesource/checklist') {
      for (const to of entry.to) skills.add(to.split('/')[0])
    }
  }
  return [...skills].sort()
}

// A README's text with its line breaks folded, so a sentence can wrap anywhere.
function readmeText (file: string): string {
  return readFileSync(file, 'utf8').replace(/\s+/g, ' ')
}

test('every skill that ships checklist content has the license notice beside it', () => {
  const skills = checklistCopies()
  assert.ok(skills.includes('ns-audit-checklist'))
  assert.ok(skills.includes('ns-decision-records'))
  const readmes = [
    ...skills.map((skill) => join(repoRoot, 'skills', skill, 'vendor', 'README.md')),
    join(coreDir, 'vendor', 'README.md'),
  ]
  for (const file of readmes) {
    const text = readmeText(file)
    assert.ok(text.includes('© NodeSource'), `${file} names the copyright holder`)
    assert.ok(text.includes(`[CC BY-ND 4.0](${LEGAL_CODE})`), `${file} links the CC BY-ND legal code`)
    assert.ok(text.includes('Adapting it for internal use is fine.'), `${file} allows internal adaptation`)
    assert.doesNotMatch(text, /github\.com\/nodesource\//i, `${file} links no NodeSource repository`)
  }
})

test('every package that ships the plugin declares both licenses', () => {
  for (const file of ['package.json', 'packages/core/package.json', 'packages/pi-plugin/package.json']) {
    const pkg = JSON.parse(readFileSync(join(repoRoot, file), 'utf8')) as { license?: string }
    assert.equal(pkg.license, LICENSE, file)
  }
})
