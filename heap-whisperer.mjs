#!/usr/bin/env node
// Heap Whisperer: find a memory leak in a Node.js process with three heap
// snapshots. Objects born between S1 and S2 that are still alive at S3 are
// the leak candidates; the report groups them by class and shows the
// retainer path that keeps them alive. Containers that existed before S1 and
// keep growing (an array of numbers, a Map's table) are reported too.
// No dependencies: Node 22.4+ only.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, dirname, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import util from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 18 || (major === 18 && minor < 3)) {
  process.stderr.write(`\n  heap-whisperer needs Node.js 18.3 or later; this is ${process.version}.\n  Install a current LTS from https://nodejs.org, or run it with: npx -p node@22 -c 'heap-whisperer'\n\n`)
  process.exit(1)
}
const { parseArgs } = util

const HERE = dirname(fileURLToPath(import.meta.url))
const VERSION = '0.3.0'

// ---------------------------------------------------------------- terminal

const useColor = process.stdout.isTTY && !process.env.NO_COLOR
const paint = (code) => (s) => useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s)
const c = {
  bold: paint('1'),
  dim: paint('2'),
  red: paint('31'),
  green: paint('32'),
  yellow: paint('33'),
  magenta: paint('35'),
  cyan: paint('36')
}
const out = (s = '') => process.stdout.write(s + '\n')
const info = (s) => process.stderr.write(c.dim('  ' + s) + '\n')

function fmtBytes (n) {
  const abs = Math.abs(n)
  if (abs >= 1 << 20) return (n / (1 << 20)).toFixed(1) + ' MB'
  if (abs >= 1 << 10) return (n / (1 << 10)).toFixed(1) + ' KB'
  return n + ' B'
}
const pad = (s, n) => String(s).padEnd(n)
const lpad = (s, n) => String(s).padStart(n)
const fmtTrend = (t, f = (n) => n.toLocaleString()) => t.map(f).join(' → ')

// -------------------------------------------------------------------- args

const HELP = `
${c.bold('heap-whisperer')} ${VERSION}: find what leaks in a Node.js app with three heap snapshots

Usage
  npx github:nodesource/nsolid-plugin#hack-leak                    run the built-in leaky demo
  npx github:nodesource/nsolid-plugin#hack-leak -- app.js [args]    run your app under the inspector
  npx github:nodesource/nsolid-plugin#hack-leak -- npm start        any command: the first Node process that isn't npm/pnpm/yarn is watched
  npx github:nodesource/nsolid-plugin#hack-leak --attach 9229       attach to a process started with --inspect
  npx github:nodesource/nsolid-plugin#hack-leak --analyze s1 s2 s3  analyze snapshots you already have

Options
  --load <url>       hit this URL in a loop between snapshots (the demo sets it for you)
  --rate <n>         requests per second for --load, 0 for as fast as possible (default 200)
  --concurrency <n>  parallel requests for --load (default 4)
  --interval <sec>   seconds between snapshots (default 5)
  --warmup <sec>     seconds of load before the first snapshot (default 2)
  --fixed            run the demo with its leak fixed, to see a clean report
  --top <n>          leaks to show (default 5)
  --out <dir>        where to keep the .heapsnapshot files (default: a temp folder)
  --json             print the report as JSON
  -h, --help         this help
`

function parseCli (argv) {
  const dd = argv.indexOf('--')
  const own = dd === -1 ? argv : argv.slice(0, dd)
  const command = dd === -1 ? [] : argv.slice(dd + 1)
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      load: { type: 'string' },
      concurrency: { type: 'string', default: '4' },
      rate: { type: 'string', default: '200' },
      interval: { type: 'string', default: '5' },
      warmup: { type: 'string', default: '2' },
      top: { type: 'string', default: '5' },
      out: { type: 'string' },
      attach: { type: 'string' },
      analyze: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      fixed: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false }
    }
  })
  // Allow `heap-whisperer app.js` without the `--`.
  if (!command.length && !values.analyze && positionals.length) command.push(...positionals.splice(0))
  return {
    ...values,
    positionals,
    command,
    concurrency: Number(values.concurrency),
    rate: Number(values.rate),
    interval: Number(values.interval),
    warmup: Number(values.warmup),
    top: Number(values.top)
  }
}

// --------------------------------------------------------------------- CDP

// A minimal WebSocket client, enough for the inspector protocol: text
// frames, fragmentation, ping and close. Node's global WebSocket only exists
// from 22.4, and this keeps one code path on Node 18, 20, 22 and 24.
class MiniWebSocket {
  constructor (url) {
    this.handlers = { open: [], message: [], error: [], close: [] }
    const u = new URL(url)
    const req = httpRequest({
      host: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64')
      }
    })
    req.on('upgrade', (res, socket, head) => {
      this.socket = socket
      socket.setNoDelay(true)
      let buf = head
      let parts = []
      socket.on('data', (d) => {
        buf = buf.length ? Buffer.concat([buf, d]) : d
        for (;;) {
          if (buf.length < 2) return
          const fin = buf[0] & 0x80
          const op = buf[0] & 0x0f
          let len = buf[1] & 0x7f
          let at = 2
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4 }
          if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10 }
          if (buf.length < at + len) return
          const payload = buf.subarray(at, at + len)
          buf = buf.subarray(at + len)
          if (op === 0x8) { socket.end(); return }
          if (op === 0x9) { this.#frame(0xa, payload); continue }
          if (op === 0x1 || op === 0x0) {
            parts.push(Buffer.from(payload))
            if (fin) {
              const data = Buffer.concat(parts).toString('utf8')
              parts = []
              for (const fn of this.handlers.message) fn({ data })
            }
          }
        }
      })
      socket.on('close', () => { for (const fn of this.handlers.close) fn() })
      socket.on('error', () => {})
      for (const fn of this.handlers.open) fn()
    })
    req.on('response', (res) => { res.resume(); this.#fail(new Error(`HTTP ${res.statusCode}`)) })
    req.on('error', (err) => this.#fail(err))
    req.end()
  }

  #fail (err) { for (const fn of this.handlers.error) fn(err) }

  #frame (op, payload) {
    const mask = randomBytes(4)
    const len = payload.length
    const head = len < 126
      ? Buffer.from([0x80 | op, 0x80 | len])
      : len < 65536
        ? Buffer.from([0x80 | op, 0x80 | 126, len >> 8, len & 255])
        : Buffer.concat([Buffer.from([0x80 | op, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b })()])
    const body = Buffer.from(payload)
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3]
    this.socket.write(Buffer.concat([head, mask, body]))
  }

  addEventListener (type, fn, { once } = {}) {
    const wrapped = once ? (...a) => { this.handlers[type] = this.handlers[type].filter((f) => f !== wrapped); fn(...a) } : fn
    this.handlers[type].push(wrapped)
  }

  send (text) { this.#frame(0x1, Buffer.from(text)) }

  close () {
    if (!this.socket || this.socket.destroyed) return
    try { this.#frame(0x8, Buffer.alloc(0)) } catch {}
    this.socket.end()
    setTimeout(() => this.socket.destroy(), 500).unref()
  }
}

class Inspector {
  constructor (url) {
    this.url = url
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.closed = false
  }

  async connect () {
    this.ws = new MiniWebSocket(this.url)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', (err) => reject(new Error(`cannot open the inspector at ${this.url} (${err?.message ?? 'connection failed'})`)), { once: true })
    })
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params)
      }
    })
    // The app died or closed the inspector: fail whatever is waiting.
    this.ws.addEventListener('close', () => {
      this.closed = true
      for (const { reject } of this.pending.values()) reject(new Error('the inspector connection closed'))
      this.pending.clear()
      for (const fn of this.listeners.get('close') ?? []) fn()
    })
  }

  on (method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(fn)
  }

  send (method, params = {}) {
    if (this.closed) return Promise.reject(new Error('the inspector connection closed'))
    const id = this.nextId++
    this.ws.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }

  close () { try { this.ws.close() } catch {} }
}

