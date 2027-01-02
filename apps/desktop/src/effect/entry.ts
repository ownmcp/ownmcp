import { PhoneNumber, type SignInStep, StepCutoff, StepField, StepId, StepPlace } from "@ownmcp.dev/contracts/connect";
import { Effect, Redacted, Schema } from "effect";
import { Command, Component, Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import { timeOf } from "./catalog.ts";
import { connectCopy, entryCopy } from "./connect-copy.ts";
import { isRunning, type Known, shownSignIn, type SignIn } from "./connecting.ts";
import { frame } from "./frame.ts";
import { Button } from "./ui/button.ts";
import { Icon } from "./ui/icon.ts";
import { EyeIcon, EyeOffIcon, LockOpenIcon } from "./ui/icons.ts";
import { Input } from "./ui/input.ts";
import { Label } from "./ui/label.ts";
import { cn } from "./ui/utils.ts";

const Typed = Schema.Redacted(Schema.String);

export const Entry = Schema.Struct({
  attempt: Schema.String,
  step: StepId,
  kind: Schema.Literals(["input", "unlock"]),
  place: StepPlace,
  fields: Schema.NonEmptyArray(StepField),
  cutoff: Schema.toType(StepCutoff),
  state: Schema.Literals(["open", "over", "again"]),
  typed: Schema.Record(Schema.String, Typed),
  red: Schema.Array(Schema.String),
  told: Schema.NullOr(Schema.String),
  readable: Schema.Boolean,
  sending: Schema.Boolean,
});

export type Entry = typeof Entry.Type;

type Asking = Extract<SignInStep, { readonly kind: "input" | "unlock" }>;

export type Values = Readonly<Record<string, Redacted.Redacted<string>>>;

const asksIn = (step: SignInStep): Asking | undefined => (step.kind === "input" || step.kind === "unlock" ? step : undefined);

const international = (typed: string) =>
  typed
    .normalize("NFKC")
    .replaceAll("(0)", "")
    .replace(/[\s().\p{Pd}\p{Cf}]/gu, "")
    .replace(/^00/, "+")
    .replace(/^(\+?[0-9]{1,8})\/(?=[^\/]*$)/, "$1");

const begun = (typed: string) => international(typed).replace(/[^0-9+]/gu, "");

const digitsOf = (typed: string, length: number) => typed.normalize("NFKC").replace(/[^0-9]/gu, "").slice(0, length);

const isSlotted = (field: StepField): field is StepField & { readonly length: number } => field.kind === "code" && field.length !== undefined;

const isHidden = ({ kind, secret }: StepField) => secret || kind === "password" || kind === "pin";

const isLasting = ({ kind }: StepField) => kind === "phone" || kind === "user_name";

const textIn = ({ typed }: Pick<Entry, "typed">, { name }: StepField) => Redacted.value(typed[name] ?? Redacted.make(""));

const valueOf = (field: StepField, typed: string) => {
  if (field.kind === "phone") return international(typed);
  return field.kind === "user_name" || field.kind === "code" ? typed.trim() : typed;
};

const isPhoneNumber = Schema.is(PhoneNumber);

const lackOf = (field: StepField, typed: string): string | null => {
  const value = valueOf(field, typed);
  if (field.kind === "phone") {
    if (!begun(typed).startsWith("+") || value === "+") return connectCopy.startWithPlus;
    return isPhoneNumber(value) ? null : connectCopy.checkNumber;
  }
  if (value === "") return entryCopy.empty(field);
  return isSlotted(field) && value.length < field.length ? entryCopy.allDigits(field.length) : null;
};

const secretsOf = (fields: Entry["fields"]) => fields.filter(isHidden);

const without = (typed: Values, dropped: ReadonlyArray<StepField>): Values => Object.fromEntries(Object.entries(typed).filter(([name]) => !dropped.some((field) => field.name === name)));

const refusalOf = (site: string, fields: Entry["fields"], typed: Values) => {
  const forgotten = secretsOf(fields).find((field) => textIn({ typed }, field) === "");
  return forgotten === undefined ? entryCopy.refused(site, fields) : entryCopy.refusedAgain(site, forgotten);
};

const askedIn = ({ step }: SignIn) => (step._tag === "Stepping" ? asksIn(step.step) : undefined);

const isNumber = (fields: Entry["fields"]) => fields.every(({ kind }) => kind === "phone");

const asksCode = ({ fields }: Entry) => fields.some(({ kind }) => kind === "code");

const ranOut = (entry: Entry): Entry => ({
  ...entry,
  state: "over",
  red: [],
  told: entry.cutoff.source === "provider" ? entryCopy.expired(timeOf(entry.cutoff.at)) : entryCopy.tookTooLong,
  readable: false,
  sending: false,
});

const closed = (known: Known, entry: Entry, siteOf: (integration: string) => string): Entry | null => {
  if (entry.state !== "open") return entry.state === "over" ? entry : null;
  const secrets = secretsOf(entry.fields);
  if (secrets.length === 0) return entry;
  const typed = without(entry.typed, secrets);
  const held = known.signIns.find(({ attempt }) => attempt === entry.attempt);
  const asks = held === undefined ? undefined : askedIn(held);
  const refused = held !== undefined && asks?.id === entry.step && asks.refused === true && entry.told !== null;
  return { ...entry, readable: false, typed, red: refused ? entry.red : [], told: refused ? refusalOf(siteOf(held.integration), entry.fields, typed) : null };
};

export const entryIn = (known: Known, former: Entry | null, siteOf: (integration: string) => string): Entry | null => {
  if (known.screen === null) return former === null ? null : closed(known, former, siteOf);
  const held = shownSignIn(known);
  if (held === null) return null;
  const { attempt, integration, step } = held;
  const repeats = former?.state === "again";
  const kept = repeats || former?.attempt === attempt ? former : null;
  const asks = askedIn(held);
  if (asks === undefined || attempt === null || step._tag !== "Stepping") {
    if (repeats) return isRunning(held) ? kept : null;
    return kept?.state === "open" && step._tag === "Expired" ? ranOut(kept) : kept;
  }
  if (!repeats && kept?.step === asks.id) return kept;
  const { id, kind, place, fields } = asks;
  const refused = asks.refused === true;
  const typed = kept === null ? {} : without(kept.typed, refused ? [] : kept.fields.filter((field) => !isLasting(field)));
  const again = repeats && !isNumber(former.fields) && isNumber(fields) && fields.every((field) => textIn({ typed }, field) !== "");
  return { attempt, step: id, kind, place, fields, cutoff: step.cutoff, state: again ? "again" : "open", typed, readable: false, sending: false, red: refused ? fields.map(({ name }) => name) : [], told: refused ? refusalOf(siteOf(integration), fields, typed) : null };
};

export const typed = (entry: Entry, name: string, text: Redacted.Redacted<string>): Entry => {
  const field = entry.fields.find((one) => one.name === name);
  if (field === undefined) return entry;
  return { ...entry, red: [], told: null, typed: { ...entry.typed, [name]: isSlotted(field) ? Redacted.make(digitsOf(Redacted.value(text), field.length)) : text }, readable: entry.readable && Redacted.value(text) !== "" };
};

export const turned = (entry: Entry): Entry => ({ ...entry, readable: !entry.readable });

export const repeated = (entry: Entry): Entry => ({ ...entry, state: "again", told: null });

export const submitted = (entry: Entry): { readonly entry: Entry; readonly values: Values | null } => {
  const lacking = entry.fields.flatMap((field) => {
    const told = lackOf(field, textIn(entry, field));
    return told === null ? [] : [{ name: field.name, told }];
  });
  const [first] = lacking;
  if (first !== undefined) return { entry: { ...entry, state: "open", red: [first.name], told: first.told }, values: null };
  const values = Object.fromEntries(entry.fields.map((field) => [field.name, Redacted.make(valueOf(field, textIn(entry, field)))]));
  return { entry: { ...entry, state: "open", red: [], told: null, readable: false, sending: true }, values };
};

export const unsent = (entry: Entry): Entry => ({ ...entry, sending: false, red: entry.fields.map(({ name }) => name), told: connectCopy.unsent });

const hintOf = (entry: Entry) => {
  const [field] = entry.fields;
  if (field.kind !== "phone") return null;
  const start = begun(textIn(entry, field));
  return start === "" || start.startsWith("+") ? null : connectCopy.startWithPlus;
};

const inputOf = (index: number) => `step-field-${index}`;

const noteId = "step-note";

export const againId = "step-again";

const FocusInput = Command.make("ownmcp/FocusInput", { args: { id: Schema.String, selects: Schema.Boolean, yields: Schema.Boolean } }, ({ id, selects, yields }) =>
  Effect.andThen(
    frame,
    Effect.sync(() => {
      if (yields && document.activeElement instanceof HTMLInputElement) return;
      const aim = document.getElementById(id);
      aim?.focus();
      if (selects && aim instanceof HTMLInputElement) aim.select();
    }),
  ),
);

export const focusIn = ({ fields, red, state }: Entry) => {
  if (state === "over") return FocusInput.make({ id: againId, selects: false, yields: false });
  const reds = fields.filter(({ name }) => red.includes(name));
  const aim = reds.findLast(isHidden) ?? reds[0] ?? fields[0];
  return FocusInput.make({ id: inputOf(fields.indexOf(aim)), selects: aim.kind !== "phone", yields: reds.length === 0 });
};

const FocusNew = Mount.make("ownmcp/FocusNew", {}, (input: HTMLElement) =>
  Effect.sync(() => {
    input.focus();
    return Component.noop;
  }),
);

const KeepFocus = Mount.make("ownmcp/KeepFocus", {}, (button: HTMLElement) =>
  Effect.sync(() => {
    button.addEventListener("pointerdown", (event) => event.preventDefault());
    button.addEventListener("mousedown", (event) => event.preventDefault());
    return Component.noop;
  }),
);

const fills: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  phone: { type: "tel", autocomplete: "off", placeholder: connectCopy.numberExample },
  user_name: { type: "text", name: "username", autocomplete: "username", autocapitalize: "none", spellcheck: "false" },
  password: { name: "password", autocomplete: "current-password" },
  pin: { autocomplete: "off" },
  code: { type: "text", autocomplete: "one-time-code", autocapitalize: "none", spellcheck: "false" },
};

