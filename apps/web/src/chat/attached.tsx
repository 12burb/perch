import "@perch/ui/i18n/chat";
import { Button, t } from "@perch/ui";
import { useSyncExternalStore } from "react";
import { RequestFailed } from "../lib/api.ts";
import { type Attachment, Attachments, type FileRow } from "./attachments.ts";

async function upload(workspaceId: string, file: File): Promise<FileRow> {
  // Multipart, so this one goes out as a plain fetch rather than through the typed client.
  const form = new FormData();
  form.set("file", file);
  const res = await fetch(`/api/workspaces/${workspaceId}/files`, {
    method: "POST",
    body: form,
    credentials: "include",
  });
  if (!res.ok) throw new RequestFailed(res.status, await res.json().catch(() => undefined));
  return (await res.json()) as FileRow;
}

/** The page's own. */
export const attachments = new Attachments(upload);

export function useAttached(place: string): readonly Attachment[] {
  const read = () => attachments.at(place);
  return useSyncExternalStore(attachments.subscribe, read, read);
}

/** Bytes, the way a chat says them. */
export function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** What is attached to the message being written, and how each file stands. */
export function Attached(props: {
  place: string;
  workspaceId: string;
  files: readonly Attachment[];
}) {
  const { place, workspaceId, files } = props;
  if (files.length === 0) return null;
  return (
    <ul aria-label={t("chat.attached")} className="flex flex-col gap-1">
      {files.map((one) => (
        <li
          key={one.id}
          data-testid="attached"
          className="flex items-center gap-2 rounded border border-border bg-raised px-2 text-sm"
        >
          <span className="min-w-0 truncate">{one.name}</span>
          <span
            role="status"
            className={`shrink-0 ${one.state === "failed" ? "text-danger" : "text-fg-muted"}`}
          >
            {one.state === "uploading"
              ? t("chat.uploading")
              : one.state === "failed"
                ? t("chat.notUploaded")
                : sizeOf(one.size)}
          </span>
          {one.reason ? <span className="min-w-0 truncate text-fg-muted">{one.reason}</span> : null}
          <span className="ml-auto flex shrink-0 items-center">
            {one.state === "failed" ? (
              <Button
                size="compact"
                variant="ghost"
                onClick={() => attachments.again(place, workspaceId, one.id)}
              >
                {t("chat.tryAgain")}
              </Button>
            ) : null}
            <Button
              size="compact"
              variant="ghost"
              aria-label={t("chat.detachOf", { name: one.name })}
              onClick={() => attachments.remove(place, one.id)}
            >
              {t("chat.detach")}
            </Button>
          </span>
        </li>
      ))}
    </ul>
  );
}
