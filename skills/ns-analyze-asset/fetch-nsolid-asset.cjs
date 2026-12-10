#!/usr/bin/env node

// fetch-nsolid-asset.cjs — Downloads a profile or snapshot from N|Solid to
// .nsolid/assets/, and registers it in .nsolid/assets/index.json the way
// fetch-asset.cjs does for the N|Solid console.
//
// Usage:
//   node fetch-nsolid-asset.cjs <assetId> [appName]
//   node fetch-nsolid-asset.cjs <assetId> [appName] --kind <kind> --link-stdin < link
//
// It reuses a file already registered for the asset, and then needs nothing.
// Otherwise it downloads with the N|Solid API URL and token (see nsolid-api.cjs),
// or, when it has none or they can't reach the asset, exits with code 2: the
// agent then asks the MCP server's download_asset tool for a link and passes it
// on stdin with --link-stdin. The link works once, for a few minutes, without a
// token, so it is a credential: never an argument (process lists and audit logs
// show those), and never in the script's output or errors.

'use strict'

const fs = require('fs')
const path = require('path')
const { createClient, downloadLink, slug } = require('./nsolid-api.cjs')

// N|Solid's asset kinds, as the console's asset types and file extensions.
const KINDS = {
  cpu_profile: { type: 'cpuprofile', indexType: 'cpu-profile', ext: '.cpuprofile' },
  heap_sampling: { type: 'heapprofile', indexType: 'heap-profile', ext: '.heapprofile' },
  heap_snapshot: { type: 'heapsnapshot', indexType: 'heap-snapshot', ext: '.heapsnapshot' },
  heap_profile: { type: 'heaptimeline', indexType: 'heap-profile', ext: '.heaptimeline' }
}

function readIndex (indexPath) {
  if (!fs.existsSync(indexPath)) return []
  const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
  if (!Array.isArray(parsed)) {
    throw new Error(`index.json is not an array; refusing to overwrite a malformed index at ${indexPath}`)
  }
  return parsed
}

/** Exit code 2: no local copy, and no way to fetch it without a link. */
class NeedsLink extends Error {}

/**
 * `<assetId> [appName]`, and `--kind <kind>` and `--link-stdin` anywhere. A link
 * or any URL on the command line is refused, and not repeated in the error.
 */
function parseArgs (argv) {
  const args = { positional: [], linkStdin: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--link-stdin') {
      args.linkStdin = true
    } else if (arg === '--kind') {
      args.kind = argv[++i]
      if (args.kind === undefined) throw new Error('--kind needs a value')
    } else if (arg === '--link' || arg.startsWith('--link=') || arg.includes('://')) {
      throw new Error('a link in the arguments can be logged: pass it on stdin with --link-stdin')
    } else {
      args.positional.push(arg)
    }
  }
  return args
}

/** The file of an asset already downloaded and registered, or null. */
function localCopy (dir, assetId) {
  const record = readIndex(path.join(dir, 'index.json')).find((r) => r.assetId === assetId)
  if (typeof record?.localPath !== 'string') return null
  const file = path.join(dir, path.basename(record.localPath))
  return fs.existsSync(file) ? file : null
}

async function readStdin () {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text.trim()
}

/** What to fetch, and how: from a download_asset link on stdin, or with the API token. */
async function source (assetId, appArg, linkStdin, kindArg) {
  if (linkStdin) {
    const kind = KINDS[kindArg]
    if (!kind) throw new Error(`--kind must be one of ${Object.keys(KINDS).join(', ')}, as download_asset said`)
    const link = await readStdin()
    if (!link) throw new Error('no link on stdin: pass the url download_asset returned')
    return { kind, app: appArg || 'unknown', fetchTo: (file) => downloadLink(link, file) }
  }
  try {
    return await apiSource(assetId, appArg)
  } catch (err) {
    throw new NeedsLink(`No local copy, and the API can't fetch it (${err.message}). Ask download_asset for a link and pass it on stdin with --link-stdin.`)
  }
}

async function apiSource (assetId, appArg) {
  const api = createClient()
  const tenant = encodeURIComponent(await api.tenant())
  const asset = await api.get(`/v1/tenants/${tenant}/assets/${assetId}`)
  const kind = KINDS[asset.kind]
  if (!kind) throw new Error(`a ${asset.kind} asset is not a profile or snapshot`)
  if (asset.status !== 'completed') throw new Error(`the asset's file is ${asset.status}`)
  let app = appArg
  if (!app) {
    const agent = await api.get(`/v1/tenants/${tenant}/agents/${asset.agentId}`).catch(() => null)
    app = agent?.app ?? 'unknown'
  }
  return { kind, app, fetchTo: (file) => api.download(`/v1/tenants/${tenant}/assets/${assetId}/download`, file) }
}

async function main () {
  const { positional: [assetId, appArg], linkStdin, kind: kindArg } = parseArgs(process.argv.slice(2))
  if (!assetId || !/^[0-9a-f-]{36}$/i.test(assetId)) {
    throw new Error('usage: node fetch-nsolid-asset.cjs <assetId> [appName] [--kind <kind> --link-stdin < link]')
  }
  const dir = path.join(process.cwd(), '.nsolid', 'assets')
  const local = localCopy(dir, assetId)
  if (local) {
    console.log(`Asset already downloaded at: ${local}`)
    console.log(`File size: ${(fs.statSync(local).size / 1024).toFixed(1)} KB`)
    return
  }
  const { kind, app, fetchTo } = await source(assetId, appArg, linkStdin, kindArg)

  fs.mkdirSync(dir, { recursive: true })
  const name = `${kind.type}-${slug(app)}-${assetId.slice(0, 8)}`
  const file = path.join(dir, `${name}${kind.ext}`)
  const reused = fs.existsSync(file)
  const size = reused ? fs.statSync(file).size : await fetchTo(file)

  const indexPath = path.join(dir, 'index.json')
  const records = readIndex(indexPath)
  const record = {
    assetId,
    name,
    type: kind.indexType,
    app,
    localPath: path.basename(file),
    downloadedAt: new Date().toISOString(),
    fileSize: size,
    source: 'nsolid'
  }
  const i = records.findIndex((r) => r.assetId === assetId)
  if (i >= 0) records[i] = record
  else records.push(record)
  fs.writeFileSync(indexPath, JSON.stringify(records, null, 2), 'utf8')

  console.log(`${reused ? 'Asset already downloaded at' : 'Asset saved to'}: ${file}`)
  console.log(`File size: ${(size / 1024).toFixed(1)} KB`)
}

module.exports = { parseArgs }

if (require.main === module) {
  main().catch((err) => {
    const needsLink = err instanceof NeedsLink
    console.error(needsLink ? err.message : `Error: ${err.message}`)
    process.exit(needsLink ? 2 : 1)
  })
}
