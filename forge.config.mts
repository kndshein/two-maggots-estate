import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { PublisherGitHub } from '@electron-forge/publisher-github';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { RUNTIME_MODULES } from './runtime-modules.mjs';
import { copyRuntimeModules } from './scripts/copy-runtime-modules.mjs';
import { EXE_NAME, GITHUB_REPO, SQUIRREL_NAME } from './src/main/app-id';

const config: ForgeConfig = {
  packagerConfig: {
    executableName: EXE_NAME,
    // node-pty runs helpers (OpenConsole.exe, a worker script) that can't load from inside the archive.
    asar: { unpack: '**/node_modules/node-pty/**' },
  },
  hooks: {
    // The Vite plugin packages only the bundle; bring the runtime modules along.
    packageAfterCopy: async (_config, buildPath, _electronVersion, platform, arch) => {
      copyRuntimeModules({ root: process.cwd(), buildPath, modules: RUNTIME_MODULES, platform, arch });
    },
  },
  // better-sqlite3 (13+) and node-pty (1.1+) ship N-API prebuilds that load in
  // Electron as-is, so nothing needs compiling. An empty list tells
  // @electron/rebuild to skip them instead of falling back to node-gyp, which
  // would need the Visual Studio C++ tools. `npm run check:native` proves the
  // prebuilds load under this Electron version (CI runs it).
  rebuildConfig: {
    onlyModules: [],
  },
  makers: [
    new MakerSquirrel({ name: SQUIRREL_NAME, setupExe: 'TwoMaggotsEstateSetup.exe', noMsi: true }),
    new MakerZIP({}, ['darwin']),
    new MakerRpm({}),
    new MakerDeb({}),
  ],
  // Run by the release workflow, with the run's own GITHUB_TOKEN. The release
  // is tagged v<package.json version>. It starts as a draft, which GitHub's
  // "latest release" (where installed copies look) skips, and the workflow
  // publishes it once every file is up: a half-uploaded release would fail
  // their checks until its RELEASES file and package were there.
  publishers: [
    new PublisherGitHub({
      repository: GITHUB_REPO,
      draft: true,
      prerelease: false,
      generateReleaseNotes: true,
    }),
  ],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new VitePlugin({
      build: [
        {
          entry: 'src/main/index.ts',
          config: 'vite.main.config.mts',
          target: 'main',
        },
        {
          entry: 'src/preload/index.ts',
          config: 'vite.preload.config.mts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.mts',
        },
      ],
    }),
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
