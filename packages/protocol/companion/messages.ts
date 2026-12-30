import { Result, Schema, SchemaIssue } from "effect";

export const protocolVersion = 1;

export const maxFrameBytes = { toDesktop: 67_108_864, toExtension: 1_048_576 } as const;

export const maxMessageBytes = 12_582_912;

export const maxBodyBytes = 8_388_608;

export type Side = "desktop" | "extension";

export const directionTo = { desktop: "toDesktop", extension: "toExtension" } as const satisfies Record<Side, string>;

export type Direction = (typeof directionTo)[Side];

export class Utf8Invalid extends Schema.TaggedError<Utf8Invalid>()("Utf8Invalid", {}) {}

export class JsonInvalid extends Schema.TaggedError<JsonInvalid>()("JsonInvalid", {}) {}

export class VersionUnknown extends Schema.TaggedError<VersionUnknown>()("VersionUnknown", {
  known: Schema.Int,
  received: Schema.Int,
  generation: Schema.optionalKey(Schema.String),
}) {}

export class TagUnknown extends Schema.TaggedError<TagUnknown>()("TagUnknown", {}) {}

export class DirectionWrong extends Schema.TaggedError<DirectionWrong>()("DirectionWrong", {}) {}

export class MessageInvalid extends Schema.TaggedError<MessageInvalid>()("MessageInvalid", { field: Schema.optionalKey(Schema.String) }) {}

export class BodyTooLarge extends Schema.TaggedError<BodyTooLarge>()("BodyTooLarge", { limit: Schema.Int }) {}

export class MessageTooLarge extends Schema.TaggedError<MessageTooLarge>()("MessageTooLarge", { limit: Schema.Int, transfer: Schema.optionalKey(Schema.Int) }) {}

export type OpenFailure = MessageInvalid | VersionUnknown;

export type ValueFailure = OpenFailure | TagUnknown | DirectionWrong | BodyTooLarge;

export type ParseFailure = MessageTooLarge | Utf8Invalid | JsonInvalid;

export type DecodeFailure = ParseFailure | ValueFailure;

export type EncodeFailure = ValueFailure | MessageTooLarge;

export const base64Bytes = (text: string) => (text.length / 4) * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);

export const Generation = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u));

export const newGeneration = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

export const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const bodyLimit = Schema.makeFilter((text: string) => base64Bytes(text) <= maxBodyBytes);

export const Body = Schema.String.check(bodyLimit, Schema.isBase64());

const Texts = Schema.Record(Schema.String, Schema.String);

const head = <const D extends Direction, const T extends string, const K extends "call" | "answer" | "note">(direction: D, tag: T, kind: K) => ({
  version: Schema.Literal(protocolVersion),
  direction: Schema.Literal(direction),
  generation: Generation,
  tag: Schema.Literal(tag),
  kind: Schema.Literal(kind),
});

const serves = Schema.Array(Schema.String);

const recording = Schema.String;

const Unavailable = Schema.Literals(["unavailable", "full"]);

export const RequestOutcome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready"), document: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("originDenied") }),
  Schema.Struct({ kind: Schema.Literal("cookieMissing"), cookie: Schema.String, header: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("headerRefused"), header: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("expired") }),
  Schema.Struct({ kind: Schema.Literal("noDocument") }),
  Schema.Struct({ kind: Schema.Literal("documentGone") }),
  Schema.Struct({ kind: Schema.Literal("reply"), document: Schema.String, status: Schema.Int, headers: Texts, body: Body }),
  Schema.Struct({ kind: Schema.Literal("redirected") }),
  Schema.Struct({ kind: Schema.Literal("bodyTooLarge") }),
  Schema.Struct({ kind: Schema.Literal("timeout") }),
  Schema.Struct({ kind: Schema.Literal("failed") }),
]);

export type RequestOutcome = typeof RequestOutcome.Type;

const departures = {
  ready: "neverLeft",
  originDenied: "neverLeft",
  cookieMissing: "neverLeft",
  headerRefused: "neverLeft",
  expired: "neverLeft",
  noDocument: "neverLeft",
  documentGone: "neverLeft",
  reply: "mayHaveLeft",
  redirected: "mayHaveLeft",
  bodyTooLarge: "mayHaveLeft",
  timeout: "mayHaveLeft",
  failed: "mayHaveLeft",
} as const satisfies Record<RequestOutcome["kind"], "neverLeft" | "mayHaveLeft">;

