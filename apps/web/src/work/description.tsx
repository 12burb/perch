import "@perch/ui/i18n/work";
import { Button, t } from "@perch/ui";
import { type Editor, EditorContent, getSchema, type JSONContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect, useMemo, useState } from "react";
import type { WorkItemFull } from "../lib/queries.ts";
import { type Draft, draftOf, keepDraft, useDrafts } from "./drafts.ts";

/**
 * A work item's description, as the document §4 asks for (task 3.26).
 *
 * This module is loaded on its own, when a panel is opened — Tiptap and ProseMirror are a large
 * part of what Work mode weighs, and nobody looking at a board has asked for an editor yet
 * (ADR-0145). The plain text is saved beside the document, so a bot reading `description` over the
 * Bot API and a person reading it here see the same words.
 *
 * The editor shows what is stored, and follows it when somebody else changes it, until something is
 * typed. From then on it shows what was typed, wherever it was typed (`drafts.ts`), and a change by
 * somebody else is asked about instead of taken or written over (ADR-0211).
 */

export type DescriptionProps = {
  item: Pick<WorkItemFull, "id" | "description" | "description_doc" | "description_version">;
  saving: boolean;
  onSave: (draft: Draft) => void;
};

/** Plain words as a document: a blank line ends a paragraph, and a line break is one. */
export function documentOf(text: string): JSONContent {
  const paragraphs = text.split(/\n{2,}/).map((paragraph) => ({
    type: "paragraph",
    content: paragraph
      .split("\n")
      .flatMap((line, at) => [
        ...(at > 0 ? [{ type: "hardBreak" }] : []),
        ...(line ? [{ type: "text", text: line }] : []),
      ]),
  }));
  return { type: "doc", content: paragraphs };
}

const extensions = [StarterKit];
const schema = getSchema(extensions);

/**
 * What the editor shows of what is stored. A script can store a document with things in it that this
 * editor does not have, a table say, and that is shown as its words.
 */
export function storedIn(item: Pick<WorkItemFull, "description" | "description_doc">): JSONContent {
  try {
    if (item.description_doc) {
      schema.nodeFromJSON(item.description_doc).check();
      return item.description_doc;
    }
  } catch {}
  return documentOf(item.description);
}

/**
 * Whether the editor shows this, empty lines at the end aside: it adds one of its own after a list or
 * a heading as soon as somebody clicks in it, and that is not something they wrote.
 */
function holds(editor: Editor, content: JSONContent): boolean {
  const written = (doc: Editor["state"]["doc"]) => {
    let kept = doc;
    while (kept.lastChild?.type.name === "paragraph" && kept.lastChild.childCount === 0) {
      kept = kept.cut(0, kept.content.size - kept.lastChild.nodeSize);
    }
    return kept;
  };
  return written(editor.state.doc).eq(written(editor.schema.nodeFromJSON(content)));
}

export default function Description(props: DescriptionProps) {
  const { item } = props;
  const draft = useDrafts((state) => state.byItem[item.id]);
  const [saved, setSaved] = useState(false);
  const stored = useMemo(() => storedIn(item), [item]);
  const editor = useEditor({
    extensions,
    content: draft?.doc ?? stored,
    // React mounts this twice in development; letting Tiptap render on the effect rather than
    // during the first render is what its React integration asks for.
    immediatelyRender: false,
    onUpdate: ({ editor: now }) => {
      setSaved(false);
      const was = draftOf(item.id);
      // Back to what is stored is nothing unsaved.
      const same = !was || was.version === item.description_version;
      if (same && holds(now, stored)) return keepDraft(item.id, null);
      const version = was?.version ?? item.description_version;
      keepDraft(item.id, { doc: now.getJSON(), text: now.getText(), version });
    },
    editorProps: {
      attributes: {
        // ProseMirror's contenteditable is a text box, and saying so is what makes it one to a
        // screen reader and to anything driving the page.
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": t("work.description"),
        class: "min-h-24 rounded border border-border bg-surface p-2 text-sm focus:outline-accent",
      },
    },
  });

  useEffect(() => {
    if (!editor || draft) return;
    if (!holds(editor, stored)) editor.commands.setContent(stored, { emitUpdate: false });
  }, [editor, draft, stored]);

  const behind = draft !== undefined && draft.version !== item.description_version;
  return (
    <section aria-label={t("work.description")} className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{t("work.description")}</h3>
      <p className="text-sm text-fg-subtle">{t("work.description.hint")}</p>
      <EditorContent editor={editor} />
      {behind ? (
        <div
          role="alert"
          data-testid="description-changed"
          className="flex flex-col gap-2 rounded border border-warning p-2 text-sm"
        >
          <p>{t("work.description.changed")}</p>
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so a keyboard has to reach it */}
          <pre tabIndex={0} className="max-h-40 overflow-auto whitespace-pre-wrap break-words">
            {item.description}
          </pre>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => keepDraft(item.id, null)}>
              {t("work.description.theirs")}
            </Button>
            <Button
              size="sm"
              onClick={() => keepDraft(item.id, { ...draft, version: item.description_version })}
            >
              {t("work.description.mine")}
            </Button>
          </div>
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={props.saving || !draft || behind}
          onClick={() => {
            if (!draft) return;
            setSaved(true);
            props.onSave(draft);
          }}
        >
          {props.saving ? t("work.description.saving") : t("work.description.save")}
        </Button>
        {draft || saved ? (
          <span role="status" className="text-sm text-fg-muted">
            {draft
              ? props.saving
                ? null
                : t("work.description.unsaved")
              : t("work.description.saved")}
          </span>
        ) : null}
      </div>
    </section>
  );
}
