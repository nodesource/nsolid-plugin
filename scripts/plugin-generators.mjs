#!/usr/bin/env node
/**
 * Shared plugin manifest/wrapper generators.
 *
 * Source of truth:
 *   - bundle.json
 *
 * Generators are pure functions: they receive a plugin descriptor and return
 * the expected file contents as strings.  Callers decide where to write them.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

export function loadBundle (root = ROOT) {
  return JSON.parse(readFileSync(path.join(root, 'bundle.json'), 'utf8'))
}

const defaultBundle = loadBundle()

export const skillNames = defaultBundle.skills.map((skill) => skill.name)
export const skillNamesSet = new Set(skillNames)

/**
 * Exact mcp-remote version pinned for the shared bridge runtime.
 * Keep in sync with packages/core/src/mcp/mcp-remote-runtime.ts and the root
 * package.json dependency (guarded by a unit test).
 */
export const MCP_REMOTE_VERSION = '0.1.38'
export const MCP_REMOTE_RUNTIME_PARENT_SEGMENTS = ['.agents', 'nsolid-plugin', 'runtime', 'mcp-remote']

/**
 * The plugin release that generates the wrapper. The wrapper's repair message
 * pins this version so the printed command always provisions exactly the
 * runtime version this wrapper validates, even when a newer CLI exists.
 * Kept in sync with packages/core/package.json (guarded by a unit test).
 */
export const PLUGIN_VERSION = defaultBundle.version

/**
 * The plugin manifests' license: the same expression as every package.json that
 * ships the plugin, since the skills carry the checklist module (MIT code,
 * CC BY-ND 4.0 content) and its decision pack (CC BY 4.0). Guarded by
 * packages/core/test/unit/checklist-license.test.ts.
 */
export const PLUGIN_LICENSE = 'MIT AND CC-BY-ND-4.0 AND CC-BY-4.0'

// Keep in sync with packages/core/src/types.ts (guarded by a unit test).
export const HARNESS_VALUES = ['claude', 'codex', 'opencode', 'antigravity', 'pi']

export const CODEX_MCP_STARTUP_TIMEOUT_SEC = 60

// Codex defaults tool_timeout_sec to 60, which a single max-length capture
// already consumes. The nsolid server's capture tools wait on N|Solid API
// reads, each bounded by its 120s client timeout:
//   CPU profile:   duration + 45s command + 30s analysis polling, then at most
//                  one late metadata read and one hotspots read (2 x 120s)
//   heap sampling: duration + 45s
//   heap tracking: duration + 120s
//   heap snapshot: 180s command + one 120s metadata read
// The longest is CPU at 60 + 45 + 30 + 240 = 375s; 420s leaves headroom. It is
// not a hard wall-clock guarantee: network and server latency still vary.
export const CODEX_NSOLID_TOOL_TIMEOUT_SEC = 420

function getBundle (bundle) {
  return bundle ?? defaultBundle
}

