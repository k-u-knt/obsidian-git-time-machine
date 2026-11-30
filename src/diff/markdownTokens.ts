/**
 * Shared rules for working with Markdown word by word without breaking it (used by highlighting and by
 * partial restore). Some constructs are swapped for single placeholder characters before diffing:
 * - ATOMIC (kept whole, may change as a unit): links, embeds, footnote refs, inline code, math, HTML tags,
 *   #tags, and **bold** / __bold__ / ~~strike~~ / ==highlight== runs;
 * - FIXED (never wrapped or removed): a line's prefix (quote, heading, list marker, checkbox, callout) and a
 *   trailing block id.
 * Inner character classes exclude their own opening delimiter ("<", "[", "("): otherwise a long line of "<" or
 * "[" in an old note makes every start position scan to the end of the line (quadratic), freezing the diff view.
 */
const ATOMIC =
  /!?\[\[[^[\]\n]*\]\]|!?\[[^[\]\n]*\]\([^()\n]*\)|\[\^[^[\]\n]*\]|`[^`\n]+`|\$[^$\n]+\$|<[^<>\n]+>|#[A-Za-z][\w/-]*|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|==[^=\n]+==/g;
/** A "#tag" directly after one of these is ordinary text ("a#b", "##x"), not a tag. */
const GLUED_BEFORE_TAG = /[\w#]/;

/**
 * Replaces every ATOMIC construct in `body`. The #tag rule ("not glued to a word or another #") is applied here
 * instead of with a regex lookbehind: iOS before 16.4 cannot parse a lookbehind, and one such regex anywhere in
 * the plugin stops the whole plugin from loading there. A rejected tag is skipped by one character, exactly as a
 * failed lookbehind would be, so a construct that starts inside it ("x#a__b__") is still found.
 */
function replaceAtomic(body: string, replace: (m: string) => string): string {
  let out = "";
  let last = 0;
  ATOMIC.lastIndex = 0;
  for (let m = ATOMIC.exec(body); m; m = ATOMIC.exec(body)) {
    if (m[0].startsWith("#") && m.index > 0 && GLUED_BEFORE_TAG.test(body[m.index - 1])) {
      ATOMIC.lastIndex = m.index + 1;
      continue;
    }
    out += body.slice(last, m.index) + replace(m[0]);
    last = m.index + m[0].length;
  }
  return out + body.slice(last);
}
export const LINE_PREFIX = /^(?:[ \t]*(?:>[ \t]?|#{1,6}[ \t]+|[-*+][ \t]+(?:\[.\][ \t]+)?|\d+[.)][ \t]+(?:\[.\][ \t]+)?|\[![^\]\n]*\][+-]?[ \t]*))+/;
export const BLOCK_ID = /[ \t]\^[A-Za-z0-9-]+[ \t]*$/;
export const ATOMIC_BASE = 0xe000;
export const FIXED_BASE = 0xf000;
/** Matches one FIXED placeholder character. */
export const FIXED = /[\uf000-\uf7ff]/g;

export function markdownProtector(): { protect: (s: string) => string; restore: (s: string) => string } {
  const atomic: string[] = [];
  const fixed: string[] = [];
  const token = (list: string[], base: number, m: string) => {
    let i = list.indexOf(m);
    if (i === -1) i = list.push(m) - 1;
    return String.fromCharCode(base + i);
  };
  return {
    protect: (s) =>
      s
        .split("\n")
        .map((line) => {
          const prefix = LINE_PREFIX.exec(line)?.[0] ?? "";
          let body = line.slice(prefix.length);
          const id = BLOCK_ID.exec(body)?.[0] ?? "";
          body = replaceAtomic(body.slice(0, body.length - id.length), (m) => token(atomic, ATOMIC_BASE, m));
          return (prefix ? token(fixed, FIXED_BASE, prefix) : "") + body + (id ? token(fixed, FIXED_BASE, id) : "");
        })
        .join("\n"),
    restore: (s) =>
      s
        .replace(/[\ue000-\uefff]/g, (c) => atomic[c.charCodeAt(0) - ATOMIC_BASE] ?? c)
        .replace(/[\uf000-\uf7ff]/g, (c) => fixed[c.charCodeAt(0) - FIXED_BASE] ?? c),
  };
}
