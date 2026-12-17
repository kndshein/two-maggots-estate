// What the window may ask for while the data folder is on hold (data-folder.ts).
// Every request passes here (ipc.ts), and the list names every one, so a new
// one can't be added without deciding what it does on hold.

import type { Channel, Outputs } from '../shared/ipc';
import type { App } from './app';

/**
 * `look`: only reads, or only touches this window or the app's own version, or
 * opens a room's folder for the person to look at (the original's: copies name those).
 * `block`: would run, change, stop or send something, or ask git or Linear.
 * A function answers in its place: what's stored was live when the folder was copied, and isn't here.
 */
type Rule<C extends Channel> = 'look' | 'block' | ((app: App) => Outputs[C]);

const RULES: { [C in Channel]: Rule<C> } = {
  'hold.status': 'look',
  // Checks by itself that this folder may be used.
  'hold.use': 'look',
  'rooms.list': 'look',
  'rooms.create': 'block',
  'rooms.update': 'block',
  'rooms.remove': 'block',
  'rooms.open': 'look',
  'rooms.load': 'look',
  'rooms.messages': 'look',
  'rooms.planIssue': 'block',
  'linear.status': 'look',
  'linear.signIn': 'block',
  'linear.signOut': 'block',
  'linear.sources': 'block',
  // Signed out on hold, so it has none to fetch.
  'linear.roomIssues': 'look',
  'linear.prs': () => ({}),
  // Signed out on hold; and what it finds would be saved (issues' projects).
  'linear.search': () => ({ state: 'signed-out' }),
  'queue.start': 'block',
  'queue.drop': 'block',
  'queue.move': 'block',
  'issues.release': 'block',
  'agents.list': (app) => app.agents.list().map((a) => ({ ...a, status: 'idle' })),
  'agents.create': 'block',
  'agents.messages': 'look',
  'agents.links': 'look',
  'agents.send': 'block',
  'agents.queued': 'look',
  'agents.issue': 'look',
  'agents.unqueue': 'block',
  'agents.interrupt': 'block',
  'agents.releaseTasks': 'block',
  'agents.resumeTask': 'block',
  'agents.stop': 'block',
  'agents.stopBackground': 'block',
  'agents.longRunning': 'look',
  'agents.resume': 'block',
  'agents.freshSession': 'block',
  'agents.archive': 'block',
  'agents.uncommitted': 'block',
  'agents.setPermissionMode': 'block',
  'devServers.list': 'look',
  'devServers.start': 'block',
  'devServers.stop': 'block',
  'devServers.logs': 'look',
  'devServers.open': 'block',
  'devServers.setup': 'look',
  'needsYou.list': 'look',
  'needsYou.decisions': 'look',
  'needsYou.dismiss': 'block',
  'needsYou.answer': 'block',
  'needsYou.reply': 'block',
  // Blocked while they aren't wired in (ME-224): their stubs throw. Wiring them
  // in makes threads.list, threads.history, threads.waiting and threads.links 'look'.
  'threads.list': 'block',
  'threads.history': 'block',
  'threads.reply': 'block',
  'threads.move': 'block',
  'threads.waiting': 'block',
  'threads.links': 'block',
  'asks.answer': 'block',
  'asks.dismiss': 'block',
  'majordomo.dismissError': 'block',
  // The window sends these three by itself, and minds no error.
  'ui.viewing': 'block',
  'ui.activity': 'block',
  'ui.setBadge': 'block',
  'terminal.open': 'block',
  'terminal.write': 'block',
  'terminal.resize': 'block',
  'terminal.close': 'block',
  'terminal.list': 'look',
  'permissions.respond': 'block',
  'permissions.answer': 'block',
  'permissions.context': 'look',
  'engines.loginStatus': 'look',
  'time.list': 'look',
  'time.history': 'look',
  'tokens.report': 'look',
  'time.adjust': 'block',
  'time.done': 'block',
  'time.uat': () => null,
  'time.uatStart': 'block',
  'time.uatStop': 'block',
  'time.issues': 'look',
  'time.away': 'look',
  // Only for counting, which is blocked.
  'time.awayOffer': 'block',
  'time.countAway': 'block',
  'time.uncountAway': 'block',
  'time.dismissAway': 'block',
  'time.own': 'look',
  'time.place': 'block',
  'settings.list': 'look',
  'settings.set': 'block',
  'system.pickFolder': 'block',
  'system.editors': 'look',
  'updates.status': 'look',
  'updates.check': 'look',
  'updates.restart': 'look',
  'window.minimize': 'look',
  'window.maximize': 'look',
  'window.close': 'look',
};

const WHY = {
  copy: 'This is a copy of your data, on hold: you can look around, but nothing runs or changes.',
  sample: 'This is made-up sample data, on hold: you can look around, but nothing runs or changes.',
};

/** Runs a request from the window, or on hold what its rule says instead. */
export function throughHold(app: App, channel: Channel, run: () => unknown): unknown {
  if (!app.hold) return run();
  const rule = RULES[channel];
  if (rule === 'look') return run();
  if (rule === 'block') throw new Error(WHY[app.hold.why]);
  return rule(app);
}
