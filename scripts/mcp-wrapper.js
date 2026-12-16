#!/usr/bin/env node

// STDIO→HTTP bridge for the NodeSource MCP servers. Resolves mcp-remote
// exclusively from local copies: the shared runtime provisioned by
// `nsolid-plugin setup` (~/.agents/nsolid-plugin/runtime/mcp-remote/<version>),
// or — only when the explicit internal development flag
// NSOLID_MCP_RUNTIME_DEV_FALLBACK=1 is set — a version-matched development
// checkout. It NEVER invokes npx, npm, a shell, or cmd.exe during startup —
// a missing runtime fails fast with the repair command instead of
// downloading anything.

import { createRequire } from 'node:module'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const MCP_REMOTE_VERSION = "0.1.38"
const PLUGIN_VERSION = "2.0.0-console7.0"
const STARTUP_FAILURE_WINDOW_MS = 15000
const AUTH_FILE = path.join(os.homedir(), '.agents', '.nodesource-auth.json')
const NSOLID_AUTH_FILE = path.join(os.homedir(), '.agents', '.nsolid-auth.json')
// The N|Solid plugin's Client ID Metadata Document, which NodeSource serves:
// its URL is the client id mcp-remote signs in with under OAuth (#110).
const NSOLID_OAUTH_CLIENT_ID = 'https://console.nodesource.com/oauth/nsolid-plugin.json'
const SERVER_DEFINITIONS = {"nsolid-console":{"url":"${MCP_URL}","headers":{"X-Nsolid-Service-Token":"${AUTH_TOKEN}"}},"ns-benchmark":{"url":"https://benchmark.mcp.saas.nodesource.io/mcp","headers":{"X-Nsolid-Org-Id":"${AUTH_ORG_ID}","X-Nsolid-Service-Token":"${AUTH_TOKEN}"}},"ncm":{"url":"https://mcp.ncm.nodesource.com","headers":{"X-Nsolid-Service-Token":"${AUTH_TOKEN}"}},"nsolid":{"url":"${NSOLID_MCP_URL}","headers":{"Authorization":"Bearer ${NSOLID_API_TOKEN}"},"credentials":"nsolid"}}
const SERVER_NAMES = new Set(Object.keys(SERVER_DEFINITIONS))
const VARIABLE_PATTERN = new RegExp("\\$\\{(\\w+)\\}", 'g')
const HARNESS_NAMES = new Set(["claude", "codex", "opencode", "antigravity", "pi"])
const serverName = process.argv[2]
const harness = process.argv[3]

if (!SERVER_NAMES.has(serverName)) {
  fail(`Unknown NodeSource MCP server: ${serverName ?? '(missing)'}`)
}
if (!HARNESS_NAMES.has(harness)) {
  fail(`Invalid harness argument: ${harness ?? '(missing)'}`)
}

const server = SERVER_DEFINITIONS[serverName].credentials === 'nsolid'
  ? resolveNsolidServer(serverName, readNsolidSettings())
  : resolveServer(serverName, readCredentials())
await runMcpRemote(server.url, server.headers, server.args)

// N|Solid servers have settings of their own, not NodeSource credentials: the
// MCP URL, an N|Solid API token and how MCP signs in (NSOLID_MCP_AUTH /
// "mcpAuth": "oauth" or "token"), from the environment or NSOLID_AUTH_FILE,
// the environment winning. Without NSOLID_MCP_AUTH or a "mcpAuth" property,
// the token is sent when there is one (the legacy behavior). Under OAuth no
// token is sent and mcp-remote signs the person in when the server asks (a
// server in OAuth mode refuses API tokens); the token stays for the skills'
// scripts. The same rules as packages/core/src/auth/nsolid-settings.ts, which
// configures direct installs.
function readNsolidSettings () {
  let file = {}
  if (existsSync(NSOLID_AUTH_FILE)) {
    // A broken file is an error even when the environment sets everything: it
    // may hold the "mcpAuth" the person meant. The parser's message is not
    // repeated, as it quotes the file, which may hold a token.
    try {
      file = JSON.parse(readFileSync(NSOLID_AUTH_FILE, 'utf8'))
    } catch {
      fail(`N|Solid settings in ${NSOLID_AUTH_FILE} are unreadable: ${NSOLID_AUTH_FILE} is not valid JSON`)
    }
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      fail(`N|Solid settings in ${NSOLID_AUTH_FILE} are unreadable: ${NSOLID_AUTH_FILE} must be a JSON object`)
    }
  }
  const mcpUrl = process.env.NSOLID_MCP_URL || file.mcpUrl
  const rawToken = process.env.NSOLID_API_TOKEN || file.token
  if (typeof mcpUrl !== 'string' || !mcpUrl) {
    fail(`N|Solid is not configured: set NSOLID_MCP_URL and either NSOLID_MCP_AUTH=oauth (a server that signs people in) or NSOLID_API_TOKEN, or write ${NSOLID_AUTH_FILE} with "mcpUrl" and "mcpAuth" or "token"`)
  }
  const token = typeof rawToken === 'string' && rawToken ? rawToken : undefined
  return { mcpUrl, token, mcpAuth: resolveNsolidMcpAuth(process.env.NSOLID_MCP_AUTH, file, token) }
}

