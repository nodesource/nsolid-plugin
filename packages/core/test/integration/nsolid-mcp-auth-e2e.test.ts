// End to end, with synthetic values only: the checked-in MCP wrapper
// (scripts/mcp-wrapper.js) and the skills' real API client
// (skill-assets/nsolid-api.cjs) run as child processes in a temporary HOME,
// against a mock N|Solid service on loopback. mcp-remote is replaced by a stub
// bridge, installed where the wrapper looks for the runtime, that forwards
// each JSON-RPC line from stdin to the MCP URL with the headers the wrapper
// gave it. Nothing leaves this machine.

import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// @ts-expect-error The repository's JavaScript generator intentionally has no TypeScript declarations.
import { MCP_REMOTE_VERSION } from '../../../../scripts/plugin-generators.mjs'

const REPO = resolve(import.meta.dirname, '..', '..', '..', '..')
const WRAPPER = join(REPO, 'scripts', 'mcp-wrapper.js')
const API_CLIENT = join(REPO, 'skill-assets', 'nsolid-api.cjs')
const TOKEN = 'synthetic-e2e-token-0000'

const STUB_BRIDGE = `
const http = require('node:http')
const readline = require('node:readline')
const args = process.argv.slice(2)
const url = args[0]
const headers = {}
for (let i = 1; i < args.length; i++) {
  if (args[i] !== '--header') continue
  const header = args[++i]
  const colon = header.indexOf(':')
  headers[header.slice(0, colon)] = header.slice(colon + 1)
}
let pending = 0
let closed = false
const done = () => { if (closed && pending === 0) process.exit(0) }
readline.createInterface({ input: process.stdin })
  .on('line', (line) => {
    pending++
    const request = http.request(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' } }, (res) => {
      let body = ''
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => { process.stdout.write(body + '\\n'); pending--; done() })
    })
    request.on('error', (err) => { process.stderr.write('bridge: ' + err.message + '\\n'); process.exit(2) })
    request.end(line)
  })
  .on('close', () => { closed = true; done() })
`

interface Seen { method: string, path: string, headers: http.IncomingHttpHeaders }

let server: http.Server
let base: string
const seen: Seen[] = []

before(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      seen.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers })
      res.setHeader('content-type', 'application/json')
      if (req.url === '/mcp') {
        const message = JSON.parse(body) as { id: number, method: string }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock-nsolid', version: '0' }, capabilities: {} } }))
      } else if (req.url === '/api/v1/me') {
        res.end(JSON.stringify({ tenants: [{ id: 'synthetic-tenant' }] }))
      } else {
        res.statusCode = 404
        res.end('{}')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

let home: string

beforeEach(() => {
  seen.length = 0
  home = mkdtempSync(join(tmpdir(), 'nsolid-e2e-home-'))
  const runtime = join(home, '.agents', 'nsolid-plugin', 'runtime', 'mcp-remote', MCP_REMOTE_VERSION, 'node_modules', 'mcp-remote')
  mkdirSync(join(runtime, 'dist'), { recursive: true })
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'mcp-remote', version: MCP_REMOTE_VERSION }))
  writeFileSync(join(runtime, 'dist', 'proxy.js'), STUB_BRIDGE)
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function writeSettings (settings: Record<string, unknown>): void {
  writeFileSync(join(home, '.agents', '.nsolid-auth.json'), JSON.stringify(settings))
}

/** Only the temporary HOME and what the case sets: no N|Solid variable leaks in from the runner. */
function childEnv (extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home }
  for (const name of Object.keys(env)) {
    if (name.startsWith('NSOLID_')) delete env[name]
  }
  return { ...env, ...extra }
}

function run (args: string[], input: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null, stdout: string, stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timed out: ${stderr}`)) }, 15000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
    child.stdin.end(input)
  })
}

async function mcpInitialize (env: NodeJS.ProcessEnv) {
  const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } } }) + '\n'
  const result = await run([WRAPPER, 'nsolid', 'claude'], line, env)
  assert.strictEqual(result.code, 0, result.stderr)
  const response = JSON.parse(result.stdout.trim()) as { id: number, result: { serverInfo: { name: string } } }
  assert.strictEqual(response.result.serverInfo.name, 'mock-nsolid')
  const requests = seen.filter((s) => s.path === '/mcp')
  assert.strictEqual(requests.length, 1)
  return requests[0]!
}

async function apiCall (env: NodeJS.ProcessEnv) {
  const script = `require(${JSON.stringify(API_CLIENT)}).createClient().get('/v1/me').then((me) => process.stdout.write(JSON.stringify(me)))`
  const result = await run(['-e', script], '', env)
  assert.strictEqual(result.code, 0, result.stderr)
  assert.deepStrictEqual(JSON.parse(result.stdout), { tenants: [{ id: 'synthetic-tenant' }] })
  const requests = seen.filter((s) => s.path === '/api/v1/me')
  assert.strictEqual(requests.length, 1)
  return requests[0]!
}

describe('N|Solid MCP and API end to end (wrapper + skills client, loopback mock)', () => {
  it('"mcpAuth": "oauth": MCP gets no authorization, the API gets the bearer token', async () => {
    writeSettings({ mcpUrl: `${base}/mcp`, apiUrl: `${base}/api`, token: TOKEN, mcpAuth: 'oauth' })
    const mcp = await mcpInitialize(childEnv())
    assert.strictEqual(mcp.headers.authorization, undefined)
    assert.ok(!JSON.stringify(mcp.headers).includes(TOKEN), 'the token reaches MCP under no header')
    const api = await apiCall(childEnv())
    assert.strictEqual(api.headers.authorization, `Bearer ${TOKEN}`)
  })

  it('NSOLID_MCP_AUTH=oauth over a legacy file: same split', async () => {
    writeSettings({ mcpUrl: `${base}/mcp`, apiUrl: `${base}/api`, token: TOKEN })
    const mcp = await mcpInitialize(childEnv({ NSOLID_MCP_AUTH: 'oauth' }))
    assert.strictEqual(mcp.headers.authorization, undefined)
    const api = await apiCall(childEnv({ NSOLID_MCP_AUTH: 'oauth' }))
    assert.strictEqual(api.headers.authorization, `Bearer ${TOKEN}`)
  })

  it('legacy settings (no mcpAuth): MCP still gets the bearer token, and so does the API', async () => {
    writeSettings({ mcpUrl: `${base}/mcp`, apiUrl: `${base}/api`, token: TOKEN })
    const mcp = await mcpInitialize(childEnv())
    assert.strictEqual(mcp.headers.authorization, `Bearer ${TOKEN}`)
    const api = await apiCall(childEnv())
    assert.strictEqual(api.headers.authorization, `Bearer ${TOKEN}`)
  })

  it('an invalid "mcpAuth" stops the wrapper before any request; the API client is unaffected', async () => {
    writeSettings({ mcpUrl: `${base}/mcp`, apiUrl: `${base}/api`, token: TOKEN, mcpAuth: null })
    const result = await run([WRAPPER, 'nsolid', 'claude'], '', childEnv())
    assert.notStrictEqual(result.code, 0)
    assert.match(result.stderr, /"mcpAuth" must be "oauth" or "token"/)
    assert.ok(!result.stderr.includes(TOKEN))
    assert.strictEqual(seen.filter((s) => s.path === '/mcp').length, 0)
    const api = await apiCall(childEnv())
    assert.strictEqual(api.headers.authorization, `Bearer ${TOKEN}`)
  })
})
