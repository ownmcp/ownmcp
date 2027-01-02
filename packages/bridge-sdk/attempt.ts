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
  Browser: { place: StepPlace, address: WebAddress, scheme: SignInScheme },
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

export interface Offer {
  <Key>(step: Offered<"Browser">, keyIn: KeyIn<Key>): Effect.Effect<Key, WaitEnded | ChatError.ChatError>;
  (step: Offered<"Input" | "Unlock">): Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>, WaitEnded>;
  (step: Offered<"OAuth">): Effect.Effect<{ readonly address: Redacted.Redacted<string> }, WaitEnded>;
  (step: Offered<"Display">): Effect.Effect<never, WaitEnded>;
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
