/**
 * The composer skeleton (spec §4 "One composer everywhere"): Markdown textarea that grows, a toolbar,
 * attach and send, persistent drafts, Enter sends, Shift+Enter newline, Esc cancels a running turn,
 * ↑ in an empty box asks for the last thing said.
 * Mentions are here (task 2.2): typing `@` or `#` at a word boundary asks `suggest` for the people,
 * bots and channels that match, and picking one writes the token the api understands. Slash commands
 * and the session-mode chips arrive with the rest of Phase 2.
 */
import { Bold, Code, Italic, Paperclip, Send } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button, IconButton } from "../components/primitives.tsx";
import { t } from "../i18n/index.ts";
import { cn } from "../utils.ts";

/** One thing the composer can offer while somebody types a `@` or a `#`. */
export type Suggestion = {
  id: string;
  /** What the list shows. */
  label: string;
  /** A second line: a handle, a topic, whatever tells two of them apart. */
  hint?: string;
  /** What goes into the text in place of what was typed — `<@robin>`, `<#general>`. */
  insert: string;
};

export type MentionQuery = {
  /** Which key opened the list. */
  trigger: "@" | "#";
  /** What has been typed after it, lower case. */
  text: string;
};

export type ComposerProps = {
  /** Where this composer lives, and whose it is (`draftKeyOf`); drafts persist per key. */
  draftKey: string;
  placeholder?: string;
  /**
   * A promise that rejects gives the text back, so a refused message is not lost: to the box while
   * it is there, and to this place's draft when it has gone. Until the promise settles the text is
   * kept in storage, so a page that is closed before the answer has it when it is opened again.
   */
  onSend: (text: string) => void | Promise<void>;
  /** Called on Esc while a turn is running. */
  onCancel?: () => void;
  /** Files that were picked, pasted or dropped here. */
  onAttach?: (files: File[]) => void;
  /** What is attached so far, drawn between the words and the buttons. */
  attachments?: ReactNode;
  /** There is something to send besides words. */
  hasAttachments?: boolean;
  /** Something attached is not ready: Send waits for it. */
  attaching?: boolean;
  /** Somebody is writing here. Called for every change that leaves words in the box. */
  onTyping?: (() => void) | undefined;
  /** ↑ in an empty box: the last thing this person said, to be put right (spec §4). */
  onEditLast?: (() => void) | undefined;
  running?: boolean;
  disabled?: boolean;
  label?: string;
  className?: string;
  /** What to offer for a `@` or `#` being typed. Without it, nothing is suggested. */
  suggest?: (query: MentionQuery) => Suggestion[];
  /** For a composer that somebody has just opened: the caret is in it, at the end of its draft. */
  focusOnMount?: boolean;
};

const DRAFT_PREFIX = "perch.draft.";

function readDraft(key: string): string {
  try {
    return globalThis.localStorage?.getItem(DRAFT_PREFIX + key) ?? "";
  } catch {
    return "";
  }
}

function writeDraft(key: string, value: string): void {
  try {
    if (value) globalThis.localStorage?.setItem(DRAFT_PREFIX + key, value);
    else globalThis.localStorage?.removeItem(DRAFT_PREFIX + key);
  } catch {
    // storage unavailable: the draft lives in the textarea only
  }
}

const SENDING_PREFIX = "perch.sending.";

/**
 * The key of a place for one person: a browser may be somebody else's next, and what one of them had
 * not sent is nothing to the other.
 */
export function draftKeyOf(userId: string, place: string): string {
  return `${userId}/${place}`;
}

/**
 * Takes this person's drafts out of the browser, for when they sign out. The ones that are nobody's,
 * from before a draft had an owner, go as well.
 */
export function forgetDrafts(userId: string): void {
  try {
    const { localStorage: storage } = globalThis;
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "");
    for (const key of keys) {
      const prefix = [DRAFT_PREFIX, SENDING_PREFIX].find((one) => key.startsWith(one));
      if (!prefix) continue;
      const place = key.slice(prefix.length);
      if (place.startsWith(`${userId}/`) || !place.includes("/")) storage.removeItem(key);
    }
  } catch {
    // storage unavailable: nothing was kept in it
  }
}

