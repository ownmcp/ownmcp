import { type Effect, type Redacted, Schema } from "effect";
import { isAtPlace, isLink, isWebAddress, networkAddress } from "./address.ts";
import { AppScheme, type SignInPlaces, type SiteAddress } from "./capabilities.ts";
import { ProvenIdentity } from "./identity.ts";

const Id = Schema.NonEmptyString;

const Instant = Schema.DateTimeUtcFromString;

export const LoginAttemptId = Id.pipe(Schema.brand("LoginAttemptId"));

export type LoginAttemptId = typeof LoginAttemptId.Type;

export const StepId = Id.pipe(Schema.brand("StepId"));

export type StepId = typeof StepId.Type;

export const PlaceWord = Schema.Union([Schema.Struct({ text: Id }), Schema.Struct({ name: Id })]).annotate({ identifier: "PlaceWord" });

export type PlaceWord = typeof PlaceWord.Type;

const PlaceWords = Schema.NonEmptyArray(PlaceWord);

export const PlaceStep = Schema.Union([Schema.Struct({ any: PlaceWords }), Schema.Struct({ android: PlaceWords, iphone: PlaceWords })]).annotate({ identifier: "PlaceStep" });

export type PlaceStep = typeof PlaceStep.Type;

export const StepPlace = Schema.Struct({
  device: Schema.Literals(["this_device", "other_device"]),
  destination: Schema.String,
  action: Schema.String,
  outcome: Schema.String,
  steps: Schema.optionalKey(Schema.NonEmptyArray(PlaceStep)),
}).annotate({ identifier: "StepPlace" });

export type StepPlace = typeof StepPlace.Type;

export const InputField = Schema.Struct({ name: Id, label: Schema.String, secret: Schema.Boolean }).annotate({ identifier: "InputField" });

export type InputField = typeof InputField.Type;

const WebAddress = Schema.String.check(Schema.makeFilter(isWebAddress, { expected: "a web address" }));

export const ShownCode = Schema.Union([Schema.Struct({ qr: Id, text: Schema.optionalKey(Id) }), Schema.Struct({ text: Id })]).annotate({ identifier: "ShownCode" });

export type ShownCode = typeof ShownCode.Type;

const asked = { place: StepPlace, fields: Schema.NonEmptyArray(InputField), refused: Schema.optionalKey(Schema.Literal(true)) };

const offered = {
  Input: asked,
  Unlock: asked,
  Browser: { place: StepPlace, address: WebAddress, scheme: AppScheme },
  OAuth: { place: StepPlace, address: WebAddress },
  Display: {
    place: StepPlace,
    code: ShownCode,
    open: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isLink, { expected: "a web address or a link to an app" }))),
    expiresAt: Schema.optionalKey(Instant),
  },
} as const;

export const OfferedStep = Schema.TaggedUnion(offered).annotate({ identifier: "OfferedStep" });

export type OfferedStep = typeof OfferedStep.Type;

export const allowsStep = ({ pages, schemes }: SignInPlaces, step: OfferedStep, site?: SiteAddress): boolean => {
  const opens = (address: string) => {
    const url = networkAddress(address);
    return url === undefined ? schemes.includes(new URL(address).protocol.slice(0, -1)) : pages.some((page) => isAtPlace(url, page, site));
  };
  switch (step._tag) {
    case "Browser":
      return opens(step.address) && schemes.includes(step.scheme);
    case "OAuth":
      return opens(step.address);
    case "Display":
      return step.open === undefined || opens(step.open);
    case "Input":
    case "Unlock":
      return true;
    default:
      step satisfies never;
      return false;
  }
};

export const LoginStep = Schema.TaggedUnion({ ...offered, Complete: { identity: ProvenIdentity } }).annotate({ identifier: "LoginStep" });

export type LoginStep = typeof LoginStep.Type;

export const LoginAttempt = Schema.Struct({ attempt: LoginAttemptId, stepId: StepId, step: LoginStep, cutoff: Schema.optionalKey(Instant) }).annotate({ identifier: "LoginAttempt" });

export type LoginAttempt = typeof LoginAttempt.Type;

export class WaitEnded extends Schema.TaggedError<WaitEnded>()("WaitEnded", { stepId: StepId, cause: Schema.Literals(["replaced", "expired", "cutoff", "refused", "cancelled", "interrupted"]) }) {}

export type StepAnswer<Step extends OfferedStep> = Step extends { readonly _tag: "Input" | "Unlock" } ? Readonly<Record<string, Redacted.Redacted<string>>> : Step extends { readonly _tag: "Browser" | "OAuth" } ? { readonly address: Redacted.Redacted<string> } : never;

export interface SignIn {
  readonly attempt: LoginAttemptId;
  readonly redirect: string;
  readonly offer: <const Step extends OfferedStep>(step: Step) => Effect.Effect<StepAnswer<Step>, WaitEnded>;
}