// An empty NSOLID_MCP_AUTH counts as unset; a "mcpAuth" property counts
// whatever its value (null and "" are invalid). Invalid values fail closed
// rather than guess, and are not echoed (a token pasted into the wrong
// setting must not reach the harness's logs).
function resolveNsolidMcpAuth (envValue, file, token) {
  const fromEnv = typeof envValue === 'string' && envValue !== ''
  const fromFile = !fromEnv && Object.hasOwn(file, 'mcpAuth')
  if (!fromEnv && !fromFile) return token ? 'token' : 'oauth'
  const source = fromEnv ? 'NSOLID_MCP_AUTH' : '"mcpAuth"'
  const raw = fromEnv ? envValue : file.mcpAuth
  const mode = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined
  if (mode !== 'oauth' && mode !== 'token') {
    fail(`N|Solid MCP sign-in is misconfigured: ${source} must be "oauth" or "token"`)
  }
  if (mode === 'token' && !token) {
    fail(`N|Solid MCP sign-in is misconfigured: ${source} is "token" but no N|Solid API token is set: set NSOLID_API_TOKEN or "token"`)
  }
  return mode
}

function resolveNsolidServer (name, settings) {
  const definition = SERVER_DEFINITIONS[name]
  const variables = {
    NSOLID_MCP_URL: settings.mcpUrl,
    ...(settings.mcpAuth === 'token' ? { NSOLID_API_TOKEN: settings.token } : {}),
  }
  const url = expandTemplate(definition.url, variables)
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    fail(`Invalid URL for the N|Solid MCP server: ${name}`)
  }
  // The token travels with every request: plain http only to this machine.
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    fail(`The N|Solid MCP URL must use https (plain http only for localhost): ${name}`)
  }
  const headers = Object.fromEntries(Object.entries(definition.headers ?? {}).flatMap(([key, value]) => {
    if (typeof value !== 'string') fail(`Invalid header for the N|Solid MCP server: ${name}`)
    const expanded = expandTemplate(value, variables)
    // A header naming a setting left unset (the token, under OAuth) is left out,
    // so mcp-remote gets no Authorization header to send.
    return expanded.includes('$' + '{') ? [] : [[key, expanded]]
  }))
  // A server that signs people in may allow no self-registration, as the
  // hosted Console doesn't: mcp-remote then needs a client id, or it stops
  // before the sign-in. With a token it signs no one in, so it gets none.
  const args = settings.mcpAuth === 'oauth'
    ? ['--static-oauth-client-info', JSON.stringify({ client_id: NSOLID_OAUTH_CLIENT_ID })]
    : []
  return { url, headers, args }
}

function readCredentials () {
  if (!existsSync(AUTH_FILE)) {
    fail(`NodeSource credentials not found. Run: ${SETUP_COMMAND()}`)
  }

  let parsed
  try {
    parsed = JSON.parse(readFileSync(AUTH_FILE, 'utf8'))
  } catch (err) {
    fail(`NodeSource credentials are unreadable. Run: npx -y nsolid-plugin logout && ${SETUP_COMMAND()}. ${err.message}`)
  }

  const required = ['serviceToken', 'organizationId', 'consoleUrl', 'expiresAt']
  const missing = required.filter((key) => typeof parsed?.[key] !== 'string' || parsed[key].length === 0)
  if (missing.length > 0) {
    fail(`NodeSource credentials are incomplete (${missing.join(', ')} missing). Run: ${SETUP_COMMAND()}`)
  }

  const expiresAt = Date.parse(parsed.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    fail(`NodeSource credentials are expired. Run: ${SETUP_COMMAND()}`)
  }

  return parsed
}

