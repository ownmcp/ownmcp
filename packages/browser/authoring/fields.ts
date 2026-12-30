import { Effect } from "effect";
import type { Drawn } from "./drawn.ts";
import type { Matching } from "./matching.ts";

const withoutText = new Set(["checkbox", "color", "hidden", "image", "radio", "range"]);

const buttons = new Set(["button", "reset", "submit"]);

const passwordWords = new Set(["current-password", "new-password"]);

const secretWords = new Set(["one-time-code", "cc-number", "cc-csc"]);

const optionsIn = (drawn: Drawn): ReadonlyMap<number, ReadonlyArray<string>> => {
  const written = new Map<number, string>();
  for (let node = 0; node < drawn.names.length; node += 1) if (drawn.name(node) === "#text") written.set(drawn.parent(node), (written.get(drawn.parent(node)) ?? "") + drawn.written(node));
  const options = new Map<number, Array<string>>();
  const selects = new Map<number, number>();
  for (let node = 0; node < drawn.names.length; node += 1) {
    const name = drawn.name(node);
    const select = name === "select" ? node : selects.get(drawn.parent(node));
    if (select === undefined) continue;
    selects.set(node, select);
    const texts = options.get(select) ?? [];
    options.set(select, texts);
    if (name === "option" || name === "optgroup") texts.push(name === "option" ? (written.get(node) ?? "") : "", drawn.attribute(node, "label") ?? "");
  }
  return options;
};

export interface Field {
  readonly value: string;
  readonly texts: ReadonlyArray<string>;
  readonly isDotted: boolean;
  readonly isPassword: boolean;
  readonly isMeant: boolean;
  readonly labels: ReadonlyArray<string>;
}

export const fieldsIn = (drawn: Drawn): ((node: number) => Field | undefined) => {
  const options = optionsIn(drawn);
  return (node) => {
    const [name, type] = [drawn.name(node), (drawn.attribute(node, "type") ?? "").toLowerCase()];
    if ((name !== "input" && name !== "textarea" && name !== "select") || (name === "input" && withoutText.has(type))) return undefined;
    const value = name === "select" ? "" : (drawn.value(node) ?? drawn.attribute(node, "value") ?? "");
    const words = (drawn.attribute(node, "autocomplete") ?? "").toLowerCase().split(/\s+/u);
    const isDotted = name === "input" && type === "password";
    const isButton = name === "input" && buttons.has(type);
    return {
      value,
      texts: [value, drawn.attribute(node, "placeholder") ?? "", ...(options.get(node) ?? [])],
      isDotted,
      isPassword: isDotted || words.some((word) => passwordWords.has(word)),
      isMeant: words.some((word) => secretWords.has(word)),
      labels: isButton ? [] : [drawn.attribute(node, "name") ?? "", drawn.attribute(node, "id") ?? "", (drawn.attribute(node, "aria-label") ?? "").replace(/\s+/gu, "")],
    };
  };
};

export const isSecretField = ({ value, isPassword, isMeant, labels }: Field, { isSecretName }: Matching) =>
  isPassword || isMeant ? Effect.succeed(true) : Effect.map(Effect.forEach(labels, (label) => isSecretName(label, value)), (found) => found.includes(true));
