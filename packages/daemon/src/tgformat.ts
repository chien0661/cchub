/**
 * Claude writes Markdown; Telegram renders a small HTML subset. Convert so replies show bold,
 * code blocks, links and readable tables on the phone. Anything unexpected falls back to plain
 * text at the call site (Telegram rejects malformed HTML with 400).
 */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string) => esc(s).replace(/"/g, '&quot;');

/** Inline Markdown -> Telegram HTML. Code spans are protected from other formatting. */
export function inline(md: string): string {
  return md.split(/(`[^`\n]+`)/g).map((part, i) => {
    if (i % 2 === 1) return `<code>${esc(part.slice(1, -1))}</code>`;
    let t = esc(part);
    t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, txt, url) => `<a href="${url.replace(/"/g, '&quot;')}">${txt}</a>`);
    t = t.replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, '<b>$1</b>').replace(/__(?=\S)([^_\n]+?)__/g, '<b>$1</b>');
    t = t.replace(/(^|[\s(])\*(?=\S)([^*\n]+?)\*(?=[\s).,:;!?]|$)/g, '$1<i>$2</i>');
    t = t.replace(/(^|[\s(])_(?=\S)([^_\n]+?)_(?=[\s).,:;!?]|$)/g, '$1<i>$2</i>');
    t = t.replace(/~~(?=\S)([^~\n]+?)~~/g, '<s>$1</s>');
    return t;
  }).join('');
}

/** Plain text of a table cell (formatting markers dropped: a <pre> block shows them literally). */
const cellText = (c: string) => c.trim().replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
const width = (s: string) => [...s].length;

/** Widest table (characters per line) still shown as aligned columns; a phone fits about this much. */
export const TABLE_MAX_WIDTH = 44;

function table(lines: string[]): string {
  const raw = lines
    .filter((l) => !(/^[\s|:-]+$/.test(l) && l.includes('-'))) // drop the |---|:--:| separator row
    .map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
  const rows = raw.map((r) => r.map(cellText));
  const cols = Math.max(...rows.map((r) => r.length));
  const total = Array.from({ length: cols }, (_, j) => Math.max(...rows.map((r) => width(r[j] ?? '')))).reduce((a, b) => a + b, 0) + 3 * (cols - 1);
  if (total > TABLE_MAX_WIDTH && raw.length > 1) {
    // Too wide for a phone: one block per row, first cell as its title, the rest as "Header: value".
    const [head, ...body] = raw;
    return body.map((r) => {
      const lines = [`<b>${inline(r[0] ?? '')}</b>`];
      for (let j = 1; j < r.length; j++) if (r[j]) lines.push(`${head[j] ? `<i>${inline(head[j])}</i>: ` : ''}${inline(r[j])}`);
      return lines.join('\n');
    }).join('\n\n');
  }
  const w = Array.from({ length: cols }, (_, j) => Math.max(...rows.map((r) => width(r[j] ?? ''))));
  const fmt = (r: string[]) => r.map((c, j) => (c ?? '') + ' '.repeat(w[j] - width(c ?? ''))).join(' │ ').replace(/\s+$/, '');
  const out = rows.map(fmt);
  if (rows.length > 1) out.splice(1, 0, w.map((n) => '─'.repeat(n)).join('─┼─'));
  return `<pre>${esc(out.join('\n'))}</pre>`;
}

export function mdToTelegramHtml(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !lines[j].trim().startsWith(fence[1])) body.push(lines[j++]);
      const lang = fence[2] ? ` class="language-${escAttr(fence[2])}"` : '';
      out.push(`<pre><code${lang}>${esc(body.join('\n'))}</code></pre>`);
      i = j; // skip the closing fence (or run to the end if it is missing)
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const block: string[] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) block.push(lines[i++]);
      i--;
      out.push(table(block));
      continue;
    }
    if (/^\s*>/.test(line)) {
      const block: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) block.push(lines[i++].replace(/^\s*>\s?/, ''));
      i--;
      out.push(`<blockquote>${block.map(inline).join('\n')}</blockquote>`);
      continue;
    }
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) { out.push(`<b>${inline(h[1])}</b>`); continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('──────────'); continue; }
    const li = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (li) { out.push(`${li[1]}• ${inline(li[2])}`); continue; }
    out.push(inline(line));
  }
  return out.join('\n');
}

/**
 * Split Markdown into chunks of at most `max` characters on line boundaries. A code fence cut
 * in two is closed at the end of one chunk and reopened at the start of the next.
 */
export function chunkMarkdown(md: string, max: number): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let len = 0;
  let open: string | undefined; // the fence line currently open
  const flush = () => {
    if (!cur.length) return;
    if (open) cur.push(open.trim().match(/^(`{3,}|~{3,})/)![1]);
    out.push(cur.join('\n'));
    cur = open ? [open] : [];
    len = cur.reduce((n, l) => n + l.length + 1, 0);
  };
  for (const raw of md.split('\n')) {
    const pieces = raw.length > max - 20 ? raw.match(new RegExp(`.{1,${max - 20}}`, 'gs')) ?? [raw] : [raw];
    for (const line of pieces) {
      if (len + line.length + 1 > max - 10) flush();
      cur.push(line);
      len += line.length + 1;
      const f = /^\s*(```+|~~~+)/.exec(line);
      if (f) open = open ? undefined : line;
    }
  }
  if (cur.length && !(open && cur.length === 1 && out.length)) out.push(cur.join('\n'));
  return out;
}
