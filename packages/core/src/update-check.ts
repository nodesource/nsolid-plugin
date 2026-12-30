import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import { PluginError } from './errors.js'

const PACKAGE_NAME = 'nsolid-plugin'
const LATEST_URL = 'https://registry.npmjs.org/nsolid-plugin/latest'
const TIMEOUT_MS = 10_000

export interface UpdateCheck {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
}

function packageVersion (manifest: unknown, source: string): string {
  const { name, version } = (manifest ?? {}) as { name?: unknown; version?: unknown }
  const parsed = typeof version === 'string' ? semver.parse(version) : null
  // semver cleans its input ("v1.2.3") and leaves build metadata out of .version,
  // so rebuild the full version: only an unchanged result is exact.
  const exact = parsed && [parsed.version, parsed.build.join('.')].filter(Boolean).join('+')
  if (name !== PACKAGE_NAME || !exact || exact !== version) {
    throw new Error(`${source} does not describe a valid ${PACKAGE_NAME} version.`)
  }
  return exact
}

/** Version of the package this module runs from: <pkg>/dist/src when built, <pkg>/src in a checkout. */
export function readRunningVersion (moduleDir = path.dirname(fileURLToPath(import.meta.url))): string {
  const parent = path.dirname(moduleDir)
  const packageRoot = path.basename(parent) === 'dist' ? path.dirname(parent) : parent
  const manifestPath = path.join(packageRoot, 'package.json')
  return packageVersion(JSON.parse(readFileSync(manifestPath, 'utf8')), manifestPath)
}

async function fetchLatestVersion (): Promise<string> {
  let manifest: unknown
  try {
    const response = await fetch(LATEST_URL, {
      headers: { accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS), // also bounds reading the body
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    manifest = await response.json()
  } catch (err) {
    const { name, message, cause } = err as Error
    const reason = name === 'TimeoutError'
      ? `timed out after ${TIMEOUT_MS / 1000}s`
      : cause instanceof Error ? `${message}: ${cause.message}` : message
    throw new PluginError('NETWORK_UNAVAILABLE', `Could not read the latest version from ${LATEST_URL} (${reason}).`, {
      action: 'Check network access to registry.npmjs.org and retry.',
      cause: err,
    })
  }

  const latest = packageVersion(manifest, `The response from ${LATEST_URL}`)
  if (semver.prerelease(latest)) {
    throw new Error(`npm's latest ${PACKAGE_NAME} is a prerelease (${latest}); cannot tell whether an update is available.`)
  }
  return latest
}

export async function checkForUpdate (): Promise<UpdateCheck> {
  const currentVersion = readRunningVersion()
  const latestVersion = await fetchLatestVersion()
  return { currentVersion, latestVersion, updateAvailable: semver.gt(latestVersion, currentVersion) }
}

export function formatUpdateCheck ({ currentVersion, latestVersion, updateAvailable }: UpdateCheck): string {
  if (updateAvailable) {
    return `Update available: ${PACKAGE_NAME} ${currentVersion} → ${latestVersion}. Nothing was installed.`
  }
  if (semver.eq(currentVersion, latestVersion)) return `${PACKAGE_NAME} ${currentVersion} is up to date.`
  return `${PACKAGE_NAME} ${currentVersion} is newer than npm's latest release (${latestVersion}); no update needed.`
}
