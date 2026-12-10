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
 * The MCP auth mode, or an error message.
 *
 * - NSOLID_MCP_AUTH wins when set. An empty variable counts as unset, like the
 *   other N|Solid variables; anything else (whitespace included) must be valid.
 * - Otherwise a `mcpAuth` property in the file decides, whatever its value:
 *   `null`, `""` or a non-string is invalid, not "unset".
 * - Only when neither is present does the legacy behavior hold: the token when
 *   there is one, OAuth otherwise.
 *
 * Invalid values fail closed instead of falling back: guessing could send a
 * token to a server that should never see it, or drop one it needs. The
 * invalid value itself is not echoed, in case a token was pasted there.
 * scripts/plugin-generators.mjs (the MCP wrapper) applies the same rules.
 */
export function resolveNsolidMcpAuth (
  envValue: string | undefined,
  file: Record<string, unknown>,
  token: string | undefined
): { mcpAuth: NsolidMcpAuth } | { error: string } {
  const fromEnv = typeof envValue === 'string' && envValue !== ''
  const fromFile = !fromEnv && Object.hasOwn(file, 'mcpAuth')
  if (!fromEnv && !fromFile) return { mcpAuth: token ? 'token' : 'oauth' }
  const source = fromEnv ? 'NSOLID_MCP_AUTH' : '"mcpAuth"'
  const raw = fromEnv ? envValue : file.mcpAuth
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
 * The settings, or null when N|Solid has no MCP URL.
 *
 * Throws NsolidSettingsError when the settings cannot be trusted: the file
 * exists but is not valid JSON or not a JSON object, or the MCP auth mode is
 * invalid. A broken file is an error even when the environment sets
 * everything: it may hold the `mcpAuth` the person meant, and the skills'
 * scripts reject it too. The message never includes the file's content.
 */
export function readNsolidSettings (
  env: NodeJS.ProcessEnv = process.env,
  settingsPath: string = nsolidSettingsPath()
): NsolidSettings | null {
  let file: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(settingsPath, 'utf8'))
    } catch {
      // The parser's message quotes the input, which may hold a token.
      throw new NsolidSettingsError(`${settingsPath} is not valid JSON`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new NsolidSettingsError(`${settingsPath} must be a JSON object`)
    }
    file = parsed as Record<string, unknown>
  }
  const mcpUrl = env.NSOLID_MCP_URL || file.mcpUrl
  const rawToken = env.NSOLID_API_TOKEN || file.token
  if (typeof mcpUrl !== 'string' || !mcpUrl) return null
  const token = typeof rawToken === 'string' && rawToken ? rawToken : undefined
  const auth = resolveNsolidMcpAuth(env.NSOLID_MCP_AUTH, file, token)
  if ('error' in auth) throw new NsolidSettingsError(auth.error)
  return { mcpUrl, token, mcpAuth: auth.mcpAuth }
}

/** What to do when N|Solid's MCP server is left out for lack of settings. */
export function nsolidSetupHint (): string {
  return `set NSOLID_MCP_URL and either NSOLID_MCP_AUTH=oauth (a server that signs people in) or NSOLID_API_TOKEN, or write ${nsolidSettingsPath()} with "mcpUrl" and "mcpAuth" or "token"`
}
