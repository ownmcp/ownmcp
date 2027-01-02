import { Schema } from "effect";
import { Charge, Invalidates, PageAddress } from "./page.ts";
import { Name, QueryEntry, StateName } from "./values.ts";

const Css = Schema.NonEmptyString;

const Comparison = Schema.Union([Schema.Struct({ field: Schema.String, input: Schema.String }), Schema.Struct({ field: Schema.String, equal: Schema.Json })]);
export type Comparison = typeof Comparison.Type;

const Target = Schema.Struct({
  compare: Schema.NonEmptyArray(Comparison),
  to: Schema.optionalKey(Schema.String),
});
export type Target = typeof Target.Type;

const End = Schema.Union([
  Schema.Struct({ field: Schema.String, equal: Schema.NonEmptyArray(Schema.Json), state: StateName }),
  Schema.Struct({ field: Schema.String, present: Schema.Literal(true), state: StateName }),
]);
export type End = typeof End.Type;

const Live = Schema.Struct({
  operation: Name,
  row: Schema.optionalKey(Schema.Struct({ field: Schema.String, input: Schema.String, none: StateName })),
  others: Schema.optionalKey(
    Schema.Struct({ list: Schema.String, id: Schema.String, name: Schema.String }).annotate({
      description: "The live field with everybody in a conversation. The engine takes out the signed-in person by id and adds the live fields others, the names of the rest, and othersCount. With one person left, it adds otherId and otherName. Without the signed-in person in the list, nothing is sent.",
    }),
  ),
  targets: Schema.NonEmptyArray(Target).annotate({
    description: "The ways to name who or what the change reaches. The change is sent only if every comparison of one of them holds. Texts are compared without letter case and surrounding space. An array of the input holds if the live value has each of its entries.",
  }),
  ends: Schema.optionalKey(Schema.NonEmptyArray(End).annotate({ description: "Values of the live read that end the call with a state of its own, and the change is not sent." })),
});
export type Live = typeof Live.Type;

export const WriteTask = Schema.Struct({
  kind: Schema.Literal("write"),
  live: Schema.optionalKey(Live),
  write: Name,
  message: Schema.optionalKey(
    Schema.Struct({ text: Schema.String, read: Schema.String }).annotate({ description: "text is the input field with the message, and read is the tool that shows the conversation. Each target names in to the live field with the recipient." }),
  ),
  undo: Schema.optionalKey(Schema.NonEmptyString),
});
export type WriteTask = typeof WriteTask.Type;

const Element = Schema.Struct({ select: Css, text: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)) });
export type Element = typeof Element.Type;

const DiscardStep = Schema.Union([Element, Schema.Struct({ key: Schema.Literal("Escape") })]);

const Dialog = Schema.Struct({
  shadow: Schema.optionalKey(Css.annotate({ description: "The element whose open shadow root holds the form." })),
  form: Css,
  question: Css.annotate({ description: "The element around one question. A visible field of the form outside every question is a question too, with its own label." }),
  label: Schema.optionalKey(Schema.NonEmptyArray(Css)),
  suggestion: Css,
  next: Element,
  submit: Element,
  discard: Schema.NonEmptyArray(DiscardStep).annotate({ description: "The steps that close the form without a change: an element that is pressed, or the key Escape." }),
  uncheck: Schema.optionalKey(Schema.Struct({ select: Css, unless: Schema.String })),
});
export type Dialog = typeof Dialog.Type;

const Row = Schema.Struct({ select: Css, link: Schema.String });

