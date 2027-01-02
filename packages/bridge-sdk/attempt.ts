import { Effect, Option, type Redacted, Schema } from "effect";
import { ChatError } from "effect/chat";
import { isAppScheme, isAtPlace, isLink, isWebAddress, networkAddress } from "./address.ts";
import { type SignInPlaces, SignInScheme, type SiteAddress } from "./capabilities.ts";
import { ProvenIdentity } from "./identity.ts";

const Id = Schema.NonEmptyString;

const Instant = Schema.DateTimeUtcFromString;

export const LoginAttemptId = Id.pipe(Schema.brand("LoginAttemptId"));

export type LoginAttemptId = typeof LoginAttemptId.Type;

export const StepId = Id.pipe(Schema.brand("StepId"));

export type StepId = typeof StepId.Type;

export const StepPlace = Schema.Struct({
  device: Schema.Literals(["this_device", "other_device"]),
  destination: Schema.String,
  action: Schema.String,
  outcome: Schema.String,
}).annotate({ identifier: "StepPlace" });

export type StepPlace = typeof StepPlace.Type;

export const FieldKind = Schema.Union([Schema.Literals(["user_name", "password", "code", "pin", "phone"]), Schema.NonEmptyString]).annotate({ identifier: "FieldKind" });

export const CodeLength = Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 8 })).annotate({ identifier: "CodeLength" });

export const InputField = Schema.Struct({ name: Id, label: Schema.String, secret: Schema.Boolean, kind: Schema.optionalKey(FieldKind), length: Schema.optionalKey(CodeLength) })
  .check(Schema.makeFilter(({ kind, length }) => length === undefined || kind === "code", { expected: "a length on a code alone" }))
  .annotate({ identifier: "InputField" });

export type InputField = typeof InputField.Type;

export const StepWay = Schema.Struct({ id: Id.check(Schema.isMaxCodePoints(64)), label: Id }).annotate({ identifier: "StepWay" });

export type StepWay = typeof StepWay.Type;

export const ChosenWay = Schema.TaggedStruct("ChosenWay", { id: StepWay.fields.id }).annotate({ identifier: "ChosenWay" });

export type ChosenWay = typeof ChosenWay.Type;

const WebAddress = Schema.String.check(Schema.makeFilter(isWebAddress, { expected: "a web address" }));

const largestQrCode = 2953;

const ScannedText = Id.check(Schema.makeFilter((text) => new TextEncoder().encode(text).length <= largestQrCode, { expected: `a code of at most ${largestQrCode} bytes` }));

const TypedText = Id.check(Schema.isMaxCodePoints(16));

export const ShownCode = Schema.Union([Schema.Struct({ qr: ScannedText, text: Schema.optionalKey(TypedText) }), Schema.Struct({ text: TypedText })]).annotate({ identifier: "ShownCode" });

export type ShownCode = typeof ShownCode.Type;

const shown = { place: StepPlace, ways: Schema.optionalKey(Schema.NonEmptyArray(StepWay)) };

const asked = { ...shown, fields: Schema.NonEmptyArray(InputField), refused: Schema.optionalKey(Schema.Literal(true)) };

const offered = {
  Input: { ...asked, expiresAt: Schema.optionalKey(Instant) },
  Unlock: asked,
  Browser: { ...shown, address: WebAddress, scheme: SignInScheme },
  OAuth: { ...shown, address: WebAddress },
  Display: {
    ...shown,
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
    if (url !== undefined) return pages.some((page) => isAtPlace(url, page, site));
    const scheme = new URL(address).protocol.slice(0, -1);
    return isAppScheme(scheme) && schemes.includes(scheme);
  };
  const isUnderSite = (address: string) => {
    const url = networkAddress(address);
    return url !== undefined && isAtPlace(url, "site", site);
  };
  switch (step._tag) {
    case "Browser":
      return opens(step.address) && schemes.includes(step.scheme) && (step.scheme !== "site" || isUnderSite(step.address));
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

type Offered<Tag extends OfferedStep["_tag"]> = Extract<OfferedStep, { readonly _tag: Tag }>;

export type KeyIn<Key> = (address: Redacted.Redacted<string>) => Option.Option<Key>;

type OneWay<Tag extends OfferedStep["_tag"]> = Offered<Tag> & { readonly ways?: never };

type Values = Readonly<Record<string, Redacted.Redacted<string>>>;

type Returned = { readonly address: Redacted.Redacted<string> };

export interface Offer {
  <Key>(step: OneWay<"Browser">, keyIn: KeyIn<Key>): Effect.Effect<Key, WaitEnded | ChatError.ChatError>;
  <Key>(step: Offered<"Browser">, keyIn: KeyIn<Key>): Effect.Effect<Key | ChosenWay, WaitEnded | ChatError.ChatError>;
  (step: OneWay<"Input" | "Unlock">): Effect.Effect<Values, WaitEnded>;
  (step: Offered<"Input" | "Unlock">): Effect.Effect<Values | ChosenWay, WaitEnded>;
  (step: OneWay<"OAuth">): Effect.Effect<Returned, WaitEnded>;
  (step: Offered<"OAuth">): Effect.Effect<Returned | ChosenWay, WaitEnded>;
  (step: OneWay<"Display">): Effect.Effect<never, WaitEnded>;
  (step: Offered<"Display">): Effect.Effect<ChosenWay, WaitEnded>;
}

export const keyOf = <Key>(platform: string, address: Redacted.Redacted<string>, keyIn: KeyIn<Key> | undefined): Effect.Effect<Key, ChatError.ChatError> =>
  Effect.suspend(() =>
    Option.match(keyIn === undefined ? Option.none<Key>() : Option.flatten(Option.filter(Option.liftThrowable(keyIn)(address), (found) => Option.isOption(found))), {
      onNone: () => Effect.fail(new ChatError.ChatError({ platform, op: "sign_in", reason: new ChatError.Unauthenticated({}) })),
      onSome: Effect.succeed,
    }),
  );

export interface SignIn {
  readonly attempt: LoginAttemptId;
  readonly redirect: string;
  readonly offer: Offer;
}
