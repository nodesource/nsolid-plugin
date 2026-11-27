import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The checklist module's code is MIT, its checklist content is CC BY-ND 4.0 and
// its decision pack is CC BY 4.0, all © NodeSource. Every copy the plugin ships
// carries the notice for what it is, and every package that ships the plugin
// declares the three licenses.

const here = dirname(fileURLToPath(import.meta.url))
const coreDir = join(here, '..', '..')
const repoRoot = join(coreDir, '..', '..')

const LEGAL_CODE = 'https://creativecommons.org/licenses/by-nd/4.0/legalcode.en'
const PACK_LEGAL_CODE = 'https://creativecommons.org/licenses/by/4.0/legalcode.en'
const LICENSE = 'MIT AND CC-BY-ND-4.0 AND CC-BY-4.0'

type VendorEntry = { package: string, file: string, to: string[] }

// The skills that ship a copy of the given file from the checklist package.
function checklistCopies (file: string): string[] {
  const manifest = JSON.parse(readFileSync(join(coreDir, 'scripts', 'skill-assets.manifest.json'), 'utf8')) as Record<string, unknown>
  const skills = new Set<string>()
  for (const value of Object.values(manifest)) {
    const entry = value as VendorEntry
    if (entry && !Array.isArray(entry) && entry.package === '@nodesource/checklist' && entry.file === file) {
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
  const skills = checklistCopies('checklist.mjs')
  assert.ok(skills.includes('ns-audit-checklist'))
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

test('every skill that ships the decision pack has the CC BY 4.0 notice beside it', () => {
  const skills = checklistCopies('pack.json')
  assert.deepEqual(skills, ['ns-decision-records'])
  for (const file of [
    ...skills.map((skill) => join(repoRoot, 'skills', skill, 'vendor', 'README.md')),
    join(coreDir, 'vendor', 'README.md'),
  ]) {
    const text = readmeText(file)
    assert.ok(text.includes('© NodeSource'), `${file} names the copyright holder`)
    assert.ok(text.includes(`[CC BY 4.0](${PACK_LEGAL_CODE})`), `${file} links the CC BY legal code`)
    assert.doesNotMatch(text, /github\.com\/nodesource\//i, `${file} links no NodeSource repository`)
  }
})

test('every package and plugin manifest that ships the plugin declares the three licenses', () => {
  for (const file of [
    'package.json',
    'packages/core/package.json',
    'packages/pi-plugin/package.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
  ]) {
    const pkg = JSON.parse(readFileSync(join(repoRoot, file), 'utf8')) as { license?: string }
    assert.equal(pkg.license, LICENSE, file)
  }
  // The marketplace lists the plugin with its own copy of the license.
  const marketplace = JSON.parse(readFileSync(join(repoRoot, '.claude-plugin', 'marketplace.json'), 'utf8')) as { plugins: Array<{ license?: string }> }
  assert.ok(marketplace.plugins.length > 0)
  for (const plugin of marketplace.plugins) assert.equal(plugin.license, LICENSE, '.claude-plugin/marketplace.json')
})
