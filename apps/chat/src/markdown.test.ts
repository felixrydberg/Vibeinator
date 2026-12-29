import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Markdown } from "./Markdown.tsx";
import { PlanText } from "./Plans.tsx";

const html = (text: string, links?: boolean) =>
  renderToStaticMarkup(createElement(Markdown, links === undefined ? { text } : { text, links }));

it("shows raw HTML as text", () => {
  const out = html('<script>alert(1)</script>\n\nand <img src=x onerror="alert(1)">');
  expect(out).not.toMatch(/<script|<img/);
  expect(out).toContain("&lt;script&gt;");
});

it.each(["javascript:alert(1)", "file:///C:/x", "mailto:a@example.com", "src/app.ts", "#top"])(
  "does not link %s",
  (href) => {
    expect(html(`[label](${href})`)).not.toContain("<a ");
    expect(html(`[label](${href})`)).toContain("label");
  },
);

it("links web addresses only where links are allowed", () => {
  expect(html("[docs](https://example.com/a)")).toContain('href="https://example.com/a"');
  expect(html("[docs](https://example.com/a)", false)).not.toContain("<a ");
  expect(html("[docs](https://example.com/a)", false)).toContain("https://example.com/a");
});

it("never loads an image", () => {
  const out = html("![chart](https://example.com/pixel.png)");
  expect(out).not.toContain("<img");
  expect(out).toContain("chart (https://example.com/pixel.png)");
});

it("keeps a linked image to one anchor", () => {
  const out = html("[![badge](https://example.com/badge.png)](https://example.com/build)");
  expect(out.match(/<a /g)).toHaveLength(1);
  expect(out).toContain('href="https://example.com/build"');
});

it("shows an unfinished code fence as a code block", () => {
  expect(html("Text\n\n```ts\nconst a = 1;\n  indented")).toContain(
    '<pre><code class="language-ts">const a = 1;\n  indented\n</code></pre>',
  );
});

const plan = (text: string) =>
  renderToStaticMarkup(createElement(PlanText, { text, topic: "all", full: true }));

it("leaves section names inside a code block as written", () => {
  expect(plan("```\nSteps:\n```")).toContain("<code>Steps:\n</code>");
  expect(plan("- ```yaml\n  a: 1\n\n  ```\n\nSteps:")).toContain("<strong>Steps</strong>");
});

it("resolves a reference link defined further down a streaming reply", () => {
  const text = "See [docs][1].\n\nMore.\n\n[1]: https://example.com/docs";
  expect(renderToStaticMarkup(createElement(Markdown, { text, streaming: true }))).toContain(
    'href="https://example.com/docs"',
  );
});

it("renders a streaming reply like the finished one", () => {
  const text = [
    "# Title",
    "Para",
    "- one\n\n- two\n\n  more of two",
    "```\ncode\n\nstill code\n```",
    "| a |\n| - |\n| b |",
    "1. first\n\n2. second",
    "End",
  ].join("\n\n");
  const render = (streaming: boolean) =>
    renderToStaticMarkup(createElement(Markdown, { text, streaming })).replaceAll("\n<", "<");
  expect(render(true).replaceAll(">\n", ">")).toBe(render(false).replaceAll(">\n", ">"));
});
