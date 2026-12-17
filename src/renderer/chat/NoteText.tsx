import type { MessageBody } from '../../shared/models';
import { externalLink } from '../../shared/links';
import { noteText } from '../../shared/notes';

/** A note's text, then its link, if it has one the browser may open (see shared/links). */
export function NoteText({ b }: { b: Extract<MessageBody, { type: 'note' }> }) {
  const url = externalLink(b.link?.url);
  return (
    <>
      {noteText(b)}
      {b.link && url && (
        <>
          {' '}
          <a href={url} target="_blank" rel="noreferrer">
            {b.link.label}
          </a>
        </>
      )}
    </>
  );
}
