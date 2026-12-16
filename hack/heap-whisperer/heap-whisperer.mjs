#!/usr/bin/env node
// Heap Whisperer: find a memory leak in a Node.js process with three heap
// snapshots. Objects born between S1 and S2 that are still alive at S3 are
// the leak candidates; the report groups them by class and shows the
// retainer path that keeps them alive. No dependencies: Node 22+ only.

import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, dirname, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'

const HERE = dirname(fileURLToPath(import.meta.url))
const VERSION = '0.1.0'

// ---------------------------------------------------------------- terminal

const useColor = process.stdout.isTTY && !process.env.NO_COLOR
const paint = (code) => (s) => useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s)
const c = {
  bold: paint('1'),
  dim: paint('2'),
  red: paint('31'),
  green: paint('32'),
  yellow: paint('33'),
  blue: paint('34'),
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
// Visible width, ignoring ANSI color codes.
const vlen = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '').length
const vpad = (s, n) => s + ' '.repeat(Math.max(0, n - vlen(s)))

// -------------------------------------------------------------------- args

const HELP = `
${c.bold('heap-whisperer')} ${VERSION}: find what leaks in a Node.js app with three heap snapshots

Usage
  npx github:nodesource/nsolid-plugin#hack-leak                 run the built-in leaky demo
  npx github:nodesource/nsolid-plugin#hack-leak -- app.js [args] run your app under the inspector
  npx github:nodesource/nsolid-plugin#hack-leak --attach 9229    attach to a process started with --inspect
  npx github:nodesource/nsolid-plugin#hack-leak --analyze s1 s2 s3  analyze snapshots you already have

Options
  --load <url>       hit this URL in a loop between snapshots (the demo sets it for you)
  --rate <n>         requests per second for --load, 0 for as fast as possible (default 200)
  --concurrency <n>  parallel requests for --load (default 4)
  --interval <sec>   seconds between snapshots (default 5)
  --warmup <sec>     seconds of load before the first snapshot (default 2)
  --fixed            run the demo with its leak fixed, to see a clean report
  --top <n>          classes to show (default 5)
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
  // Allow `heap-whisperer app.js` without the `--` when the first word is a file.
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

class Inspector {
  constructor (url) {
    this.url = url
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
  }

  async connect () {
    if (typeof WebSocket !== 'function') throw new Error('Node 22.4 or later is needed (global WebSocket)')
    this.ws = new WebSocket(this.url)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true })
      this.ws.addEventListener('error', (e) => reject(new Error('cannot reach the inspector at ' + this.url)), { once: true })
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
  }

  on (method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(fn)
  }

  send (method, params = {}) {
    const id = this.nextId++
    this.ws.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }

  close () { try { this.ws.close() } catch {} }
}

async function takeSnapshot (insp, file) {
  const stream = createWriteStream(file)
  let bytes = 0
  const onChunk = ({ chunk }) => { bytes += chunk.length; stream.write(chunk) }
  insp.on('HeapProfiler.addHeapSnapshotChunk', onChunk)
  await insp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false })
  insp.listeners.set('HeapProfiler.addHeapSnapshotChunk', [])
  await new Promise((resolve, reject) => stream.end((err) => err ? reject(err) : resolve()))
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

function launch (command, env) {
  const [first, ...rest] = command
  // A .js/.mjs/.cjs/.ts file runs under this Node; anything else is a binary
  // we hand the flag to through NODE_OPTIONS.
  const isScript = /\.(c|m)?(j|t)s$/.test(first)
  const file = isScript ? process.execPath : first
  const args = isScript ? ['--inspect=127.0.0.1:0', first, ...rest] : rest
  const childEnv = { ...process.env, ...env }
  if (!isScript) childEnv.NODE_OPTIONS = `${childEnv.NODE_OPTIONS ?? ''} --inspect=127.0.0.1:0`.trim()
  const child = spawn(file, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const wsUrl = new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error('the app did not open an inspector within 15 s')), 15000)
    child.stderr.on('data', (d) => {
      buf += d
      const m = buf.match(/Debugger listening on (ws:\/\/\S+)/)
      if (m) { clearTimeout(timer); resolve(m[1]) }
    })
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`the app exited (code ${code}) before the inspector opened\n${buf}`)) })
  })
  const firstLine = new Promise((resolve) => {
    child.stdout.once('data', (d) => resolve(String(d).trim().split('\n')[0]))
  })
  return { child, wsUrl, firstLine }
}

async function attachUrl (target) {
  if (target.startsWith('ws://')) return target
  const port = /^\d+$/.test(target) ? target : new URL(target).port
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  const list = await res.json()
  if (!list.length) throw new Error(`no inspector target on port ${port}`)
  return list[0].webSocketDebuggerUrl
}

function startLoad (url, concurrency, rate) {
  let stop = false
  const gap = rate > 0 ? (1000 * concurrency) / rate : 0
  let sent = 0
  let failed = 0
  const worker = async () => {
    while (!stop) {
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
    async stop () { stop = true; await Promise.allSettled(workers) }
  }
}

async function waitForHttp (url, ms = 10000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { await (await fetch(url)).arrayBuffer(); return } catch { await sleep(100) }
  }
  throw new Error(`${url} did not answer within ${ms / 1000} s`)
}

// --------------------------------------------------------------- snapshot

// Reads a .heapsnapshot into flat typed arrays. Only what the analysis needs.
async function loadSnapshot (file) {
  const raw = JSON.parse(await readFile(file, 'utf8'))
  const meta = raw.snapshot.meta
  const nf = meta.node_fields
  const ef = meta.edge_fields
  const N = nf.length
  const E = ef.length
  const nodeTypes = meta.node_types[0]
  const edgeTypes = meta.edge_types[0]
  const nodes = raw.nodes
  const count = nodes.length / N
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
  const firstEdge = new Uint32Array(count + 1)
  let edgeCursor = 0
  for (let i = 0; i < count; i++) {
    const o = i * N
    type[i] = nodes[o + iType]
    name[i] = nodes[o + iName]
    id[i] = nodes[o + iId]
    size[i] = nodes[o + iSize]
    firstEdge[i] = edgeCursor
    edgeCursor += nodes[o + iEdges]
  }
  firstEdge[count] = edgeCursor

  const edgeCount = raw.edges.length / E
  const edgeType = new Uint8Array(edgeCount)
  const edgeName = new Uint32Array(edgeCount)
  const edgeTo = new Uint32Array(edgeCount)
  for (let j = 0; j < edgeCount; j++) {
    const o = j * E
    edgeType[j] = raw.edges[o + eType]
    edgeName[j] = raw.edges[o + eName]
    edgeTo[j] = raw.edges[o + eTo] / N
  }

  // Closure source locations, when the snapshot carries them.
  const locations = new Map()
  if (raw.locations && meta.location_fields) {
    const lf = meta.location_fields
    const L = lf.length
    const lo = lf.indexOf('object_index')
    const ls = lf.indexOf('script_id')
    const ll = lf.indexOf('line')
    const lc = lf.indexOf('column')
    for (let k = 0; k < raw.locations.length; k += L) {
      locations.set(raw.locations[k + lo] / N, {
        scriptId: raw.locations[k + ls],
        line: raw.locations[k + ll],
        column: raw.locations[k + lc]
      })
    }
  }

  let totalSize = 0
  for (let i = 0; i < count; i++) totalSize += size[i]

  return {
    file,
    count,
    strings: raw.strings,
    nodeTypes,
    edgeTypes,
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

function classCounts (s) {
  const counts = new Map()
  for (let i = 0; i < s.count; i++) {
    const k = classOf(s, i)
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  return counts
}

// Shortest path from the GC roots to every node, ignoring weak edges.
function shortestRetainers (s) {
  const parent = new Int32Array(s.count).fill(-1)
  const parentEdge = new Int32Array(s.count).fill(-1)
  const weak = s.edgeTypes.indexOf('weak')
  const queue = new Uint32Array(s.count)
  let head = 0
  let tail = 0
  queue[tail++] = 0
  parent[0] = 0
  while (head < tail) {
    const n = queue[head++]
    for (let e = s.firstEdge[n]; e < s.firstEdge[n + 1]; e++) {
      if (s.edgeType[e] === weak) continue
      const to = s.edgeTo[e]
      if (parent[to] !== -1) continue
      parent[to] = n
      parentEdge[to] = e
      queue[tail++] = to
    }
  }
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

// One retainer path, from the root down to node i. Each step is the edge
// into a node and that node.
function retainerPath (s, r, i) {
  const steps = []
  let n = i
  let guard = 0
  while (n !== 0 && r.parent[n] !== -1 && guard++ < 200) {
    steps.push({ node: n, edge: r.parentEdge[n] })
    n = r.parent[n]
  }
  return steps.reverse()
}

// The part of a path a developer recognises: from the variable that owns
// the chain (a context variable or a global property) down to the node.
function interestingTail (s, steps) {
  let start = -1
  for (let k = 0; k < steps.length; k++) {
    if (s.edgeTypes[s.edgeType[steps[k].edge]] === 'context') { start = k; break }
  }
  if (start === -1) {
    for (let k = 0; k < steps.length; k++) {
      if (s.edgeTypes[s.edgeType[steps[k].edge]] === 'property' && k > 0 &&
        s.nodeTypes[s.type[steps[k - 1].node]] === 'object') { start = k; break }
    }
  }
  return start === -1 ? steps : steps.slice(start)
}

function pathKey (s, steps) {
  return steps.map((st) => {
    const t = s.edgeTypes[s.edgeType[st.edge]]
    const raw = edgeLabel(s, st.edge)
    const lbl = raw.startsWith('[') ? '[]' : raw
    return lbl + '>' + nodeLabel(s, st.node)
  }).join('|')
}

// Which closure holds a given context node? Walk the edges once, on demand.
function closuresOfContext (s, ctx) {
  const ctxEdge = s.edgeTypes.indexOf('internal')
  const found = []
  for (let n = 0; n < s.count && found.length < 20; n++) {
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

// What to look for in the code, from the shape of the path.
function hintFor (path) {
  const edges = path.map((p) => p.edge)
  const nodes = path.map((p) => p.node)
  if (edges.includes('._events')) {
    const ev = edges[edges.indexOf('._events') + 1]?.replace(/^\./, '')
    return `a listener${ev ? ` for '${ev}'` : ''} is added on every call and never removed: use once(), or off()/removeListener() when done`
  }
  if (nodes.includes('Map') || nodes.includes('Set')) return `entries are set() and never delete()d: evict them, cap the size, or use a WeakMap / an LRU`
  if (nodes.includes('Array')) return 'items are pushed and never removed: cap the array, or drop old entries'
  if (nodes.some((n) => /Timeout|Interval/.test(n))) return 'a timer keeps its callback alive: clearTimeout()/clearInterval() it'
  return 'find where this chain is created and make sure the last link is released'
}

// Line where a variable is declared, if the script is a local file we can read.
async function declarationLine (url, variable) {
  try {
    const file = url.startsWith('file://') ? fileURLToPath(url) : url
    if (!isAbsolute(file)) return undefined
    const lines = (await readFile(file, 'utf8')).split('\n')
    const re = new RegExp(`\\b(const|let|var)\\s+${variable.replace(/[$]/g, '\\$&')}\\b`)
    const k = lines.findIndex((l) => re.test(l))
    return k === -1 ? undefined : k + 1
  } catch { return undefined }
}

async function analyze (files, { top = 5, scripts } = {}) {
  info('reading S1 ' + files[0])
  const s1 = await loadSnapshot(files[0])
  const ids1 = new Set(s1.id)
  const counts1 = classCounts(s1)
  const total1 = s1.totalSize
  info('reading S2 ' + files[1])
  const s2 = await loadSnapshot(files[1])
  const ids2 = new Set()
  for (let i = 0; i < s2.count; i++) if (!ids1.has(s2.id[i])) ids2.add(s2.id[i])
  const counts2 = classCounts(s2)
  const total2 = s2.totalSize
  info('reading S3 ' + files[2])
  const s3 = await loadSnapshot(files[2])
  const counts3 = classCounts(s3)

  // Survivors: born between S1 and S2, still alive at S3.
  const byClass = new Map()
  let survivorCount = 0
  let survivorBytes = 0
  for (let i = 0; i < s3.count; i++) {
    if (!ids2.has(s3.id[i])) continue
    const k = classOf(s3, i)
    if (!k) continue
    let g = byClass.get(k)
    if (!g) byClass.set(k, g = { name: k, count: 0, bytes: 0, samples: [] })
    g.count++
    g.bytes += s3.size[i]
    if (g.samples.length < 40) g.samples.push(i)
    survivorCount++
    survivorBytes += s3.size[i]
  }

  // Leak suspects: survivors whose class keeps growing across all three.
  const grows = (k) => (counts1.get(k) ?? 0) < (counts2.get(k) ?? 0) && (counts2.get(k) ?? 0) < (counts3.get(k) ?? 0)
  const all = [...byClass.values()].map((g) => ({
    ...g,
    user: isUserClass(g.name),
    growing: grows(g.name),
    trend: [counts1.get(g.name) ?? 0, counts2.get(g.name) ?? 0, counts3.get(g.name) ?? 0]
  }))
  // Rank: growing first, user classes before internals, then by survivor count.
  const score = (g) => (g.growing ? 4 : 0) + (g.user ? 2 : 0)
  all.sort((a, b) => score(b) - score(a) || b.count - a.count || b.bytes - a.bytes)

  // A class with a handful of survivors is noise (caches, lazy init).
  const MIN_SURVIVORS = 20
  const suspects = all.filter((g) => g.growing && g.count >= MIN_SURVIVORS).slice(0, top)

  const r = shortestRetainers(s3)
  const suspectNames = new Set(suspects.map((g) => g.name))
  for (const g of suspects) {
    // Group sample paths by shape and keep the most common.
    const shapes = new Map()
    for (const i of g.samples) {
      const steps = retainerPath(s3, r, i)
      if (!steps.length) continue
      const tail = interestingTail(s3, steps)
      const key = pathKey(s3, tail)
      const entry = shapes.get(key) ?? { n: 0, tail, full: steps }
      entry.n++
      shapes.set(key, entry)
    }
    const best = [...shapes.values()].sort((a, b) => b.n - a.n)[0]
    if (!best) continue
    g.pathShare = best.n / g.samples.length
    g.path = best.tail.map((st) => ({ edge: edgeLabel(s3, st.edge), node: nodeLabel(s3, st.node) }))
    // Held through another suspect? Then it is part of that leak, not its own.
    for (const st of best.full.slice(0, -1)) {
      const k = classOf(s3, st.node)
      if (k && k !== g.name && isUserClass(k) && suspectNames.has(k) && ids2.has(s3.id[st.node])) g.heldBy = k
    }
    // Where in the code: the variable at the top of the path, and its file.
    const first = best.tail[0]
    if (first && s3.edgeTypes[s3.edgeType[first.edge]] === 'property' &&
      s3.strings[s3.name[r.parent[first.node]]].startsWith('global')) {
      g.holder = { variable: `globalThis.${s3.strings[s3.edgeName[first.edge]]}` }
    }
    g.hint = hintFor(g.path)
    const ctxStep = best.tail.find((st) => s3.edgeTypes[s3.edgeType[st.edge]] === 'context')
    if (ctxStep) {
      const ctxNode = r.parent[ctxStep.node]
      const variable = s3.strings[s3.edgeName[ctxStep.edge]]
      g.holder = { variable }
      const users = []
      for (const cl of closuresOfContext(s3, ctxNode)) {
        const loc = s3.locations.get(cl)
        const url = loc && scripts?.get(String(loc.scriptId))
        if (!url) continue
        g.holder.url ??= url
        const fn = s3.strings[s3.name[cl]]
        if (fn && url === g.holder.url) users.push({ fn, line: loc.line + 1 })
      }
      g.holder.usedBy = users.slice(0, 3)
      if (g.holder.url) g.holder.line = await declarationLine(g.holder.url, variable)
    }
  }
  // What each leak holds: every survivor counts toward the first user-class
  // suspect on its path from the roots, like a cheap retained size.
  const leads = new Map(suspects.filter((g) => g.user).map((g) => [g.name, g]))
  for (const g of leads.values()) g.heldBytes = 0
  if (leads.size) {
    for (let i = 0; i < s3.count; i++) {
      if (!ids2.has(s3.id[i])) continue
      let n = i
      for (let guard = 0; n > 0 && guard < 100; guard++) {
        const k = classOf(s3, n)
        const g = k && leads.get(k)
        if (g && !g.heldBy && ids2.has(s3.id[n])) { g.heldBytes += s3.size[i]; break }
        n = r.parent[n]
      }
    }
  }
  for (const g of all) delete g.samples

  return {
    snapshots: files,
    heap: [total1, total2, s3.totalSize],
    survivors: { count: survivorCount, bytes: survivorBytes },
    suspects,
    others: all.filter((g) => !suspects.includes(g)).slice(0, 8)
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

function printReport (rep) {
  const [h1, h2, h3] = rep.heap
  out()
  out(c.bold('  Heap'))
  out(`  S1 ${fmtBytes(h1)}  →  S2 ${fmtBytes(h2)}  →  S3 ${fmtBytes(h3)}   ` +
    (h3 > h1 ? c.yellow(`+${fmtBytes(h3 - h1)}`) : c.green(fmtBytes(h3 - h1))))
  out(`  ${rep.survivors.count.toLocaleString()} objects born between S1 and S2 are still alive at S3 (${fmtBytes(rep.survivors.bytes)})`)
  out()

  if (!rep.suspects.length) {
    out(c.green('  ✔ Nothing keeps growing. No class gained objects across all three snapshots,'))
    out(c.green('    so this run shows no leak. Run it longer, or under the load that grows memory.'))
    out()
    return
  }

  // User classes lead; V8 internals (strings, arrays) only when nothing else grows.
  const userRoots = rep.suspects.filter((g) => !g.heldBy && g.user)
  const roots = (userRoots.length ? userRoots : rep.suspects.filter((g) => !g.heldBy))
    .sort((a, b) => (b.heldBytes ?? b.bytes) - (a.heldBytes ?? a.bytes))
  const kids = (g) => rep.suspects.filter((k) => k.heldBy === g.name)
  const fmtTrend = (t) => t.map((n) => n.toLocaleString()).join(' → ')

  out(c.bold('  Leak suspects') + c.dim('  (born S1→S2, alive at S3, growing across all three)'))
  out()
  const w = Math.max(12, ...rep.suspects.map((g) => g.name.length + 4)) + 2
  out(c.dim(`  ${pad('class', w)}${lpad('survivors', 10)}${lpad('self size', 11)}   count S1 → S2 → S3`))
  for (const g of roots) {
    out(`  ${c.bold(c.red(pad(g.name, w)))}${lpad(g.count.toLocaleString(), 10)}${lpad(fmtBytes(g.bytes), 11)}   ${fmtTrend(g.trend)}`)
    for (const k of kids(g)) {
      out(c.dim(`  ${pad('  └ ' + k.name, w)}${lpad(k.count.toLocaleString(), 10)}${lpad(fmtBytes(k.bytes), 11)}   ${fmtTrend(k.trend)}  held by ${g.name}`))
    }
  }
  const rest = rep.suspects.filter((g) => !g.heldBy && !roots.includes(g))
  if (rest.length) out(c.dim(`  also growing: ${rest.map((g) => `${g.name} +${g.count.toLocaleString()}`).join(', ')}`))

  roots.forEach((g, idx) => {
    if (!g.path) return
    out()
    out(`  ${c.bold(`${idx + 1}. Why ${c.red(g.name)} stays alive`)}` +
      c.dim(`  (${Math.round(g.pathShare * 100)}% of sampled survivors share this path)`))
    if (g.holder?.url) out(`     ${c.dim('scope of')} ${shortUrl(g.holder.url)}`)
    g.path.forEach((st, k) => {
      const indent = '     ' + '  '.repeat(k)
      const last = k === g.path.length - 1
      out(`${indent}${c.dim('└─')}${c.cyan(st.edge)} ${c.dim('→')} ${last ? c.red(c.bold(st.node)) : st.node}`)
    })
    if (g.holder) {
      const h = g.holder
      const where = h.url ? `${shortUrl(h.url)}${h.line ? ':' + h.line : ''}` : null
      out()
      out(`     ${c.yellow('➜')} held by ${c.bold(c.yellow(h.variable))}` + (where ? ` ${c.dim('declared at')} ${c.bold(where)}` : ''))
      if (h.usedBy?.length) out(c.dim(`       used by ${h.usedBy.map((u) => `${u.fn}() :${u.line}`).join(', ')}`))
    }
    if (g.hint) out(`     ${c.yellow('➜')} ${g.hint}`)
  })

  out()
  out(c.bold('  Verdict'))
  for (const g of roots) {
    const h = g.holder
    const where = h ? ` through ${c.bold(h.variable)}` + (h.url ? ` (${shortUrl(h.url)}${h.line ? ':' + h.line : ''})` : '') : ''
    out(`  ${c.red('●')} ${c.red(c.bold(g.name))}: ${g.count.toLocaleString()} created after S1 still alive at S3, ` +
      `about ${fmtBytes(g.heldBytes ?? g.bytes)} with what they hold, kept${where || ' alive'}.`)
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
    const rep = await analyze(opts.positionals, { top: opts.top })
    opts.json ? out(JSON.stringify(rep, null, 2)) : printReport(rep)
    return
  }

  // Progress goes to stderr when stdout carries JSON.
  const log = opts.json ? (m = '') => process.stderr.write(m + '\n') : out
  const outDir = opts.out ?? join(tmpdir(), `heap-whisperer-${Date.now()}`)
  await mkdir(outDir, { recursive: true })

  let child
  let wsUrl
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
    const launched = launch(command, env)
    child = launched.child
    wsUrl = await launched.wsUrl
    launched.firstLine.then((l) => info(`app: ${l}`), () => {})
    info(`inspector ${wsUrl}`)
  }

  const cleanup = () => { if (child && child.exitCode === null) child.kill() }
  process.on('SIGINT', () => { cleanup(); process.exit(130) })

  try {
    const insp = new Inspector(wsUrl)
    await insp.connect()
    const scripts = new Map()
    insp.on('Debugger.scriptParsed', (p) => { if (p.url) scripts.set(p.scriptId, p.url) })
    await insp.send('Runtime.enable')
    await insp.send('Debugger.enable')
    await insp.send('HeapProfiler.enable')
    // A process started with --inspect-brk, or our own, may be waiting.
    await insp.send('Runtime.runIfWaitingForDebugger').catch(() => {})

    let load
    if (loadUrl) {
      await waitForHttp(loadUrl)
      load = startLoad(loadUrl, opts.concurrency, opts.rate)
      info(`load: ${opts.rate ? `~${opts.rate} req/s` : `${opts.concurrency} parallel requests`} to ${loadUrl}`)
    }
    if (opts.warmup > 0) await sleep(opts.warmup * 1000)

    const files = []
    for (let k = 1; k <= 3; k++) {
      const file = join(outDir, `S${k}.heapsnapshot`)
      const t0 = Date.now()
      const bytes = await takeSnapshot(insp, file)
      files.push(file)
      log(`  ${c.green('●')} S${k} ${c.dim(`${fmtBytes(bytes)} in ${((Date.now() - t0) / 1000).toFixed(1)} s` +
        (load ? `, ${load.sent.toLocaleString()} requests so far` : ''))}`)
      if (k < 3) await countdown(opts.interval)
    }
    if (load) await load.stop()
    insp.close()
    cleanup()

    const rep = await analyze(files, { top: opts.top, scripts })
    rep.requests = load?.sent
    opts.json ? out(JSON.stringify(rep, null, 2)) : printReport(rep)
    log(c.dim(`  Snapshots kept in ${outDir} (open them in Chrome DevTools › Memory)`))
    log()
  } finally {
    cleanup()
  }
}

async function countdown (sec) {
  const tty = process.stdout.isTTY
  for (let s = sec; s > 0; s--) {
    if (tty) process.stdout.write(c.dim(`\r    next snapshot in ${s}s `))
    await sleep(1000)
  }
  if (tty) process.stdout.write('\r' + ' '.repeat(30) + '\r')
}

run().catch((err) => {
  process.stderr.write(c.red(`\n  heap-whisperer: ${err.message}\n\n`))
  process.exit(1)
})
