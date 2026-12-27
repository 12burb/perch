import { ScrollText, t } from "@perch/ui";

export type Checked = { name: string; ok: boolean; detail?: string; fileId?: string };

/** The rows of a preflight, out of a card's block, a push's answer or a refusal's details. */
export function checkedRows(value: unknown): Checked[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row: unknown) => {
    if (typeof row !== "object" || row === null) return [];
    const one = row as Record<string, unknown>;
    return [
      {
        name: String(one.name ?? ""),
        ok: one.ok === true,
        ...(one.detail ? { detail: String(one.detail) } : {}),
        ...(one.fileId ? { fileId: String(one.fileId) } : {}),
      },
    ];
  });
}

/**
 * What was checked, a row each, ticked or not, and for the ones that were not, why. A route that was
 * looked at shows the picture that was taken of it: a check whose evidence nobody sees is a claim.
 */
export function Checklist(props: { label: string; rows: Checked[] }) {
  return (
    <ul aria-label={props.label} className="flex flex-col gap-1">
      {props.rows.map((row, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: a checklist's rows have no id of their own
          key={index}
          data-testid="preflight-row"
          className="flex flex-col gap-0.5 text-sm"
        >
          <span className="flex items-center gap-2">
            <span role="img" aria-label={t(row.ok ? "common.passed" : "common.failed")}>
              {row.ok ? "\u2713" : "\u2717"}
            </span>
            <span className={row.ok ? "" : "text-danger"}>{row.name}</span>
          </span>
          {row.detail ? (
            <ScrollText className="max-h-24 whitespace-pre-wrap break-words text-xs text-fg-subtle">
              {row.detail}
            </ScrollText>
          ) : null}
          {row.fileId ? (
            <img
              src={`/api/files/${row.fileId}/preview`}
              alt={row.name}
              className="max-h-40 rounded border border-border object-contain"
            />
          ) : null}
        </li>
      ))}
    </ul>
  );
}
