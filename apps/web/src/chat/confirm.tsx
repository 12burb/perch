import "@perch/ui/i18n/chat";
import { Button, Dialog, t } from "@perch/ui";

/** Asks before something is gone for good. */
export function Confirm(props: {
  open: boolean;
  title: string;
  words: string;
  action: string;
  /** What not doing it is called, where "Keep it" does not say it. */
  keep?: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={props.title}
      className="w-[min(420px,calc(100vw-32px))]"
    >
      <p className="text-md">{props.words}</p>
      <div className="mt-4 flex justify-end gap-3">
        <Button className="max-md:min-h-touch" onClick={props.onClose}>
          {props.keep ?? t("chat.keep")}
        </Button>
        <Button className="max-md:min-h-touch" variant="danger" onClick={props.onConfirm}>
          {props.action}
        </Button>
      </div>
    </Dialog>
  );
}
