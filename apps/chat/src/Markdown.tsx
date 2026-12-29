import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** Pairs each line with whether it belongs to a fenced code block, fence lines included. */
export function fencedLines(text: string) {
  let fence = "";
  let column = 0;
  let listed = false;
  return text.split(/(?<=\n)/).map((line) => {
    const indent = line.length - line.trimStart().length;
    // A fence opened on a list marker ends with the item, closed or not.
    if (listed && line.trim() && indent < column) [fence, listed] = ["", false];
    if (fence) {
      const end = line.trim();
      if (indent <= column + 3 && end.startsWith(fence) && end === fence[0]!.repeat(end.length))
        [fence, listed] = ["", false];
      return { line, code: true };
    }
    const open = /^( {0,3}|\s*(?:[-*+]|\d{1,9}[.)])\s+)(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
    if (open) {
      column = open[1]!.length;
      fence = open[2]!;
      listed = /\S/.test(open[1]!);
    }
    return { line, code: !!open };
  });
}

// Cuts at blank lines outside code fences. A list or indented line stays with what came before.
// ponytail: one huge list or fence is still one block; an incremental parser if that ever stutters.
function blocks(text: string) {
  // Reference and footnote definitions apply to the whole document, so such a reply stays whole.
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(text)) return [text];
  const out = [""];
  let blank = false;
  for (const { line, code } of fencedLines(text)) {
    if (blank && /^(?!\s|[-*+]\s|\d+[.)]\s)/.test(line)) out.push("");
    out[out.length - 1] += line;
    blank = !code && !line.trim();
  }
  return out;
}

const Block = memo(function Block({ text, links }: { text: string; links: boolean }) {
  const link = (href: string | undefined, label: React.ReactNode) =>
    links && href && /^https?:\/\//i.test(href) ? (
      <a href={href} title={href} target="_blank" rel="noreferrer">
        {label}
      </a>
    ) : href && !href.startsWith("#") && href.replace(/^mailto:/, "") !== label ? (
      <>
        {label} ({href})
      </>
    ) : (
      label
    );
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children }) => link(href, children),
        // Text only, so a linked badge can't nest one anchor in another.
        img: ({ src, alt }) => (src ? `${alt || "image"} (${src})` : alt || "image"),
        // A task-list checkbox is a control, which a plan button can't contain.
        input: ({ checked }) => (
          <span
            className="markdown-check"
            role="img"
            aria-label={checked ? "Done" : "Not done"}
            data-checked={checked || undefined}
          />
        ),
        table: ({ node: _node, ...props }) => (
          <div className="markdown-table">
            <table {...props} />
          </div>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  );
});

/**
 * Renders untrusted agent text. Raw HTML stays text, images are never loaded, and only http(s)
 * links are anchors. Pass links={false} where an anchor would be nested in a button.
 * Finished text is one memoized document. A streaming reply is memoized per block, so each
 * frame only parses the unfinished tail.
 */
export function Markdown({
  text,
  links = true,
  streaming = false,
}: {
  text: string;
  links?: boolean;
  streaming?: boolean;
}) {
  return (
    <div className="markdown">
      {(streaming ? blocks(text) : [text]).map((block, index) => (
        <Block key={index} text={block} links={links} />
      ))}
    </div>
  );
}
