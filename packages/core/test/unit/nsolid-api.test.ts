import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function repoRoot (): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  while (!existsSync(join(dir, 'skill-assets'))) {
    const parent = dirname(dir)
    if (parent === dir) throw new Error('repository root not found')
    dir = parent
  }
  return dir
}

const require = createRequire(import.meta.url)
const api = require(join(repoRoot(), 'skill-assets', 'nsolid-api.cjs')) as {
  createClient: (config: { apiUrl: string, token: string, tenant: string }) => {
    get: (pathname: string) => Promise<unknown>
  }
  downloadLink: (link: string, dest: string) => Promise<number>
}

const fetchAsset = require(join(repoRoot(), 'skill-assets', 'fetch-nsolid-asset.cjs')) as {
  parseArgs: (argv: string[]) => { positional: string[], link?: string, kind?: string }
}

const realFetch = globalThis.fetch

describe('nsolid-api.cjs', () => {
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it('labels every request as the plugin, for N|Solid usage reports', async () => {
    const seen: Record<string, string>[] = []
    globalThis.fetch = (async (_url: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers)
      return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const client = api.createClient({ apiUrl: 'https://nsolid.example', token: 't0k', tenant: 'acme' })
    assert.deepEqual(await client.get('/v1/me'), { ok: true })
    assert.equal(seen[0]?.['x-nsolid-client'], 'api')
    assert.equal(seen[0]?.['x-nsolid-client-name'], 'nsolid-plugin')
    assert.equal(seen[0]?.authorization, 'Bearer t0k')
  })

  it('downloads from a download_asset link without a token, over https only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsolid-link-'))
    try {
      const seen: { url: string, headers: Record<string, string> }[] = []
      globalThis.fetch = (async (url: URL, init: { headers: Record<string, string> }) => {
        seen.push({ url: String(url), headers: init.headers })
        return new Response('{"snapshot":{}}')
      }) as unknown as typeof fetch
      const dest = join(dir, 'a.heapsnapshot')
      assert.equal(await api.downloadLink('https://nsolid.example/v1/asset-links/abc', dest), 15)
      assert.equal(readFileSync(dest, 'utf8'), '{"snapshot":{}}')
      assert.equal(seen[0]?.url, 'https://nsolid.example/v1/asset-links/abc')
      assert.equal(seen[0]?.headers.authorization, undefined)
      assert.equal(seen[0]?.headers['accept-encoding'], 'identity')

      // The link is the credential: plain http only to this machine.
      await assert.rejects(api.downloadLink('http://nsolid.example/v1/asset-links/abc', dest), /https/)
      // A spent link says to ask for a new one.
      globalThis.fetch = (async () =>
        new Response('{"error":{"message":"no such link: it was used, or it expired"}}', { status: 404 })) as unknown as typeof fetch
      await assert.rejects(
        api.downloadLink('https://nsolid.example/v1/asset-links/abc', join(dir, 'b')),
        /used, or it expired/
      )
      // So does a download that breaks off, since its link is spent, and it leaves no partial file.
      let sent = false
      globalThis.fetch = (async () => new Response(new ReadableStream({
        pull (c) {
          if (!sent) {
            sent = true
            c.enqueue(new TextEncoder().encode('{"snap'))
          } else c.error(new Error('terminated'))
        }
      }))) as unknown as typeof fetch
      await assert.rejects(
        api.downloadLink('https://nsolid.example/v1/asset-links/abc', join(dir, 'c')),
        /broke off \(ask download_asset for a new one\): terminated/
      )
      assert.equal(existsSync(join(dir, 'c.partial')), false)
      assert.equal(existsSync(join(dir, 'c')), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads the download script’s link and kind, and refuses a flag without a value', () => {
    assert.deepEqual(fetchAsset.parseArgs(['id', '--link', 'https://x/l', 'app', '--kind', 'cpu_profile']), {
      positional: ['id', 'app'],
      link: 'https://x/l',
      kind: 'cpu_profile'
    })
    // Not the token path's "not configured": the link is what's missing.
    assert.throws(() => fetchAsset.parseArgs(['id', 'app', '--link']), /--link needs a value/)
  })
})