export const departureOf = (outcome: RequestOutcome) => departures[outcome.kind];

export type OutcomeOnlyBeforeDocumentPortHasRequest = Extract<RequestOutcome, { readonly kind: "noDocument" | "documentGone" }>;

export type OutcomeOnceDocumentPortHasRequest = Exclude<RequestOutcome, OutcomeOnlyBeforeDocumentPortHasRequest>;

const closedDocumentPort = { true: { kind: "failed" }, false: { kind: "documentGone" } } as const satisfies { readonly true: OutcomeOnceDocumentPortHasRequest; readonly false: OutcomeOnlyBeforeDocumentPortHasRequest };

export const outcomeWhenDocumentPortCloses = <const Has extends boolean>(documentPortHasRequest: Has) => closedDocumentPort[`${documentPortHasRequest}` as const];

export const ToDesktop = Schema.Union([
  Schema.Struct({ ...head("toDesktop", "status", "note"), serves }),
  Schema.Struct({ ...head("toDesktop", "grantOrigin", "note"), origin: Schema.String, granted: Schema.Boolean }),
  Schema.Struct({ ...head("toDesktop", "request", "answer"), id: PositiveInt, outcome: RequestOutcome }),
  Schema.Struct({ ...head("toDesktop", "recordStart", "call"), id: PositiveInt, recording, origin: Schema.String }),
  Schema.Struct({
    ...head("toDesktop", "recordFrame", "note"),
    recording,
    sequence: Count,
    method: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
    body: Schema.optionalKey(Body),
  }),
  Schema.Struct({ ...head("toDesktop", "recordStop", "call"), id: PositiveInt, recording }),
]);

export type ToDesktop = typeof ToDesktop.Type;

export const ToExtension = Schema.Union([
  Schema.Struct({ ...head("toExtension", "status", "note"), serves, engine: Schema.Literals(["ready", "unavailable"]) }),
  Schema.Struct({
    ...head("toExtension", "request", "call"),
    id: PositiveInt,
    origin: Schema.String,
    document: Schema.optionalKey(Schema.String),
    method: Schema.String,
    url: Schema.String,
    headers: Texts,
    cookieHeaders: Schema.Record(Schema.String, Schema.Struct({ cookie: Schema.String, transform: Schema.Literals(["raw", "unquote"]) })),
    body: Schema.optionalKey(Body),
    ceiling: Count,
    timeLimit: Schema.Finite,
    notAfter: Schema.optionalKey(Schema.Finite),
    send: Schema.Boolean,
  }),
  Schema.Struct({
    ...head("toExtension", "recordStart", "answer"),
    id: PositiveInt,
    outcome: Schema.Union([Schema.Struct({ kind: Schema.Literal("started") }), Schema.Struct({ kind: Schema.Literal("refused"), reason: Unavailable })]),
  }),
  Schema.Struct({
    ...head("toExtension", "recordStop", "answer"),
    id: PositiveInt,
    outcome: Schema.Union([Schema.Struct({ kind: Schema.Literal("saved") }), Schema.Struct({ kind: Schema.Literal("lost"), reason: Unavailable })]),
  }),
]);

export type ToExtension = typeof ToExtension.Type;

export type Message = ToDesktop | ToExtension;

export type Tag = Message["tag"];

export type Received = { readonly desktop: ToDesktop; readonly extension: ToExtension };

const members = [...ToDesktop.members, ...ToExtension.members];

type Named = { readonly fields: { readonly tag: { readonly literal: string }; readonly kind: { readonly literal: string } } };

const named = <M extends Named>(candidates: ReadonlyArray<M>, tag: unknown, kind: unknown) => candidates.find(({ fields }) => fields.tag.literal === tag && fields.kind.literal === kind);

const isFields = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const isGeneration = Schema.is(Generation);

