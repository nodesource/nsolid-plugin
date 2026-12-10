import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const fetchScript = join(repoRoot(), 'skill-assets', 'fetch-nsolid-asset.cjs')
const fetchAsset = require(fetchScript) as {
  parseArgs: (argv: string[]) => { positional: string[], linkStdin: boolean, kind?: string }
}

const ASSET_ID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'
// Stands for the link's secret part; no output or error may repeat it.
const SECRET = 'synthetic-link-secret-7c1f'

/** Runs the download script in `cwd` with no API settings, `input` on its stdin. */
function runFetch (cwd: string, args: string[], input = ''): Promise<{ code: number | null, out: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: cwd, USERPROFILE: cwd }
  for (const name of ['NSOLID_API_URL', 'NSOLID_API_TOKEN', 'NSOLID_TENANT']) delete env[name]
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [fetchScript, ...args], { cwd, env, timeout: 15000 }, (_err, stdout, stderr) => {
      resolve({ code: child.exitCode, out: stdout + stderr })
    })
    child.stdin!.end(input)
  })
}

/** A local stand-in for the asset-link route; counts the requests it gets. */
async function linkServer (status: number, body: string) {
  const hits: string[] = []
  const server = createServer((req, res) => {
    hits.push(req.url ?? '')
    res.writeHead(status, { 'content-type': 'application/json' }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const link = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/asset-links/${SECRET}`
  return { hits, link, close: () => new Promise((resolve) => server.close(resolve)) }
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

  it('never repeats a link that is not a URL', async () => {
    await assert.rejects(api.downloadLink(`not a url ${SECRET}`, join(tmpdir(), 'unused')), (err: Error) => {
      assert.equal(err.message, 'the download link is not a URL')
      return true
    })
  })
})

describe('fetch-nsolid-asset.cjs', () => {
  const dirs: string[] = []
  const workspace = () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsolid-fetch-'))
    dirs.push(dir)
    return dir
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('takes the link on stdin only: a link or URL in the arguments is refused without repeating it', async () => {
    assert.deepEqual(fetchAsset.parseArgs(['id', 'app', '--kind', 'cpu_profile', '--link-stdin']), {
      positional: ['id', 'app'],
      linkStdin: true,
      kind: 'cpu_profile'
    })
    for (const argv of [
      ['id', 'app', '--link', `https://nsolid.example/v1/asset-links/${SECRET}`],
      ['id', `--link=https://nsolid.example/v1/asset-links/${SECRET}`],
      ['id', `https://nsolid.example/v1/asset-links/${SECRET}`]
    ]) {
      assert.throws(() => fetchAsset.parseArgs(argv), (err: Error) => {
        assert.match(err.message, /pass it on stdin with --link-stdin/)
        assert.ok(!err.message.includes(SECRET))
        return true
      })
    }
    const cwd = workspace()
    const run = await runFetch(cwd, [ASSET_ID, 'app', '--kind', 'cpu_profile', '--link', `https://nsolid.example/v1/asset-links/${SECRET}`])
    assert.equal(run.code, 1)
    assert.ok(!run.out.includes(SECRET), run.out)
  })

  it('no skill puts the download link on a command line', () => {
    const skills = join(repoRoot(), 'skills')
    for (const skill of readdirSync(skills)) {
      const file = join(skills, skill, 'SKILL.md')
      if (!existsSync(file)) continue
      assert.doesNotMatch(readFileSync(file, 'utf8'), /--link(?!-stdin)/, `${skill}/SKILL.md`)
    }
  })

  it('reuses a registered local copy without asking for a link or reading one', async () => {
    const cwd = workspace()
    const dir = join(cwd, '.nsolid', 'assets')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cpuprofile-app-0f1e2d3c.cpuprofile'), '{"nodes":[]}')
    writeFileSync(join(dir, 'index.json'), JSON.stringify([{ assetId: ASSET_ID, localPath: 'cpuprofile-app-0f1e2d3c.cpuprofile' }]))

    // No API settings and no link: only the local copy can satisfy it.
    const plain = await runFetch(cwd, [ASSET_ID, 'app'])
    assert.equal(plain.code, 0, plain.out)
    assert.match(plain.out, /Asset already downloaded at: .*cpuprofile-app-0f1e2d3c\.cpuprofile/)

    // A link given anyway is left unspent.
    const server = await linkServer(200, '{}')
    try {
      const linked = await runFetch(cwd, [ASSET_ID, 'app', '--kind', 'cpu_profile', '--link-stdin'], server.link)
      assert.equal(linked.code, 0, linked.out)
      assert.deepEqual(server.hits, [])
    } finally {
      await server.close()
    }
  })

  it('without a local copy or API settings, exits 2 to ask for a link', async () => {
    const run = await runFetch(workspace(), [ASSET_ID, 'app'])
    assert.equal(run.code, 2, run.out)
    assert.match(run.out, /Ask download_asset for a link and pass it on stdin with --link-stdin/)
  })

  it('downloads from a link on stdin, and no output, error or index entry repeats it', async () => {
    const cwd = workspace()
    const ok = await linkServer(200, '{"nodes":[]}')
    try {
      const run = await runFetch(cwd, [ASSET_ID, 'app', '--kind', 'cpu_profile', '--link-stdin'], `${ok.link}\n`)
      assert.equal(run.code, 0, run.out)
      assert.deepEqual(ok.hits, [`/v1/asset-links/${SECRET}`])
      assert.ok(!run.out.includes(SECRET), run.out)
      const index = readFileSync(join(cwd, '.nsolid', 'assets', 'index.json'), 'utf8')
      assert.match(index, /cpuprofile-app-0f1e2d3c\.cpuprofile/)
      assert.ok(!index.includes(SECRET))
    } finally {
      await ok.close()
    }

    const spent = await linkServer(404, '{"error":{"message":"no such link: it was used, or it expired"}}')
    try {
      const run = await runFetch(workspace(), [ASSET_ID, 'app', '--kind', 'heap_snapshot', '--link-stdin'], spent.link)
      assert.equal(run.code, 1)
      assert.match(run.out, /ask download_asset for a new one/)
      assert.ok(!run.out.includes(SECRET), run.out)
    } finally {
      await spent.close()
    }

    for (const bad of [`not a url ${SECRET}`, `http://nsolid.example/v1/asset-links/${SECRET}`]) {
      const run = await runFetch(workspace(), [ASSET_ID, 'app', '--kind', 'cpu_profile', '--link-stdin'], bad)
      assert.equal(run.code, 1)
      assert.ok(!run.out.includes(SECRET), run.out)
    }
  })
})
