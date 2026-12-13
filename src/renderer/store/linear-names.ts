// Linear initiatives' and projects' names, for the rooms' tabs in the majordomo's
// chat: fetched once per sign-in, and again when the room page's picker lists them.

import { useEffect } from 'react';
import { create } from 'zustand';
import type { LinearSource, LinearSourceOption } from '../../shared/linear';
import { estate } from '../estate';
import { useAppState } from './app';

const key = (s: LinearSource) => `${s.kind}:${s.id}`;

interface LinearNames {
  names: Record<string, string> | null;
  set(list: LinearSourceOption[]): void;
}

export const useLinearNames = create<LinearNames>((set) => ({
  names: null,
  set: (list) => set({ names: Object.fromEntries(list.map((o) => [key(o), o.name])) }),
}));

let fetching = false;

/** The source's name, once fetched; none while signed out. */
export function useLinearName(source: LinearSource | null): string | undefined {
  const signedIn = useAppState((s) => s.linear?.state === 'signed-in');
  const name = useLinearNames((s) => (source ? s.names?.[key(source)] : undefined));
  const fetched = useLinearNames((s) => s.names !== null);
  const wanted = Boolean(source) && signedIn && !fetched;
  useEffect(() => {
    if (!wanted || fetching) return;
    fetching = true;
    void estate
      .invoke('linear.sources', {})
      // A failure counts as fetched, so it isn't retried on every render; the next sign-in tries again.
      .then(useLinearNames.getState().set, () => useLinearNames.setState({ names: {} }))
      .finally(() => (fetching = false));
  }, [wanted]);
  return signedIn ? name : undefined;
}

// A new sign-in may be another workspace.
useAppState.subscribe((s, prev) => {
  if (s.linear?.state !== prev.linear?.state && s.linear?.state !== 'signed-in')
    useLinearNames.setState({ names: null });
});
