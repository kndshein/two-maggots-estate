// Antigravity CLI adapter (BUILD_SPEC phase 6), over `agy acp`: the Agent
// Client Protocol on stdin and stdout.

import { GITHUB_TOKEN_KEYS, buildAgentEnv } from '../../env';
import type { AcpTransport } from '../acp/connection';
import { processTransport } from '../acp/process-transport';
import { AcpSession, type AcpFlavour } from '../acp/session';
import { findExecutable } from '../executable';
import type { AgentSession, EngineInfo, LoginStatus, StartOptions } from '../types';
import { parseUsage, runUsage } from './login';
import { lowIntegrityUnsupported, type LowIntegrity } from './low-integrity';
import { agyBrainDir, readOnlyAnswer } from './read-only';

export interface AntigravityEngineDeps {
  /** Tests pass an in-memory agent, given agy's arguments if there's a low-integrity copy. Defaults to running `agy acp`. */
  transport?: (cwd: string, args?: string[]) => AcpTransport;
  resolveExecutable?: () => Promise<string | null>;
  usage?: (executable: string) => Promise<string>;
  /** Runs agy at low integrity. Without it, no real agy starts. */
  lowIntegrity?: LowIntegrity;
  platform?: NodeJS.Platform;
  stopTimeoutMs?: number;
  handshakeTimeoutMs?: number;
}

const SIGN_IN = 'Run `agy` in a terminal and sign in with your Google account.';

/** The plan agy reports for the login, like `{ name: 'Google AI Pro' }`. */
const tierOf = (result: Record<string, unknown>): unknown =>
  (result._meta as { antigravity?: { tier?: unknown } } | undefined)?.antigravity?.tier;

export const ANTIGRAVITY_FLAVOUR: Omit<AcpFlavour, 'handshakeTimeoutMs'> = {
  displayName: 'Antigravity',
  modes: { auto: 'auto', default: 'default', acceptEdits: 'accept-edits', plan: 'plan' },
  // At low integrity agy has no sandbox, so no auto mode: it asks, and the app answers.
  onlyMode: 'default',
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

/** How `agy acp` is started for a session, keeping its data in `geminiDir`. */
export function acpArgs(opts: Pick<StartOptions, 'addDirs'>, geminiDir: string): string[] {
  return ['acp', '--disable-telemetry', '--gemini-dir', geminiDir, ...addDirArgs(opts.addDirs)];
}

const NO_TERMINAL =
  'Antigravity agents have no terminal: they only read, and agy’s terminal can’t be kept to that.';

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
    linear: false,
  };

  private executable: Promise<string | null> | undefined;

  constructor(private readonly deps: AntigravityEngineDeps = {}) {}

  /** Why no session may start now, if so. */
  private blocked(): string | undefined {
    return lowIntegrityUnsupported(this.deps.platform);
  }

  /** The low-integrity agy to run, its data folder, and the variables it needs. */
  private async lowAgy(): Promise<{
    file: string;
    geminiDir: string;
    env: Record<string, string>;
    low: LowIntegrity;
  }> {
    const exe = await this.resolveExecutable();
    if (!exe) throw new Error(`Antigravity CLI (agy) not found on PATH. ${SIGN_IN}`);
    const low = this.deps.lowIntegrity;
    if (!low) throw new Error('Antigravity agents need a folder for their low-integrity copy of agy.');
    return { file: await low.program(exe), ...(await low.prepare()), low };
  }

  private resolveExecutable(): Promise<string | null> {
    this.executable ??= (this.deps.resolveExecutable ?? (() => findExecutable('agy')))().then((exe) => {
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
    const blocked = this.blocked();
    if (blocked) return { ok: false, detail: blocked };
    try {
      return parseUsage(await (this.deps.usage ?? runUsage)(exe));
    } catch (err) {
      return { ok: false, detail: `Could not run \`agy usage\`: ${(err as Error).message}` };
    }
  }

  /** agy's terminal would ask the person, who could allow any change: Antigravity agents have none (the chat hides its tab). */
  terminalBlocked(): string {
    return NO_TERMINAL;
  }

  terminalCommand(): never {
    throw new Error(NO_TERMINAL);
  }

  async start(opts: StartOptions): Promise<AgentSession> {
    if (opts.appTools?.length) throw new Error("Antigravity agents can't use the majordomo's tools.");
    const blocked = this.blocked();
    if (blocked) throw new Error(blocked);
    let transport: AcpTransport;
    let brainDir: string | undefined;
    let tampered: (() => Promise<string | undefined>) | undefined;
    if (this.deps.transport && !this.deps.lowIntegrity) {
      transport = this.deps.transport(opts.cwd);
    } else {
      const { file, geminiDir, env, low } = await this.lowAgy();
      tampered = () => low.tampered();
      const args = acpArgs(opts, geminiDir);
      brainDir = agyBrainDir(geminiDir);
      transport =
        this.deps.transport?.(opts.cwd, args) ??
        processTransport(file, args, {
          cwd: opts.cwd,
          env: buildAgentEnv(process.env, env, GITHUB_TOKEN_KEYS),
          stopTimeoutMs: this.deps.stopTimeoutMs ?? 5_000,
        });
    }
    return AcpSession.open(transport, opts, {
      ...ANTIGRAVITY_FLAVOUR,
      // Without agy's data folder (an in-memory agy in tests), every write is refused.
      answer: (ask) => readOnlyAnswer(ask, brainDir),
      ...(tampered ? { tampered } : {}),
      handshakeTimeoutMs: this.deps.handshakeTimeoutMs ?? 60_000,
    });
  }
}