/** What has been sent from a place and not been answered yet, oldest first. */
function readSending(key: string): string[] {
  try {
    const kept: unknown = JSON.parse(globalThis.localStorage?.getItem(SENDING_PREFIX + key) ?? "");
    return Array.isArray(kept) ? kept.filter((one): one is string => typeof one === "string") : [];
  } catch {
    return [];
  }
}

function writeSending(key: string, texts: readonly string[]): void {
  try {
    if (texts.length > 0) {
      globalThis.localStorage?.setItem(SENDING_PREFIX + key, JSON.stringify(texts));
    } else globalThis.localStorage?.removeItem(SENDING_PREFIX + key);
  } catch {
    // storage unavailable: a page closed before the answer loses it, as it would a draft
  }
}

/** This page's own sends still waiting for an answer, by place. The rest of storage's are orphans. */
const onTheirWay = new Map<string, string[]>();

function sendStarted(key: string, text: string): void {
  onTheirWay.set(key, [...(onTheirWay.get(key) ?? []), text]);
  writeSending(key, [...readSending(key), text]);
}

function sendAnswered(key: string, text: string): void {
  const without = (texts: string[]) => texts.filter((_, index) => index !== texts.indexOf(text));
  const left = without(onTheirWay.get(key) ?? []);
  if (left.length > 0) onTheirWay.set(key, left);
  else onTheirWay.delete(key);
  writeSending(key, without(readSending(key)));
}

function joined(...texts: string[]): string {
  return texts.filter(Boolean).join("\n\n");
}

/** What a box starts with: sends whose page went away before the answer, and then the draft. */
function waitingAt(key: string): string {
  const mine = [...(onTheirWay.get(key) ?? [])];
  const orphans = readSending(key).filter((text) => {
    const index = mine.indexOf(text);
    if (index >= 0) mine.splice(index, 1);
    return index < 0;
  });
  return joined(...orphans, readDraft(key));
}

/** The boxes on screen, by place: where a refused message goes back to. */
const boxes = new Map<string, (refused: string, focus: boolean) => void>();

/**
 * Puts words back where they were typed: in that place's box, or in its draft when it has gone. With
 * `focus` the caret goes with them, for somebody who asked for them back to go on writing.
 */
export function putBack(draftKey: string, text: string, how: { focus?: boolean } = {}): void {
  const box = boxes.get(draftKey);
  if (box) box(text, how.focus ?? false);
  else writeDraft(draftKey, joined(text, readDraft(draftKey)));
}

/**
 * The `@name` or `#name` the caret is inside, if any. A trigger only counts at the start of a word,
 * so an email address is not a mention and a fragment identifier is not a channel. What is typed may
 * be a name, in whatever letters it is written with; what goes into the text is the handle.
 */
