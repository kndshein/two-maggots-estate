// Hard rule 1: agents run on the person's subscription login, never API
// billing. Every spawned agent process gets its env from here.

/** Variables that would switch a CLI to API-key billing. Never passed to an agent. */
export const STRIPPED_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
] as const;

/** GitHub sign-ins, which `gh`, git and plain HTTP read from the env: kept from agents that only read. */
export const GITHUB_TOKEN_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const;

export type AgentEnv = Record<string, string>;

/**
 * A copy of `source` (default `process.env`) with API keys removed, and any
 * `alsoStrip` keys. Starts
 * from the full env so PATH and friends survive: the Agent SDK replaces the
 * child's env rather than merging into it.
 *
 * Windows env names are case-insensitive, so matching ignores case.
 */
export function buildAgentEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
  alsoStrip: readonly string[] = [],
): AgentEnv {
  const stripped = new Set<string>([...STRIPPED_ENV_KEYS, ...alsoStrip].map((k) => k.toUpperCase()));
  const env: AgentEnv = {};
  for (const [key, value] of Object.entries({ ...source, ...extra })) {
    if (value === undefined) continue;
    if (stripped.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
}
