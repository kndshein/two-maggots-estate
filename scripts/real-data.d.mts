export interface Finding {
  path: string;
  line: number;
  rule: string;
}
export declare const RULES: { name: string; why: string; find(line: string, path: string): number }[];
export declare const ALLOW: { path: string; rule: string; text: string; why: string }[];
export declare function findRealData(path: string, text: string, allow?: typeof ALLOW): Finding[];
export declare function commitMessage(text: string): string;
export declare function readDenyList(file?: string | null): string[];
export declare function findDenied(path: string, text: string, deny: string[]): Finding[];
export declare function trackedFiles(): { path: string; text: string }[];
export declare function stagedDiffs(cwd?: string): string[];
export declare function guardBase(cwd?: string): string;
export declare function branchDiffs(cwd?: string, from?: string): string[];
/** The first diff's findings; the rest are the same change from other starting points. */
export declare function newIssueIds(...diffs: string[]): Finding[];
