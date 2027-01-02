import { PhoneNumber, type SignInStep, type StepField, StepId } from "@ownmcp.dev/contracts/connect";
import { Effect, Option, Schema } from "effect";
import { Command, Component, Mount, Validation } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Field } from "effect/ui/kit";
import { connectCopy } from "./connect-copy.ts";
import { type Known, shownSignIn } from "./connecting.ts";
import { frame } from "./frame.ts";
import { Input } from "./ui/input.ts";
import { Label } from "./ui/label.ts";
import { cn } from "./ui/utils.ts";

const international = (typed: string) =>
  typed
    .normalize("NFKC")
    .replaceAll("(0)", "")
    .replace(/[\s().\p{Pd}\p{Cf}]/gu, "")
    .replace(/^00/, "+")
    .replace(/^(\+?[0-9]{1,8})\/(?=[^\/]*$)/, "$1");

const begun = (typed: string) => international(typed).replace(/[^0-9+]/gu, "");

const Form = Validation.make(
  {
    number: {
      required: connectCopy.startWithPlus,
      isEmpty: (typed) => begun(typed) === "",
      rules: [[(typed) => begun(typed).startsWith("+"), connectCopy.startWithPlus]],
    },
  },
  { mode: "onChange" },
);

export const Phone = Schema.Struct({ attempt: Schema.String, step: StepId, form: Form.State, sending: Schema.Boolean });

export type Phone = typeof Phone.Type;

const isPhoneNumber = Schema.is(PhoneNumber);

export const phoneField = (step: SignInStep): StepField | undefined => {
  if (step.kind !== "input" || step.fields.length !== 1) return undefined;
  const [field] = step.fields;
  return field.kind === "phone" ? field : undefined;
};

const rejected = (form: Phone["form"], reason: string) => Form.reject(Form.submit(form), { number: [reason] });

export const phoneIn = (known: Known, former: Phone | null, refusal: (integration: string) => string): Phone | null => {
  const held = shownSignIn(known);
  if (held === null || held.attempt === null) return null;
  const { attempt, step, integration } = held;
  const kept = former?.attempt === attempt ? former : null;
  if (step._tag !== "Stepping" || phoneField(step.step) === undefined || kept?.step === step.step.id) return kept;
  const form = Form.change(Form.init({ number: "" }), "number", kept?.form.values.number ?? "");
  return { attempt, step: step.step.id, sending: false, form: "refused" in step.step ? rejected(form, refusal(integration)) : form };
};

export const typed = (phone: Phone, number: string): Phone => ({ ...phone, form: { ...Form.change(phone.form, "number", number), submitted: false } });

export const submitted = (phone: Phone): { readonly phone: Phone; readonly number: string | null } => {
  const form = Form.submit(Form.change(phone.form, "number", phone.form.values.number));
  if (Option.isNone(Form.validate(form).value)) return { phone: { ...phone, form }, number: null };
  const number = international(form.values.number);
  return isPhoneNumber(number) ? { phone: { ...phone, form, sending: true }, number } : { phone: { ...phone, form: rejected(form, number === "+" ? connectCopy.startWithPlus : connectCopy.checkNumber) }, number: null };
};

export const unsent = (phone: Phone): Phone => ({ ...phone, sending: false, form: rejected(phone.form, connectCopy.numberUnsent) });

const hintOf = ({ form }: Phone) => {
  const field = Form.validate(form).fields.number;
  return field._tag === "Invalid" && (!field.empty || form.submitted) ? field.errors[0] : null;
};

export const isRefused = ({ form }: Phone) => form.submitted && Form.validate(form).invalid;

const numberField = "phone-number";

export const FocusNumber = Command.make("ownmcp/FocusNumber", {}, () => Effect.andThen(frame, Effect.sync(() => document.getElementById(numberField)?.focus())));

const FocusNewNumber = Mount.make("ownmcp/FocusNewNumber", {}, (input: HTMLElement) =>
  Effect.sync(() => {
    input.focus();
    return Component.noop;
  }),
);

export const PhoneWell = <Msg>(
  h: Html.H<Msg>,
  { phone, label, asking, onType, onSubmit }: { readonly phone: Phone; readonly label: string; readonly asking: string | null; readonly onType: (number: string) => NoInfer<Msg>; readonly onSubmit: NoInfer<Msg> },
) => {
  const refused = asking === null && isRefused(phone);
  return Field(h, {
    key: phone.attempt,
    props: { id: numberField, described: true, invalid: refused },
    view: (field) =>
      field.root(h.form.class("flex flex-col gap-2").on("submit", onSubmit)).children(
        h.div.class("bg-muted rounded-[10px] px-4 py-6").children(
          field.label(Label(h)).class("sr-only").children(label),
          Input(h, {
            element: field.control(h.input),
            props: { value: phone.form.values.number },
            class: asking === null ? "bg-background" : "bg-background opacity-50",
            onUpdate: ({ value }) => onType(value),
          })
            .attrs({ type: "tel", autocomplete: "off", placeholder: connectCopy.numberExample, readonly: asking === null ? undefined : "" })
            .onMount(FocusNewNumber()),
        ),
        field
          .description(h.p)
          .attr("role", "status")
          .class(cn("min-h-4 text-xs leading-4 text-pretty max-sm:min-h-8", refused ? "text-destructive" : "text-muted-foreground"))
          .children(asking ?? hintOf(phone)),
      ),
  });
};
