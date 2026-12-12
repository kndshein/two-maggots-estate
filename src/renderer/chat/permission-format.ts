// What a permission prompt says, in plain words: what the agent wants to do,
// warnings worth a second look, and what to show of the request itself.

import type { PermissionContext } from '../../shared/models';
import { inputString as str, toolFile } from '../../shared/tool-input';
import { editDiff } from './tool-format';

export type PromptBody =
  | { kind: 'diff'; parts: { old: string; new: string }[] }
  | { kind: 'command'; command: string; description?: string }
  | { kind: 'text'; label: string; text: string }
  | { kind: 'raw' };

export interface PromptView {
  summary: string;
  flags: string[];
  body: PromptBody;
}

/** Where a word is run as a command: first, after ; & | ( or a newline, or after sudo, xargs, env or cmd /c. */
const RUN = String.raw`(?:^|[;&|(\n]|\bsudo\b|\bxargs\b|\benv\b|\bcmd(?:\.exe)?\s+/c\b)\s*`;
const run = (words: string) => new RegExp(`${RUN}(?:${words})\\b`, 'i');

/**
 * Shell commands that deserve a second look. A pattern match, so it misses
 * things (the prompt says so): the full command is always shown.
 */
const COMMAND_FLAGS: Array<[RegExp, string]> = [
  [run('rm|rmdir|del|erase|rd|Remove-Item|ri|rimraf|npx\\s+rimraf'), 'Deletes files'],
  [/\bfind\b[^\n]*\s(-delete\b|-exec\s+rm\b)|\bshutil\.rmtree\b|\brmSync\b|\bunlinkSync\b/i, 'Deletes files'],
  [
    /\bgit\b[^\n|;&]*\spush\b[^\n|;&]*(\s--force\b|\s--force-with-lease\b|\s-[a-zA-Z]*f[a-zA-Z]*\b|\s\+\S)/i,
    'Force-pushes',
  ],
  [/\bgit\b[^\n|;&]*\spush\b/i, 'Pushes to a remote'],
  [
    /\bgit\b[^\n|;&]*\s(reset\s+--hard|clean\s+(-[a-z]*f|--force)|checkout\s+(--|\.(\s|$))|restore\s+(?!--staged)|rebase\b|commit\s[^\n]*--amend|stash\s+(drop|clear)|switch\s[^\n]*--discard-changes)/i,
    'Can discard work or rewrite git history',
  ],
  // Case matters: -D force-deletes an unmerged branch, -d refuses to.
  [/\bgit\b[^\n|;&]*\sbranch\s[^\n|;&]*-D\b/, 'Can discard work or rewrite git history'],
  [
    /\bgh\s+(pr\s+(merge|close)|repo\s+delete|release\s+(create|delete)|api\b[^\n]*-X\s*(DELETE|POST|PUT|PATCH))/i,
    'Changes things on GitHub',
  ],
  [run('curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|scp|ssh|ftp'), 'Reaches the network'],
  [
    /\b(npm|pnpm|yarn)\s+(install|i|add|ci)\b|\bpip3?\s+install\b|\bgit\b[^\n|;&]*\s(fetch|pull|clone)\b/i,
    'Reaches the network',
  ],
  [/\b(npm|pnpm|yarn)\s+publish\b/i, 'Publishes a package'],
];

/** A shell comment line says nothing about what runs. */
const stripComments = (command: string) =>
  command
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');

export function commandFlags(command: string): string[] {
  const text = stripComments(command);
  const flags = [...new Set(COMMAND_FLAGS.filter(([re]) => re.test(text)).map(([, label]) => label))];
  // A force-push is also a push: say the stronger one only.
  return flags.includes('Force-pushes') ? flags.filter((f) => f !== 'Pushes to a remote') : flags;
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** The connector and action of an MCP tool name, like mcp__claude_ai_Linear__save_issue. */
function mcpName(tool: string): string | undefined {
  const m = /^mcp__(?:claude_ai_)?(.+?)__(.+)$/.exec(tool);
  return m ? `${m[1]}: ${m[2]!.replace(/_/g, ' ')}` : undefined;
}

const SHELL_TOOLS = new Set(['Bash', 'run_command']);

/**
 * `ctx`: where main says it would act; undefined while that's being asked,
 * null when it couldn't tell.
 */
export function describePermission(
  tool: string,
  input: unknown,
  ctx: PermissionContext | null | undefined,
): PromptView {
  const flags: string[] = [];
  const file = ctx?.file;
  const named = toolFile(input);
  // Outside its folder, the flag gives the full path; the summary just names the file.
  // A worktree's file is named with the repo, as the same path in the person's checkout would read alike.
  const where = file
    ? file.relative === null
      ? file.path.split(/[\\/]/).pop()
      : file.worktreeOf
        ? `${file.relative} in its worktree of ${file.worktreeOf}`
        : file.relative
    : named;
  // Inside its folder or not, the person's checkout isn't where it should change the repo.
  if (file?.checkoutOf)
    flags.push(`In your own checkout of ${file.checkoutOf}, not its worktree: ${file.path}`);
  else if (file && file.relative === null) flags.push(`Outside its folder: ${file.path}`);
  if (named && ctx === null) flags.push('Couldn’t check whether this file is inside its folder');

  const diff = editDiff(tool, input);
  if (tool === 'Write' || tool === 'write_file') {
    const creates = file ? !file.exists : undefined;
    if (creates === false) flags.push('Replaces the whole file');
    const verb = creates === undefined ? 'write' : creates ? 'create' : 'overwrite';
    return {
      summary: `Wants to ${verb} ${where ?? 'a file'}`,
      flags,
      body: diff ? { kind: 'diff', parts: diff } : { kind: 'raw' },
    };
  }
  if (diff)
    return { summary: `Wants to edit ${where ?? 'a file'}`, flags, body: { kind: 'diff', parts: diff } };
  // A connector or another app tool: named for what it is, before any url or command in its input.
  const mcp = mcpName(tool);
  if (mcp) return { summary: `Wants to use ${mcp}`, flags, body: { kind: 'raw' } };

  const command = str(input, 'command', 'CommandLine');
  if (command) {
    flags.push(...commandFlags(command));
    return {
      summary: SHELL_TOOLS.has(tool) ? 'Wants to run a command' : `Wants to use ${tool}`,
      flags,
      body: { kind: 'command', command, description: str(input, 'description', 'toolSummary') },
    };
  }
  const url = str(input, 'url', 'Url');
  if (url) {
    return {
      summary: `Wants to fetch ${host(url)}`,
      flags,
      body: { kind: 'text', label: 'Address', text: url },
    };
  }
  const query = str(input, 'query');
  if (tool === 'WebSearch' && query) {
    return {
      summary: 'Wants to search the web',
      flags,
      body: { kind: 'text', label: 'Search', text: query },
    };
  }
  return {
    summary: where ? `Wants to use ${tool} on ${where}` : `Wants to use ${tool}`,
    flags,
    body: { kind: 'raw' },
  };
}