type Note = { readonly text: string | null; readonly tone: "text-destructive" | "text-foreground" | "text-muted-foreground"; readonly open?: true };

const calm = "text-muted-foreground";

const noteOf = (entry: Entry, { asking, exposed }: Pick<EntryParts<never>, "asking" | "exposed">): Note => {
  if (asking !== null) return { text: asking, tone: calm };
  if (entry.told !== null) return { text: entry.told, tone: "text-destructive" };
  if (exposed && secretsOf(entry.fields).some(({ kind }) => kind !== "pin")) return { text: entryCopy.exposed, tone: "text-foreground", open: true };
  return { text: entry.cutoff.source === "provider" && asksCode(entry) ? connectCopy.worksUntil(timeOf(entry.cutoff.at)) : hintOf(entry), tone: calm };
};

export const askingIn = (entry: Entry, site: string) => (entry.state === "again" && asksCode(entry) ? connectCopy.askingCode(site) : entryCopy.asking(site, entry));

export const againWord = ({ cutoff }: Entry) => (cutoff.source === "provider" ? entryCopy.newCode : connectCopy.tryAgain);

export const isShort = ({ fields }: Entry) => fields.length > 1;

export const shortTile = "[@media(max-height:651px)]:hidden";

type EntryParts<Msg> = {
  readonly entry: Entry;
  readonly asking: string | null;
  readonly exposed: boolean;
  readonly onType: (name: string, text: string) => Msg;
  readonly onTurn: Msg;
  readonly onSubmit: Msg;
};