async function takeSnapshot (insp, file) {
  const stream = createWriteStream(file)
  let bytes = 0
  insp.listeners.set('HeapProfiler.addHeapSnapshotChunk', [({ chunk }) => { bytes += chunk.length; stream.write(chunk) }])
  try {
    await insp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false })
  } finally {
    insp.listeners.set('HeapProfiler.addHeapSnapshotChunk', [])
    await new Promise((resolve) => stream.end(resolve))
  }
  return bytes
}

// ------------------------------------------------------- process + load

function freePort () {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

// Loaded into every Node process the command starts (NODE_OPTIONS=--require).
// Package managers and wrappers are skipped; the first real process opens an
// inspector on a free port, reports it, and stops its own children from
// doing the same.
const PRELOAD = `
const argv1 = process.argv[1] || ''
const wrapper = /[\\\\/]node_modules[\\\\/](npm|pnpm|@pnpm|yarn|@yarnpkg|corepack|nodemon|tsx|ts-node-dev)[\\\\/]|[\\\\/](npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack|nodemon)(\\.c?js)?$/.test(argv1)
if (!wrapper && process.env.HW_REPORT && !process.env.HW_TAKEN) {
  process.env.HW_TAKEN = '1'
  const inspector = require('node:inspector')
  inspector.open(0, '127.0.0.1')
  require('node:fs').appendFileSync(process.env.HW_REPORT, JSON.stringify({ pid: process.pid, url: inspector.url(), argv1 }) + '\\n')
}
`

async function launch (command, env, workDir) {
  const [first, ...rest] = command
  const isScript = /\.(c|m)?(j|t)s$/.test(first)
  const file = isScript ? process.execPath : first
  const args = isScript ? [first, ...rest] : rest
  const preload = join(workDir, 'hw-preload.cjs')
  const report = join(workDir, 'hw-inspector.jsonl')
  await writeFile(preload, PRELOAD)
  await writeFile(report, '')
  const childEnv = {
    ...process.env,
    ...env,
    HW_REPORT: report,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(preload)}`.trim()
  }
  delete childEnv.HW_TAKEN
  const child = spawn(file, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], shell: !isScript && process.platform === 'win32' })

  // Keep the tail of the app's output for error messages.
  const tail = []
  const result = {}
  const keep = (d) => {
    for (const line of String(d).split('\n')) {
      if (/^Waiting for the debugger to disconnect/.test(line)) result.onExit?.()
      else if (line.trim() && !/^(Debugger (listening|attached|ending)|For help, see)/.test(line)) tail.push(line)
    }
    if (tail.length > 30) tail.splice(0, tail.length - 30)
  }
  let firstLine
  const firstLineP = new Promise((resolve) => { firstLine = resolve })
  child.stdout.on('data', (d) => { keep(d); firstLine(String(d).trim().split('\n')[0]) })
  child.stderr.on('data', keep)
  const exit = { code: null, signal: null, done: false }
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => {
    Object.assign(exit, { code, signal, done: true })
    resolve()
  }))
  child.on('error', (err) => { exit.error = err })

  const target = (async () => {
    const end = Date.now() + 30000
    while (Date.now() < end) {
      const lines = (await readFile(report, 'utf8')).trim()
      if (lines) return JSON.parse(lines.split('\n')[0])
      if (exit.error) throw new Error(`cannot start ${first}: ${exit.error.message}`)
      if (exit.done) throw new Error(`the app exited (code ${exit.code}) before it started a Node process\n${tail.slice(-10).join('\n')}`)
      await sleep(100)
    }
    throw new Error('no Node process started within 30 s')
  })()

  return Object.assign(result, { child, target, firstLine: firstLineP, tail, exit, exited })
}

// Accepts 9229, host:9229, http://host:9229 or a ws:// debugger URL.
async function attachUrl (target) {
  if (/^wss?:\/\//.test(target)) return target
  let host = '127.0.0.1'
  let port
  const m = target.match(/^(?:https?:\/\/)?(?:\[([^\]]+)\]|([^:/]+))?:?(\d+)\/?$/)
  if (/^\d+$/.test(target)) port = target
  else if (m) { host = m[1] ?? m[2] ?? host; port = m[3] } else throw new Error(`--attach takes a port (9229), host:port (10.0.0.5:9229) or a ws:// URL, not '${target}'`)
  const hostPort = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
  let list
  try {
    const res = await fetch(`http://${hostPort}/json/list`, { signal: AbortSignal.timeout(5000) })
    list = await res.json()
  } catch (err) {
    const why = err.cause?.code ?? err.name
    if (why === 'ECONNREFUSED') throw new Error(`nothing is listening on ${hostPort}. Start the app with node --inspect=${port} app.js, or send it SIGUSR1 (kill -USR1 <pid>) to open the inspector on 9229`)
    if (why === 'TimeoutError') throw new Error(`${hostPort} did not answer within 5 s. Check the host, and that the inspector listens there (--inspect=0.0.0.0:${port} for remote access)`)
    if (err instanceof SyntaxError) throw new Error(`${hostPort} answered, but it is not a Node.js inspector`)
    throw new Error(`cannot reach an inspector on ${hostPort} (${why}: ${err.cause?.message ?? err.message})`)
  }
  const node = list.find((t) => t.type === 'node') ?? list[0]
  if (!node) throw new Error(`the inspector on ${hostPort} has no target to attach to`)
  // The inspector reports its own bind address; use the host we reached.
  const ws = new URL(node.webSocketDebuggerUrl)
  ws.hostname = host
  return ws.toString()
}

function startLoad (url, concurrency, rate) {
  const state = { stop: false }
  const gap = rate > 0 ? (1000 * concurrency) / rate : 0
  let sent = 0
  let failed = 0
  const worker = async () => {
    while (!state.stop) {
      try {
        const res = await fetch(url)
        await res.arrayBuffer()
        sent++
        if (gap) await sleep(gap)
      } catch {
        failed++
        await sleep(50)
      }
    }
  }
  const workers = Array.from({ length: concurrency }, worker)
  return {
    get sent () { return sent },
    get failed () { return failed },
    async stop () { state.stop = true; await Promise.allSettled(workers) }
  }
}

async function waitForHttp (url, isDead, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (isDead()) throw new Error('the app exited before it answered ' + url)
    try { await (await fetch(url)).arrayBuffer(); return } catch { await sleep(100) }
  }
  throw new Error(`${url} did not answer within ${ms / 1000} s`)
}

