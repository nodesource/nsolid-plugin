import type { McpServerRef } from '../types.js'

export interface McpServerConfig {
  url: string
  headers: Record<string, string>
  type?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  [key: string]: unknown
}

export interface NormalizedMcpConfig {
  mcpServers: Record<string, McpServerConfig>
}

export function mergeMcpConfig (
  existing: NormalizedMcpConfig,
  newServers: McpServerRef[]
): NormalizedMcpConfig {
  const merged: Record<string, McpServerConfig> = { ...existing.mcpServers }

  for (const server of newServers) {
    const existingServer = merged[server.name]
    const entry: McpServerConfig = {
      ...existingServer,
      url: server.url,
      headers: mergeHeaders(existingServer?.headers, server.headers, server.removeHeaders),
    }
    // Pi: `"auth": false` turns the adapter's OAuth detection off, which an
    // OAuth server needs. Only that value is dropped; any other is the user's.
    if (server.oauth && entry.auth === false) delete entry.auth
    merged[server.name] = entry
  }

  return { mcpServers: merged }
}

/**
 * Header names are case-insensitive: a new header replaces an existing one
 * spelled differently, and a removed one goes in any spelling. Headers the
 * install does not manage (a user's custom ones) are kept.
 */
function mergeHeaders (
  existing: unknown,
  next: Record<string, string>,
  remove: string[] = []
): Record<string, string> {
  const drop = new Set([...Object.keys(next), ...remove].map((name) => name.toLowerCase()))
  const kept = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? Object.fromEntries(Object.entries(existing as Record<string, string>).filter(([name]) => !drop.has(name.toLowerCase())))
    : {}
  return { ...kept, ...next }
}

export function removeMcpServers (
  existing: NormalizedMcpConfig,
  serverNames: string[]
): NormalizedMcpConfig {
  const mcpServers: Record<string, McpServerConfig> = {}

  for (const [name, config] of Object.entries(existing.mcpServers)) {
    if (!serverNames.includes(name)) {
      mcpServers[name] = config
    }
  }

  return { mcpServers }
}

export function expandVariables (
  servers: McpServerRef[],
  variables: Record<string, string>
): McpServerRef[] {
  return servers.map((server) => ({
    ...server,
    url: expandString(server.url, variables),
    headers: Object.fromEntries(
      Object.entries(server.headers).map(([k, v]) => [k, expandString(v, variables)])
    ),
  }))
}

function expandString (value: string, variables: Record<string, string>): string {
  return value.replace(/\${(\w+)}/g, (_, name) => variables[name] ?? '${' + name + '}')
}
