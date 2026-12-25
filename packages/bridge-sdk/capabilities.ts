import { Schema } from "effect";
import { isAppScheme, isAtPlace, isHostFamily, isInFamily, isOrigin, isSite, networkAddress } from "./address.ts";
import { RouteId } from "./identity.ts";
import { StateFormats } from "./state-format.ts";

const Id = Schema.NonEmptyString;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const Origin = Schema.String.check(Schema.makeFilter(isOrigin, { expected: "an origin, such as https://example.com" }));

export type Origin = typeof Origin.Type;

export const HostFamily = Schema.String.check(Schema.makeFilter(isHostFamily, { expected: "every host under a name, such as https://*.cdn.example.com" }));

export type HostFamily = typeof HostFamily.Type;

export const SiteAddress = Schema.String.check(Schema.makeFilter(isSite, { expected: "the address of a site, such as https://example.com/moodle" }));

export type SiteAddress = typeof SiteAddress.Type;

export const AppScheme = Schema.String.check(Schema.makeFilter(isAppScheme, { expected: "the scheme of an app, such as moodlemobile" }));

export type AppScheme = typeof AppScheme.Type;

export const ChatOperation = Schema.Literals(["history", "post", "edit", "delete", "fetchMessage", "download", "getThread"]);

export type ChatOperation = typeof ChatOperation.Type;

export const ChangeKind = Schema.Literals(["MessageCreated", "MessageEdited", "MessageDeleted", "ReactionAdded", "ReactionRemoved", "ThreadUpdated", "ThreadCleared", "ThreadDeleted", "PersonUpdated", "RowObserved", "RowRemoved"]);

export type ChangeKind = typeof ChangeKind.Type;

export const Limits = Schema.Struct({
  messageLength: Count,
  textUnit: Schema.Literals(["utf8", "utf16", "scalar", "grapheme"]),
  filesPerMessage: Count,
  uploadBytes: Count,
  minWriteInterval: Schema.DurationFromMillis,
}).annotate({ identifier: "Limits" });

export type Limits = typeof Limits.Type;

export const Descriptor = Schema.Struct({ platform: Id, capabilities: Schema.UniqueArray(ChatOperation), limits: Schema.optionalKey(Limits) })
  .check(Schema.makeFilter(({ capabilities, limits }) => !capabilities.includes("post") || limits !== undefined, { expected: "limits for a bridge that posts" }))
  .annotate({ identifier: "Descriptor" });

export type Descriptor = typeof Descriptor.Type;

const JsonObject = Schema.Record(Schema.String, Schema.Json);

export const Operation = Schema.Union([
  Schema.Struct({ name: Id, effect: Schema.Literal("read"), input: JsonObject, output: JsonObject }),
  Schema.Struct({ name: Id, effect: Schema.Literal("write"), input: JsonObject }),
]).annotate({ identifier: "Operation" });

export type Operation = typeof Operation.Type;

export const Target = Schema.Literals(["darwin-arm64", "linux-x64", "win32-x64"]);

export type Target = typeof Target.Type;

export const Route = Schema.Struct({ id: RouteId, targets: Schema.NonEmptyArray(Target) }).annotate({ identifier: "Route" });

export type Route = typeof Route.Type;

export const Messaging = Schema.Struct({ capability: Schema.Literals(["messaging.read", "messaging.send"]), route: RouteId, self: Schema.NullOr(Schema.Literal("account_id")) }).annotate({ identifier: "Messaging" });

export type Messaging = typeof Messaging.Type;

const Proof = Schema.Literals(["proven", "unchecked"]);

export const ReadBinding = Schema.Struct({
  collection: Id,
  scope: Schema.Literals(["account", "thread"]),
  filter: Schema.Array(Schema.String),
  order: Id,
  epoch: Schema.optionalKey(Id),
  identity: Id,
  covered: Schema.Array(Schema.String),
  proof: Schema.Struct({ membership: Proof, ordering: Proof, removal: Proof, replay: Proof }),
}).annotate({ identifier: "ReadBinding" });

export type ReadBinding = typeof ReadBinding.Type;