// --------------------------------------------------------------- snapshot

// Reads integers from a JSON array in a Buffer, without building a string.
function readInts (buf, pos, n, sink) {
  for (let k = 0; k < n; k++) {
    let ch = buf[pos]
    while (ch < 48 || ch > 57) ch = buf[++pos]
    let v = 0
    while (ch >= 48 && ch <= 57) { v = v * 10 + (ch - 48); ch = buf[++pos] }
    sink(k, v)
  }
  return pos
}

// Reads a .heapsnapshot into flat typed arrays. The number arrays are parsed
// straight from the bytes, so heaps far larger than V8's string limit load.
async function loadSnapshot (file) {
  const buf = await readFile(file)
  const nodesAt = buf.indexOf('"nodes":[')
  if (nodesAt === -1) throw new Error(`${file} is not a heap snapshot`)
  const header = JSON.parse(buf.toString('utf8', 0, nodesAt).replace(/,\s*$/, '') + '}')
  const meta = header.snapshot.meta
  const nf = meta.node_fields
  const ef = meta.edge_fields
  const N = nf.length
  const E = ef.length
  const count = header.snapshot.node_count
  const edgeCount = header.snapshot.edge_count
  const iType = nf.indexOf('type')
  const iName = nf.indexOf('name')
  const iId = nf.indexOf('id')
  const iSize = nf.indexOf('self_size')
  const iEdges = nf.indexOf('edge_count')
  const eType = ef.indexOf('type')
  const eName = ef.indexOf('name_or_index')
  const eTo = ef.indexOf('to_node')

  const type = new Uint8Array(count)
  const name = new Uint32Array(count)
  const id = new Float64Array(count)
  const size = new Float64Array(count)
  const edgesOf = new Uint32Array(count)
  let pos = readInts(buf, nodesAt + 9, count * N, (k, v) => {
    const i = (k / N) | 0
    switch (k - i * N) {
      case iType: type[i] = v; break
      case iName: name[i] = v; break
      case iId: id[i] = v; break
      case iSize: size[i] = v; break
      case iEdges: edgesOf[i] = v; break
    }
  })
  const firstEdge = new Uint32Array(count + 1)
  for (let i = 0, acc = 0; i < count; i++) { firstEdge[i] = acc; acc += edgesOf[i]; firstEdge[i + 1] = acc }

  const edgesAt = buf.indexOf('"edges":[', pos)
  const edgeType = new Uint8Array(edgeCount)
  const edgeName = new Uint32Array(edgeCount)
  const edgeTo = new Uint32Array(edgeCount)
  pos = readInts(buf, edgesAt + 9, edgeCount * E, (k, v) => {
    const j = (k / E) | 0
    switch (k - j * E) {
      case eType: edgeType[j] = v; break
      case eName: edgeName[j] = v; break
      case eTo: edgeTo[j] = v / N; break
    }
  })

  // Closure source locations, when the snapshot carries them.
  const locations = new Map()
  const locAt = buf.indexOf('"locations":[', pos)
  if (locAt !== -1 && meta.location_fields) {
    const lf = meta.location_fields
    const L = lf.length
    const end = buf.indexOf(']', locAt)
    const nums = buf.toString('latin1', locAt + 13, end).split(',').filter(Boolean).map(Number)
    for (let k = 0; k + L <= nums.length; k += L) {
      locations.set(nums[k + lf.indexOf('object_index')] / N, {
        scriptId: nums[k + lf.indexOf('script_id')],
        line: nums[k + lf.indexOf('line')],
        column: nums[k + lf.indexOf('column')]
      })
    }
    pos = end
  }
  const strAt = buf.indexOf('"strings":[', pos)
  const strEnd = buf.lastIndexOf(']')
  const strings = JSON.parse(buf.toString('utf8', strAt + 10, strEnd + 1))

  let totalSize = 0
  for (let i = 0; i < count; i++) totalSize += size[i]

  return {
    file,
    count,
    strings,
    nodeTypes: meta.node_types[0],
    edgeTypes: meta.edge_types[0],
    type,
    name,
    id,
    size,
    firstEdge,
    edgeType,
    edgeName,
    edgeTo,
    locations,
    totalSize
  }
}

// The largest object id in a snapshot. V8 hands out ids in increasing
// order, so it tells which of two snapshots of one process came later.
async function maxObjectId (file) {
  const buf = await readFile(file)
  const nodesAt = buf.indexOf('"nodes":[')
  if (nodesAt === -1) throw new Error(`${file} is not a heap snapshot`)
  const header = JSON.parse(buf.toString('utf8', 0, nodesAt).replace(/,\s*$/, '') + '}')
  const nf = header.snapshot.meta.node_fields
  const iId = nf.indexOf('id')
  let max = 0
  readInts(buf, nodesAt + 9, header.snapshot.node_count * nf.length, (k, v) => { if (k % nf.length === iId && v > max) max = v })
  return max
}

// Puts three snapshots in the order they were taken, and checks they come
// from one process (they must share most object ids, which we can't check
// cheaply, so we at least refuse duplicates).
async function orderSnapshots (files) {
  const withIds = await Promise.all(files.map(async (f) => ({ f, max: await maxObjectId(f) })))
  if (new Set(withIds.map((x) => x.max)).size < 3) throw new Error('two of these snapshots look identical: pass three snapshots taken some time apart')
  const sorted = [...withIds].sort((a, b) => a.max - b.max).map((x) => x.f)
  const moved = sorted.some((f, k) => f !== files[k])
  return { files: sorted, moved }
}

const SKIP_TYPES = new Set(['hidden', 'code', 'synthetic', 'number', 'symbol', 'object shape', 'bigint'])

// The class a node is counted under, or null for V8 internals.
function classOf (s, i) {
  const t = s.nodeTypes[s.type[i]]
  if (SKIP_TYPES.has(t)) return null
  const n = s.strings[s.name[i]]
  switch (t) {
    case 'object': return n.startsWith('system /') ? null : n || 'Object'
    case 'closure': return `${n || '(anonymous)'}()`
    case 'array': return '(array)'
    case 'string':
    case 'concatenated string':
    case 'sliced string': return '(string)'
    case 'regexp': return 'RegExp'
    case 'native': return n.split(' ')[0] || '(native)'
    default: return `(${t})`
  }
}

