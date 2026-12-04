// What a key press in the message box does: Enter sends, Shift+Enter makes a
// new line (the textarea's own behaviour), and Enter while an IME is still
// composing a character just finishes the character.

export function sendsMessage(e: { key: string; shiftKey: boolean; isComposing: boolean }): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.isComposing;
}
