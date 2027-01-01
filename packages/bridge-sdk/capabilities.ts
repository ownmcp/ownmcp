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

export const SignInScheme = Schema.Union([Schema.Literal("site"), AppScheme]);

export type SignInScheme = typeof SignInScheme.Type;

export const ChatOperation = Schema.Literals(["history", "post", "edit", "delete", "fetchMessage", "download", "getThread", "findPost"]);

export type ChatOperation = typeof ChatOperation.Type;

export const ChangeKind = Schema.Literals(["MessageCreated", "MessageEdited", "MessageDeleted", "ReactionAdded", "ReactionRemoved", "ThreadUpdated", "ThreadCleared", "ThreadDeleted", "PersonUpdated", "RowObserved", "RowRemoved"]);

export type ChangeKind = typeof ChangeKind.Type;

const internalEntity = "person";

const chatEntities = ["message", "thread"] as const;

type ChatEntity = (typeof chatEntities)[number];

export const chatOperationEntities = {
  history: ["message"],
  post: [],
  edit: [],
  delete: [],
  fetchMessage: ["message"],
  download: [],
  getThread: ["thread"],
  findPost: [],
} as const satisfies Record<ChatOperation, ReadonlyArray<ChatEntity>>;

const ownRow = "own row";

const deliveredEntity = {
  MessageCreated: "message",
  MessageEdited: "message",
  MessageDeleted: null,
  ReactionAdded: "message",
  ReactionRemoved: null,
  ThreadUpdated: "thread",
  ThreadCleared: null,
  ThreadDeleted: null,
  PersonUpdated: null,
  RowObserved: ownRow,
  RowRemoved: null,
} as const satisfies Record<ChangeKind, ChatEntity | typeof ownRow | null>;

export const OperationEntity = Id.check(Schema.makeFilter((kind) => kind !== internalEntity, { expected: `a kind other than ${internalEntity}, which is internal` }));

export type OperationEntity = typeof OperationEntity.Type;

export const Limits = Schema.Struct({
  messageLength: Count,
  textUnit: Schema.Literals(["utf8", "utf16", "scalar", "grapheme"]),
  filesPerMessage: Count,
  uploadBytes: Count,
  minWriteInterval: Schema.DurationFromMillis,
  fileWithoutText: Schema.optionalKey(Schema.Literal(true)),
}).annotate({ identifier: "Limits" });

export type Limits = typeof Limits.Type;

export const Descriptor = Schema.Struct({ platform: Id, capabilities: Schema.UniqueArray(ChatOperation), limits: Schema.optionalKey(Limits) })
  .check(Schema.makeFilter(({ capabilities, limits }) => !capabilities.includes("post") || limits !== undefined, { expected: "limits for a bridge that posts" }))
  .annotate({ identifier: "Descriptor" });

export type Descriptor = typeof Descriptor.Type;

const JsonObject = Schema.Record(Schema.String, Schema.Json);

export const Operation = Schema.Union([
  Schema.Struct({ name: Id, effect: Schema.Literal("read"), input: JsonObject, output: JsonObject, entities: Schema.UniqueArray(OperationEntity) }),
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

export const SignInPlaces = Schema.Struct({ pages: Schema.UniqueArray(Schema.Union([Schema.Literal("site"), Origin])), schemes: Schema.UniqueArray(SignInScheme) }).annotate({ identifier: "SignInPlaces" });

export type SignInPlaces = typeof SignInPlaces.Type;

export const Library = Schema.Struct({ name: Id, version: Id, source: Id }).annotate({ identifier: "Library" });

export type Library = typeof Library.Type;

const isUnique = (values: ReadonlyArray<string>) => new Set(values).size === values.length;

const hasItsOperation = { "messaging.read": "history", "messaging.send": "post" } as const satisfies Record<Messaging["capability"], ChatOperation>;

const operationEntities = (operations: ReadonlyArray<Operation>) => operations.flatMap((operation) => (operation.effect === "read" ? operation.entities : []));

const isChatEntity = (kind: string) => chatEntities.some((entity) => entity === kind);

export const rowEntities = ({ operations }: { readonly operations: ReadonlyArray<Operation> }): ReadonlyArray<string> => [...new Set(operationEntities(operations))].filter((kind) => !isChatEntity(kind));

type Offer = { readonly descriptor: Descriptor; readonly operations: ReadonlyArray<Operation>; readonly deliveries: ReadonlyArray<DeliveryRule> };

const undeliverable = ({ descriptor, operations, deliveries }: Offer) => {
  const returned = new Set<string>([...descriptor.capabilities.flatMap((operation) => chatOperationEntities[operation]), ...operationEntities(operations)]);
  const refusalOf = (kind: ChangeKind) => {
    const entity = deliveredEntity[kind];
    if (entity === null) return undefined;
    if (entity === ownRow) return rowEntities({ operations }).length > 0 ? undefined : `${kind} needs a read operation that returns a kind of its own`;
    return returned.has(entity) ? undefined : `${kind} delivers ${entity}, and no operation returns ${entity}`;
  };
  return deliveries.flatMap(({ changeKinds }, rule) =>
    changeKinds.flatMap((kind, at) => {
      const issue = refusalOf(kind);
      return issue === undefined ? [] : [{ path: ["deliveries", rule, "changeKinds", at], issue }];
    }),
  );
};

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
    Schema.makeFilter(undeliverable),
    Schema.makeFilter(({ requests, signIn, site }) => site === "given" || ![...requests.map(({ destination }) => destination), ...signIn.pages, ...signIn.schemes].includes("site"), { expected: "site only for a bridge whose site is given" }),
  )
  .annotate({ identifier: "Capabilities" });

export type Capabilities = typeof Capabilities.Type;