const isUserClass = (k) => !k.startsWith('(') && !k.endsWith('()')
const isClosureClass = (k) => k.endsWith('()')

function classStats (s) {
  const stats = new Map()
  for (let i = 0; i < s.count; i++) {
    const k = classOf(s, i)
    if (!k) continue
    const st = stats.get(k)
    if (st) { st.count++; st.bytes += s.size[i] } else stats.set(k, { count: 1, bytes: s.size[i] })
  }
  return stats
}

// A container's own size plus its backing stores: an array's elements, an
// object's properties, a Map or Set's hash table.
const BACKING = new Set(['elements', 'properties', 'table'])
function backingSizes (s, min) {
  const sizes = new Map()
  for (let i = 0; i < s.count; i++) {
    const t = s.nodeTypes[s.type[i]]
    if (t !== 'object' && t !== 'array') continue
    let b = s.size[i]
    for (let e = s.firstEdge[i]; e < s.firstEdge[i + 1]; e++) {
      const et = s.edgeTypes[s.edgeType[e]]
      if ((et === 'internal' || et === 'hidden') && BACKING.has(s.strings[s.edgeName[e]])) b += s.size[s.edgeTo[e]]
    }
    if (b >= min) sizes.set(s.id[i], { b, i })
  }
  return sizes
}

