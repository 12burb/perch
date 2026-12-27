import { Button, Dialog, t } from "@perch/ui";
import { type ReactNode, useState } from "react";

/** Asks before something is gone for good. */
export function Confirm(props: {
  open: boolean;
  title: string;
  words: string;
  action: string;
  /** What not doing it is called, where "Cancel" does not say it. */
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
      description={props.words}
      className="w-[min(420px,calc(100vw-32px))]"
    >
      <div className="flex justify-end gap-3">
        <Button className="max-md:min-h-touch" onClick={props.onClose}>
          {props.keep ?? t("common.cancel")}
        </Button>
        <Button className="max-md:min-h-touch" variant="danger" onClick={props.onConfirm}>
          {props.action}
        </Button>
      </div>
    </Dialog>
  );
}

type Question = {
  title: string;
  words: string;
  action: string;
  keep?: string;
  onConfirm: () => void;
};

/** One question at a time, for a screen with many things on it that can be removed. */
export function useConfirm(): { ask: (question: Question) => void; question: ReactNode } {
  const [asked, setAsked] = useState<Question | null>(null);
  return {
    ask: setAsked,
    question: asked ? (
      <Confirm
        {...asked}
        open
        onConfirm={() => {
          setAsked(null);
          asked.onConfirm();
        }}
        onClose={() => setAsked(null)}
      />
    ) : null,
  };
}
