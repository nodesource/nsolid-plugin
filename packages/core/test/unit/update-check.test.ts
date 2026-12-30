import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import semver from 'semver'
import { checkForUpdate, formatUpdateCheck, readRunningVersion } from '../../src/update-check.js'

const coreRoot = join(import.meta.dirname, '..', '..')
const current = JSON.parse(readFileSync(join(coreRoot, 'package.json'), 'utf8')).version as string
const newer = semver.inc(current, 'major')!

function mockFetch (impl: typeof fetch) {
  return mock.method(globalThis, 'fetch', impl)
}

function respondWith (version: unknown, name: unknown = 'nsolid-plugin') {
  return mockFetch(async () => Response.json({ name, version }))
}

afterEach(() => mock.restoreAll())

describe('checkForUpdate', () => {
  it('makes one anonymous, bounded, non-redirecting request to the public registry', async () => {
    const timeout = mock.method(AbortSignal, 'timeout')
    const fetchMock = respondWith(newer)
    await checkForUpdate()

    assert.equal(fetchMock.mock.callCount(), 1)
    const [url, init] = fetchMock.mock.calls[0].arguments
    assert.equal(url, 'https://registry.npmjs.org/nsolid-plugin/latest')
    assert.deepEqual(timeout.mock.calls[0].arguments, [10_000])
    assert.equal(init?.signal, timeout.mock.calls[0].result)
    assert.deepEqual({ ...init, signal: undefined }, {
      headers: { accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal: undefined,
    })
  })

  it('reports a newer release', async () => {
    respondWith(newer)
    const result = await checkForUpdate()
    assert.deepEqual(result, { currentVersion: current, latestVersion: newer, updateAvailable: true })
    assert.match(formatUpdateCheck(result), /Update available.*Nothing was installed/)
  })

  it('reports an equal release as up to date', async () => {
    respondWith(current)
    const result = await checkForUpdate()
    assert.deepEqual(result, { currentVersion: current, latestVersion: current, updateAvailable: false })
    assert.match(formatUpdateCheck(result), /is up to date/)
  })

  it('accepts build metadata and ignores it when comparing', async () => {
    // Replace any build metadata current already has: a version allows only one "+".
    const latestVersion = `${current.split('+')[0]}+build.007`
    respondWith(latestVersion)
    const result = await checkForUpdate()
    assert.deepEqual(result, { currentVersion: current, latestVersion, updateAvailable: false })
    assert.match(formatUpdateCheck(result), /is up to date/)
  })

  it('explains a local version ahead of npm', async () => {
    respondWith('0.0.1')
    const result = await checkForUpdate()
    assert.deepEqual(result, { currentVersion: current, latestVersion: '0.0.1', updateAvailable: false })
    assert.match(formatUpdateCheck(result), /is newer than npm's latest release \(0\.0\.1\)/)
  })

  it('rejects a prerelease latest', async () => {
    respondWith(`${newer}-rc.1`)
    await assert.rejects(checkForUpdate(), /is a prerelease/)
  })

  it('rejects another package or an inexact version', async () => {
    const responses = [
      { name: 'other', version: newer },
      { version: newer },
      { name: 'nsolid-plugin' },
      ...[2, 'latest', '^2.0.0', 'v2.0.0', ' 2.0.0', '2.0', 'v2.0.0+build.1', '2.0.0+build.1 ', '2.0.0+'].map((version) => ({ name: 'nsolid-plugin', version })),
      null,
    ]
    for (const body of responses) {
      mockFetch(async () => Response.json(body))
      await assert.rejects(checkForUpdate(), /does not describe a valid nsolid-plugin version/, JSON.stringify(body))
      mock.restoreAll()
    }
  })

  it('reports HTTP, JSON and network failures', async () => {
    mockFetch(async () => new Response('nope', { status: 503 }))
    await assert.rejects(checkForUpdate(), { code: 'NETWORK_UNAVAILABLE', message: /HTTP 503/ })
    mock.restoreAll()

    mockFetch(async () => new Response('<html>'))
    await assert.rejects(checkForUpdate(), { code: 'NETWORK_UNAVAILABLE', message: /JSON/ })
    mock.restoreAll()

    mockFetch(async () => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') }) })
    await assert.rejects(checkForUpdate(), { code: 'NETWORK_UNAVAILABLE', message: /fetch failed: unexpected redirect/ })
  })

  it('gives up when the timeout fires', async () => {
    mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('aborted', 'TimeoutError')))
    mockFetch(async (_url, init) => {
      init?.signal?.throwIfAborted()
      return Response.json({ name: 'nsolid-plugin', version: newer })
    })
    await assert.rejects(checkForUpdate(), { code: 'NETWORK_UNAVAILABLE', message: /timed out after 10s/ })
  })
})

describe('readRunningVersion', () => {
  it('reads the core manifest from src and dist/src, not the workspace root one', () => {
    const root = mkdtempSync(join(tmpdir(), 'nsolid-update-check-'))
    try {
      const core = join(root, 'packages', 'core')
      mkdirSync(core, { recursive: true })
      writeFileSync(join(root, 'package.json'), '{"name":"nsolid-plugin","version":"0.0.0"}')
      writeFileSync(join(core, 'package.json'), '{"name":"nsolid-plugin","version":"3.4.5"}')
      assert.equal(readRunningVersion(join(core, 'src')), '3.4.5')
      assert.equal(readRunningVersion(join(core, 'dist', 'src')), '3.4.5')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
