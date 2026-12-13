/** The colour a name shows in: one for agents, one for the majordomo, none for the app (null). */
export const nameClass = (role: 'worker' | 'lead' | null): string | undefined =>
  role ? (role === 'lead' ? 'name-lead' : 'name-agent') : undefined;
