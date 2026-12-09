// Keeps agents from starting dev servers in their shell. One started there
// outlives the task (and, on Windows, the shell), holds the room's port and
// locks the worktree; the dev_server tool runs it where the app can stop it.

/** Commands that start a long-running dev or preview server. Builds and tests pass. */
const SERVERS: RegExp[] = [
  // Package scripts: npm run dev, npm dev, yarn dev, pnpm run dev, bun dev.
  /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(dev|serve|preview)\b/,
  // Frameworks' own servers, directly or through npx.
  /\b(astro|nuxt|remix|wxt)\s+(dev|preview)\b/,
  /\bnext\s+(dev|start)\b/,
  // vite run as a command (alone, or to serve or preview); vite build and vitest don't serve.
  /(^|[;&|(]\s*|\b(npx|exec)\s+)vite(?![\w./-])(?!\s+(build|optimize|--version|-v)\b)/,
];

/** Electron apps aren't dev servers (ME-97): their `npm run dev` still runs as before. */
const ELECTRON = /\belectron(-vite|-forge)?\b/;

export const SERVE_REFUSAL =
  "Don't start dev servers in the shell: they keep running after your task ends. Use the dev_server tool (action start) instead; it runs the room's server in your worktree and gives you its URL.";

/**
 * Why the command is refused, or null when it may run. `devScript` is the
 * room's own dev script, refused when run as written too.
 */
export function serveRefusal(command: string, devScript?: string | null): string | null {
  const cmd = command.replace(/\s+/g, ' ').trim();
  const script = devScript?.replace(/\s+/g, ' ').trim();
  if (ELECTRON.test(cmd) || (script && ELECTRON.test(script))) return null;
  const segments = cmd.split(/&&|\|\||[;|]/).map((s) => s.trim());
  const starts = SERVERS.some((re) => re.test(cmd)) || (script ? segments.includes(script) : false);
  return starts ? SERVE_REFUSAL : null;
}
