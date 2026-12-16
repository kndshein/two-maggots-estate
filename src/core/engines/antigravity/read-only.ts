// The app's answer to every prompt an Antigravity agent raises. Antigravity
// agents only read: files, git and the web. Windows enforces that (agy runs at
// low integrity, see low-integrity.ts); this rule answers agy's prompts in line
// with it, so none of them waits on the person or the majordomo.

import { win32 } from 'node:path';
import { inputString, toolFile } from '../../../shared/tool-input';
import { readOnlyRefusal } from '../../dev/serve-guard';
import type { PermissionDecision } from '../types';

export interface ReadOnlyAsk {
  /** agy's name for the tool, like `run_command`. */
  tool: string;
  /** ACP's kind for it, like `execute` or `edit`. */
  kind?: unknown;
  input: unknown;
}

/** agy's own bookkeeping: its task list, steps and subagents, which change nothing outside agy. */
const AGY_INTERNAL = new Set(['manage_task', 'update_steps', 'manage_subagents', 'invoke_subagent']);
const READ_KINDS = new Set(['read', 'search', 'fetch', 'think']);
const READ_TOOLS = new Set([
  'read_file',
  'search_web',
  'read_url',
  'list_dir',
  'grep_search',
  'find_by_name',
]);
const EDIT_KINDS = new Set(['edit', 'delete', 'move']);

/**
 * Commands that could change GitHub: the `gh` CLI, and `git push` (or the
 * plumbing under it). Only a backstop for the network, which low integrity
 * leaves open: a roundabout command (a script, an alias) still gets through.
 *
 * The command is read as words, not parsed: quotes and escapes are dropped and
 * it's split at spaces and shell punctuation, so `(git push)`, `cmd /c "git
 * push"` and `gi^t push` are caught, in time linear in its length. The cost is
 * the odd harmless command refused, like `grep gh notes.txt`.
 */
const ESCAPES = /["'`^]/g;
const BETWEEN_WORDS = /[\s;&|()<>,{}]+/;
const RUNNABLE = /\.(?:exe|cmd|bat|com|ps1)$/i;
const PUSH = /(?:^|=)(?:push|send-pack|http-push)$/i;
/** The programs under `git push`, run straight from git's own folder (`libexec\git-core`). */
const PUSH_PROGRAM = /^git-(?:push|send-pack|http-push|remote-.+)$/;

/** The program a word names, like `git` for `C:\Program Files\Git\cmd\git.exe`. */
const program = (word: string): string => win32.basename(word).replace(RUNNABLE, '').toLowerCase();

/** Why a command is refused, if it is. */
export function refusedCommand(command: string): string | undefined {
  const words = command.replace(ESCAPES, '').split(BETWEEN_WORDS).filter(Boolean);
  if (words.length === 0) return 'the app couldn’t read its command';
  if (words.some((w) => program(w) === 'gh')) return 'it runs `gh`, which can change GitHub';
  const git = words.findIndex((w) => program(w) === 'git');
  if (git >= 0 && words.slice(git + 1).some((w) => PUSH.test(w))) return 'it runs `git push`';
  if (words.some((w) => PUSH_PROGRAM.test(program(w)))) return 'it runs `git push`';
  return undefined;
}

/** agy's conversations' own folders (its scratch among them), in its data folder: outside every repo, and the one place an agent writes. */
export function agyBrainDir(geminiDir: string): string {
  return win32.join(geminiDir, 'antigravity-cli', 'brain');
}

function inside(dir: string, file: string): boolean {
  const rel = win32.relative(win32.resolve(dir), win32.resolve(file));
  return !!rel && !rel.startsWith('..') && !win32.isAbsolute(rel);
}

/** The app's answer to one of agy's prompts. Without `brainDir`, every write is refused. */
export function readOnlyAnswer(ask: ReadOnlyAsk, brainDir?: string): PermissionDecision {
  const { tool, kind, input } = ask;
  const deny = (why: string): PermissionDecision => ({
    behavior: 'deny',
    message: `Refused ${tool}: ${why}. Antigravity agents only read.`,
  });
  if (kind === 'switch_mode') return deny('Antigravity agents stay in the one mode the app sets');
  if (kind === 'execute' || tool === 'run_command') {
    const command = inputString(input, 'CommandLine', 'command') ?? '';
    const why = refusedCommand(command) ?? readOnlyRefusal(command);
    return why ? deny(why) : { behavior: 'allow' };
  }
  if (EDIT_KINDS.has(kind as string) || tool === 'write_file' || tool === 'edit_file') {
    const file = toolFile(input) ?? inputString(input, 'TargetFile');
    if (brainDir && file && win32.isAbsolute(file) && inside(brainDir, file)) return { behavior: 'allow' };
    return deny(`it changes ${file ?? 'a file'}, outside agy's own scratch folder`);
  }
  if (READ_KINDS.has(kind as string) || READ_TOOLS.has(tool) || AGY_INTERNAL.has(tool)) {
    return { behavior: 'allow' };
  }
  return deny('the app doesn’t know this tool to be read-only');
}