export const Delivery = Schema.Literals(["checkpointed", "acknowledged_early"]);

export type Delivery = typeof Delivery.Type;

export const DeliveryRule = Schema.Struct({ scope: Schema.Literals(["account", "thread"]), changeKinds: Schema.NonEmptyArray(ChangeKind), delivery: Delivery }).annotate({ identifier: "DeliveryRule" });

export type DeliveryRule = typeof DeliveryRule.Type;

export const DeclaredRequest = Schema.Struct({
  purpose: Id,
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  destination: Schema.Union([Schema.Literal("site"), Origin, HostFamily]),
}).annotate({ identifier: "DeclaredRequest" });

export type DeclaredRequest = typeof DeclaredRequest.Type;

export const allowsRequest = (requests: ReadonlyArray<DeclaredRequest>, { method, address, site }: { readonly method: string; readonly address: string; readonly site?: SiteAddress }) => {
  const url = networkAddress(address);
  return url !== undefined && requests.some((declared) => declared.method === method && (isAtPlace(url, declared.destination, site) || isInFamily(url, declared.destination)));
};

export const SignInPlaces = Schema.Struct({ pages: Schema.UniqueArray(Schema.Union([Schema.Literal("site"), Origin])), schemes: Schema.UniqueArray(AppScheme) }).annotate({ identifier: "SignInPlaces" });

export type SignInPlaces = typeof SignInPlaces.Type;

export const Library = Schema.Struct({ name: Id, version: Id, source: Id }).annotate({ identifier: "Library" });

export type Library = typeof Library.Type;

const isUnique = (values: ReadonlyArray<string>) => new Set(values).size === values.length;

const hasItsOperation = { "messaging.read": "history", "messaging.send": "post" } as const satisfies Record<Messaging["capability"], ChatOperation>;

export const capabilitiesVersion = 1;

export const Capabilities = Schema.Struct({
  version: Schema.Literal(capabilitiesVersion),
  interfaceMajors: Schema.NonEmptyArray(Schema.Int.check(Schema.isGreaterThan(0))),
  descriptor: Descriptor,
  messageIds: Schema.optionalKey(Schema.Literal("account")),
  operations: Schema.Array(Operation),
  messaging: Schema.Array(Messaging),
  runtime: Schema.Literals(["library", "process"]),
  routes: Schema.NonEmptyArray(Route),
  accounts: Schema.Literals(["one", "several"]),
  site: Schema.Literals(["fixed", "given"]),
  authentication: Schema.NonEmptyArray(Schema.Literals(["linked_device", "password", "browser", "oauth"])),
  signIn: SignInPlaces,
  requests: Schema.Array(DeclaredRequest),
  reads: Schema.Array(ReadBinding),
  deliveries: Schema.Array(DeliveryRule),
  state: StateFormats,
  library: Schema.optionalKey(Library),
  install: Schema.Literals(["shipped", "fetched"]),
})
  .check(
    Schema.makeFilter(({ messaging, descriptor }) => messaging.every(({ capability }) => descriptor.capabilities.includes(hasItsOperation[capability])), { expected: "messaging.read with history and messaging.send with post" }),
    Schema.makeFilter(({ messaging, routes }) => messaging.every(({ route }) => routes.some(({ id }) => id === route)), { expected: "messaging on a declared route" }),
    Schema.makeFilter(
      ({ operations, routes, messaging, deliveries }) =>
        isUnique(operations.map(({ name }) => name)) &&
        isUnique(routes.map(({ id }) => id)) &&
        isUnique(messaging.map(({ capability, route }) => `${capability} ${route}`)) &&
        isUnique(deliveries.flatMap(({ scope, changeKinds }) => changeKinds.map((kind) => `${scope} ${kind}`))),
      { expected: "one entry for each operation, route, capability on a route and kind of change" },
    ),
    Schema.makeFilter(({ requests, signIn, site }) => site === "given" || ![...requests.map(({ destination }) => destination), ...signIn.pages].includes("site"), { expected: "the place site only for a bridge whose site is given" }),
  )
  .annotate({ identifier: "Capabilities" });

export type Capabilities = typeof Capabilities.Type;
