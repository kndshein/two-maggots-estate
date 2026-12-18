import { describe, expect, it } from 'vitest';
import {
  leadRefusal,
  longRunningPart,
  nameFor,
  readOnlyRefusal,
  workerRefusal,
} from '../../src/core/dev/serve-guard';
import { readOnlyAnswer } from '../../src/core/engines/antigravity/read-only';
import { parseDotenv } from '../../src/core/util/dotenv';

describe('the shell guard (ME-159)', () => {
  it('finds servers, watchers, listeners and Electron dev builds', () => {
    for (const cmd of [
      'npm run dev',
      'npm run dev:api',
      'cd site && npm run dev -- --port 4322',
      'pnpm dev',
      'yarn preview',
      'npm start',
      'npx astro dev',
      'next start',
      'npx vite',
      'vite --port 5000',
      'npx http-server dist',
      'serve -s build',
      'python -m http.server 8000',
      'php -S localhost:8000',
      'nodemon server.js',
      'npx electron-forge start',
      'electron-vite dev',
      'npx electron .',
      'tsc --watch',
      'npx vitest --watch',
      'jest --watchAll',
      'tail -f logs/app.log',
      'stripe listen --forward-to localhost:4321/api/webhook',
      'tsc -w -p .',
      'tail -n 20 -f log.txt',
      'Get-Content app.log -Wait',
      'docker compose up',
      'GH_TOKEN=x npx tsc --watch',
      'npx vitest --watch=TRUE',
      'node --watch-path=src server.js',
      'npm run watch',
      'yarn watch:css',
      'npx chokidar "src/**" -c "npm run build"',
      'watchexec -e ts make',
      // A shell's script is read as commands; a newline separates them as && does.
      'bash -c "npm run dev"',
      'cmd /c "npm start"',
      'cd app\nnpm run dev',
    ])
      expect(longRunningPart(cmd), cmd).not.toBeNull();
  });

  it('lets builds, tests and other commands that end by themselves run', () => {
    for (const cmd of [
      'npm run build',
      'npx vitest run',
      'vite build',
      'npm test',
      'npm run test:e2e',
      'npm run e2e',
      'git status',
      'npm run devtools',
      'electron --version',
      'stripe listen --print-secret',
      'tail -n 50 log.txt',
      'npm run build -- --watch=false',
      'npm run build -- --watch false',
      'npx tsc --watch=FALSE',
      'npx vitest --watch 0',
      'npx vitest --no-watch',
      'node node_modules/@playwright/test/cli.js test',
      'gh pr checks 46 --watch',
      'cd x && gh run watch 123',
      'GH_TOKEN=x gh pr checks 12 --watch',
      'npm run dev:build',
      'npm run start:check',
      'docker compose up -d',
      // Quoted text names a server without running one.
      'gh pr create --body "1. Run npm run dev, then open localhost:5173"',
      'grep -rn "npm start" README.md',
      'git commit -m "Add --watch flag docs"',
      "echo 'a && npm run dev'",
    ])
      expect(longRunningPart(cmd), cmd).toBeNull();
  });

  it('names the exact dev_server call, with the room’s dev script as the default', () => {
    expect(workerRefusal('npm run build && node scripts/serve.mjs', 'node scripts/serve.mjs')).toMatch(
      /^Don't run "node scripts\/serve\.mjs" in the shell: .* dev_server \{"action":"start"\}\. Give dir/,
    );
    const api = workerRefusal('npx http-server dist -p 8080');
    expect(api).toContain(
      'dev_server {"action":"start","name":"http-server","command":"npx http-server dist -p 8080"}.',
    );
    expect(api).toContain('put {port} in its command');
    // No port to give a listener.
    expect(workerRefusal('stripe listen --forward-to localhost:3000')).not.toContain('{port}');
    expect(workerRefusal('npm run build')).toBeNull();
    // dev_server runs it in cmd.exe on Windows, where a shell's VAR=value prefix doesn't work.
    expect(workerRefusal("PORT=3000 HOST='0.0.0.0' npx http-server dist")).toContain(
      'dev_server {"action":"start","name":"http-server","command":"npx http-server dist","env":{"PORT":{"value":"3000"},"HOST":{"value":"0.0.0.0"}}}.',
    );
  });

  it('names a process by its program', () => {
    expect(nameFor('npx electron-forge start')).toBe('electron-forge');
    expect(nameFor('NODE_ENV=dev node C:\\x\\server.js')).toBe('server');
    expect(nameFor('npm start')).toBe('start');
    expect(nameFor('tsc --watch')).toBe('tsc');
  });

  it('tells the majordomo to ask a worker', () => {
    expect(leadRefusal('npm run dev')).toMatch(/^Don't run "npm run dev" yourself: .*Ask a worker/);
    expect(leadRefusal('git log')).toBeNull();
  });

  it('refuses an Antigravity agent’s long-running command, telling it to say so in its reply', () => {
    expect(readOnlyRefusal('npm test')).toBeNull();
    const answer = readOnlyAnswer({
      tool: 'run_command',
      kind: 'execute',
      input: { CommandLine: 'npm run dev' },
    });
    expect(answer).toEqual({
      behavior: 'deny',
      message: expect.stringMatching(
        /^Refused run_command: it keeps running until stopped \("npm run dev"\).*Say so in your reply instead of running it\. Antigravity agents only read\.$/,
      ),
    });
    expect(
      readOnlyAnswer({ tool: 'run_command', kind: 'execute', input: { CommandLine: 'git status' } }),
    ).toEqual({ behavior: 'allow' });
  });
});

describe('reading .env files', () => {
  it('reads the forms tools write', () => {
    expect(
      parseDotenv(
        [
          '# a comment',
          'A=1',
          'export B = two words # note',
          'C="quoted # kept"',
          "D='single \\n raw'",
          'E="line\\nbreak \\"q\\""',
          'F="multi',
          'line"',
          'not a line',
          'A=again',
          'EMPTY=',
        ].join('\r\n'),
      ),
    ).toEqual({
      A: 'again',
      B: 'two words',
      C: 'quoted # kept',
      D: 'single \\n raw',
      E: 'line\nbreak "q"',
      F: 'multi\nline',
      EMPTY: '',
    });
  });
});
