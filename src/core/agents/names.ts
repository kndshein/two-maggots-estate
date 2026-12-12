import type { EngineId } from '../../shared/agent-events';

/**
 * Names the app gives agents it makes, in order. A name is never reused, by
 * any agent, live or archived (AgentManager.nameTaken): once these are all
 * taken, new agents get standby names a small model made up (NamePool).
 */
export const AGENT_NAMES = [
  'Pip',
  'Moss',
  'Fern',
  'Wren',
  'Bramble',
  'Clover',
  'Juniper',
  'Hazel',
  'Rowan',
  'Sage',
  'Tansy',
  'Basil',
  'Thistle',
  'Marigold',
  'Acorn',
  'Willow',
  'Sorrel',
  'Yarrow',
  'Briar',
  'Heather',
  'Laurel',
  'Linden',
  'Alder',
  'Aspen',
  'Birch',
  'Cedar',
  'Hawthorn',
  'Holly',
  'Ivy',
  'Larch',
  'Maple',
  'Myrtle',
  'Nettle',
  'Poppy',
  'Primrose',
  'Quince',
  'Reed',
  'Rue',
  'Saffron',
  'Sequoia',
  'Sloe',
  'Teasel',
  'Thyme',
  'Tupelo',
  'Violet',
  'Wisteria',
  'Yew',
  'Bracken',
  'Burdock',
  'Campion',
  'Chervil',
  'Cress',
  'Dill',
  'Elder',
  'Fennel',
  'Gorse',
  'Lovage',
  'Mallow',
  'Medlar',
  'Rush',
  'Sedge',
  'Tarragon',
  'Vetch',
  'Woodruff',
];

/** A kind of name for new agents: the app's own list, then names a model makes up like them. */
export interface NameStyle {
  /** Its standby names are kept under this (name_pool.style). */
  key: string;
  /** Given first, in order. */
  list: readonly string[];
  /** What to ask the model for `count` new names, none of `avoid`. */
  ask(count: number, avoid: string[]): { system: string; prompt: string };
  /** The names in the model's reply that fit. */
  parse(reply: string): string[];
}

/** A single word, capitalised, as the list's are. */
const ONE_WORD = /^[A-Z][a-z]{2,11}$/;

export const PLANT_NAMES: NameStyle = {
  key: 'plants',
  list: AGENT_NAMES,
  ask: (count, avoid) => ({
    system: 'You make up names. Reply with only the names, one per line, nothing else.',
    prompt: [
      `Make up ${count} new names for helpers: single words, short, in the style of these plant names: ${AGENT_NAMES.slice(0, 12).join(', ')}.`,
      `Each must be different, and none of these (already used): ${avoid.join(', ')}.`,
      'One per line.',
    ].join('\n'),
  }),
  parse: (reply) => {
    const seen = new Set<string>();
    return reply
      .split(/\r?\n/)
      .map((l) => l.replace(/^[\s\d.)*•-]+/, '').trim())
      .filter((n) => ONE_WORD.test(n) && !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
  },
};

/** The kind of name an engine's new agents get. One for all for now; ME-87 gives each engine its own. */
export function nameStyle(_engine: EngineId): NameStyle {
  return PLANT_NAMES;
}
