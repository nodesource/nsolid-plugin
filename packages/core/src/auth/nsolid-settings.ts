import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * How the MCP client authenticates to the N|Solid MCP server.
 *
 * - 'token': send the API token as `Authorization: Bearer <token>`.
 * - 'oauth': send no token; the MCP client signs the person in with OAuth when
 *   the server asks. A server in OAuth mode refuses API tokens, so the token
 *   stays for the skills' scripts (which call the API) and never reaches MCP.
 */
export type NsolidMcpAuth = 'oauth' | 'token'

export const NSOLID_MCP_AUTH_VALUES: readonly NsolidMcpAuth[] = ['oauth', 'token']

/**
 * The N|Solid server (the backend that replaces the console) has settings of
 * its own rather than NodeSource credentials: its MCP URL and an API token. The
 * environment wins over the file, which skills' scripts read too.
 *
 * `mcpAuth` comes from NSOLID_MCP_AUTH or the file's `mcpAuth`. Without either,
 * the legacy behavior holds: the token when there is one, OAuth otherwise.
 */
export interface NsolidSettings {
  mcpUrl: string;
  token?: string | undefined;
  mcpAuth: NsolidMcpAuth;
}

/** Why the settings cannot configure the N|Solid MCP server. Never includes a secret. */
export class NsolidSettingsError extends Error {
  override readonly name = 'NsolidSettingsError'
}

export function nsolidSettingsPath (): string {
  return path.join(os.homedir(), '.agents', '.nsolid-auth.json')
}

/**
 * The MCP auth mode, or an error message. The environment wins over the file;
 * an empty NSOLID_MCP_AUTH counts as unset, like the other N|Solid variables.
 * Invalid values fail closed instead of falling back: guessing could send a
 * token to a server that should never see it, or drop one it needs. The
 * invalid value itself is not echoed, in case a token was pasted there.
 */
export function resolveNsolidMcpAuth (
  envValue: unknown,
  fileValue: unknown,
  token: string | undefined
): { mcpAuth: NsolidMcpAuth } | { error: string } {
  const fromEnv = typeof envValue === 'string' && envValue.trim() !== ''
  const source = fromEnv ? 'NSOLID_MCP_AUTH' : '"mcpAuth"'
  const raw = fromEnv ? envValue : fileValue
  if (raw === undefined || raw === null || (!fromEnv && raw === '')) {
    return { mcpAuth: token ? 'token' : 'oauth' }
  }
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined
  if (normalized !== 'oauth' && normalized !== 'token') {
    return { error: `${source} must be "oauth" or "token"` }
  }
  if (normalized === 'token' && !token) {
    return { error: `${source} is "token" but no N|Solid API token is set: set NSOLID_API_TOKEN or "token"` }
  }
  return { mcpAuth: normalized }
}

/**
 * The settings, or null when N|Solid has no MCP URL (or the file is unreadable).
 * Throws NsolidSettingsError when the MCP URL is set but the MCP auth mode is
 * invalid, so the caller can say why instead of silently skipping the server.
 */
export function readNsolidSettings (
  env: NodeJS.ProcessEnv = process.env,
  settingsPath: string = nsolidSettingsPath()
): NsolidSettings | null {
  let file: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(settingsPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      file = parsed as Record<string, unknown>
    } catch {
      return null
    }
  }
  const mcpUrl = env.NSOLID_MCP_URL || file.mcpUrl
  const rawToken = env.NSOLID_API_TOKEN || file.token
  if (typeof mcpUrl !== 'string' || !mcpUrl) return null
  const token = typeof rawToken === 'string' && rawToken ? rawToken : undefined
  const auth = resolveNsolidMcpAuth(env.NSOLID_MCP_AUTH, file.mcpAuth, token)
  if ('error' in auth) throw new NsolidSettingsError(auth.error)
  return { mcpUrl, token, mcpAuth: auth.mcpAuth }
}
