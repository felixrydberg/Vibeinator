import { externalUrl } from "../../../packages/contracts/src/desktop.ts";

/** The http and https links in a text. `from` and `to` are offsets into the text as typed. */
export function findLinks(text: string) {
  return [...text.matchAll(/\bhttps?:\/\/[^\s<>"`]+/gi)].flatMap(({ 0: raw, index: from }) => {
    // Punctuation after a link belongs to the sentence, and so does a ")" with no "(" in the link.
    let unopened = raw.split(")").length - raw.split("(").length;
    let end = raw.length;
    for (; end > 0; end -= 1) {
      const last = raw[end - 1]!;
      if (last === ")" && unopened > 0) unopened -= 1;
      else if (!".,;:!?'*]}…’”".includes(last)) break;
    }
    const url = externalUrl(raw.slice(0, end));
    return url
      ? [{ from, to: from + end, url, github: new URL(url).hostname === "github.com" }]
      : [];
  });
}
