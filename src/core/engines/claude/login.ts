import { createHash } from 'node:crypto';
import type { LoginStatus } from '../types';

/**
 * Parses `claude auth status --json`. Only a claude.ai (subscription) login
 * passes; an API-key or cloud-provider login is refused (hard rule 1).
 */
export function parseAuthStatus(stdout: string): LoginStatus {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { ok: false, detail: 'Could not read `claude auth status`. Is Claude Code up to date?' };
  }
  if (!data || typeof data !== 'object') {
    return { ok: false, detail: 'Unexpected output from `claude auth status`.' };
  }
  const s = data as Record<string, unknown>;
  if (s.loggedIn !== true) {
    return {
      ok: false,
      signedOut: true,
      detail: 'Not logged in. Run `claude` in a terminal and log in with your Claude account.',
    };
  }
  if (s.authMethod !== 'claude.ai') {
    const method = typeof s.authMethod === 'string' ? s.authMethod : 'unknown';
    return {
      ok: false,
      signedOut: true,
      detail: `Logged in with ${method}, not a Claude subscription. Two Maggots Estate won't start agents on API billing. Run \`claude auth login\` and pick your Claude account.`,
    };
  }
  const type = typeof s.subscriptionType === 'string' && s.subscriptionType ? s.subscriptionType : null;
  const who = [s.orgId, s.email].filter((v) => typeof v === 'string' && v).join('|');
  return {
    ok: true,
    detail: 'Signed in',
    plan: type ? `${type.charAt(0).toUpperCase()}${type.slice(1)}` : 'Subscription',
    ...(who ? { account: createHash('sha256').update(who).digest('hex').slice(0, 16) } : {}),
  };
}
