import { Schema } from "effect";
import { stoppedText } from "./pages/lines.ts";
import { Unread } from "./registration-reads.ts";
import { isLocked, loadingText, unreadTitle } from "./registration-words.ts";

export const Counted = Schema.Union([Schema.Struct({ count: Schema.Number }), Unread]);

export type Counted = typeof Counted.Type;

export type CountedLine = { readonly value: string | null; readonly text: string | null; readonly leads: boolean };

const without = (failure: string | null) => {
  if (failure === null) return loadingText;
  return failure === stoppedText ? unreadTitle("unknown") : failure;
};

export const countedLine = (counted: Counted | null, failure: string | null): CountedLine => {
  if (counted === null) return { value: null, text: without(failure), leads: false };
  const text = failure === stoppedText ? null : failure;
  if ("count" in counted) return { value: counted.count === 0 ? "None yet" : `${counted.count}`, text, leads: counted.count > 0 };
  return isLocked(counted.unread) ? { value: "Locked", text, leads: true } : { value: null, text: text ?? unreadTitle(counted.unread), leads: true };
};
