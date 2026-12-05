import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUNTIME_MODULES } from '../../runtime-modules.mjs';
import { copyRuntimeModules, runtimeClosure } from '../../scripts/copy-runtime-modules.mjs';

describe('runtime modules for the packaged app', () => {
  let root: string;

  const pkg = (dir: string, json: Record<string, unknown>, files: Record<string, string> = {}) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      writeFileSync(join(dir, f), body);
    }
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'estate-rt-'));
    const nm = join(root, 'node_modules');
    // app -> a -> b (nested in a) -> c (nested in a, one level up from b)
    pkg(join(nm, 'a'), { name: 'a', dependencies: { b: '1' } });
    pkg(join(nm, 'a', 'node_modules', 'b'), { name: 'b', dependencies: { c: '1', d: '1' } });
    pkg(join(nm, 'a', 'node_modules', 'c'), { name: 'c' });
    pkg(join(nm, 'd'), { name: 'd', optionalDependencies: { missing: '1' } });
    // A native module: only this platform's prebuild and runtime files are kept.
    pkg(
      join(nm, 'native'),
      { name: 'native' },
      {
        'binding.gyp': '{}',
        'lib/index.js': '',
        'src/addon.cc': '',
        'prebuilds/win32-x64/addon.node': '',
        'prebuilds/linux-x64/addon.node': '',
        'prebuilds/win32-x64/addon.pdb': '',
      },
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('finds dependencies nested in a parent package, and hoisted ones', () => {
    // b and c travel inside a's folder; d is hoisted, so it's copied on its own.
    expect(runtimeClosure(root, ['a'])).toEqual(['a', 'd']);
  });

  it('fails loudly when a required dependency is missing', () => {
    pkg(join(root, 'node_modules', 'e'), { name: 'e', dependencies: { nope: '1' } });
    expect(() => runtimeClosure(root, ['e'])).toThrow(/nope isn't installed/);
  });

  it('copies only what a native module needs at runtime, for this platform', () => {
    const out = join(root, 'out');
    copyRuntimeModules({ root, buildPath: out, modules: ['native'], platform: 'win32', arch: 'x64' });
    const native = join(out, 'node_modules', 'native');
    expect(readdirSync(native).sort()).toEqual(['binding.gyp', 'lib', 'package.json', 'prebuilds']);
    expect(readdirSync(join(native, 'prebuilds'))).toEqual(['win32-x64']);
    expect(readdirSync(join(native, 'prebuilds', 'win32-x64'))).toEqual(['addon.node']);
  });

  it('covers the real runtime modules and their imports', () => {
    const names = runtimeClosure(process.cwd(), RUNTIME_MODULES);
    for (const m of [...RUNTIME_MODULES, '@modelcontextprotocol/sdk', 'zod']) expect(names).toContain(m);
    expect(names.some((n) => n.startsWith('@anthropic-ai/claude-agent-sdk-'))).toBe(false);
  });
});
