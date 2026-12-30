import type { AssistantArrival } from "@ownmcp.dev/actions/control";
import type { NamedRegistration } from "@ownmcp.dev/contracts/grant";
import { unnamed } from "./tailscale-route/issuer/registration.ts";

const nameCharacters = 60;

const spaces = /[\s\p{Cc}\p{Z}]+/gu;

const unseen = /(?![\u200c\u200d\ufe0e\ufe0f])[\p{Bidi_Control}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}]/gu;

const quotes = /[“”„‟]/gu;

const blank = /^[\p{Default_Ignorable_Code_Point}\p{Z}\u2800]*$/u;

const rightToLeft = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

const charactersOf = (text: string) => {
  try {
    return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), ({ segment }) => segment);
  } catch {
    return Array.from(text);
  }
};

const shownName = (name: string) => {
  const plain = name.toWellFormed().replaceAll(unseen, "").replaceAll(quotes, '"').replaceAll(spaces, " ").trim();
  if (blank.test(plain)) return unnamed;
  const characters = charactersOf(plain);
  const line = characters.length > nameCharacters ? `${characters.slice(0, nameCharacters - 1).join("").trimEnd()}…` : characters.join("");
  return rightToLeft.test(line) ? `\u2068${line}\u2069` : line;
};

export const arrivalOf = ({ clientId, name }: NamedRegistration): AssistantArrival => ({
  assistant: clientId,
  link: `ownmcp://assistants/${clientId}`,
  title: "A new assistant signed in",
  text: `“${shownName(name)}” can use all your accounts. Not you? Open this to remove it.`,
});
