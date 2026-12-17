// Icons drawn as SVG rather than text characters: a character sits on the text's
// baseline in its font's own size and weight (⋯ low, ⚙ large, – below the middle), so
// no two lined up; these share one box and stroke.

import type { EngineId } from '../shared/agent-events';
import claudeIcon from './icons/claude-color.svg';
import antigravityIcon from './icons/antigravity-color.svg';
import codexIcon from './icons/codex-color.svg';

const PATHS = {
  more: '<circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none"/>',
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  settings:
    '<path d="M12.68 6.24L14.44 6.56L14.44 9.44L12.68 9.76L12.55 10.06L13.57 11.54L11.54 13.57L10.06 12.55L9.76 12.68L9.44 14.44L6.56 14.44L6.24 12.68L5.94 12.55L4.46 13.57L2.43 11.54L3.45 10.06L3.32 9.76L1.56 9.44L1.56 6.56L3.32 6.24L3.45 5.94L2.43 4.46L4.46 2.43L5.94 3.45L6.24 3.32L6.56 1.56L9.44 1.56L9.76 3.32L10.06 3.45L11.54 2.43L13.57 4.46L12.55 5.94Z"/><circle cx="8" cy="8" r="2"/>',
  refresh: '<path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.5 3v2.5H10"/>',
  minimize: '<path d="M3.5 8h9"/>',
  maximize: '<rect x="4" y="4" width="8" height="8" rx="0.5"/>',
  down: '<path d="M4.5 6.25 8 9.75l3.5-3.5"/>',
  right: '<path d="M6.25 4.5 9.75 8l-3.5 3.5"/>',
  // With a shaft, so it reads as "go to", not as a chevron's "collapse".
  up: '<path d="M8 12.5v-9M4.5 7 8 3.5 11.5 7"/>',
  menu: '<path d="M2.5 4h11M2.5 8h11M2.5 12h11"/>',
  clock: '<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.3"/>',
  logs: '<path d="M3 4h10M3 8h10M3 12h6"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1"/>',
  folder: '<path d="M2 4.5V12a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1H8L6.5 3.5H3A1 1 0 0 0 2 4.5z"/>',
  code: '<path d="M6 4.5 2.5 8 6 11.5M10 4.5 13.5 8 10 11.5"/>',
} as const;
export type IconName = keyof typeof PATHS;

/** The icon. Its size is the `.glyph` rule's; colour follows the text. */
export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      className="glyph"
      viewBox="0 0 16 16"
      aria-hidden
      // Constant markup from PATHS, never from data.
      dangerouslySetInnerHTML={{ __html: PATHS[name] }}
    />
  );
}

/** Each engine's own mark (see icons/SOURCE.txt). */
export const ENGINE_ICON: Record<EngineId, string> = {
  claude: claudeIcon,
  codex: codexIcon,
  antigravity: antigravityIcon,
};
