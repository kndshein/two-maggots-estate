export declare function runtimeClosure(root: string, modules: string[]): string[];
export declare function copyRuntimeModules(opts: {
  root: string;
  buildPath: string;
  modules: string[];
  platform: string;
  arch: string;
}): string[];