export function stableJson (value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

export function generateClaudePluginJson (pluginPkgVersion, bundle) {
  const b = getBundle(bundle)
  const manifest = {
    $schema: 'https://anthropic.com/claude-code/plugin.schema.json',
    name: b.name,
    displayName: 'N|Solid Plugin',
    version: pluginPkgVersion ?? b.version,
    description: 'N|Solid performance & security skills + MCP servers',
    author: { name: 'NodeSource' },
    homepage: 'https://nodesource.com',
    repository: 'https://github.com/NodeSource/nsolid-plugin',
    license: PLUGIN_LICENSE,
    skills: b.skills.map((skill) => `./skills/${skill.name}`),
    mcpServers: './.mcp.json',
  }

  return stableJson(manifest)
}

export function generateClaudeMcpJson (bundle) {
  return generateMcpConfig('$' + '{CLAUDE_PLUGIN_ROOT}/scripts/mcp-wrapper.js', bundle, 'claude')
}

export function generateAntigravityPluginJson (bundle) {
  const b = getBundle(bundle)
  return stableJson({
    name: b.name,
    description: 'N|Solid performance & security skills + MCP servers',
  })
}

export function generateAntigravityMcpJson (bundle) {
  const b = getBundle(bundle)
  const bootstrap = generateAntigravityBootstrap(b.version)
  const mcpServers = {}
  for (const server of b.mcpServers) {
    mcpServers[server.name] = {
      command: 'node',
      args: ['-e', bootstrap, server.name],
    }
  }
  return stableJson({ mcpServers })
}

export function generateCodexPluginJson (pluginPkgVersion, bundle) {
  const b = getBundle(bundle)
  return stableJson({
    name: b.name,
    version: pluginPkgVersion ?? b.version,
    description: 'N|Solid Plugin — AI skills and MCP servers for Codex',
    author: { name: 'NodeSource', url: 'https://nodesource.com' },
    homepage: 'https://nodesource.com',
    repository: 'https://github.com/NodeSource/nsolid-plugin',
    license: PLUGIN_LICENSE,
    keywords: ['nodesource', 'nsolid', 'nodejs', 'performance', 'security'],
    skills: './skills/',
    mcpServers: './.mcp.json',
    interface: {
      displayName: 'N|Solid Plugin',
      shortDescription: 'N|Solid performance & security',
      category: 'Productivity',
      developerName: 'NodeSource',
    },
  })
}

export function generateCodexMcpJson (bundle) {
  const b = getBundle(bundle)
  const bootstrap = generateCodexBootstrap(b.version)
  const mcpServers = {}
  for (const server of b.mcpServers) {
    mcpServers[server.name] = {
      command: 'node',
      args: ['-e', bootstrap, server.name],
      startup_timeout_sec: CODEX_MCP_STARTUP_TIMEOUT_SEC,
      ...(server.name === 'nsolid' && { tool_timeout_sec: CODEX_NSOLID_TOOL_TIMEOUT_SEC }),
    }
  }
  return stableJson({ mcpServers })
}

export function generateCodexBootstrap (version = PLUGIN_VERSION) {
  // Fail closed: only trust wrappers positively identified as this plugin's
  // install root (a path segment matching `nsolid-plugin`). Never fall back to
  // an unrelated discovered scripts/mcp-wrapper.js.
  // The recursive search is bounded to the Codex plugin cache; cwd is probed
  // only at fixed dev candidate paths. Recursively walking cwd made startup
  // exceed codex's 60s timeout when codex launched the servers from the
  // user's home directory (QA-05).
  // Codex keeps each installed version in its own cache folder
  // (cache/<marketplace>/nsolid-plugin/<version>/) and gives the server no
  // plugin root, so the walk can find several wrappers. Only the wrapper of
  // this release runs: its PLUGIN_VERSION must equal the version baked in
  // here. An older wrapper may not know NSOLID_MCP_AUTH and would send the
  // API token to a server that signs people in with OAuth.
  if (!/^[\w.+-]+$/.test(version)) throw new Error(`Invalid plugin version for the Codex bootstrap: ${version}`)
  // eslint-disable-next-line no-template-curly-in-string -- codegen: ${path.sep} must stay literal in the generated bootstrap string, it is evaluated at runtime in the host process
  return "const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const {pathToFileURL}=require('node:url');const serverName=process.argv[1];const version='" + version + "';const rel=['scripts','mcp-wrapper.js'];const roots=[path.join(os.homedir(),'.codex','plugins','cache')];const candidates=[];for(const root of roots){try{const stack=[root];while(stack.length){const dir=stack.pop();if(!fs.existsSync(dir))continue;const direct=path.join(dir,...rel);if(fs.existsSync(direct))candidates.push(direct);for(const entry of fs.readdirSync(dir,{withFileTypes:true})){if(entry.isDirectory())stack.push(path.join(dir,entry.name))}}}catch{}}for(const dev of [path.join(process.cwd(),...rel),path.join(process.cwd(),'nsolid-plugin',...rel)]){try{if(fs.existsSync(dev))candidates.push(dev)}catch{}}const wrapper=candidates.find((p)=>{if(!p.includes(`${path.sep}nsolid-plugin${path.sep}`))return false;try{const m=/^const PLUGIN_VERSION = (.+)$/m.exec(fs.readFileSync(p,'utf8'));return !!m&&JSON.parse(m[1])===version}catch{return false}});if(!wrapper){console.error('[nsolid-plugin] Could not locate the Codex MCP wrapper of nsolid-plugin '+version+'. Reinstall with: codex plugin marketplace add NodeSource/nsolid-plugin --ref nsolid-console-7 && codex plugin add nsolid-plugin@nodesource');process.exit(1)}process.argv=[process.execPath,wrapper,serverName,'codex'];import(pathToFileURL(wrapper).href)"
}

export function generateAntigravityBootstrap (version = PLUGIN_VERSION) {
  // `agy plugin install <repo>` takes no branch and installs main, the Console 6
  // build, so the hint names the direct install of this build's version.
  if (!/^[\w.+-]+$/.test(version)) throw new Error(`Invalid plugin version for the Antigravity bootstrap: ${version}`)
  return "const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const {pathToFileURL}=require('node:url');const serverName=process.argv[1];const rel=['scripts','mcp-wrapper.js'];const candidates=[path.join(os.homedir(),'.gemini','config','plugins','nsolid-plugin',...rel),path.join(os.homedir(),'.gemini','antigravity-cli','plugins','nsolid-plugin',...rel),path.join(process.cwd(),'packages','antigravity-plugin',...rel),path.join(process.cwd(),...rel)];const wrapper=candidates.find((p)=>fs.existsSync(p));if(!wrapper){console.error('[nsolid-plugin] Could not locate Antigravity MCP wrapper. Reinstall with: npx -y nsolid-plugin@" + version + " install --harness antigravity');process.exit(1)}process.argv=[process.execPath,wrapper,serverName,'antigravity'];import(pathToFileURL(wrapper).href)"
}

export function generateMcpConfig (wrapperPath, bundle, harness) {
  const b = getBundle(bundle)
  const mcpServers = {}
  for (const server of b.mcpServers) {
    mcpServers[server.name] = {
      command: 'node',
      args: [wrapperPath, server.name, harness],
    }
  }
  return stableJson({ mcpServers })
}

export function generateMcpWrapper (bundle) {
  const b = getBundle(bundle)
  const serverDefinitionsLiteral = JSON.stringify(Object.fromEntries(
    b.mcpServers.map((server) => [server.name, {
      url: server.url,
      headers: server.headers ?? {},
      ...(server.credentials ? { credentials: server.credentials } : {}),
    }])
  ))
  const harnessLiteral = HARNESS_VALUES.map((name) => JSON.stringify(name)).join(', ')
  const runtimeParentSegmentsLiteral = MCP_REMOTE_RUNTIME_PARENT_SEGMENTS.map((segment) => JSON.stringify(segment)).join(', ')
  const variablePatternLiteral = JSON.stringify('\\$\\{(\\w+)\\}')
  return `#!/usr/bin/env node

// STDIO→HTTP bridge for the NodeSource MCP servers. Resolves mcp-remote
// exclusively from local copies: the shared runtime provisioned by
// \`nsolid-plugin setup\` (~/.agents/nsolid-plugin/runtime/mcp-remote/<version>),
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

const MCP_REMOTE_VERSION = ${JSON.stringify(MCP_REMOTE_VERSION)}
const PLUGIN_VERSION = ${JSON.stringify(b.version)}
const STARTUP_FAILURE_WINDOW_MS = 15000
const AUTH_FILE = path.join(os.homedir(), '.agents', '.nodesource-auth.json')
const NSOLID_AUTH_FILE = path.join(os.homedir(), '.agents', '.nsolid-auth.json')
// The N|Solid plugin's Client ID Metadata Document, which NodeSource serves:
// its URL is the client id mcp-remote signs in with under OAuth (#110).
const NSOLID_OAUTH_CLIENT_ID = 'https://console.nodesource.com/oauth/nsolid-plugin.json'
const SERVER_DEFINITIONS = ${serverDefinitionsLiteral}
const SERVER_NAMES = new Set(Object.keys(SERVER_DEFINITIONS))
const VARIABLE_PATTERN = new RegExp(${variablePatternLiteral}, 'g')
const HARNESS_NAMES = new Set([${harnessLiteral}])
const serverName = process.argv[2]
const harness = process.argv[3]

if (!SERVER_NAMES.has(serverName)) {
  fail(\`Unknown NodeSource MCP server: \${serverName ?? '(missing)'}\`)
}
if (!HARNESS_NAMES.has(harness)) {
  fail(\`Invalid harness argument: \${harness ?? '(missing)'}\`)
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
      fail(\`N|Solid settings in \${NSOLID_AUTH_FILE} are unreadable: \${NSOLID_AUTH_FILE} is not valid JSON\`)
    }
    if (!file || typeof file !== 'object' || Array.isArray(file)) {
      fail(\`N|Solid settings in \${NSOLID_AUTH_FILE} are unreadable: \${NSOLID_AUTH_FILE} must be a JSON object\`)
    }
  }
  const mcpUrl = process.env.NSOLID_MCP_URL || file.mcpUrl
  const rawToken = process.env.NSOLID_API_TOKEN || file.token
  if (typeof mcpUrl !== 'string' || !mcpUrl) {
    fail(\`N|Solid is not configured: set NSOLID_MCP_URL and either NSOLID_MCP_AUTH=oauth (a server that signs people in) or NSOLID_API_TOKEN, or write \${NSOLID_AUTH_FILE} with "mcpUrl" and "mcpAuth" or "token"\`)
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
    fail(\`N|Solid MCP sign-in is misconfigured: \${source} must be "oauth" or "token"\`)
  }
  if (mode === 'token' && !token) {
    fail(\`N|Solid MCP sign-in is misconfigured: \${source} is "token" but no N|Solid API token is set: set NSOLID_API_TOKEN or "token"\`)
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
    fail(\`Invalid URL for the N|Solid MCP server: \${name}\`)
  }
  // The token travels with every request: plain http only to this machine.
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    fail(\`The N|Solid MCP URL must use https (plain http only for localhost): \${name}\`)
  }
  const headers = Object.fromEntries(Object.entries(definition.headers ?? {}).flatMap(([key, value]) => {
    if (typeof value !== 'string') fail(\`Invalid header for the N|Solid MCP server: \${name}\`)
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
    fail(\`NodeSource credentials not found. Run: \${SETUP_COMMAND()}\`)
  }

  let parsed
  try {
    parsed = JSON.parse(readFileSync(AUTH_FILE, 'utf8'))
  } catch (err) {
    fail(\`NodeSource credentials are unreadable. Run: npx -y nsolid-plugin logout && \${SETUP_COMMAND()}. \${err.message}\`)
  }

  const required = ['serviceToken', 'organizationId', 'consoleUrl', 'expiresAt']
  const missing = required.filter((key) => typeof parsed?.[key] !== 'string' || parsed[key].length === 0)
  if (missing.length > 0) {
    fail(\`NodeSource credentials are incomplete (\${missing.join(', ')} missing). Run: \${SETUP_COMMAND()}\`)
  }

  const expiresAt = Date.parse(parsed.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    fail(\`NodeSource credentials are expired. Run: \${SETUP_COMMAND()}\`)
  }

  return parsed
}

function resolveServer (name, credentials) {
  const definition = SERVER_DEFINITIONS[name]
  if (!definition) fail(\`Unknown NodeSource MCP server: \${name}\`)
  if (typeof definition.url !== 'string') {
    fail(\`Invalid URL for NodeSource MCP server: \${name}\`)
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
  if (url.length === 0) fail(\`Invalid URL for NodeSource MCP server: \${name}\`)

  const headers = Object.fromEntries(Object.entries(definition.headers ?? {}).map(([key, value]) => {
    if (typeof value !== 'string') fail(\`Invalid header for NodeSource MCP server: \${name}\`)
    if (!mcpUrl && value.includes(mcpUrlPlaceholder)) noConsole6(name, credentials.organizationId)
    return [key, expandTemplate(value, variables)]
  }))
  return { url, headers }
}

// Only a Console 6 console has a console MCP URL. An organization created in
// N|Solid Console 7 has none, and running setup again would not change that.
function noConsole6 (name, organizationId) {
  fail(\`organization \${organizationId} has no N|Solid Console 6 console, so \${name} has nothing to connect to. For N|Solid Console 7, use the nsolid server.\`)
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

  return \`https://\${organizationId}.mcp.\${suffix}/\`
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

  const legacyHost = consoleHost.replace(/\\.saas\\.nodesource\\.io$/, '.mcp.saas.nodesource.io')
  return storedHost === legacyHost
}

function SETUP_COMMAND () {
  // Version-pinned: a wrapper generated by release X always prints
  // nsolid-plugin@X, and that CLI release provisions exactly the runtime
  // version this wrapper validates. The N|Solid server needs only that
  // runtime: it signs in by itself, so no NodeSource sign-in is asked for.
  const skipLogin = SERVER_DEFINITIONS[serverName]?.credentials === 'nsolid' ? ' --skip-login' : ''
  return \`npx -y nsolid-plugin@\${PLUGIN_VERSION} setup --harness \${harness}\${skipLogin}\`
}

function resolveProxyPath () {
  // 1. Stable shared runtime provisioned by \`nsolid-plugin setup\`.
  const runtimeParent = path.join(os.homedir(), ${runtimeParentSegmentsLiteral})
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
  // \`relative === ''\` means the target IS the boundary: rejected unless the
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
    fail(\`MCP bridge runtime is not ready. Run: \${SETUP_COMMAND()}\`)
  }

  // URL, headers and arguments are handed to the imported proxy as separate
  // argv elements; no shell is ever involved.
  const headerArgs = Object.entries(headers).flatMap(([key, value]) => ['--header', \`\${key}:\${value}\`])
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
  const detail = message.split('\\n')[0]
  fail(\`MCP bridge runtime is not ready. Run: \${SETUP_COMMAND()}\\n  cause: \${detail}\`)
}

function fail (message) {
  console.error(\`[nsolid-plugin] \${message}\`)
  process.exit(1)
}
`
}
