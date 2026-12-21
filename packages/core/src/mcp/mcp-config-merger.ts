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
  newServers: McpServerRef[],
  { codexHttpHeaders = false }: { codexHttpHeaders?: boolean } = {}
): NormalizedMcpConfig {
  const merged: Record<string, McpServerConfig> = { ...existing.mcpServers }

  for (const server of newServers) {
    const existingServer = merged[server.name]
    if (codexHttpHeaders && existingServer?.command === undefined) {
      const { headers: legacyHeaders, http_headers: nativeHeaders, ...rest } = existingServer ?? {}
      // The native table wins over the legacy table for duplicate names.
      // Explicit installs/changes apply only to the server being merged.
      const existingHeaders = mergeHeaders(legacyHeaders, headerRecord(nativeHeaders))
      const httpHeaders = mergeHeaders(existingHeaders, server.headers, server.removeHeaders)
      merged[server.name] = {
        ...rest,
        url: server.url,
        ...(Object.keys(httpHeaders).length === 0 ? {} : { http_headers: httpHeaders }),
      } as McpServerConfig
      continue
    }
    merged[server.name] = {
      ...existingServer,
      url: server.url,
      headers: mergeHeaders(existingServer?.headers, server.headers, server.removeHeaders),
    }
  }

  return { mcpServers: merged }
}

function headerRecord (value: unknown): Record<string, string> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, string>
    : {}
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
  const kept = Object.fromEntries(Object.entries(headerRecord(existing)).filter(([name]) => !drop.has(name.toLowerCase())))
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
