// Prompts the fakes understand (at the start of a message: delegated tasks
// get a note added). The contract suite uses the same prompts for
// every engine, so a live engine gets wording a real model will follow.

/** Tool prompts start with this, so the fakes can spot them. */
export const TOOL_PREFIX =
  'Use your tool for running shell commands to run exactly this command, once, and nothing else:';

export const PROMPTS = {
  hello: 'Reply with exactly the word: pong',
  /** Each should make the engine ask permission for one shell command (mkdir is never auto-allowed). */
  toolAllow: `${TOOL_PREFIX} mkdir estate-contract-allow`,
  toolDeny: `${TOOL_PREFIX} mkdir estate-contract-deny`,
  /** For engines that answer their own prompts, read-only: one their rule lets run, and one it refuses. */
  toolRead: `${TOOL_PREFIX} git --version`,
  toolRefused: `${TOOL_PREFIX} gh --version`,
  /**
   * Should keep the engine busy long enough to interrupt. The fakes run it
   * until it's interrupted (FakeEngine: or until FakeSession.finishLong).
   */
  long: 'Count from 1 to 400, one number per line, with no other text.',
} as const;

export const isToolPrompt = (text: string) => text.startsWith(TOOL_PREFIX);
