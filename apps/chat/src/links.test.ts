import { describe, expect, it } from "vitest";
import { externalUrl } from "../../../packages/contracts/src/desktop.ts";
import { findLinks } from "./links.ts";

const found = (text: string) => findLinks(text).map(({ from, to }) => text.slice(from, to));

describe("links in messages", () => {
  it("only opens http and https", () => {
    expect(externalUrl("https://example.com/a?b=c#d")).toBe("https://example.com/a?b=c#d");
    expect(externalUrl("http://localhost:3000")).toBe("http://localhost:3000/");
    for (const raw of [
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///C:/Windows/win.ini",
      "ms-settings:about",
      "example.com",
      "https://",
    ])
      expect(externalUrl(raw)).toBeNull();
  });

  it("finds links as typed and leaves other schemes as text", () => {
    expect(found("See https://example.com/a and\nHTTP://EXAMPLE.com/B")).toEqual([
      "https://example.com/a",
      "HTTP://EXAMPLE.com/B",
    ]);
    expect(
      found("javascript:alert(1) data:text/html,hi file:///C:/a.txt example.com https://"),
    ).toEqual([]);
  });

  it("leaves sentence punctuation out and keeps balanced parentheses", () => {
    expect(found("Read https://example.com/a. (Or https://example.com/b)!")).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
    expect(found("https://en.wikipedia.org/wiki/Commander_(rank), then")).toEqual([
      "https://en.wikipedia.org/wiki/Commander_(rank)",
    ]);
    expect(found("[docs](https://example.com/c) `https://example.com/d`")).toEqual([
      "https://example.com/c",
      "https://example.com/d",
    ]);
  });

  it("keeps balanced square brackets and drops unmatched ones", () => {
    expect(found("http://[::1] [http://[::1]] https://example.com/?a=[1].")).toEqual([
      "http://[::1]",
      "http://[::1]",
      "https://example.com/?a=[1]",
    ]);
    expect(found("[see https://example.com/e]")).toEqual(["https://example.com/e"]);
  });

  it("ends a link at an unmatched closing delimiter and finds the next one", () => {
    for (const path of ["", "/x"]) {
      const a = "https://a.test" + path;
      const b = "https://b.test" + path;
      expect(found(`[a](${a})[b](${b})`)).toEqual([a, b]);
      expect(found(`[${a}][${b}]`)).toEqual([a, b]);
    }
    const archived = "https://web.archive.test/web/2020/https://example.com/a";
    expect(found(archived)).toEqual([archived]);
  });

  it("marks only github.com itself as GitHub", () => {
    const github = (text: string) => findLinks(text).map((link) => link.github);
    expect(github("https://github.com/a/b https://GitHub.com")).toEqual([true, true]);
    expect(
      github(
        "https://github.com.evil.test https://notgithub.com https://github.com@evil.test https://gist.github.com",
      ),
    ).toEqual([false, false, false, false]);
  });
});
