// Reads dotenv files the way the tools agents run (vite, next, dotenv) do, for
// what the app takes from one: a hosted process's env reference (ME-159), and
// later the room's .env layering (ME-167).

import { readFileSync } from 'node:fs';

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)?$/;

/** Its names and values. Later lines win, as in dotenv; lines that aren't `NAME=value` are skipped. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = LINE.exec(lines[i]!);
    if (!m) continue;
    let value = (m[2] ?? '').trim();
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      // A quoted value may run over several lines, up to its closing quote.
      let body = value.slice(1);
      while (!closes(body, quote) && i + 1 < lines.length) body += `\n${lines[++i]}`;
      const end = closingAt(body, quote);
      value = end < 0 ? body : body.slice(0, end);
      if (quote === '"')
        value = value
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\(["\\])/g, '$1');
    } else {
      // An unquoted value ends at a comment: a # after whitespace.
      value = value.replace(/\s+#.*$/, '').trim();
    }
    out[m[1]!] = value;
  }
  return out;
}

function closingAt(body: string, quote: string): number {
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\' && quote === '"') i++;
    else if (body[i] === quote) return i;
  }
  return -1;
}

const closes = (body: string, quote: string) => closingAt(body, quote) >= 0;

/** The file's names and values; throws if it can't be read. */
export function readDotenv(file: string): Record<string, string> {
  return parseDotenv(readFileSync(file, 'utf8'));
}
