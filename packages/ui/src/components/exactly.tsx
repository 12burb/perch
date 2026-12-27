import { ScrollText } from "./scroll-text.tsx";

/**
 * What a yes would do, on the card and in the inbox (spec §5.3, §5.7): the words as they are, never
 * drawn as Markdown, with nothing left out. A long one scrolls in its place.
 */
export function Exactly(props: { label: string; text: string }) {
  return (
    <section aria-label={props.label} data-testid="exactly" className="w-full min-w-0">
      <ScrollText className="max-h-60 whitespace-pre-wrap break-words rounded border border-border bg-raised p-2 font-mono text-sm">
        {props.text}
      </ScrollText>
    </section>
  );
}
