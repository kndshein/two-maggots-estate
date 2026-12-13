// Antigravity CLI adapter (BUILD_SPEC phase 6), over `agy acp`: the Agent
// Client Protocol on stdin and stdout.

import { buildAgentEnv } from '../../env';
import type { AcpTransport } from '../acp/connection';
import { processTransport } from '../acp/process-transport';
import { AcpSession, type AcpFlavour } from '../acp/session';
import { findExecutable } from '../executable';
import { DEFAULT_PERMISSION_MODE } from '../types';
import type {
  AgentSession,
  EngineInfo,
  LoginStatus,
  PermissionMode,
  StartOptions,
  TerminalOptions,
} from '../types';
import { parseUsage, runUsage, unsafeSettings } from './login';

export interface AntigravityEngineDeps {
  /** Tests pass an in-memory agent. Defaults to running `agy acp`. */
  transport?: (cwd: string) => AcpTransport;
  resolveExecutable?: () => Promise<string | null>;
  usage?: (executable: string) => Promise<string>;
  /** Defaults to reading the person's agy settings. */
  unsafeSettings?: () => string | undefined;
  stopTimeoutMs?: number;
  handshakeTimeoutMs?: number;
}

/** agy's `agentMode` setting for each of the app's permission modes. */
const TERMINAL_MODE: Record<PermissionMode, string> = {
  auto: 'auto',
  default: '',
  acceptEdits: 'accept-edits',
  plan: 'plan',
};

const SIGN_IN = 'Run `agy` in a terminal and sign in with your Google account.';

/** The plan agy reports for the login, like `{ name: 'Google AI Pro' }`. */
const tierOf = (result: Record<string, unknown>): unknown =>
  (result._meta as { antigravity?: { tier?: unknown } } | undefined)?.antigravity?.tier;

export const ANTIGRAVITY_FLAVOUR: Omit<AcpFlavour, 'handshakeTimeoutMs'> = {
  displayName: 'Antigravity',
  modes: { auto: 'auto', default: 'default', acceptEdits: 'accept-edits', plan: 'plan' },
  sessionMeta: (opts: StartOptions) =>
    opts.systemPromptAppend
      ? { antigravity: { systemPrompt: { append: opts.systemPromptAppend } } }
      : undefined,
  refuse: (result) => {
    // A Google account login reports its plan ("tier"). An API-key or cloud login doesn't.
    const tier = tierOf(result);
    if (tier && typeof tier === 'object') return undefined;
    return `Antigravity didn't report a Google plan for this login, so it may be billing an API key or cloud project. Two Maggots Estate only runs agents on your subscription. ${SIGN_IN}`;
  },
  usage: (result) => {
    const name = (tierOf(result) as { name?: unknown } | undefined)?.name;
    return typeof name === 'string' && name ? { plan: name } : undefined;
  },
  // agy's wording, like "Individual quota reached… Resets in 41h36m"; Google's API says RESOURCE_EXHAUSTED.
  limited: (message) => /quota (reached|exceeded)|resource.?exhausted/i.test(message),
  signInHint: SIGN_IN,
};

/** agy takes extra workspace folders per process, for both `agy acp` and the TUI. */
function addDirArgs(addDirs: string[] | undefined): string[] {
  return (addDirs ?? []).flatMap((dir) => ['--add-dir', dir]);
}

/** How `agy acp` is started for a session. */
export function acpArgs(opts: Pick<StartOptions, 'addDirs'>): string[] {
  return ['acp', '--disable-telemetry', ...addDirArgs(opts.addDirs)];
}

export class AntigravityEngine implements EngineInfo {
  readonly id = 'antigravity' as const;
  readonly displayName = 'Antigravity';
  // The check runs `agy usage`, which tells the limits.
  readonly usageNote = 'Recheck updates usage.';
  readonly capabilities = {
    structuredChat: true,
    permissionRequests: true,
    interrupt: true,
    resume: true,
    // The majordomo's tools are served in-process, which only the Claude engine can do.
    mcpTools: false,
  };

  private executable: Promise<string | null> | undefined;
  private resolved: string | null = null;

  constructor(private readonly deps: AntigravityEngineDeps = {}) {}

  private resolveExecutable(): Promise<string | null> {
    this.executable ??= (this.deps.resolveExecutable ?? (() => findExecutable('agy')))().then((exe) => {
      this.resolved = exe;
      // Not found now may mean not installed yet: look again next time.
      if (!exe) this.executable = undefined;
      return exe;
    });
    return this.executable;
  }

  async checkLogin(): Promise<LoginStatus> {
    const exe = await this.resolveExecutable();
    if (!exe) {
      return {
        ok: false,
        detail: `Antigravity CLI (agy) not found on PATH. Install it, then ${SIGN_IN.charAt(0).toLowerCase()}${SIGN_IN.slice(1)}`,
      };
    }
    const unsafe = (this.deps.unsafeSettings ?? unsafeSettings)();
    if (unsafe) return { ok: false, detail: unsafe };
    try {
      return parseUsage(await (this.deps.usage ?? runUsage)(exe));
    } catch (err) {
      return { ok: false, detail: `Could not run \`agy usage\`: ${(err as Error).message}` };
    }
  }

  /** Settings that stop chat agents would let the terminal act without asking too. */
  terminalBlocked(): string | undefined {
    return (this.deps.unsafeSettings ?? unsafeSettings)();
  }

  terminalCommand(opts: TerminalOptions): { file: string; args: string[] } {
    const blocked = this.terminalBlocked();
    if (blocked) throw new Error(blocked);
    // The TUI starts in the person's own default mode: start it in the agent's
    // mode instead. "" is agy's standard, ask-first mode, which --mode has no value for.
    const args = [
      '--settings',
      JSON.stringify({ agentMode: TERMINAL_MODE[opts.permissionMode ?? DEFAULT_PERMISSION_MODE] }),
    ];
    args.push(...addDirArgs(opts.addDirs));
    if (opts.model) args.push('--model', opts.model);
    if (opts.sessionId) args.push('--conversation', opts.sessionId);
    return { file: this.resolved ?? 'agy', args };
  }

  async start(opts: StartOptions): Promise<AgentSession> {
    if (opts.appTools?.length) throw new Error("Antigravity agents can't use the majordomo's tools.");
    const unsafe = (this.deps.unsafeSettings ?? unsafeSettings)();
    if (unsafe) throw new Error(unsafe);
    let transport: AcpTransport;
    if (this.deps.transport) {
      transport = this.deps.transport(opts.cwd);
    } else {
      const exe = await this.resolveExecutable();
      if (!exe) throw new Error(`Antigravity CLI (agy) not found on PATH. ${SIGN_IN}`);
      transport = processTransport(exe, acpArgs(opts), {
        cwd: opts.cwd,
        env: buildAgentEnv(),
        stopTimeoutMs: this.deps.stopTimeoutMs ?? 5_000,
      });
    }
    return AcpSession.open(transport, opts, {
      ...ANTIGRAVITY_FLAVOUR,
      handshakeTimeoutMs: this.deps.handshakeTimeoutMs ?? 60_000,
    });
  }
}