export const fieldsOf = (value: unknown): Result.Result<Readonly<Record<string, unknown>>, OpenFailure> => {
  if (!isFields(value)) return Result.fail(new MessageInvalid({}));
  const { version, generation } = value;
  if (typeof version !== "number" || !Number.isSafeInteger(version)) return Result.fail(new MessageInvalid({ field: "version" }));
  return version === protocolVersion ? Result.succeed(value) : Result.fail(new VersionUnknown({ known: protocolVersion, received: version, ...(isGeneration(generation) ? { generation } : {}) }));
};

const passesLimit = (issue: SchemaIssue.Issue): boolean => {
  switch (issue._tag) {
    case "Filter":
      return issue.filter !== bodyLimit && passesLimit(issue.issue);
    case "Pointer":
    case "Encoding":
      return passesLimit(issue.issue);
    case "Composite":
    case "AnyOf":
      return issue.issues.every(passesLimit);
    default:
      return true;
  }
};

const fieldIn = (issue: SchemaIssue.Issue): string | undefined => {
  if (issue._tag === "Pointer") return issue.path[0]?.toString();
  return issue._tag === "Composite" ? issue.issues.map(fieldIn).find((field) => field !== undefined) : undefined;
};

const failureOf = ({ issue }: Schema.SchemaError) => {
  if (!passesLimit(issue)) return new BodyTooLarge({ limit: maxBodyBytes });
  const field = fieldIn(issue);
  return new MessageInvalid(field === undefined ? {} : { field });
};

const readerOf =
  <M extends Named & Schema.ConstraintDecoder<unknown>>(direction: Direction, own: ReadonlyArray<M>) =>
  (value: unknown): Result.Result<M["Type"], ValueFailure> =>
    Result.flatMap(fieldsOf(value), (fields): Result.Result<M["Type"], ValueFailure> => {
      const { tag, kind } = fields;
      if (typeof tag !== "string") return Result.fail(new MessageInvalid({ field: "tag" }));
      if (!members.some((member) => member.fields.tag.literal === tag)) return Result.fail(new TagUnknown({}));
      if (named(members, tag, kind) === undefined) return Result.fail(new MessageInvalid({ field: "kind" }));
      const member = named(own, tag, kind);
      if (member === undefined || fields["direction"] !== direction) return Result.fail(new DirectionWrong({}));
      return Result.mapError(Schema.decodeUnknownResult(member)(fields), failureOf);
    });

const readers: { readonly [S in Side]: (value: unknown) => Result.Result<Received[S], ValueFailure> } = {
  desktop: readerOf(directionTo.desktop, ToDesktop.members),
  extension: readerOf(directionTo.extension, ToExtension.members),
};

export const decodeValue = <S extends Side>(receiving: S, value: unknown): Result.Result<Received[S], ValueFailure> => readers[receiving](value);

export const parse = (bytes: Uint8Array): Result.Result<unknown, ParseFailure> => {
  if (bytes.length > maxMessageBytes) return Result.fail(new MessageTooLarge({ limit: maxMessageBytes }));
  return Result.flatMap(
    Result.try({ try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), catch: () => new Utf8Invalid({}) }),
    (text) => Result.try({ try: (): unknown => JSON.parse(text), catch: () => new JsonInvalid({}) }),
  );
};

export const decode = <S extends Side>(receiving: S, bytes: Uint8Array): Result.Result<Received[S], DecodeFailure> => Result.flatMap(parse(bytes), (value) => decodeValue(receiving, value));

export type Encoded = { readonly message: Message; readonly bytes: Uint8Array };

export const encoded = (message: Message): Result.Result<Encoded, EncodeFailure> =>
  Result.gen(function* () {
    const checked: Message = yield* message.direction === directionTo.desktop ? decodeValue("desktop", message) : decodeValue("extension", message);
    const text = yield* Result.try({ try: () => JSON.stringify(checked), catch: () => new MessageInvalid({}) });
    const bytes = new TextEncoder().encode(text);
    return bytes.length > maxMessageBytes ? yield* Result.fail(new MessageTooLarge({ limit: maxMessageBytes })) : { message: checked, bytes };
  });

export const encode = (message: Message): Result.Result<Uint8Array, EncodeFailure> => Result.map(encoded(message), ({ bytes }) => bytes);