function resolveServer (name, credentials) {
  const definition = SERVER_DEFINITIONS[name]
  if (!definition) fail(`Unknown NodeSource MCP server: ${name}`)
  if (typeof definition.url !== 'string') {
    fail(`Invalid URL for NodeSource MCP server: ${name}`)
  }

  const storedMcpUrl = credentials.mcpUrl && !isLegacyAliasMcpUrl(credentials.mcpUrl, credentials.consoleUrl, credentials.organizationId)
    ? credentials.mcpUrl
    : null
  const mcpUrl = storedMcpUrl || deriveMcpUrlFromConsoleUrl(credentials.consoleUrl, credentials.organizationId)
  const variables = {
    AUTH_TOKEN: credentials.serviceToken,
    AUTH_ORG_ID: credentials.organizationId,
    MCP_URL: mcpUrl ?? ('$' + '{MCP_URL}'),
  }
  const mcpUrlPlaceholder = '$' + '{MCP_URL}'
  if (!mcpUrl && definition.url.includes(mcpUrlPlaceholder)) noConsole6(name, credentials.organizationId)
  const url = expandTemplate(definition.url, variables)
  if (url.length === 0) fail(`Invalid URL for NodeSource MCP server: ${name}`)

  const headers = Object.fromEntries(Object.entries(definition.headers ?? {}).map(([key, value]) => {
    if (typeof value !== 'string') fail(`Invalid header for NodeSource MCP server: ${name}`)
    if (!mcpUrl && value.includes(mcpUrlPlaceholder)) noConsole6(name, credentials.organizationId)
    return [key, expandTemplate(value, variables)]
  }))
  return { url, headers }
}

// Only a Console 6 console has a console MCP URL. An organization created in
// N|Solid Console 7 has none, and running setup again would not change that.
function noConsole6 (name, organizationId) {
  fail(`organization ${organizationId} has no N|Solid Console 6 console, so ${name} has nothing to connect to. For N|Solid Console 7, use the nsolid server.`)
}

function expandTemplate (value, variables) {
  return value.replace(VARIABLE_PATTERN, (placeholder, name) =>
    Object.hasOwn(variables, name) ? variables[name] : placeholder
  )
}

function deriveMcpUrlFromConsoleUrl (consoleUrl, organizationId) {
  let parsed
  try {
    parsed = new URL(consoleUrl)
  } catch {
    return null
  }

  const labels = parsed.hostname.split('.')
  if (labels.length < 2) return null

  const suffix = labels.slice(1).join('.')
  if (suffix !== 'saas.nodesource.io' && !suffix.endsWith('.saas.nodesource.io')) return null

  return `https://${organizationId}.mcp.${suffix}/`
}

function isLegacyAliasMcpUrl (mcpUrl, consoleUrl, organizationId) {
  let consoleHost
  let storedHost
  try {
    consoleHost = new URL(consoleUrl).hostname
    storedHost = new URL(mcpUrl).hostname
  } catch {
    return false
  }

  const labels = consoleHost.split('.')
  if (labels[0] === organizationId) return false
  if (!consoleHost.endsWith('.saas.nodesource.io')) return false

  const legacyHost = consoleHost.replace(/\.saas\.nodesource\.io$/, '.mcp.saas.nodesource.io')
  return storedHost === legacyHost
}

function SETUP_COMMAND () {
  // Version-pinned: a wrapper generated by release X always prints
  // nsolid-plugin@X, and that CLI release provisions exactly the runtime
  // version this wrapper validates. The N|Solid server needs only that
  // runtime: it signs in by itself, so no NodeSource sign-in is asked for.
  const skipLogin = SERVER_DEFINITIONS[serverName]?.credentials === 'nsolid' ? ' --skip-login' : ''
  return `npx -y nsolid-plugin@${PLUGIN_VERSION} setup --harness ${harness}${skipLogin}`
}

