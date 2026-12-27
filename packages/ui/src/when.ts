/**
 * When something was said or answered, for a page that shows more than one day: the time alone is
 * only enough today, and the year only goes without saying this year.
 */
function dateOf(iso: string): Date | null {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function onSameDay(a: string, b: string): boolean {
  return dateOf(a)?.toDateString() === dateOf(b)?.toDateString();
}

const yearIfOther = (date: Date, now: Date): Intl.DateTimeFormatOptions =>
  date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" };

/** The time, and the day in front of it unless that is today. */
export function whenSaid(iso: string, now = new Date()): string {
  const date = dateOf(iso);
  if (!date) return "";
  const time: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString(undefined, time);
  return date.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    ...yearIfOther(date, now),
    ...time,
  });
}

/** The day itself, for the line between one and the next. */
export function dayOf(iso: string, now = new Date()): string {
  const date = dateOf(iso);
  if (!date) return "";
  return date.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    ...yearIfOther(date, now),
  });
}

/** All of it, for whoever asks: a title, and what a reader is told. */
export function exactly(iso: string): string {
  return dateOf(iso)?.toLocaleString(undefined, { dateStyle: "full", timeStyle: "medium" }) ?? "";
}