export function mentionAt(
  text: string,
  caret: number,
): { start: number; query: MentionQuery } | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s(])([@#])([\p{L}\p{M}\p{N}._-]*)$/u.exec(before);
  if (!match) return null;
  const trigger = match[2] as "@" | "#";
  const typed = match[3] ?? "";
  return {
    start: caret - typed.length - 1,
    query: { trigger, text: typed.toLowerCase() },
  };
}

export function Composer(props: ComposerProps) {
  const [text, setText] = useState(() => waitingAt(props.draftKey));
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const id = useId();
  /** What the caret is in the middle of typing, and which of the offers is highlighted. */
  const [mention, setMention] = useState<{ start: number; query: MentionQuery } | null>(null);
  const [active, setActive] = useState(0);
  const suggestions = mention && props.suggest ? props.suggest(mention.query).slice(0, 8) : [];
  const open = suggestions.length > 0;

  // The box moved somewhere else (another thread, another chat) without being remounted: that
  // place's own draft comes with it, and what was being typed stays where it was typed. Set while
  // rendering, so the effect below never writes one place's text under another's key.
  const [place, setPlace] = useState(props.draftKey);
  if (place !== props.draftKey) {
    setPlace(props.draftKey);
    setText(waitingAt(props.draftKey));
    setMention(null);
  }

  useEffect(() => {
    writeDraft(place, text);
  }, [place, text]);

  useEffect(() => {
    // The orphans are in the box now, and so in the draft; only this page's own are still waited for.
    writeSending(place, onTheirWay.get(place) ?? []);
    const giveBack = (refused: string, focus: boolean) => {
      setText((current) => joined(refused, current));
      if (focus) textareaRef.current?.focus();
    };
    boxes.set(place, giveBack);
    return () => {
      if (boxes.get(place) === giveBack) boxes.delete(place);
    };
  }, [place]);

  /**
   * Where the caret goes once the text it belongs to is on screen. Placed in a layout effect, right
   * after React writes the new value and before the next key is handled: a frame later, a key typed
   * in between would already have landed at the old caret (the end of the box).
   */
  const caretAfterRender = useRef<{ start: number; end: number } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs for the text it was set with
  useLayoutEffect(() => {
    const wanted = caretAfterRender.current;
    const el = textareaRef.current;
    if (!wanted || !el) return;
    caretAfterRender.current = null;
    el.focus();
    el.setSelectionRange(wanted.start, wanted.end);
  }, [text]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever the text changes
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const send = useCallback(async () => {
    const value = text.trim();
    if ((!value && !props.hasAttachments) || props.attaching || props.disabled) return;
    const from = place;
    if (value) sendStarted(from, value);
    // The draft goes here as well as in the effect: sending may move the box to another place.
    writeDraft(from, "");
    setText("");
    try {
      await props.onSend(value);
      if (value) sendAnswered(from, value);
    } catch {
      // Refused (the owner says why): what was typed comes back in front of what is there now. It
      // comes back where it was typed, which may no longer be where the box is.
      if (!value) return;
      sendAnswered(from, value);
      putBack(from, value);
    }
  }, [text, place, props.disabled, props.hasAttachments, props.attaching, props.onSend]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when it opens
  useEffect(() => {
    if (!props.focusOnMount) return;
    const el = textareaRef.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);

  /** Puts the token in place of what was typed, and leaves a space after it. */
  const accept = useCallback(
    (suggestion: Suggestion) => {
      if (!mention) return;
      const el = textareaRef.current;
      const caret = el ? el.selectionStart : text.length;
      const next = `${text.slice(0, mention.start)}${suggestion.insert} ${text.slice(caret)}`;
      const at = mention.start + suggestion.insert.length + 1;
      caretAfterRender.current = { start: at, end: at };
      setText(next);
      setMention(null);
      setActive(0);
    },
    [mention, text],
  );

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // While the list is open it takes the keys that drive a list, and nothing else changes.
    if (open) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive((index) => (index + 1) % suggestions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive((index) => (index - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const chosen = suggestions[active] ?? suggestions[0];
        if (chosen) {
          event.preventDefault();
          accept(chosen);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMention(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    } else if (event.key === "Escape" && props.running) {
      event.preventDefault();
      props.onCancel?.();
    } else if (event.key === "ArrowUp" && text === "" && !event.shiftKey && props.onEditLast) {
      event.preventDefault();
      props.onEditLast();
    }
  }

  /** A picture on the clipboard is attached. Copied words come with a picture of themselves at times. */
  function onPaste(event: ClipboardEvent) {
    const files = [...event.clipboardData.files];
    if (!props.onAttach || files.length === 0 || event.clipboardData.getData("text/plain")) return;
    event.preventDefault();
    props.onAttach(files);
  }

  function onDrop(event: DragEvent) {
    const files = [...event.dataTransfer.files];
    if (!props.onAttach || files.length === 0) return;
    event.preventDefault();
    props.onAttach(files);
  }

  function wrap(before: string, after = before) {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = text.slice(start, end);
    const next = `${text.slice(0, start)}${before}${selected}${after}${text.slice(end)}`;
    caretAfterRender.current = { start: start + before.length, end: end + before.length };
    setText(next);
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void send();
  }

  return (
    <form
      onSubmit={onSubmit}
      // Anywhere else in the page a browser opens the file instead of it.
      onDragOver={props.onAttach ? (event) => event.preventDefault() : undefined}
      onDrop={onDrop}
      aria-label={props.label ?? t("ui.composer")}
      className={cn(
        "flex flex-col gap-1 rounded-lg border border-border bg-surface p-2",
        props.className,
      )}
    >
      <div role="toolbar" aria-label={t("ui.formatting")} className="flex items-center gap-1">
        <IconButton label={t("ui.bold")} size="compact" onClick={() => wrap("**")}>
          <Bold className="size-4" aria-hidden="true" />
        </IconButton>
        <IconButton label={t("ui.italic")} size="compact" onClick={() => wrap("_")}>
          <Italic className="size-4" aria-hidden="true" />
        </IconButton>
        <IconButton label={t("ui.code")} size="compact" onClick={() => wrap("`")}>
          <Code className="size-4" aria-hidden="true" />
        </IconButton>
      </div>
      <textarea
        ref={textareaRef}
        id={`${id}-text`}
        aria-label={props.placeholder ?? t("ui.composerPlaceholder")}
        placeholder={props.placeholder ?? t("ui.composerPlaceholder")}
        value={text}
        rows={1}
        disabled={props.disabled}
        onChange={(event) => {
          setText(event.target.value);
          if (event.target.value) props.onTyping?.();
          setActive(0);
          setMention(
            props.suggest ? mentionAt(event.target.value, event.target.selectionStart) : null,
          );
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => setMention(null)}
        // The textarea stays a textbox — it is one, and every caller finds it by that role. The
        // mention list is announced the way a comment box announces one: the active option is
        // named here, and the list itself is a listbox that comes and goes.
        aria-controls={`${id}-mentions`}
        {...(open && suggestions[active] ? { "aria-activedescendant": `${id}-m${active}` } : {})}
        className="max-h-60 min-h-9 w-full resize-none bg-transparent px-1 py-1.5 font-sans text-md text-fg outline-none placeholder:text-fg-subtle"
      />
      <div
        id={`${id}-mentions`}
        role="listbox"
        aria-label={t("ui.mentions")}
        hidden={!open}
        className="max-h-56 overflow-auto rounded-md border border-border bg-surface"
      >
        {suggestions.map((suggestion, index) => (
          <div
            key={suggestion.id}
            id={`${id}-m${index}`}
            role="option"
            // The caret never leaves the textarea: the active option is named from there, and this
            // is focusable only so that the option is a legal one.
            tabIndex={-1}
            aria-selected={index === active}
            className={cn(
              "flex cursor-pointer items-baseline gap-2 px-2 py-1 text-md",
              index === active && "bg-accent-soft text-accent",
            )}
            // The textarea keeps the focus, so the pick happens before the blur closes the list.
            onMouseDown={(event) => {
              event.preventDefault();
              accept(suggestion);
            }}
          >
            <span className="truncate">{suggestion.label}</span>
            {suggestion.hint ? (
              <span className="truncate text-sm text-fg-muted">{suggestion.hint}</span>
            ) : null}
          </div>
        ))}
      </div>
      {props.attachments}
      <div className="flex items-center gap-1">
        {props.onAttach ? (
          <>
            <input
              ref={fileRef}
              type="file"
              multiple
              className="sr-only"
              data-testid="attach"
              tabIndex={-1}
              aria-label={t("ui.attach")}
              onChange={(event) => {
                const files = [...(event.target.files ?? [])];
                event.target.value = "";
                if (files.length > 0) props.onAttach?.(files);
              }}
            />
            <IconButton
              label={t("ui.attach")}
              size="compact"
              onClick={() => fileRef.current?.click()}
            >
              <Paperclip className="size-4" aria-hidden="true" />
            </IconButton>
          </>
        ) : null}
        <span className="ml-auto text-sm text-fg-subtle">
          <span className="max-md:hidden">{t("ui.composerHint")}</span>
        </span>
        {props.running ? (
          <Button variant="danger" size="compact" onClick={props.onCancel}>
            {t("ui.cancelTurn")}
          </Button>
        ) : (
          <Button
            type="submit"
            variant="primary"
            size="compact"
            disabled={
              props.disabled ||
              props.attaching ||
              (text.trim().length === 0 && !props.hasAttachments)
            }
            aria-label={t("ui.send")}
          >
            <Send className="size-4" aria-hidden="true" />
            {t("ui.send")}
          </Button>
        )}
      </div>
    </form>
  );
}
