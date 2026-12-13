// The person's theme: `html.dark` while the Dark theme setting is on. Main puts
// it in the page's URL too, so it's set before the first paint, not once
// settings load.

import { useSettings } from './store/settings';

const root = document.documentElement;
root.classList.toggle('dark', new URLSearchParams(location.search).get('dark') === '1');

useSettings.subscribe((s) => {
  const dark = s.settings?.['appearance.dark'];
  if (dark !== undefined) root.classList.toggle('dark', dark);
});
