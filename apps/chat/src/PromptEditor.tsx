import { useLayoutEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { history, insertNewline, redo, standardKeymap, undo } from "@codemirror/commands";
import { Compartment, EditorState, Text } from "@codemirror/state";
import { Decoration, EditorView, keymap, placeholder as hint } from "@codemirror/view";
import { cn } from "./components/ui/controls.tsx";
import { findLinks } from "./links.ts";

const theme = EditorView.theme({
  // The host element sets the height limits.
  "&": { minHeight: "inherit", maxHeight: "inherit" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    minHeight: "inherit",
    overflowY: "auto",
    fontFamily: "inherit",
    lineHeight: "inherit",
    scrollbarWidth: "thin",
  },
  ".cm-content": { minHeight: "inherit", padding: "8px", caretColor: "auto" },
  ".cm-line": { padding: 0 },
  ".cm-placeholder": { color: "color-mix(in oklab, var(--muted-foreground) 80%, transparent)" },
});
const links = EditorView.decorations.compute(["doc"], (state) =>
  Decoration.set(
    findLinks(state.doc.toString()).map(({ from, to, url, github }) =>
      Decoration.mark({
        attributes: { part: github ? "link github" : "link", "data-url": url },
      }).range(from, to),
    ),
  ),
);
const settings = new Compartment();

/** A plain text box that can style part of its text. It behaves like a textarea. */
export function PromptEditor(props: {
  ref: RefObject<EditorView | null>;
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  placeholder: string;
  maxLength?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  className: string;
}) {
  const { ref, id, label, value, placeholder, disabled = false, autoFocus, className } = props;
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const configured = [
    hint(placeholder),
    EditorView.editable.of(!disabled),
    EditorState.readOnly.of(disabled),
    EditorView.contentAttributes.of({
      "aria-label": label,
      "aria-disabled": String(disabled),
      spellcheck: "true",
    }),
  ];
  const doc = Text.of(value.split(/\r\n?|\n/));
  const createState = () =>
    EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [
        theme,
        links,
        history(),
        EditorView.lineWrapping,
        EditorView.domEventHandlers({
          keydown: (event) => latest.current.onKeyDown(event),
          click(event) {
            const url =
              (event.ctrlKey || event.metaKey) &&
              (event.target as Element).closest("[data-url]")?.getAttribute("data-url");
            if (url) window.open(url);
          },
          // CodeMirror would copy the whole line without a selection and read dropped files.
          copy: (_event, view) => view.state.selection.main.empty,
          cut: (_event, view) => view.state.selection.main.empty,
          drop: (event) => !!event.dataTransfer?.files.length,
        }),
        keymap.of([
          { key: "Shift-Enter", run: insertNewline },
          { key: "Mod-z", run: undo, shift: redo, preventDefault: true },
          { key: "Mod-y", run: redo, preventDefault: true },
          ...standardKeymap,
        ]),
        EditorState.transactionFilter.of((tr) => {
          const over = tr.newDoc.length - (latest.current.maxLength ?? Infinity);
          if (over <= 0 || !tr.isUserEvent("input")) return tr;
          const changes: { from: number; to: number }[] = [];
          tr.changes.iterChangedRanges((_fromA, _toA, fromB, to) => {
            const from = Math.max(fromB, to - over);
            // Do not keep half of an emoji.
            const split = /[\ud800-\udbff]/.test(tr.newDoc.sliceString(from - 1, from));
            changes.push({ from: split ? from - 1 : from, to });
          });
          return [tr, { changes, sequential: true }];
        }),
        EditorView.updateListener.of((update) => {
          // Deleting and pasting run outside React events. Enter right after must send the new text.
          if (update.docChanged)
            flushSync(() => latest.current.onChange(update.state.doc.toString()));
        }),
        settings.of(configured),
      ],
    });
  useLayoutEffect(() => {
    // The page's CSP blocks the style tag CodeMirror adds to a document. A shadow root gets an
    // adopted stylesheet instead.
    const parent =
      host.current!.shadowRoot ??
      host.current!.attachShadow({ mode: "open", delegatesFocus: true });
    const view = new EditorView({ parent, state: createState() });
    // Focus on the host would otherwise go to the scroller, which comes before the text.
    view.scrollDOM.removeAttribute("tabindex");
    ref.current = view;
    if (autoFocus) view.focus();
    return () => {
      ref.current = null;
      view.destroy();
    };
  }, []);
  useLayoutEffect(() => {
    // Text set from outside gets a new history, so undo cannot bring back a sent message.
    if (!ref.current!.state.doc.eq(doc)) ref.current!.setState(createState());
  }, [value]);
  useLayoutEffect(() => {
    ref.current!.dispatch({ effects: settings.reconfigure(configured) });
  }, [placeholder, disabled]);
  return (
    <div
      ref={host}
      id={id}
      className={cn("text-chat outline-none", disabled && "opacity-55", className)}
    />
  );
}
