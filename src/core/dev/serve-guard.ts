// Keeps agents from starting long-running processes in their shell: dev
// servers, watchers, `stripe listen`, Electron dev builds. One started there
// outlives the task (or holds it open), holds a port and, on Windows, locks the
// worktree; the dev_server tool runs it where the app can see and stop it.
// The one list, used for every worker's shell (Claude's hook, Antigravity's
// prompts) and the majordomo's.

/** Servers: they listen on a port. */
const SERVERS: RegExp[] = [
  // Package scripts: npm run dev, npm start, yarn dev, pnpm run serve, bun preview.
  // Not their builds and checks, like dev:build or start:check.
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|serve|preview|start)(?![\w-]|:(build|test|lint|check|types?|typecheck)\b)/,
  // Frameworks' own servers, directly or through npx.
  /\b(astro|nuxt|remix|wxt)\s+(dev|preview)\b/,
  /\bnext\s+(dev|start)\b/,
  /\b(ng|vue-cli-service|webpack|ember|jekyll|hugo|gatsby|docusaurus|storybook)\s+(serve|server|develop|dev|start)\b/,
  /\b(webpack-dev-server|start-storybook)\b/,
  // vite run as a command (alone, or to serve or preview); vite build and vitest don't serve.
  /(^|[(]\s*|\b(npx|pnpx|bunx|exec|dlx)\s+)vite(?![\w./-])(?!\s+(build|optimize|--version|-v)\b)/,
  // Static file servers.
  /(^|[(]\s*|\b(npx|pnpx|bunx|exec|dlx)\s+)(http-server|live-server|lite-server|browser-sync|serve)(?![\w./-])/,
  /\bpython[\d.]*(\.exe)?\s+-m\s+http\.server\b/,
  /\bphp\s+-S\b/,
];

/** Long-running without a port: Electron dev builds (ME-97 let them run in the shell), watchers, webhook listeners. */
const OTHERS: RegExp[] = [
  /\belectron-forge\s+start\b/,
  /\belectron-vite\s+(dev|preview)\b/,
  /(^|[(]\s*|\b(npx|pnpx|bunx|exec)\s+)electron(\.cmd|\.exe)?\s+(?!-v\b|--version\b)\S/,
  // Watchers by name, and package scripts called watch (npm run watch, yarn watch:css).
  // nodemon listens on no port itself: what it restarts may, and is found by it.
  /(^|[(]\s*|\b(npx|pnpx|bunx|exec|dlx)\s+)(watch|nodemon|chokidar|watchexec|entr|fswatch)(\.cmd|\.exe)?(?![\w./-])/,
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?watch\b/,
  /\btsc(\.cmd)?\s(.*\s)?-w(?![\w-])/,
  /\btail(\.exe)?\s+(\S+\s+)*?(-\w*[fF]\w*|--follow)\b/,
  /\bGet-Content\b.*\s-Wait\b/i,
  // Attached: up without -d keeps running.
  /\bdocker(\.exe)?(\s+compose|-compose)\s+up\b(?!.*\s(-\w*d\w*|--detach)(?![\w-]))/,
  // --print-secret prints the webhook secret and exits.
  /\bstripe(\.exe)?\s+listen\b(?!.*--print-secret)/,
];

/** A watch-mode flag: vitest's and node's --watch, jest's --watchAll, node's --watch-path. */
const WATCH_FLAG = /^--(no-)?(watch|watchAll|watch-all|watch-path)(?:=(.*))?$/i;
const FLAG_OFF = /^(false|0|no|off)$/i;
const FLAG_ON = /^(true|1|yes|on)$/i;

/**
 * Whether a command (one part, VAR=value prefixes and all) runs in watch mode
 * by a flag: on unless turned off (--watch=false, --watchAll FALSE, --watch 0,
 * a quoted value too, --no-watch); the last one given wins. gh's --watch waits
 * for checks, then ends. `blank`: the part as masked has it (same length), so a
 * flag inside quotes (a commit message) isn't one.
 */
export function watchFlagOn(part: string, blank = part): boolean {
  // Each word as masked has it, for what's a flag, and as written, unquoted, for its value.
  const words = [...blank.matchAll(/\S+/g)].map((m) => ({
    masked: m[0],
    text: part.slice(m.index, m.index + m[0].length).replace(/["']/g, ''),
  }));
  const program = words.find((w) => !/^\w+=/.test(w.masked))?.text ?? '';
  if (/^gh(\.exe)?$/i.test(program)) return false;
  let on = false;
  words.forEach((word, i) => {
    const flag = WATCH_FLAG.exec(word.masked) && WATCH_FLAG.exec(word.text);
    if (!flag) return;
    const next = words[i + 1]?.text ?? '';
    const value = flag[3] ?? (FLAG_ON.test(next) || FLAG_OFF.test(next) ? next : '');
    on = !flag[1] && !FLAG_OFF.test(value);
  });
  return on;
}

/** The shell's own separators: what's between them runs as a command of its own. */
const SEPARATORS = /&&|\|\||;|\n|\|(?!\|)|(?<![<>&])&(?![>&])/g;
/** A quote after this is a script a shell runs (bash -c "…", cmd /c "…"), so it's read as commands. */
const SHELL_SCRIPT = /(\s|^)(-\w*c|-Command|\/[cCkK])\s+$/;

/**
 * The command with what's quoted (a commit message, a PR body, a search) blanked
 * out, at the same length: text that names a server doesn't run one.
 */
function masked(command: string): string {
  let out = '';
  for (let i = 0; i < command.length; i++) {
    const quote = command[i];
    if ((quote !== '"' && quote !== "'") || SHELL_SCRIPT.test(command.slice(0, i))) {
      out += quote;
      continue;
    }
    let end = i + 1;
    while (end < command.length && command[end] !== quote)
      end += quote === '"' && command[end] === '\\' ? 2 : 1;
    // Unclosed: left as it is.
    if (end >= command.length) {
      out += quote;
      continue;
    }
    out += quote + '_'.repeat(end - i - 1) + quote;
    i = end;
  }
  return out;
}

export interface LongRunning {
  /** The command that keeps running, as written. */
  part: string;
  /** It's the room's own dev script, run as written (dev_server's default). */
  devScript: boolean;
  /** It looks like a server, so it would want a port. */
  serves: boolean;
}

/**
 * The part of a shell command that keeps running until stopped, or null when
 * all of it exits by itself (builds and tests). `devScript` is the room's own
 * dev script, which counts when run as written too.
 */
export function longRunningPart(command: string, devScript?: string | null): LongRunning | null {
  const script = devScript?.replace(/\s+/g, ' ').trim();
  const blank = masked(command);
  const cuts = [...blank.matchAll(SEPARATORS)];
  const starts = [0, ...cuts.map((m) => m.index + m[0].length)];
  const ends = [...cuts.map((m) => m.index), command.length];
  for (let k = 0; k < starts.length; k++) {
    const part = command.slice(starts[k], ends[k]).replace(/\s+/g, ' ').trim();
    const test = blank.slice(starts[k], ends[k]).replace(/\s+/g, ' ').trim();
    if (!part) continue;
    if (script && part === script) return { part, devScript: true, serves: true };
    if (SERVERS.some((re) => re.test(test))) return { part, devScript: false, serves: true };
    if (
      OTHERS.some((re) => re.test(test)) ||
      watchFlagOn(command.slice(starts[k], ends[k]), blank.slice(starts[k], ends[k]))
    )
      return { part, devScript: false, serves: false };
  }
  return null;
}

/** A name for it: its program, past the runners (npx, npm run) and VAR=value prefixes. */
export function nameFor(part: string): string {
  const words = part.split(' ').filter((w) => !/^\w+=/.test(w));
  const runners = /^(npx|pnpx|bunx|exec|dlx|npm|pnpm|yarn|bun|run|node|python[\d.]*|-m)$/;
  const word = words.find((w) => !runners.test(w) && !w.startsWith('-')) ?? '';
  const base = word.replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|js|mjs|cjs|py)$/i, '');
  const name = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  return name || 'server';
}

/** The dev_server call that runs it instead. */
export function devServerCall(found: LongRunning): string {
  if (found.devScript) return 'dev_server {"action":"start"}';
  // A shell's VAR=value prefix doesn't work in cmd.exe, where dev_server runs it: it goes in env.
  const words = found.part.split(' ');
  const vars = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
  const prefix = words.slice(0, Math.max(vars, 0));
  const env = Object.fromEntries(
    prefix.map((w) => [
      w.slice(0, w.indexOf('=')),
      { value: w.slice(w.indexOf('=') + 1).replace(/^(["'])(.*)\1$/, '$2') },
    ]),
  );
  const command = words.slice(prefix.length).join(' ');
  return `dev_server ${JSON.stringify({ action: 'start', name: nameFor(found.part), command, ...(prefix.length ? { env } : {}) })}`;
}

const PORT_HINT =
  ' If it serves on a port, put {port} in its command where the port goes (like --port {port}), so the app gives it a free port and waits for it to answer.';

/** A worker's refusal, naming the dev_server call to make; null when the command may run. */
export function workerRefusal(command: string, devScript?: string | null): string | null {
  const found = longRunningPart(command, devScript);
  if (!found) return null;
  return `Don't run "${found.part}" in the shell: it keeps running until stopped, so it outlives your task or holds it open. Run it with the dev_server tool instead, which runs it where the app can see and stop it: ${devServerCall(found)}.${found.serves && !found.devScript ? PORT_HINT : ''} Give dir to run it in another of your worktrees. Builds and tests that end by themselves can still run in the shell.`;
}

/** The majordomo's refusal: it has no dev_server of its own; a worker runs it. */
export function leadRefusal(command: string): string | null {
  const found = longRunningPart(command);
  if (!found) return null;
  return `Don't run "${found.part}" yourself: it keeps running until stopped. Ask a worker in the room to run it with its dev_server tool (${devServerCall(found)}), or start an agent's dev server with start_dev_server.`;
}

/** Why an Antigravity agent mustn't run it (it has no dev_server tool), or null. */
export function readOnlyRefusal(command: string): string | null {
  const found = longRunningPart(command);
  if (!found) return null;
  return `it keeps running until stopped ("${found.part}"), which the app only runs through a Claude agent's dev_server tool. Say so in your reply instead of running it`;
}
