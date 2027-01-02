import type { FormField } from "@ownmcp.dev/format/change";
import { Clock, Effect } from "effect";
import type { Looked, Wanted } from "./aim.ts";
import type { FieldSeen, FormSeen } from "./form.ts";

export type Answers = Readonly<Record<string, string>>;

export type Walked = { readonly fields: ReadonlyArray<FormField>; readonly isReady: boolean };

export type Hands<E> = {
  readonly changed: Effect.Effect<never, E>;
  readonly look: Effect.Effect<Looked | undefined, E>;
  readonly settled: Effect.Effect<Looked, E>;
  readonly pressed: (wanted: Wanted) => Effect.Effect<void, E>;
  readonly typed: (label: string, text: string) => Effect.Effect<void, E>;
  readonly chosen: (label: string, option: string) => Effect.Effect<void, E>;
  readonly left: Effect.Effect<void, E>;
  readonly kept: (form: FormSeen | undefined) => Effect.Effect<void>;
};

type Known = FieldSeen & { readonly kind: Exclude<FieldSeen["kind"], "unknown"> };

const stepWithin = 5_000;

const offeredWithin = { found: 400, none: 2_000, most: 10_000 };

const between = "100 millis";

const yesOrNo = ["yes", "no"];

const folded = (text: string) => text.normalize("NFKC").trim().replaceAll(/\s+/gu, " ").toLowerCase();

const linesOf = (text: string) => text.split("\n").filter((line) => line.trim() !== "");

const matching = (options: ReadonlyArray<string>, text: string) => options.filter((option) => folded(option) === folded(text));

const isKnown = (field: FieldSeen): field is Known => field.kind !== "unknown" && field.label !== "" && field.options?.includes("") !== true;

const isSame = ({ kind, value }: FieldSeen, answer: string) => {
  if (kind === "checkbox") return (value ?? "no") === folded(answer);
  if (kind === "number") return value !== undefined && answer.trim() !== "" ? Number(value) === Number(answer) : (value ?? "") === answer.trim();
  if (kind === "choices") return JSON.stringify(linesOf(value ?? "").map(folded).sort()) === JSON.stringify(linesOf(answer).map(folded).sort());
  return folded(value ?? "") === folded(answer);
};

const shownAs = ({ label, kind, required, value, options }: Known): FormField => ({ label, kind: kind === "list" ? "choice" : kind, required, ...(value === undefined ? {} : { value }), ...(options === undefined ? {} : { options }) });

const problemOf = ({ kind, required, value, options = [] }: Known, answer: string | undefined): Pick<FormField, "problem" | "options"> | undefined => {
  if (answer === undefined) return value !== undefined ? { problem: "not_named" } : required ? { problem: "missing" } : undefined;
  if (required && (answer.trim() === "" || (kind === "checkbox" && folded(answer) === "no"))) return { problem: "missing" };
  if (kind === "checkbox") return yesOrNo.includes(folded(answer)) ? undefined : { problem: "unknown_option", options: yesOrNo };
  if (kind === "number") return Number.isFinite(Number(answer)) ? undefined : { problem: "unknown_option" };
  if (kind === "choices") return linesOf(answer).every((line) => matching(options, line).length === 1) ? undefined : { problem: "unknown_option" };
  if (kind === "choice" || kind === "list") return matching(options, answer).length === 1 || (answer.trim() === "" && value === undefined) ? undefined : { problem: "unknown_option" };
  return undefined;
};

const isStep = (left: FormSeen, right: FormSeen) => {
  const [before, now] = [left, right].map(({ fields }) => JSON.stringify(fields.map(({ label }) => label)));
  return before === now && (left.fields.length > 0 || left.text === right.text);
};

