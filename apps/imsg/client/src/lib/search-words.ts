/** How words are matched in search, by the device copy and by the page. One rule, or a hit found by one is hidden by the other. */

const ASCII = /^[\u0000-\u007f]*$/;

/** Text as search compares it: no case, no accents, and one form for the quotes, apostrophes and hyphens a phone writes its own way. */
export function fold(text: string): string {
  if (ASCII.test(text)) return text.toLowerCase();
  return text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[‘’‚‛ʼ′]/g, "'").replace(/[“”„‟″]/g, '"').replace(/[‐‑‒–—−]/g, "-").toLowerCase();
}

/**
 * The folded words a text has to contain. Marks around a word are not part of it, so a question mark typed after one
 * doesn't lose every message without it. A mark standing alone counts only when nothing else was typed.
 */
export function searchWords(query: string): string[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const bare = words.map((word) => word.replace(/^["'([{<]+|["')\]}>.,;:!?…]+$/g, "")).filter((word) => /[^\p{P}]/u.test(word));
  return bare.length > 0 ? bare : words;
}
