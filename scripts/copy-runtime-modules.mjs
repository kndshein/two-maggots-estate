// Copies the runtime modules (see runtime-modules.mjs) and everything they
// depend on into a packaged app's node_modules. Forge's Vite plugin packages
// only the bundle, so without this the installed app can't load SQLite, the
// terminal or the Agent SDK.
//
// Left out: build-only files (sources, headers, debug symbols), native
// prebuilds for other platforms, and the SDK's bundled Claude Code binaries
// (400 MB each): the app runs the person's installed `claude`.

import { cpSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

const SKIP_PACKAGES = [
  /^@anthropic-ai\/claude-agent-sdk-/,
  // Headers for building native addons.
  /^node-addon-api$/,
  // A peer of the Agent SDK that its code never imports (only its types do).
  /^@anthropic-ai\/sdk$/,
];
/** Folders native packages need only to build. */
const BUILD_ONLY = new Set(['src', 'deps', 'third_party', 'scripts', 'typings', 'test', 'docs']);

function readPkg(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

/**
 * Where `name` resolves from `fromDir`, the way Node looks: the package's own
 * node_modules, then each parent's, up to the app's. `nested` means it sits
 * inside another package's folder, so copying that package brings it along.
 */
function locate(root, name, fromDir) {
  let dir = fromDir;
  while (dir.length > root.length) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return { dir: candidate, nested: true };
    // Up past this package, and past the node_modules folder that holds it.
    let up = dirname(dir);
    while (basename(up) !== 'node_modules' && up.length > root.length) up = dirname(up);
    dir = up.length > root.length ? dirname(up) : root;
  }
  const hoisted = join(root, 'node_modules', name);
  return existsSync(join(hoisted, 'package.json')) ? { dir: hoisted, nested: false } : null;
}

/** Top-level package folders to copy: the runtime modules and their dependency closure. */
export function runtimeClosure(root, modules) {
  const top = new Set();
  const seen = new Set();
  const walk = (name, fromDir, optional) => {
    if (SKIP_PACKAGES.some((re) => re.test(name))) return;
    const found = locate(root, name, fromDir);
    if (!found) {
      if (optional) return;
      throw new Error(
        `Runtime dependency ${name} isn't installed (needed from ${relative(root, fromDir) || 'the app'}).`,
      );
    }
    if (seen.has(found.dir)) return;
    seen.add(found.dir);
    if (!found.nested) top.add(name);
    const pkg = readPkg(found.dir);
    for (const dep of Object.keys(pkg.dependencies ?? {})) walk(dep, found.dir, false);
    for (const dep of Object.keys(pkg.optionalDependencies ?? {})) walk(dep, found.dir, true);
    // The SDK imports these at runtime but lists them as peers.
    for (const dep of Object.keys(pkg.peerDependencies ?? {})) walk(dep, found.dir, true);
  };
  for (const m of modules) walk(m, root, false);
  return [...top].sort();
}

/** Whether a file belongs in the packaged copy of a module. */
function keep(src, pkgDir, platformArch) {
  const rel = relative(pkgDir, src);
  if (!rel) return true;
  const parts = rel.split(sep);
  if (src.endsWith('.pdb') || src.endsWith('.map')) return false;
  const native = existsSync(join(pkgDir, 'binding.gyp'));
  if (native) {
    if (BUILD_ONLY.has(parts[0]) || parts[0] === 'node_modules' || parts[0] === 'build') return false;
    if (parts[0] === 'prebuilds' && parts.length > 1) {
      return parts[1] === platformArch || basename(parts[1], '.node') === platformArch;
    }
  }
  return true;
}

export function copyRuntimeModules({ root, buildPath, modules, platform, arch }) {
  const platformArch = `${platform}-${arch}`;
  const names = runtimeClosure(root, modules);
  for (const name of names) {
    const from = join(root, 'node_modules', name);
    cpSync(from, join(buildPath, 'node_modules', name), {
      recursive: true,
      dereference: true,
      filter: (src) => keep(src, from, platformArch),
    });
  }
  return names;
}
