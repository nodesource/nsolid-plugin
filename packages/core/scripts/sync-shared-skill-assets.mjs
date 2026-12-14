#!/usr/bin/env node

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  copyFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findPinMismatches } from './skill-pins.mjs'
import {
  parseVendorEntry,
  resolveVendorSource,
  vendorDestinations,
} from './skill-vendor.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CORE_DIR = resolve(__dirname, '..')
const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const SOURCE_SKILLS_DIR = resolve(REPO_ROOT, 'skills')
const SOURCE_SHARED_DIR = resolve(REPO_ROOT, 'skill-assets')
const PACKAGE_SKILLS_DIR = resolve(__dirname, '..', 'skills')

const manifestPath = join(__dirname, 'skill-assets.manifest.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
const { version } = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf-8'))

function hashFile (filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

const checking = process.argv.includes('--check')

let synced = 0
let drift = false
let vendorFailed = false

for (const [label, value] of Object.entries(manifest)) {
  if (Array.isArray(value)) {
    const source = join(SOURCE_SHARED_DIR, label)
    const expectedHash = hashFile(source)
    for (const skillName of value) {
      const dest = join(SOURCE_SKILLS_DIR, skillName, label)
      if (!existsSync(dest) || hashFile(dest) !== expectedHash) {
        console.error(`DRIFT: skills/${skillName}/${label} differs from skill-assets/${label}`)
        drift = true
      }
      if (!checking) {
        copyFileSync(source, dest)
        synced++
      }
    }
    continue
  }

  try {
    const entry = parseVendorEntry(label, value)
    const { source, version: vendorVersion } = resolveVendorSource({
      coreDir: CORE_DIR,
      repoRoot: REPO_ROOT,
      entry,
    })
    const expectedHash = hashFile(source)
    for (const { to, dest } of vendorDestinations({ skillsDir: SOURCE_SKILLS_DIR, entry })) {
      if (!existsSync(dest) || hashFile(dest) !== expectedHash) {
        console.error(`DRIFT: skills/${to} differs from ${entry.package}@${vendorVersion}/${entry.file}`)
        drift = true
      }
      if (!checking) {
        mkdirSync(dirname(dest), { recursive: true })
        copyFileSync(source, dest)
        synced++
      }
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    vendorFailed = true
  }
}

// A pin can't be fixed by syncing, so it fails both modes.
const pinMismatches = findPinMismatches(SOURCE_SKILLS_DIR, version)
for (const { file, line, found } of pinMismatches) {
  console.error(found === null
    ? `PIN: skills/${file}:${line} runs npx nsolid-plugin with no version; pin it to nsolid-plugin@${version}`
    : `PIN: skills/${file}:${line} pins nsolid-plugin@${found}, but packages/core is ${version}`)
}

if (drift) {
  if (checking) {
    console.error('check: FAILED — some per-skill copies have drifted from skill-assets/. Run "pnpm run skills:sync" to fix.')
  } else {
    console.error('Auto-fixed by running sync.')
  }
}
if (pinMismatches.length > 0) {
  console.error(`check: FAILED — update the nsolid-plugin@ pins in skills/ to ${version}.`)
}
if (pinMismatches.length > 0 || (drift && checking) || vendorFailed) process.exit(1)

if (!checking) {
  rmSync(PACKAGE_SKILLS_DIR, { recursive: true, force: true })
  mkdirSync(dirname(PACKAGE_SKILLS_DIR), { recursive: true })
  cpSync(SOURCE_SKILLS_DIR, PACKAGE_SKILLS_DIR, { recursive: true, dereference: true })
  console.log(`${synced} files synced from skill-assets/; materialized package skills/`)
} else {
  console.log('check: OK — all per-skill copies match skill-assets/')
}
