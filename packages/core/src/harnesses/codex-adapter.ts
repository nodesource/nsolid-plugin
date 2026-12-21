import type { HarnessAdapter, McpConfig, NativePluginStatus } from './harness-adapter.js'
import type { HarnessType } from '../types.js'
import { resolveHome } from '../utils/path.js'
import { writeAdapterMcpConfig, readExistingConfig } from '../mcp/mcp-config-writer.js'
import { readTomlFile } from '../utils/config.js'
import { isNsolidPluginId, PLUGIN_BASE_NAME } from './plugin-name.js'
import { readNsolidSettings, nsolidSettingsPath, type NsolidSettings } from '../auth/nsolid-settings.js'

/**
 * Under OAuth, what in a Codex install can still send the N|Solid API token
 * to the named MCP servers. One message per problem; names, never values.
 *
 * - Codex starts MCP servers with a short list of its own environment
 *   variables, not the shell's. The wrapper then reads only the settings
 *   file, so NSOLID_MCP_AUTH=oauth set only in the shell does not reach it.
 * - An entry of the same name in ~/.codex/config.toml (the fallback install,
 *   `codex mcp add` or a hand edit) may carry Codex's own token keys. They
 *   are the person's, so they are reported, not removed. Codex never reads
 *   `headers`, the key older fallback installs wrote, so it is not checked.
 */
export function codexOAuthConflicts (serverNames: string[], configPath = resolveHome('~/.codex/config.toml')): string[] {
  if (serverNames.length === 0) return []
  let settings: NsolidSettings | null
  try {
    settings = readNsolidSettings()
  } catch {
    return [] // Invalid settings: install reports them and the wrapper refuses to start.
  }
  if (settings?.mcpAuth !== 'oauth') return []

  let config: Record<string, unknown> | null
  try {
    config = readTomlFile<Record<string, unknown>>(configPath)
  } catch {
    // The parser's message quotes the file, which may hold a token.
    return [`${configPath} is not valid TOML, so it could not be checked for the API token.`]
  }

  const conflicts: string[] = []
  // Only the native plugin runs the wrapper; a fallback entry is written from
  // the settings setup saw.
  const nativePlugin = Object.keys(asObject(config?.plugins) ?? {}).some(isNsolidPluginId)
  let fileOnly: NsolidSettings | null = null
  try {
    fileOnly = readNsolidSettings({})
  } catch {
    // The wrapper fails closed on these settings: no token is sent.
  }
  if (nativePlugin && fileOnly?.mcpAuth === 'token') {
    conflicts.push(`NSOLID_MCP_AUTH=oauth is set in this shell only. Codex starts ${serverNames.join(', ')} without it, so the API token in ${nsolidSettingsPath()} is still sent. Set "mcpAuth": "oauth" in that file.`)
  }

  const entries = asObject(config?.mcp_servers)
  for (const name of serverNames) {
    const keys = codexTokenKeys(entries?.[name])
    if (keys.length > 0) {
      conflicts.push(`[mcp_servers.${name}] in ${configPath} can still send the API token (${keys.join(', ')}). Remove ${keys.length === 1 ? 'it' : 'them'}, then run setup again.`)
    }
  }
  return conflicts
}

/** The keys of a Codex MCP entry that can put an API token on its requests. */
function codexTokenKeys (entry: unknown): string[] {
  const e = asObject(entry)
  if (!e) return []
  const keys = ['bearer_token', 'bearer_token_env_var', 'http_headers_helper'].filter((key) => e[key] !== undefined)
  for (const table of ['http_headers', 'env_http_headers']) {
    keys.push(...Object.keys(asObject(e[table]) ?? {}).filter((name) => name.toLowerCase() === 'authorization').map((name) => `${table}.${name}`))
  }
  // The entry's own environment beats the settings file in the wrapper.
  const env = asObject(e.env) ?? {}
  keys.push(...Object.keys(env)
    .filter((name) => name.toUpperCase() === 'NSOLID_MCP_AUTH' && String(env[name]).trim().toLowerCase() !== 'oauth')
    .map((name) => `env.${name}`))
  return keys
}

function asObject (value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export class CodexAdapter implements HarnessAdapter {
  readonly name: HarnessType = 'codex'

  getMcpConfigPath (): string {
    return resolveHome('~/.codex/config.toml')
  }

  getSkillsPath (): string {
    return resolveHome('~/.codex/skills/')
  }

  supportsMcp (): boolean {
    return true
  }

  async readMcpConfig (): Promise<McpConfig> {
    return readExistingConfig(this.getMcpConfigPath(), 'toml')
  }

  async writeMcpConfig (config: McpConfig): Promise<void> {
    writeAdapterMcpConfig(this.name, config)
  }

  /**
   * Codex records a native plugin install in `~/.codex/config.toml` as a table
   * keyed by `<name>@<marketplace>`:
   *   [plugins."nsolid-plugin@nodesource"]
   *   enabled = true
   * The marketplace suffix varies by install source (e.g. our `@nodesource`
   * marketplace, or `@claude-plugins-official` if accepted into Anthropic's
   * community marketplace), so we match by base name. Any matching table drives
   * `installed`; `enabled` is true only when one has `enabled = true`.
   */
  detectNativePlugin (): NativePluginStatus {
    const status: NativePluginStatus = { installed: false, label: PLUGIN_BASE_NAME }
    try {
      const data = readTomlFile<Record<string, unknown>>(this.getMcpConfigPath())
      if (data) {
        const plugins = data.plugins
        if (plugins && typeof plugins === 'object' && !Array.isArray(plugins)) {
          const table = plugins as Record<string, unknown>
          const matchedKeys = Object.keys(table).filter(isNsolidPluginId)
          if (matchedKeys.length > 0) {
            status.installed = true
            status.installedIds = matchedKeys
            const enabledKey = matchedKeys.find((key) => {
              const entry = table[key]
              return entry && typeof entry === 'object' &&
                (entry as { enabled?: unknown }).enabled === true
            })
            status.enabled = enabledKey !== undefined
            status.label = enabledKey ?? matchedKeys[0]
          }
        }
      }
    } catch {
      // Corrupt or unreadable config — fall through.
    }

    return status
  }
}