// Shortest path from the GC roots to every node, ignoring weak edges.
function shortestRetainers (s) {
  const parent = new Int32Array(s.count).fill(-1)
  const parentEdge = new Int32Array(s.count).fill(-1)
  const weak = s.edgeTypes.indexOf('weak')
  const queue = new Uint32Array(s.count)
  let head = 0
  let tail = 0
  // V8's string tables and caches reach most strings in two steps, which
  // would hide the variable that really keeps a string. Walk them last.
  const late = []
  const isLate = (n) => s.nodeTypes[s.type[n]] === 'synthetic' && /^\((Internalized strings|External strings|String table|Compilation cache|Handle scope|Builtins|Code flusher|Startup object cache|Read-only roots|Strong roots|Smi roots)/.test(s.strings[s.name[n]])
  const visit = () => {
    while (head < tail) {
      const n = queue[head++]
      for (let e = s.firstEdge[n]; e < s.firstEdge[n + 1]; e++) {
        if (s.edgeType[e] === weak) continue
        const to = s.edgeTo[e]
        if (parent[to] !== -1) continue
        parent[to] = n
        parentEdge[to] = e
        if (isLate(to)) late.push(to)
        else queue[tail++] = to
      }
    }
  }
  queue[tail++] = 0
  parent[0] = 0
  visit()
  for (const n of late) queue[tail++] = n
  visit()
  return { parent, parentEdge }
}

function nodeLabel (s, i) {
  const t = s.nodeTypes[s.type[i]]
  const n = s.strings[s.name[i]]
  if (t === 'closure') return `${n || '(anonymous)'}()`
  if (t === 'object' || t === 'native' || t === 'synthetic' || t === 'hidden') return n || t
  if (t === 'array') return n ? `(${n})` : '(array)'
  return `(${t})`
}

function edgeLabel (s, e) {
  const t = s.edgeTypes[s.edgeType[e]]
  if (t === 'element' || t === 'hidden') return `[${s.edgeName[e]}]`
  const n = s.strings[s.edgeName[e]]
  if (t === 'internal' && /^\d+$/.test(n)) return `[${n}]`
  return t === 'context' ? n : t === 'internal' ? `(${n})` : `.${n}`
}

// One retainer path, from the root down to node i.
function retainerPath (r, i) {
  const steps = []
  let n = i
  let guard = 0
  while (n !== 0 && r.parent[n] !== -1 && guard++ < 100000) {
    steps.push({ node: n, edge: r.parentEdge[n] })
    n = r.parent[n]
  }
  return steps.reverse()
}

// The part of a path a developer recognises: from the outermost variable
// (a closure or module variable, or a global) down to the node.
function interestingTail (s, r, steps) {
  for (let k = 0; k < steps.length; k++) {
    if (s.edgeTypes[s.edgeType[steps[k].edge]] === 'context') return steps.slice(k)
  }
  for (let k = 0; k < steps.length; k++) {
    if (s.edgeTypes[s.edgeType[steps[k].edge]] === 'property' &&
      s.strings[s.name[r.parent[steps[k].node]]].startsWith('global')) return steps.slice(k)
  }
  // Drop the synthetic roots at the top.
  let k = 0
  while (k < steps.length - 1 && s.nodeTypes[s.type[steps[k].node]] === 'synthetic') k++
  return steps.slice(k)
}

// Labels for a path, with runs of the same link collapsed: a linked list of
// 200 timers, or a chain of concatenated strings, becomes one line.
function collapsePath (s, steps) {
  const outSteps = []
  for (const st of steps) {
    const t = s.edgeTypes[s.edgeType[st.edge]]
    const edge = edgeLabel(s, st.edge)
    const shape = (t === 'element' || t === 'hidden' || edge.startsWith('[')) ? '[]' : isDynamicKey(t, edge) ? '.<key>' : edge
    const node = nodeLabel(s, st.node)
    const prev = outSteps[outSteps.length - 1]
    if (prev && prev.shape === shape && prev.node === node) { prev.times++; prev.edge = shape === '[]' ? '[…]' : edge; continue }
    outSteps.push({ edge, node, shape, times: 1, index: st.node })
  }
  return outSteps
}

// A property name that is data, not code: an object used as a map.
const isDynamicKey = (t, edge) => t === 'property' && (!/^\.[A-Za-z_$][\w$]*$/.test(edge) || (/\d{4,}/.test(edge) && edge.length > 10))

const pathKey = (steps) => steps.map((st) => `${st.shape}>${st.node}${st.times > 1 ? '*' : ''}`).join('|')

// The closures whose context is ctx, with their locations.
function closuresOfContext (s, ctx, limit = 20) {
  const ctxEdge = s.edgeTypes.indexOf('internal')
  const found = []
  for (let n = 0; n < s.count && found.length < limit; n++) {
    if (s.nodeTypes[s.type[n]] !== 'closure') continue
    for (let e = s.firstEdge[n]; e < s.firstEdge[n + 1]; e++) {
      if (s.edgeTo[e] === ctx && s.edgeType[e] === ctxEdge && s.strings[s.edgeName[e]] === 'context') {
        found.push(n)
        break
      }
    }
  }
  return found
}

const isUserScript = (url) => url && !url.startsWith('node:') && !url.startsWith('internal/')

// The script a closure was compiled from, read from the snapshot itself:
// closure → shared function info → script → name (its URL) and source (the
// first 1,024 characters). The inspector's own URL wins when we have it.
function scriptOf (s, n, scripts) {
  const child = (i, name) => {
    if (i === undefined) return undefined
    for (let e = s.firstEdge[i]; e < s.firstEdge[i + 1]; e++) {
      if (s.strings[s.edgeName[e]] === name && s.edgeTypes[s.edgeType[e]] === 'internal') return s.edgeTo[e]
    }
    return undefined
  }
  const script = child(child(n, 'shared'), 'script')
  const nameNode = child(script, 'name')
  const sourceNode = child(script, 'source')
  const loc = s.locations.get(n)
  const url = (loc && scripts?.get(String(loc.scriptId))) || (nameNode !== undefined ? s.strings[s.name[nameNode]] : undefined)
  if (!url) return undefined
  return { url, source: sourceNode !== undefined ? s.strings[s.name[sourceNode]] : undefined }
}

// Line where a variable is declared: from the local file if we can read it,
// else from the start of the source kept in the snapshot.
async function declarationLine (url, variable, source) {
  const re = new RegExp(`\\b(const|let|var)\\s+${variable.replace(/[$]/g, '\\$&')}\\b`)
  const find = (text) => {
    const k = text.split('\n').findIndex((l) => re.test(l))
    return k === -1 ? undefined : k + 1
  }
  try {
    const file = url.startsWith('file://') ? fileURLToPath(url) : url
    if (isAbsolute(file)) return find(await readFile(file, 'utf8'))
  } catch {}
  return source ? find(source) : undefined
}

// Where the chain is held, in terms of the user's code.
async function describeHolder (s, r, full, tail, scripts) {
  const holder = {}
  const first = full[full.length - tail.length]
  if (first && s.edgeTypes[s.edgeType[first.edge]] === 'property' &&
    s.strings[s.name[r.parent[first.node]]].startsWith('global')) {
    holder.variable = `globalThis.${s.strings[s.edgeName[first.edge]]}`
  }
  // The first context variable whose scope is in a user script; failing
  // that, the first one at all (Node's own timer list, for instance).
  for (const st of full) {
    if (s.edgeTypes[s.edgeType[st.edge]] !== 'context') continue
    const variable = s.strings[s.edgeName[st.edge]]
    let url
    let source
    for (const cl of closuresOfContext(s, r.parent[st.node], 5)) {
      const sc = scriptOf(s, cl, scripts)
      url = sc?.url
      source = sc?.source
      if (url) break
    }
    if (!holder.variable) Object.assign(holder, { variable, url })
    // With no URL at all, the outermost variable is the best guess.
    if (isUserScript(url) || (!url && !holder.variable.startsWith('globalThis.'))) {
      Object.assign(holder, { variable, url, source, internal: false })
      break
    }
    holder.internal = true
  }
  if (holder.url && !holder.internal) holder.line = await declarationLine(holder.url, holder.variable, holder.source)
  delete holder.source
  // The closure on the path that was created in user code: the listener,
  // the timer callback, the handler that captured the leaked object.
  for (let k = full.length - 1; k >= full.length - tail.length; k--) {
    const n = full[k].node
    if (s.nodeTypes[s.type[n]] !== 'closure') continue
    const loc = s.locations.get(n)
    const url = scriptOf(s, n, scripts)?.url
    if (isUserScript(url)) {
      holder.callback = { name: nodeLabel(s, n), url, line: loc.line + 1 }
      break
    }
  }
  // A timer or a wrapper: the leaked object points at the user's callback.
  const leaked = full[full.length - 1]?.node
  if (!holder.callback && leaked !== undefined) {
    for (let e = s.firstEdge[leaked]; e < s.firstEdge[leaked + 1]; e++) {
      const n = s.edgeTo[e]
      if (s.nodeTypes[s.type[n]] !== 'closure') continue
      const loc = s.locations.get(n)
      const url = scriptOf(s, n, scripts)?.url
      if (isUserScript(url)) { holder.callback = { name: nodeLabel(s, n), url, line: loc.line + 1 }; break }
    }
  }
  return holder.variable || holder.callback ? holder : null
}

// What to look for in the code, from the shape of the path.
function hintFor (path, holder) {
  const edges = path.map((p) => p.edge)
  const nodes = path.map((p) => p.node)
  if (nodes.some((n) => n === 'Timeout' || n === 'Immediate') || holder?.variable === 'timerListMap') {
    return 'a timer keeps its callback alive: clearInterval()/clearTimeout() it when the work is done'
  }
  if (edges.includes('._events')) {
    const ev = edges[edges.indexOf('._events') + 1]?.replace(/^\./, '')
    return `a listener${ev ? ` for '${ev}'` : ''} is added on every call and never removed: use once(), or off()/removeListener() when done`
  }
  if (path.some((p) => p.dynamicKey)) return 'an object is used as a map and its keys are never deleted: delete them when done, or use a Map with eviction'
  if (nodes.includes('Map') || nodes.includes('Set')) return 'entries are set() and never delete()d: evict them, cap the size, or use a WeakMap or an LRU (a bounded cache flattens out with a longer --interval)'
  if (nodes.includes('Array')) return 'items are pushed and never removed: cap the array, or drop old entries'
  if (nodes.includes('(concatenated string)')) return 'a string is appended to on every call and never reset'
  return 'find where this chain is created and make sure the last link is released'
}

async function analyze (files, { top = 5, scripts } = {}) {
  info('reading S1 ' + files[0])
  const s1 = await loadSnapshot(files[0])
  const ids1 = new Set(s1.id)
  const stats1 = classStats(s1)
  const back1 = backingSizes(s1, 4096)
  const total1 = s1.totalSize
  info('reading S2 ' + files[1])
  const s2 = await loadSnapshot(files[1])
  const born = new Set()
  for (let i = 0; i < s2.count; i++) if (!ids1.has(s2.id[i])) born.add(s2.id[i])
  const stats2 = classStats(s2)
  const back2 = backingSizes(s2, 4096)
  const total2 = s2.totalSize
  info('reading S3 ' + files[2])
  const s3 = await loadSnapshot(files[2])
  const stats3 = classStats(s3)
  const growth = s3.totalSize - total1

  // Survivors: born between S1 and S2, still alive at S3.
  const isSurvivor = (i) => born.has(s3.id[i])
  const byClass = new Map()
  let survivorCount = 0
  let survivorBytes = 0
  for (let i = 0; i < s3.count; i++) {
    if (!isSurvivor(i)) continue
    const k = classOf(s3, i)
    if (!k) continue
    let g = byClass.get(k)
    if (!g) byClass.set(k, g = { name: k, count: 0, bytes: 0, samples: [] })
    g.count++
    g.bytes += s3.size[i]
    // Keep the largest survivors as samples: they matter most.
    if (g.samples.length < 40) g.samples.push(i)
    else if (s3.size[i] > s3.size[g.samples[g.minAt ?? 0]]) g.samples[g.minAt ?? 0] = i
    if (g.samples.length >= 40) {
      let m = 0
      for (let q = 1; q < 40; q++) if (s3.size[g.samples[q]] < s3.size[g.samples[m]]) m = q
      g.minAt = m
    }
    survivorCount++
    survivorBytes += s3.size[i]
  }

  // Candidates: classes with survivors whose count or size grows across all three.
  const trendOf = (k, f) => [stats1.get(k)?.[f] ?? 0, stats2.get(k)?.[f] ?? 0, stats3.get(k)?.[f] ?? 0]
  const rising = ([a, b, c]) => a < b && b < c
  const candidates = [...byClass.values()]
    .map((g) => ({ ...g, kind: 'class', user: isUserClass(g.name), trend: trendOf(g.name, 'count'), sizeTrend: trendOf(g.name, 'bytes') }))
    .filter((g) => rising(g.trend) || (rising(g.sizeTrend) && g.sizeTrend[2] - g.sizeTrend[0] >= 65536))
  const byName = new Map(candidates.map((g) => [g.name, g]))

  const r = shortestRetainers(s3)
  // Paths and holders for each candidate.
  for (const g of candidates) {
    const shapes = new Map()
    for (const i of g.samples) {
      const full = retainerPath(r, i)
      if (!full.length) continue
      const tail = interestingTail(s3, r, full)
      const collapsed = collapsePath(s3, tail)
      const key = pathKey(collapsed)
      const entry = shapes.get(key) ?? { n: 0, collapsed, tail, full }
      entry.n++
      shapes.set(key, entry)
    }
    const best = [...shapes.values()].sort((a, b) => b.n - a.n)[0]
    if (!best) continue
    g.best = best
    g.pathShare = best.n / g.samples.length
    // Held through a survivor of another candidate class? Then it belongs to
    // that leak: a Session under the Map entry, an Order under the listener.
    for (const st of best.full.slice(0, -1)) {
      if (!isSurvivor(st.node)) continue
      const k = classOf(s3, st.node)
      if (!k || k === g.name || !byName.has(k)) continue
      if (isUserClass(k) || isClosureClass(k)) g.heldBy = k
    }
  }

  // Classes can hold each other (requests hold closures, closures hold
  // requests). Break each cycle at its user class, or its largest class.
  for (const g of candidates) {
    if (!g.heldBy) continue
    const cycle = []
    let k = g
    while (k?.heldBy && !cycle.includes(k)) { cycle.push(k); k = byName.get(k.heldBy) }
    if (k !== g) continue
    const root = cycle.find((x) => isUserClass(x.name)) ?? cycle.sort((a, b) => b.count - a.count)[0]
    delete root.heldBy
  }

  // What each leak holds: every survivor counts toward the first survivor of
  // a root candidate on its path from the roots, like a cheap retained size.
  const roots = new Map(candidates.filter((g) => !g.heldBy).map((g) => [g.name, g]))
  for (const g of roots.values()) g.heldBytes = 0
  for (let i = 0; i < s3.count; i++) {
    if (!isSurvivor(i)) continue
    let n = i
    for (let guard = 0; n > 0 && guard < 200; guard++) {
      if (isSurvivor(n)) {
        const k = classOf(s3, n)
        const g = k && roots.get(k)
        if (g) { g.heldBytes += s3.size[i]; break }
      }
      n = r.parent[n]
    }
  }

  // A real leak holds a meaningful amount, or many objects.
  const significant = (g) => g.heldBytes >= 262144 || (g.count >= 20 && g.heldBytes >= 16384)
  let leaks = [...roots.values()].filter(significant)
  // User classes and closures first; strings and arrays lead only when alone.
  const userLeaks = leaks.filter((g) => !g.name.startsWith('('))
  const internalLeaks = leaks.filter((g) => g.name.startsWith('('))
  leaks = (userLeaks.length ? userLeaks : internalLeaks).sort((a, b) => b.heldBytes - a.heldBytes)
  const alsoGrowing = (userLeaks.length ? internalLeaks : []).sort((a, b) => b.heldBytes - a.heldBytes)

  // Containers born before S1 that keep growing: an array of numbers, an
  // object used as a map. They have no survivors to count, only size.
  const containerMin = Math.max(524288, growth * 0.05)
  const back3 = backingSizes(s3, containerMin)
  const onLeakPaths = new Set()
  for (const g of leaks) for (const st of g.best?.full ?? []) onLeakPaths.add(st.node)
  const containers = []
  for (const [nid, { b: b3, i }] of back3) {
    if (!ids1.has(nid) || onLeakPaths.has(i)) continue
    const b1 = back1.get(nid)?.b ?? 0
    const b2 = back2.get(nid)?.b ?? 0
    if (!(b1 < b2 && b2 < b3) || b3 - b1 < containerMin) continue
    const full = retainerPath(r, i)
    const tail = interestingTail(s3, r, full)
    containers.push({ kind: 'container', name: nodeLabel(s3, i), node: i, sizeTrend: [b1, b2, b3], heldBytes: b3 - b1, best: { full, tail, collapsed: collapsePath(s3, tail) } })
  }
  // A container inside another growing container is the same leak.
  const nested = new Set()
  for (const a of containers) for (const b of containers) if (a !== b && b.best.full.some((st) => st.node === a.node)) nested.add(b)
  const growingContainers = containers.filter((x) => !nested.has(x)).sort((a, b) => b.heldBytes - a.heldBytes)

  const report = [...leaks, ...growingContainers].sort((a, b) => b.heldBytes - a.heldBytes).slice(0, top)
  for (const g of report) {
    g.path = g.best.collapsed.map(({ edge, node, times, shape }) => ({ edge, node, times, ...(shape === '.<key>' ? { dynamicKey: true } : {}) }))
    g.holder = await describeHolder(s3, r, g.best.full, g.best.tail, scripts)
    g.hint = hintFor(g.path, g.holder)
    // A leaking function is easier to find by where it was written.
    if (g.kind === 'class' && isClosureClass(g.name)) {
      const n = g.best.full[g.best.full.length - 1].node
      const sc = scriptOf(s3, n, scripts)
      const loc = s3.locations.get(n)
      if (sc && loc) g.label = `${g.name} at ${shortUrl(sc.url)}:${loc.line + 1}`
    }
    if (g.kind === 'class') {
      g.holds = candidates.filter((k) => k.heldBy === g.name).map((k) => ({ name: k.name, count: k.count, bytes: k.bytes, trend: k.trend }))
    }
  }

  const clean = (g) => {
    const { samples, minAt, best, node, ...rest } = g
    return rest
  }
  return {
    snapshots: files,
    heap: [total1, total2, s3.totalSize],
    survivors: { count: survivorCount, bytes: survivorBytes },
    suspects: report.map(clean),
    alsoGrowing: alsoGrowing.map((g) => ({ name: g.name, count: g.count, heldBytes: g.heldBytes })),
    unexplainedGrowth: !report.length && growth > Math.max(2 << 20, total1 * 0.1) ? growth : 0
  }
}

// ----------------------------------------------------------------- report

function shortUrl (url) {
  if (!url) return null
  let p = url.startsWith('file://') ? fileURLToPath(url) : url
  if (isAbsolute(p)) {
    const rel = relative(process.cwd(), p)
    if (!rel.startsWith('..')) p = rel
    else if (p.startsWith(HERE)) p = relative(HERE, p)
  }
  return p
}

const where = (h) => h?.url ? `${shortUrl(h.url)}${h.line ? ':' + h.line : ''}` : null

function printPath (g) {
  const lines = g.path.map((st) => ({ ...st }))
  const MAX = 14
  const shown = lines.length > MAX ? [...lines.slice(0, 3), null, ...lines.slice(-(MAX - 4))] : lines
  let depth = 0
  shown.forEach((st, k) => {
    const indent = '     ' + '  '.repeat(depth++)
    if (!st) { out(`${indent}${c.dim(`… ${lines.length - MAX + 1} more links`)}`); return }
    const last = k === shown.length - 1
    const times = st.times > 1 ? c.yellow(` (×${st.times.toLocaleString()})`) : ''
    out(`${indent}${c.dim('└─')}${c.cyan(st.edge)} ${c.dim('→')} ${last ? c.red(c.bold(st.node)) : st.node}${times}`)
  })
}

const lbl = (g) => g.label ?? g.name

function printReport (rep) {
  const [h1, h2, h3] = rep.heap
  out()
  out(c.bold('  Heap'))
  out(`  S1 ${fmtBytes(h1)}  →  S2 ${fmtBytes(h2)}  →  S3 ${fmtBytes(h3)}   ` +
    (h3 > h1 ? c.yellow(`+${fmtBytes(h3 - h1)}`) : c.green(fmtBytes(h3 - h1))))
  out(`  ${rep.survivors.count.toLocaleString()} objects born between S1 and S2 are still alive at S3 (${fmtBytes(rep.survivors.bytes)})`)
  out()

  if (!rep.suspects.length) {
    if (rep.unexplainedGrowth) {
      out(c.yellow(`  ⚠ The heap grew ${fmtBytes(rep.unexplainedGrowth)}, but no class or container explains it.`))
      out(c.yellow('    Run longer (--interval 30) or open the snapshots in DevTools and compare S1 with S3.'))
    } else {
      out(c.green('  ✔ Nothing keeps growing. No class gained objects across all three snapshots,'))
      out(c.green('    so this run shows no leak. Run it longer, or under the load that grows memory.'))
    }
    out()
    return
  }

  out(c.bold('  Leak suspects') + c.dim('  (born S1→S2 and alive at S3, or a container growing in every snapshot)'))
  out()
  const names = rep.suspects.flatMap((g) => [lbl(g), ...(g.holds ?? []).slice(0, 3).map((k) => '  └ ' + k.name)])
  const w = Math.max(12, ...names.map((n) => n.length)) + 2
  out(c.dim(`  ${pad('what', w)}${lpad('survivors', 10)}${lpad('holds', 11)}   S1 → S2 → S3`))
  for (const g of rep.suspects) {
    if (g.kind === 'container') {
      out(`  ${c.bold(c.red(pad(lbl(g), w)))}${lpad('-', 10)}${lpad('+' + fmtBytes(g.heldBytes), 11)}   ${fmtTrend(g.sizeTrend, fmtBytes)}  ${c.dim('growing container')}`)
      continue
    }
    out(`  ${c.bold(c.red(pad(lbl(g), w)))}${lpad(g.count.toLocaleString(), 10)}${lpad(fmtBytes(g.heldBytes), 11)}   ${fmtTrend(g.trend)}`)
    const holds = [...(g.holds ?? [])].sort((a, b) => b.bytes - a.bytes)
    for (const k of holds.slice(0, 3)) {
      out(c.dim(`  ${pad('  └ ' + k.name, w)}${lpad(k.count.toLocaleString(), 10)}${lpad(fmtBytes(k.bytes), 11)}   ${fmtTrend(k.trend)}`))
    }
    if (holds.length > 3) out(c.dim(`    └ and ${holds.length - 3} more: ${holds.slice(3).map((k) => k.name).join(', ')}`))
  }
  if (rep.alsoGrowing?.length) out(c.dim(`  also growing: ${rep.alsoGrowing.map((g) => `${g.name} +${g.count.toLocaleString()}`).join(', ')}`))

  rep.suspects.forEach((g, idx) => {
    out()
    const share = g.pathShare !== undefined ? c.dim(`  (${Math.round(g.pathShare * 100)}% of sampled survivors share this path)`) : ''
    out(`  ${c.bold(`${idx + 1}. Why ${c.red(lbl(g))} ${g.kind === 'container' ? 'keeps growing' : 'stays alive'}`)}${share}`)
    printPath(g)
    out()
    const h = g.holder
    if (h?.variable) {
      out(`     ${c.yellow('➜')} held by ${c.bold(c.yellow(h.variable))}` +
        (h.internal ? c.dim(` inside Node${h.url ? ` (${h.url})` : ''}`) : where(h) ? ` ${c.dim('declared at')} ${c.bold(where(h))}` : ''))
    }
    if (h?.callback) out(`     ${c.yellow('➜')} through the function ${c.bold(h.callback.name)} created at ${c.bold(`${shortUrl(h.callback.url)}:${h.callback.line}`)}`)
    out(`     ${c.yellow('➜')} ${g.hint}`)
  })

  out()
  out(c.bold('  Verdict'))
  for (const g of rep.suspects) {
    const h = g.holder
    const via = h?.variable && !h.internal
      ? ` through ${c.bold(h.variable)}${where(h) ? ` (${where(h)})` : ''}`
      : h?.callback ? ` through ${c.bold(h.callback.name)} (${shortUrl(h.callback.url)}:${h.callback.line})` : ''
    if (g.kind === 'container') {
      out(`  ${c.red('●')} ${c.red(c.bold(lbl(g)))} grew ${fmtTrend(g.sizeTrend, fmtBytes)}, kept${via || ' alive'}.`)
    } else {
      out(`  ${c.red('●')} ${c.red(c.bold(lbl(g)))}: ${g.count.toLocaleString()} created after S1 still alive at S3, ` +
        `about ${fmtBytes(g.heldBytes)} with what they hold, kept${via || ' alive'}.`)
      const each = fmtBytes(Math.round(g.heldBytes / g.count))
      if (g.perRequest >= 0.01) {
        const rate = g.perRequest >= 0.95 && g.perRequest <= 1.05 ? '1' : g.perRequest.toLocaleString()
        out(c.dim(`    ${rate} ${lbl(g)} per request, about ${each} each (${rep.requestsBetweenS1S2.toLocaleString()} requests between S1 and S2)`))
      }
    }
  }
  out()
}

// -------------------------------------------------------------------- main

async function run () {
  const opts = parseCli(process.argv.slice(2))
  if (opts.help) { out(HELP); return }
  if (opts.version) { out(VERSION); return }

  if (opts.analyze) {
    if (opts.positionals.length !== 3) throw new Error('--analyze needs three snapshot files: S1 S2 S3')
    const { files, moved } = await orderSnapshots(opts.positionals)
    if (moved) info(`reordered by object ids, oldest first: ${files.map((f) => shortUrl(f)).join(', ')}`)
    const rep = await analyze(files, { top: opts.top })
    if (moved) rep.reordered = true
    opts.json ? out(JSON.stringify(rep, null, 2)) : printReport(rep)
    return
  }

  // Progress goes to stderr when stdout carries JSON.
  const log = opts.json ? (m = '') => process.stderr.write(m + '\n') : out
  const outDir = opts.out ?? join(tmpdir(), `heap-whisperer-${Date.now()}`)
  await mkdir(outDir, { recursive: true })

  let app
  let wsUrl
  let appPid
  let loadUrl = opts.load
  const demo = !opts.attach && !opts.command.length
  log()
  log(c.bold(c.magenta('  🫧 Heap Whisperer')) + c.dim(`  ${VERSION} · three snapshots, one answer`))
  log()
  if (opts.attach) {
    wsUrl = await attachUrl(opts.attach)
    info(`attached to ${wsUrl}`)
  } else {
    const env = {}
    let command = opts.command
    if (demo) {
      const port = await freePort()
      env.PORT = String(port)
      if (opts.fixed) env.DEMO_FIXED = '1'
      command = [join(HERE, 'demo', 'leaky-app.mjs')]
      loadUrl ??= `http://127.0.0.1:${port}/checkout`
      info(`no app given: running the built-in demo, a small HTTP service ${opts.fixed ? 'with its leak fixed' : 'with a leak'}`)
    }
    app = await launch(command, env, outDir)
    const target = await app.target
    wsUrl = target.url
    appPid = target.pid
    app.firstLine.then((l) => info(`app: ${l}`), () => {})
    info(`watching pid ${appPid}${target.argv1 ? ` (${shortUrl(target.argv1)})` : ''}, inspector ${wsUrl}`)
  }

  const stopApp = () => {
    if (!app) return
    for (const pid of [appPid, app.child.pid]) { try { process.kill(pid) } catch {} }
    app.child.stdout.destroy()
    app.child.stderr.destroy()
  }
  process.on('SIGINT', () => { stopApp(); process.exit(130) })

  const insp = new Inspector(wsUrl)
  let stage = 'before S1'
  // When the app dies, say so with its last words instead of hanging.
  const died = async () => {
    await Promise.race([app?.exited, sleep(2000)])
    const code = app?.exit.done ? ` (exit code ${app.exit.code ?? app.exit.signal})` : ''
    const tail = app?.tail.slice(-8).map((l) => '    ' + l).join('\n')
    return new Error(`the app exited${code} ${stage}, so the run stopped.` + (tail ? `\n  Its last output:\n${tail}` : ''))
  }
  try {
    await insp.connect()
    // A process that exits with a debugger attached waits for it to leave:
    // let go, so it can exit and we can report it.
    insp.on('Runtime.executionContextDestroyed', () => insp.close())
    if (app) app.onExit = () => insp.close()
    const scripts = new Map()
    insp.on('Debugger.scriptParsed', (p) => { if (p.url) scripts.set(p.scriptId, p.url) })
    await insp.send('Runtime.enable')
    await insp.send('Debugger.enable')
    await insp.send('HeapProfiler.enable')
    await insp.send('Runtime.runIfWaitingForDebugger').catch(() => {})

    let load
    if (loadUrl) {
      await waitForHttp(loadUrl, () => insp.closed)
      load = startLoad(loadUrl, opts.concurrency, opts.rate)
      info(`load: ${opts.rate ? `~${opts.rate} req/s` : `${opts.concurrency} parallel requests`} to ${loadUrl}`)
    }
    await wait(opts.warmup, insp, false)

    const files = []
    const requestsAt = []
    for (let k = 1; k <= 3; k++) {
      const file = join(outDir, `S${k}.heapsnapshot`)
      const t0 = Date.now()
      const bytes = await takeSnapshot(insp, file)
      files.push(file)
      requestsAt.push(load?.sent ?? 0)
      stage = `after S${k}`
      log(`  ${c.green('●')} S${k} ${c.dim(`${fmtBytes(bytes)} in ${((Date.now() - t0) / 1000).toFixed(1)} s` +
        (load ? `, ${load.sent.toLocaleString()} requests so far` : ''))}`)
      if (k < 3) await wait(opts.interval, insp, !opts.json)
    }
    if (load) await load.stop()
    insp.close()
    stopApp()
    stage = 'analyzing'

    const rep = await analyze(files, { top: opts.top, scripts })
    rep.requests = load?.sent
    if (load) {
      // Survivors were born between S1 and S2: so were these requests.
      const between = requestsAt[1] - requestsAt[0]
      rep.requestsBetweenS1S2 = between
      for (const g of rep.suspects) {
        if (g.kind === 'class' && (!g.name.startsWith('(') || isClosureClass(g.name)) && between > 0) g.perRequest = Math.round((g.count / between) * 100) / 100
      }
    }
    opts.json ? out(JSON.stringify(rep, null, 2)) : printReport(rep)
    log(c.dim(`  Snapshots kept in ${outDir} (open them in Chrome DevTools › Memory)`))
    log()
  } catch (err) {
    if (stage !== 'analyzing' && (insp.closed || app?.exit.done)) throw await died()
    throw err
  } finally {
    stopApp()
  }
}

// Waits, showing a countdown, and stops early if the app goes away.
async function wait (sec, insp, show) {
  const tty = show && process.stdout.isTTY
  for (let s = sec; s > 0; s--) {
    if (insp.closed) throw new Error('the inspector connection closed')
    if (tty) process.stdout.write(c.dim(`\r    next snapshot in ${s}s `))
    await sleep(1000)
  }
  if (tty) process.stdout.write('\r' + ' '.repeat(30) + '\r')
  if (insp.closed) throw new Error('the inspector connection closed')
}

run().then(() => process.exit(0), (err) => {
  process.stderr.write(c.red(`\n  heap-whisperer: ${err.message}\n\n`))
  if (process.env.HW_DEBUG) process.stderr.write(err.stack + '\n')
  process.exit(1)
})