const slot = "bg-background border-input dark:bg-input/30 relative flex size-9 items-center justify-center border-y border-r text-sm first:rounded-l-md first:border-l last:rounded-r-md";

const nextSlot = "group-focus-within/slots:z-10 group-focus-within/slots:border-ring group-focus-within/slots:ring-3 group-focus-within/slots:ring-ring/50";

const Slots = <Msg>(h: Html.H<Msg>, { digits, length, red, off }: { readonly digits: string; readonly length: number; readonly red: boolean; readonly off: boolean }) =>
  h.div.attrs({ "aria-hidden": "true", "data-part": "slots" }).class(cn("flex rounded-md shadow-xs", red && "ring-destructive/20 dark:ring-destructive/40 ring-3", off && "opacity-50")).children(
    Array.from({ length }, (_, at) => {
      const isNext = !red && !off && at === digits.length;
      return h.span.key(`slot ${at}`).class(cn(slot, red && "border-destructive dark:border-destructive/50", isNext && nextSlot)).children(digits[at] ?? (isNext ? h.span.class("bg-foreground hidden h-4 w-px group-focus-within/slots:block") : null));
    }),
  );

const overSlots = "absolute inset-0 size-full cursor-text bg-transparent text-center text-transparent caret-transparent outline-hidden selection:bg-transparent selection:text-transparent";