export const Press = Schema.Struct({
  ...PageAddress,
  language: Schema.String.check(Schema.isPattern(/^[a-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/u)).annotate({
    description: "The language of the texts that are pressed, such as en. It takes a page in en and in each kind of it, such as en-US. On a page in another language the call ends before the first press.",
  }),
  effect: Schema.Literals(["read", "write"]),
  needed: Schema.optionalKey(Schema.NonEmptyArray(Schema.String).annotate({ description: "The paths of the requests to the page's own origin that bring what is pressed, * for one whole segment. A redirected request counts by its first address. Only these hold the press and its proof, besides scripts until loaded. A change that still runs holds the proof too. Without them, all fetches of the page's own origin count." })),
  repeatable: Schema.optionalKey(Schema.Literal(true)),
  row: Schema.optionalKey(Row),
  compare: Schema.optionalKey(Schema.NonEmptyArray(Schema.Struct({ select: Css, input: Schema.String }))),
  ends: Schema.optionalKey(Schema.NonEmptyArray(Schema.Struct({ ...Element.fields, state: StateName }))),
  open: Schema.NonEmptyArray(Element),
  form: Schema.optionalKey(Schema.Struct({ answers: Schema.optionalKey(Schema.String), dialogs: Schema.NonEmptyArray(Dialog) })),
  submit: Schema.optionalKey(Element),
  invalidates: Schema.optionalKey(Invalidates.annotate({ description: "What the change makes stale in the store: an entity and the input field with its key. It counts from the moment the change is sent, so an unclear outcome makes it stale too." })),
  proof: Schema.optionalKey(
    Schema.Struct({
      path: Schema.String,
      query: Schema.optionalKey(Schema.Array(QueryEntry)),
      shows: Schema.Union([Element, Schema.Struct({ row: Row })]),
    }),
  ),
  ...Charge,
});
export type Press = typeof Press.Type;

export const takesLanguage = ({ language }: Pick<Press, "language">, page: string) => `${page.trim()}-`.toLowerCase().startsWith(`${language}-`.toLowerCase());

export const pressStates = ({ effect, ends, form }: Press): ReadonlyArray<string> => ["done", ...new Set(ends?.map(({ state }) => state)), ...(effect === "write" && form !== undefined ? ["needs_answers"] : [])];

export const PressTask = Schema.Struct({ kind: Schema.Literal("press"), press: Name, read: Schema.optionalKey(Schema.String.annotate({ description: "The tool that shows whether the change arrived. An answer after a lost reply names it." })), undo: Schema.optionalKey(Schema.NonEmptyString) });
export type PressTask = typeof PressTask.Type;

export const answerProblems = ["missing", "not_named", "unknown_field", "unknown_option"] as const;

export const FormField = Schema.Struct({
  label: Schema.String,
  kind: Schema.Literals(["text", "number", "choice", "choices", "suggestion", "checkbox"]),
  required: Schema.Boolean,
  value: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  problem: Schema.optionalKey(Schema.Literals(answerProblems)),
});
export type FormField = typeof FormField.Type;

export const PressRead = Schema.Struct({ state: StateName, fields: Schema.optionalKey(Schema.Array(FormField)) });
export type PressRead = typeof PressRead.Type;

const folded = (text: string) => text.normalize("NFKC").trim().replaceAll(/\s+/gu, " ").toLowerCase();
const same = (left: Schema.Json, right: Schema.Json): boolean => (typeof left === "string" && typeof right === "string" ? folded(left) === folded(right) : JSON.stringify(left) === JSON.stringify(right));

type Values = { readonly [name: string]: Schema.Json };
const own = (values: Values, name: string) => (Object.hasOwn(values, name) ? values[name] : undefined);

const holds = (comparison: Comparison, live: Values, input: Values) => {
  const seen = own(live, comparison.field);
  const wanted = "input" in comparison ? own(input, comparison.input) : comparison.equal;
  if (seen === undefined || seen === null || wanted === undefined || wanted === null) return false;
  const named = (entry: Schema.Json) => !("input" in comparison) || typeof entry !== "string" || folded(entry) !== "";
  if (!Array.isArray(wanted)) return named(wanted) && same(seen, wanted);
  return wanted.length > 0 && Array.isArray(seen) && wanted.every((entry: Schema.Json) => named(entry) && seen.some((item: Schema.Json) => same(item, entry)));
};

const inputsOf = ({ compare }: Target) => compare.flatMap((comparison) => ("input" in comparison ? [comparison.input] : []));

export const targetOf = ({ targets }: Pick<Live, "targets">, live: Values, input: Values): Target | undefined => {
  const given = new Set(targets.flatMap(inputsOf).filter((name) => (own(input, name) ?? null) !== null));
  return targets.find((target) => target.compare.every((comparison) => holds(comparison, live, input)) && given.size === new Set(inputsOf(target)).size);
};

export const rowsOf = ({ row }: Pick<Live, "row">, live: ReadonlyArray<Values>, input: Values): ReadonlyArray<Values> => (row === undefined ? live : live.filter((found) => holds({ field: row.field, input: row.input }, found, input)));

export const otherFields = ["others", "othersCount", "otherId", "otherName"] as const;

export const withOthers = ({ others }: Pick<Live, "others">, live: Values, subject: string | undefined): Values | undefined => {
  if (others === undefined) return live;
  const listed = own(live, others.list);
  const people = Array.isArray(listed) ? (listed as ReadonlyArray<Schema.Json>).filter((person): person is Values => typeof person === "object" && person !== null && !Array.isArray(person)) : [];
  const rest = people.filter((person) => own(person, others.id) !== subject);
  if (subject === undefined || rest.length === people.length) return undefined;
  const names = rest.flatMap((person) => own(person, others.name) ?? []);
  const [only, ...more] = rest;
  const [otherId, otherName] = only === undefined || more.length > 0 ? [] : [own(only, others.id), own(only, others.name)];
  return { ...live, others: names, othersCount: rest.length, ...(otherId === undefined ? {} : { otherId }), ...(otherName === undefined ? {} : { otherName }) };
};

export const sentInput = ({ message }: Pick<WriteTask, "message">, input: Values): Values | undefined => {
  const text = message === undefined ? undefined : own(input, message.text);
  if (message === undefined || typeof text !== "string") return input;
  const sent = text.normalize("NFC").trim();
  return sent === "" ? undefined : { ...input, [message.text]: sent };
};

export const endOf = ({ ends }: Pick<Live, "ends">, live: Values): string | undefined =>
  ends?.find((end) => {
    const seen = own(live, end.field);
    return "present" in end ? seen !== undefined && seen !== null : seen !== undefined && end.equal.some((value) => same(seen, value));
  })?.state;
