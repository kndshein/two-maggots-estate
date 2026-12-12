import type { MessageBody } from './models';

/** A note as the person (and the agent, reading the chat back) sees it. */
export function noteText(b: Extract<MessageBody, { type: 'note' }>): string {
  return b.unsent ? `Not sent (${b.unsent.reason}): ${b.text}` : b.text;
}
