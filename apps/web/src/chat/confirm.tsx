import "@perch/ui/i18n/chat";
import { t } from "@perch/ui";
import type { ComponentProps } from "react";
import { Confirm as Ask } from "../components/confirm.tsx";

/** The question in a chat, where not doing it is to keep it. */
export function Confirm(props: ComponentProps<typeof Ask>) {
  return <Ask {...props} keep={props.keep ?? t("chat.keep")} />;
}
