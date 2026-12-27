import "@perch/ui/i18n/chat";
import { Button, t } from "@perch/ui";
import { type FormEvent, useEffect, useRef } from "react";
import type { MessageRow } from "../lib/queries.ts";

/**
 * Only words are edited here. An edit replaces the whole message, so offering it on one that holds
 * a file (or anything else this form cannot show) would be offering to lose that.
 */
export function editable(message: Pick<MessageRow, "blocks">): boolean {
  return message.blocks.length > 0 && message.blocks.every((block) => block.type === "text");
}

/**
 * The box a message is edited in. Keyed by the message: the box keeps what was typed, and that
 * belongs to the message it was typed for, not to the next one somebody presses Edit on. Enter
 * saves and Shift+Enter is a new line, as in the composer the message was written in; Escape is
 * Cancel. The caret is in it as it opens: it is below the conversation, and nothing else says so.
 */
export function EditMessage(props: {
  message: MessageRow;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each message that is edited
  useEffect(() => {
    const el = box.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, [props.message.id]);
  return (
    <form
      key={props.message.id}
      aria-label={t("chat.editHeading")}
      className="flex items-end gap-2 border-t border-border p-2"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        props.onSave(String(new FormData(event.currentTarget).get("text") ?? ""));
      }}
    >
      <label className="flex flex-1 flex-col gap-1 text-sm">
        <span className="text-fg-muted">{t("chat.editHeading")}</span>
        <textarea
          ref={box}
          name="text"
          rows={Math.min(8, textOf(props.message).split("\n").length)}
          defaultValue={textOf(props.message)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              props.onCancel();
              return;
            }
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
          className="min-h-row resize-none rounded border border-border bg-surface px-2 py-1 text-md"
        />
      </label>
      <Button type="submit" size="compact" variant="primary">
        {t("chat.editSave")}
      </Button>
      <Button size="compact" variant="ghost" onClick={props.onCancel}>
        {t("chat.editCancel")}
      </Button>
    </form>
  );
}

function textOf(message: Pick<MessageRow, "blocks">): string {
  return message.blocks.map((block) => String(block.text ?? "")).join("\n");
}
