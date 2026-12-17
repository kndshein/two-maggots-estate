// How an agent of any engine says its reply leaves a question open: a
// line of its own, read from the reply as it's shown. (Only Claude Code has a
// tool that asks questions, and not every question is asked with it.)

const LABEL = 'Needs an answer:';

/**
 * What every agent but the majordomo is told. Its questions go to the
 * majordomo, which answers from what the person has said or asks them in the
 * question's thread (ME-224): agents never open a card of their own.
 */
export const NEEDS_ANSWER = `If you can't go on, or aren't done, without an answer to a question, end your reply with a line "${LABEL} <the question, complete on its own>", one line per question. Each goes to the majordomo, which answers it or asks the person. Leave it out when nothing needs answering.`;

/** The label at the start of a line, maybe in a list or a quote, bold or a heading. */
const LINE = /^[\s>]*(?:(?:[-*+]|\d+[.)]|#{1,6})\s+)?[*_]*needs an answer[*_]*\s*:[*_]*\s*(.*)$/i;
/** What says there's none after all. */
const NONE = /^[*_(]*(?:none|no|nothing|n\/a|not applicable|-+|—)[*_)]*[.!]?$/i;

/** The questions a reply leaves to the person, one per line, or undefined for none. Code blocks don't count. */
export function needsAnswer(text: string): string | undefined {
  const asked: string[] = [];
  let fence: string | undefined;
  /** The label stood alone: the next line with text is the question. */
  let next = false;
  for (const line of text.split(/\r?\n/)) {
    const mark = /^[\s>]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence ? undefined : mark;
      continue;
    }
    if (fence) continue;
    const labelled = LINE.exec(line);
    if (!labelled && !(next && line.trim())) continue;
    const said = (labelled ? labelled[1]! : line).trim();
    // Bold from the label on: its end mark isn't part of the question.
    const question = said.split('**').length % 2 ? said : said.replace(/\*\*$/, '').trim();
    next = Boolean(labelled && !question);
    if (question && !NONE.test(question)) asked.push(question);
  }
  return asked.length ? [...new Set(asked)].join('\n') : undefined;
}
