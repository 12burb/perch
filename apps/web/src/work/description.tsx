import "@perch/ui/i18n/work";
import { Button, t } from "@perch/ui";
import { type Editor, EditorContent, type JSONContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect, useState } from "react";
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

const storedIn = (item: DescriptionProps["item"]): JSONContent =>
  item.description_doc ?? documentOf(item.description);

function holds(editor: Editor, content: JSONContent): boolean {
  return editor.state.doc.eq(editor.schema.nodeFromJSON(content));
}

export default function Description(props: DescriptionProps) {
  const { item } = props;
  const draft = useDrafts((state) => state.byItem[item.id]);
  const [saved, setSaved] = useState(false);
  const editor = useEditor({
    extensions: [StarterKit],
    content: draft?.doc ?? storedIn(item),
    // React mounts this twice in development; letting Tiptap render on the effect rather than
    // during the first render is what its React integration asks for.
    immediatelyRender: false,
    onUpdate: ({ editor: now }) => {
      setSaved(false);
      const was = draftOf(item.id);
      // Back to what is stored is nothing unsaved.
      const same = !was || was.version === item.description_version;
      if (same && holds(now, storedIn(item))) return keepDraft(item.id, null);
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
    const stored = storedIn(item);
    if (!holds(editor, stored)) editor.commands.setContent(stored, { emitUpdate: false });
  }, [editor, draft, item]);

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
