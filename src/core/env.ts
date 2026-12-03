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

export type AgentEnv = Record<string, string>;

/**
 * A copy of `source` (default `process.env`) with API keys removed. Starts
 * from the full env so PATH and friends survive: the Agent SDK replaces the
 * child's env rather than merging into it.
 *
 * Windows env names are case-insensitive, so matching ignores case.
 */
export function buildAgentEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): AgentEnv {
  const stripped = new Set<string>(STRIPPED_ENV_KEYS.map((k) => k.toUpperCase()));
  const env: AgentEnv = {};
  for (const [key, value] of Object.entries({ ...source, ...extra })) {
    if (value === undefined) continue;
    if (stripped.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
}