export const walked = <E>({ changed, look, settled, pressed, typed, chosen, left, kept }: Hands<E>, answers: Answers | undefined, isKept: boolean) =>
  Effect.gen(function* () {
    const given = new Map(Object.entries(answers ?? {}).map(([label, answer]) => [folded(label), { label, answer }]));
    const isReading = answers === undefined;

    const formIn = (looked: Looked | undefined) => looked?.standing.form;
    const settledForm = Effect.flatMap(settled, (looked) => {
      const form = formIn(looked);
      return form === undefined || form.nexts + form.submits !== 1 ? changed : Effect.succeed(form);
    });
    const knownIn = (form: FormSeen): Effect.Effect<ReadonlyArray<Known>, E> => {
      const known = form.fields.filter(isKnown);
      return known.length < form.fields.length || new Set(known.map(({ label }) => folded(label))).size < known.length ? changed : Effect.succeed(known);
    };

    const picked = Effect.fnUntraced(function* (label: string, answer: string) {
      yield* typed(label, answer);
      const started = yield* Clock.currentTimeMillis;
      let [since, before, offers] = [started, "", [] as ReadonlyArray<string>];
      for (;;) {
        const looked = yield* look;
        const now = yield* Clock.currentTimeMillis;
        offers = looked?.offers ?? [];
        const shape = JSON.stringify(offers);
        if (shape !== before) since = now;
        before = shape;
        const isFound = matching(offers, answer).length === 1;
        if (now - since >= (isFound ? offeredWithin.found : offeredWithin.none) && (offers.length > 0 || now - started >= offeredWithin.most)) break;
        if (now - started >= offeredWithin.most) break;
        yield* Effect.sleep(between);
      }
      const [option, ...more] = matching(offers, answer);
      if (option !== undefined && more.length === 0) return void (yield* pressed({ as: "picks", option }));
      yield* typed(label, "");
      return offers;
    });

    const filled = Effect.fnUntraced(function* (field: Known, answer: string) {
      const { kind, label, value, options = [] } = field;
      if (isSame(field, answer)) return;
      if (kind === "text" || kind === "number") return yield* typed(label, answer.trim());
      if (kind === "suggestion") return answer.trim() === "" ? yield* typed(label, "") : yield* picked(label, answer);
      if (kind === "checkbox") return yield* pressed({ as: "fills", label });
      if (kind === "list") return yield* chosen(label, matching(options, answer)[0] ?? "");
      if (kind === "choice") return yield* pressed({ as: "fills", label, option: matching(options, answer)[0] ?? "" });
      const [now, wanted] = [value ?? "", answer].map((text) => linesOf(text).map(folded));
      for (const option of options) if (now?.includes(folded(option)) !== wanted?.includes(folded(option))) yield* pressed({ as: "fills", label, option });
    });

    const answered = Effect.fnUntraced(function* (form: FormSeen, known: ReadonlyArray<Known>) {
      const fields: Array<FormField> = [];
      const wanted: Array<string | undefined> = [];
      for (const field of known) {
        const answer = given.get(folded(field.label))?.answer;
        const problem = problemOf(field, answer);
        const offers = problem === undefined && answer !== undefined ? yield* filled(field, answer) : undefined;
        const isPicked = problem === undefined && offers === undefined;
        wanted.push(isPicked ? answer : undefined);
        fields.push(offers !== undefined ? { ...shownAs(field), problem: "unknown_option", options: offers } : { ...shownAs(field), ...(isPicked && answer !== undefined && answer.trim() !== "" ? { value: answer.trim() } : {}), ...problem });
      }
      if (!isKept && form.boxes.includes(true)) yield* pressed({ as: "unchecks" });
      yield* left;
      const after = yield* settledForm;
      const stands = after.fields.every((field, index) => {
        const [answer, before] = [wanted[index], known[index]];
        if (answer !== undefined) return isSame(field, answer);
        return fields[index]?.problem === "unknown_option" && before?.kind === "suggestion" ? field.value === undefined : field.value === before?.value;
      });
      if (!isStep(form, after) || !stands || (!isKept && after.boxes.includes(true))) return yield* changed;
      return { fields, form: after };
    });

    const gone = Effect.fnUntraced(function* (form: FormSeen) {
      yield* kept(form);
      yield* pressed({ as: "goes" });
      yield* kept(undefined);
      const started = yield* Clock.currentTimeMillis;
      for (let now = started; now - started < stepWithin; now = yield* Clock.currentTimeMillis) {
        const next = formIn(yield* look);
        if (next !== undefined && !isStep(form, next)) break;
        yield* Effect.sleep(between);
      }
      const next = yield* settledForm;
      return isStep(form, next) ? undefined : next;
    });

    const all: Array<FormField> = [];
    const problems = () => all.some(({ problem }) => problem !== undefined);
    for (let form: FormSeen | undefined = yield* settledForm; form !== undefined; ) {
      const known = yield* knownIn(form);
      if (known.some(({ label }) => all.some((field) => folded(field.label) === folded(label)))) return yield* changed;
      const step: { readonly fields: ReadonlyArray<FormField>; readonly form: FormSeen } = isReading ? { fields: known.map(shownAs), form } : yield* answered(form, known);
      all.push(...step.fields);
      if (step.form.submits === 1) {
        const unknown = isReading ? [] : [...given].flatMap(([label, { label: own }]): ReadonlyArray<FormField> => (all.some((field) => folded(field.label) === label) ? [] : [{ label: own, kind: "text", required: false, problem: "unknown_field" }]));
        all.push(...unknown);
        yield* kept(step.form);
        return { fields: all, isReady: !problems() } satisfies Walked;
      }
      const isOpen = isReading ? step.fields.some(({ required, value }) => required && value === undefined) : step.fields.some(({ required, problem, value }) => required && (problem === "missing" || (problem === "unknown_option" && value === undefined)));
      form = isOpen ? undefined : yield* gone(step.form);
    }
    return isReading || problems() ? ({ fields: all, isReady: false } satisfies Walked) : yield* changed;
  });
