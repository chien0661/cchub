/**
 * Terminal screens made readable on a phone: box borders and rules removed, side-by-side panes
 * (Claude's question + preview layout) shown one after the other, hard-wrapped lines joined back.
 */

const BAR = /[│┃║]/;
const EDGE_LEFT = /^ ?[│┃║╭╰┌└├╔╚]\s?/; // a box border sits in the first columns
const EDGE_RIGHT = /\s?[│┃║╮╯┐┘┤╗╝]\s*$/;
const RULE = /^[\s─━═╌┄┈\-_~·.]*$/;
const MARKER = /^([❯>●○◯◉◆◇■□☐☑✓✔✗✘⎿•▸▶*+\-#]|\d+[.)]|\[|[A-Z][\w ]{0,20}:|❓|⚠|❌|✅)/u;

function dedent(lines: string[]): string[] {
  const used = lines.filter((l) => l.trim());
  if (!used.length) return lines;
  const ind = Math.min(...used.map((l) => /^\s*/.exec(l)![0].length));
  return lines.map((l) => l.slice(ind));
}

/** Join lines the terminal wrapped: a long line followed by a plain continuation line. */
function reflow(lines: string[]): string[] {
  const width = Math.max(20, ...lines.map((l) => l.length));
  const out: string[] = [];
  for (const raw of lines) {
    const l = raw.replace(/\s+$/, '');
    const prev = out[out.length - 1];
    const t = l.trim();
    if (prev && prev.trim() && t && !MARKER.test(t) && prev.length >= width * 0.6 && /[^\s.:!?]$/.test(prev)) {
      out[out.length - 1] = `${prev} ${t}`;
    } else out.push(l);
  }
  return out;
}

/** Terminal chrome that says nothing on a phone. */
const NOISE = /^\s*(⎿\s+)?(Shell cwd was reset to |Allowed by auto mode|✉ You've got mail)|^\s*[─━═]{10,}/;

function tidyPane(lines: string[]): string {
  const cleaned = lines.filter((l) => !NOISE.test(l)).map((l) => l.replace(/\s*\(ctrl\+o to expand\)/g, '')).map((l) => (RULE.test(l) ? '' : l.replace(/[─━═]{3,}/g, ' ').replace(/\s+$/, '').replace(/(\S)\s{6,}(?=\S)/g, '$1  ·  ')));
  return reflow(dedent(cleaned)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Only the main (left) pane: where Claude's dialogs are; side panels (documents, previews) left out. */
export function mainPane(screen: string): string {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).map((l) => (EDGE_LEFT.test(l) ? l.replace(EDGE_LEFT, '').replace(EDGE_RIGHT, '') : l));
  const multi = lines.filter((l) => BAR.test(l)).length;
  return tidyPane(multi >= 4 ? lines.map((l) => l.split(BAR)[0]) : lines);
}

export function tidyScreen(screen: string): string {
  // a right border only goes with a left one (else a trailing bar is a pane divider with an empty right side)
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).map((l) => (EDGE_LEFT.test(l) ? l.replace(EDGE_LEFT, '').replace(EDGE_RIGHT, '') : l));
  // side-by-side panes: an inner divider on several lines
  const split = lines.map((l) => l.split(BAR));
  const multi = split.filter((p) => p.length > 1).length;
  if (multi >= 4) {
    const panes: string[][] = [];
    const flush = (i: number, text: string) => { (panes[i] ??= []).push(text); };
    for (const parts of split) {
      if (parts.length === 1) flush(0, parts[0]);
      else parts.forEach((p, i) => flush(i, p));
    }
    return panes.map(tidyPane).filter(Boolean).join('\n\n┈┈┈┈┈┈┈┈\n\n');
  }
  return tidyPane(lines);
}
