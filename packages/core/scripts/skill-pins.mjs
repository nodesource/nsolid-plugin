// Finds nsolid-plugin pins in skill files that don't match the package version: any
// `nsolid-plugin@<spec>` other than the exact version (so `@latest` and `@^1.0.3` are caught too),
// and an `npx` call to nsolid-plugin with no version at all. Scans markdown and scripts under
// skills/, except vendored copies, which come from elsewhere.
// Used by sync-shared-skill-assets.mjs; kept apart so tests can import it without running the sync.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SCANNED = /\.(md|cjs|mjs|js)$/
const PIN = /nsolid-plugin@([^\s`'"()<>[\]]+)/g
// `npx -y nsolid-plugin setup`, but not `nsolid-plugin@...` or `nsolid-plugin-private`.
const UNPINNED_NPX = /\bnpx\b(?:\s+-\S+)*\s+nsolid-plugin(?![@\w-])/g
// Prose like `nsolid-plugin@1.0.3.` ends a sentence; the period isn't part of the version.
const TRAILING_PUNCTUATION = /[.,;:!?]+$/

export function findPinMismatches (skillsDir, version) {
  const mismatches = []
  for (const entry of readdirSync(skillsDir, { recursive: true })) {
    const file = entry.replace(/\\/g, '/')
    if (!SCANNED.test(file) || file.split('/').includes('vendor')) continue
    const lines = readFileSync(join(skillsDir, entry), 'utf8').split('\n')
    lines.forEach((line, index) => {
      for (const match of line.matchAll(PIN)) {
        const found = match[1].replace(TRAILING_PUNCTUATION, '')
        if (found !== version) mismatches.push({ file, line: index + 1, found })
      }
      for (const match of line.matchAll(UNPINNED_NPX)) {
        mismatches.push({ file, line: index + 1, found: null, text: match[0] })
      }
    })
  }
  return mismatches
}
