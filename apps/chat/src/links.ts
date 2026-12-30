import { externalUrl } from "../../../packages/contracts/src/desktop.ts";

/** The http and https links in a text. `from` and `to` are offsets into the text as typed. */
export function findLinks(text: string) {
  const pattern = /\bhttps?:\/\/[^\s<>"`]+/gi;
  const links: { from: number; to: number; url: string; github: boolean }[] = [];
  for (let match; (match = pattern.exec(text)); ) {
    const { 0: raw, index: from } = match;
    // A ")" or "]" that the link never opened ends it. The search goes on from there, so
    // "[a](x)[b](y)" holds two links.
    let parens = 0;
    let brackets = 0;
    let end = 0;
    for (; end < raw.length; end += 1) {
      const next = raw[end];
      if (next === "(") parens += 1;
      else if (next === "[") brackets += 1;
      else if ((next === ")" && --parens < 0) || (next === "]" && --brackets < 0)) break;
    }
    pattern.lastIndex = from + end;
    // Punctuation after a link belongs to the sentence.
    while (".,;:!?'*}…’”".includes(raw[end - 1]!)) end -= 1;
    const url = externalUrl(raw.slice(0, end));
    if (url)
      links.push({ from, to: from + end, url, github: new URL(url).hostname === "github.com" });
  }
  return links;
}