function resolveProxyPath () {
  // 1. Stable shared runtime provisioned by `nsolid-plugin setup`.
  const runtimeParent = path.join(os.homedir(), ".agents", "nsolid-plugin", "runtime", "mcp-remote")
  const runtimeRoot = path.join(runtimeParent, MCP_REMOTE_VERSION)
  const stable = validateMcpRemote(path.join(runtimeRoot, 'node_modules', 'mcp-remote'), runtimeRoot, runtimeParent)
  if (stable) return stable

  // 2. Development fallback — ONLY under the explicit internal development
  // flag. Released harness configurations never set it, so a local/project
  // node_modules can never mask a missing or invalid managed runtime.
  if (process.env.NSOLID_MCP_RUNTIME_DEV_FALLBACK === '1') {
    try {
      const require = createRequire(import.meta.url)
      const checkoutDir = path.dirname(require.resolve('mcp-remote/package.json'))
      return validateMcpRemote(checkoutDir, checkoutDir)
    } catch {
      return null
    }
  }
  return null
}

function validateMcpRemote (dir, boundary, parentBoundary) {
  try {
    const canonicalParent = realpathSync(parentBoundary ?? boundary)
    if (!statSync(canonicalParent).isDirectory()) return null
    const canonicalBoundary = parentBoundary
      ? canonicalTargetInside(boundary, canonicalParent, 'dir')
      : canonicalParent
    if (!canonicalBoundary) return null
    // Strict on the stable path (the package dir must sit strictly below the
    // versioned root); the dev fallback validates the checkout itself, where
    // dir === boundary by construction.
    const canonicalDir = canonicalTargetInside(dir, canonicalBoundary, 'dir', !parentBoundary)
    if (!canonicalDir) return null
    const manifestPath = canonicalTargetInside(path.join(dir, 'package.json'), canonicalDir, 'file')
    if (!manifestPath) return null
    const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (pkg.name !== 'mcp-remote' || pkg.version !== MCP_REMOTE_VERSION) return null
    return canonicalTargetInside(path.join(dir, 'dist', 'proxy.js'), canonicalDir, 'file')
  } catch {
    return null
  }
}

function canonicalTargetInside (target, boundary, kind, allowSelf = false) {
  const canonical = realpathSync(target)
  const relative = path.relative(boundary, canonical)
  // `relative === ''` means the target IS the boundary: rejected unless the
  // caller explicitly allows it (the dev fallback validates the checkout
  // itself, where dir === boundary by construction). The versioned runtime
  // root must be a strict descendant of the runtime parent.
  if (relative === '' ? !allowSelf : (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) return null
  const targetStat = statSync(canonical)
  if (kind === 'dir' ? !targetStat.isDirectory() : !targetStat.isFile()) return null
  return canonical
}

async function runMcpRemote (url, headers, args = []) {
  const proxyPath = resolveProxyPath()
  if (!proxyPath) {
    fail(`MCP bridge runtime is not ready. Run: ${SETUP_COMMAND()}`)
  }

  // URL, headers and arguments are handed to the imported proxy as separate
  // argv elements; no shell is ever involved.
  const headerArgs = Object.entries(headers).flatMap(([key, value]) => ['--header', `${key}:${value}`])
  process.argv = [process.execPath, proxyPath, url, ...headerArgs, ...args, '--transport', 'http-first', '--silent']
  guardStartupFailures()
  try {
    await import(pathToFileURL(proxyPath).href)
  } catch (err) {
    startupFailure(err)
  }
}

// Any error thrown while importing or initializing the light-validated proxy
// — including missing or incompatible transitives and arbitrary module
// initialization errors — becomes the harness-specific repair message. A raw
// stack is never the primary guidance.
function guardStartupFailures () {
  const handler = (err) => startupFailure(err)
  process.on('uncaughtException', handler)
  process.on('unhandledRejection', handler)
  setTimeout(() => {
    process.off('uncaughtException', handler)
    process.off('unhandledRejection', handler)
  }, STARTUP_FAILURE_WINDOW_MS).unref()
}

function startupFailure (err) {
  const message = err instanceof Error ? String(err.message) : String(err)
  const detail = message.split('\n')[0]
  fail(`MCP bridge runtime is not ready. Run: ${SETUP_COMMAND()}\n  cause: ${detail}`)
}

function fail (message) {
  console.error(`[nsolid-plugin] ${message}`)
  process.exit(1)
}