export const EntryWell = <Msg>(h: Html.H<Msg>, parts: EntryParts<NoInfer<Msg>>) => {
  const { entry, asking, onType, onTurn, onSubmit } = parts;
  const off = asking !== null || entry.state === "over";
  const isAlone = !isShort(entry);
  const note = noteOf(entry, parts);
  const control = (field: StepField, index: number) => {
    const text = textIn(entry, field);
    const hidden = isHidden(field);
    const red = !off && entry.red.includes(field.name);
    const attributes = {
      ...(hidden ? { type: entry.readable ? "text" : "password", autocapitalize: "none", spellcheck: "false" } : { type: "text" }),
      ...fills[field.kind ?? ""],
      id: inputOf(index),
      "aria-describedby": noteId,
      "aria-invalid": red ? ("true" as const) : undefined,
      readonly: off ? "" : undefined,
    };
    const mounted = index === 0 ? FocusNew() : undefined;
    if (isSlotted(field)) {
      const input = h.input.value(text).attrs({ ...attributes, inputmode: "numeric", "aria-label": entryCopy.digits(field.label, field.length) }).class(overSlots).on("input", ({ value }) => onType(field.name, value));
      return h.div.class("group/slots relative mx-auto w-fit").children(Slots(h, { digits: text, length: field.length, red, off }), mounted === undefined ? input : input.onMount(mounted));
    }
    const input = Input(h, { props: { value: text }, class: cn("bg-background", off && "opacity-50", hidden && "pr-9"), onUpdate: ({ value }) => onType(field.name, value) }).attrs({ ...attributes, "aria-label": isAlone ? field.label : undefined });
    const eye =
      !hidden || text === ""
        ? null
        : Button(h, { variant: "ghost-muted", size: "icon-xs", class: "absolute inset-y-0 right-1.5 my-auto", props: { disabled: off }, onPress: onTurn })
            .key("eye")
            .attr("aria-label", entryCopy.eye(entry.readable, field.kind === "pin" ? field.label : field.label.toLowerCase()))
            .onMount(KeepFocus())
            .children(Icon(h, entry.readable ? EyeOffIcon : EyeIcon, { class: "size-4" }));
    return h.div.class("relative").children(mounted === undefined ? input : input.onMount(mounted), eye);
  };
  return h.form.key([entry.attempt, ...entry.fields.map(({ name }) => name)].join(" ")).class("@container flex flex-col gap-2").on("submit", onSubmit).children(
    h.div.class(cn("bg-muted flex flex-col gap-4 rounded-[10px] px-4 py-6", !isAlone && "[@media(max-height:651px)]:py-3")).children(
      entry.fields.map((field, index) =>
        h.div.key(field.name).class("flex flex-col gap-2").children(isAlone ? null : Label(h).attr("for", inputOf(index)).class(cn(off && "opacity-50")).children(field.label), control(field, index)),
      ),
    ),
    h.p.attrs({ id: noteId, role: "status" }).class(cn("min-h-4 text-xs leading-4 text-pretty @max-[21rem]:min-h-8", note.tone)).children(note.open === true ? Icon(h, LockOpenIcon, { class: "mr-1 inline size-3 align-[-1.5px]" }) : null, note.text),
    h.button.attrs({ type: "submit", hidden: "", tabindex: "-1", "aria-hidden": "true" }),
  );
};
