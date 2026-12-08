// What a key press in the message box does, as in Claude Code: Enter sends
// (to the majordomo mid-reply it waits in the queue), Ctrl+Enter sends it now
// (the majordomo stops its reply and takes it next), Shift+Enter makes a new
// line (the textarea's own behaviour), and Enter while an IME is still
// composing a character just finishes the character.

interface Key {
  key: string;
  shiftKey: boolean;
  ctrlKey?: boolean;
  isComposing: boolean;
}

export function sendKey(e: Key): 'send' | 'now' | null {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return null;
  return e.ctrlKey ? 'now' : 'send';
}
