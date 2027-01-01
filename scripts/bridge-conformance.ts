import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { Cause, Duration, Effect, Fiber, Option, Queue, Redacted, Result, Schema } from "effect";
import { type Answered, type Engine, engineWith, firstOf, interfaceMajor, isOffered, type Observed } from "../apps/engine/test/bridge/harness.ts";
import { Behind, type BridgeCase, BridgeCases, type Candidate, type CaseStep, type EngineAction, type ExistingCase, expectationOf, type Feature, GeneralCases, problemsOf, type Sample, shortestSearched, type Stage, stringsIn, textsOf, type Write } from "../fixtures/chat/case.ts";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import { sessionAt } from "../fixtures/chat/candidate.ts";
import { type Happening, isTaking, type Sent } from "../fixtures/chat/happening.ts";
import { inventedDomain } from "../fixtures/chat/service.ts";
import { withWantedIds } from "../apps/engine/test/bridge/own-writes.ts";
import { type ChatOperation, ChatOperation as ChatOperations, Capabilities, rowEntities } from "../packages/bridge-sdk/capabilities.ts";
import type { Change } from "../packages/bridge-sdk/connect.ts";
import { HistoryRequest } from "../packages/bridge-sdk/history.ts";
import { type Bridge, defineBridge } from "../packages/bridge-sdk/index.ts";
import { MessageId } from "../packages/bridge-sdk/identity.ts";
import { BridgeAttachment } from "../packages/bridge-sdk/media.ts";
import { DeleteRequest, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { ceilings } from "../packages/core/dispatcher.ts";
import { type ReplayCase, validateCases } from "../packages/format/cases.ts";
import { type Claims, type ClaimVerdict, type HeldCase, heldCases, judgeClaims, validateClaims } from "../packages/format/claims.ts";
import { casesFile, recipeFile } from "../packages/format/directory.ts";
import { type CompiledRecipe, type Refusals, validateRecipe } from "../packages/format/document.ts";
import type { Json } from "../packages/format/source.ts";
import { type NamedProbe, fileProbes, isTextRefusedWithFile, leftOut } from "./bridge-conformance-files.ts";
import { stopped } from "./bridge-conformance-calls.ts";
import { connectProbes } from "./bridge-conformance-connect.ts";
import { endProbes } from "./bridge-conformance-end.ts";
import { unjudgedLines } from "./bridge-conformance-fields.ts";
import { lookupProbes } from "./bridge-conformance-lookup.ts";
import { type HeldRecordings, isObservation, type Listed, observationProblems, readListing, readRecordings, uncounted } from "./bridge-conformance-recordings.ts";
import { writeProbes } from "./bridge-conformance-posts.ts";
import { sessionProbes } from "./bridge-conformance-session.ts";
import { turnsOf, withinTurns } from "../fixtures/chat/time.ts";
import { type WatchedStage, watchedWrites } from "./bridge-conformance-writes.ts";

const root = path.resolve(import.meta.dir, "..");

const command = "test:bridge-conformance";

export const patience = Duration.seconds(30);

export const resendWatch = Duration.seconds(3);

export const controlPatience = Duration.seconds(10);

const closingTime = Duration.seconds(5);

const withoutCases = "Moodle";

const general = "Every platform";

export interface HeldRecipe {
  readonly recipe: CompiledRecipe;
  readonly cases: ReadonlyArray<ReplayCase>;
}

export interface Suite {
  readonly platform: string;
  readonly cases: BridgeCases;
  readonly claims: Claims;
  readonly recipes: ReadonlyMap<string, HeldRecipe>;
  readonly recordings: ReadonlyArray<Listed>;
}

export interface Contract {
  readonly text: string;
  readonly platforms: ReadonlyMap<string, ReadonlyArray<string>>;
}

const folderOf = (platform: string) => platform.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");

const sentencesOf = (cell: string) => cell.split(/(?<=\.)\s+/u).filter((sentence) => sentence !== "");

export const readContract = (text: string): Contract => {
  const [, section = ""] = text.split("\n## How the platforms fit\n");
  const [table = ""] = section.split("\n### ");
  const rows = table.split("\n").flatMap((line) => {
    const [, platform, differs] = line.split("|").map((cell) => cell.trim());
    return !line.startsWith("|") || platform === undefined || differs === undefined || platform === "Platform" || platform.startsWith("---") ? [] : [[platform, sentencesOf(differs)] as const];
  });
  return { text, platforms: new Map(rows) };
};

const decodeCases = Schema.decodeUnknownSync(BridgeCases, { onExcessProperty: "error" });

const orRefusals = <A>(file: string, result: Result.Result<A, Refusals>): A => Result.getOrThrowWith(result, (refusals) => new Error(refusals.map(({ pointer, reason }) => `${file} ${pointer}: ${reason}`).join("\n")));

const readRecipe = (folder: string): HeldRecipe => {
  const recipe = orRefusals(`${folder}/${recipeFile}`, validateRecipe(readFileSync(path.join(root, folder, recipeFile))));
  return { recipe, cases: orRefusals(`${folder}/${casesFile}`, validateCases(readFileSync(path.join(root, folder, casesFile)), recipe)).cases };
};

export const readSuites = (folder: string): ReadonlyArray<Suite> =>
  readdirSync(folder)
    .filter((name) => existsSync(path.join(folder, name, "cases.json")))
    .toSorted()
    .map((name) => {
      const cases = decodeCases(JSON.parse(readFileSync(path.join(folder, name, "cases.json"), "utf8")));
      if (folderOf(cases.platform) !== name) throw new Error(`${name}/cases.json names the platform ${cases.platform}.`);
      const claims = orRefusals(`${name}/evidence.json`, validateClaims(readFileSync(path.join(folder, name, "evidence.json"))));
      const recipes = new Map((cases.existing ?? []).map(({ recipe }) => [recipe, readRecipe(recipe)] as const));
      return { platform: cases.platform, cases, claims, recipes, recordings: readListing(path.join(folder, name)) };
    });

const isObject = (value: Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const shown = (value: Json | undefined) => (value === undefined ? "nothing" : JSON.stringify(value));

export const differences = (expected: Json | undefined, actual: Json | undefined, at: string): ReadonlyArray<string> => {
  if (isObject(expected) && isObject(actual)) return [...new Set([...Object.keys(expected), ...Object.keys(actual)])].flatMap((key) => differences(expected[key], actual[key], `${at}.${key}`));
  if (Array.isArray(expected) && Array.isArray(actual)) return Array.from({ length: Math.max(expected.length, actual.length) }, (_, index) => differences(expected[index], actual[index], `${at}[${index}]`)).flat();
  return Object.is(expected, actual) ? [] : [`${at}: expected ${shown(expected)}, got ${shown(actual)}`];
};

const fileAt = (message: Json | undefined, name: Json | undefined) => JSON.stringify([message ?? null, name ?? null]);

const withGivenIds = (expected: Json, actual: Json | undefined, given: Map<string, Schema.JsonObject>): Json => {
  if (Array.isArray(expected)) return Array.isArray(actual) ? expected.map((held, index) => withGivenIds(held, actual[index], given)) : expected;
  if (!isObject(expected) || !isObject(actual)) return expected;
  const { attachments: files } = actual;
  const idOf = (wanted: Schema.JsonObject, file: Schema.JsonObject, earlier: ReadonlyArray<Json>): Json => {
    if (earlier.some((held) => isObject(held) && held["id"] === file["id"])) return `another id than ${shown(file["id"])}`;
    const place = fileAt(expected["id"], wanted["id"]);
    const known = given.get(place) ?? file;
    given.set(place, file);
    return known["id"] ?? null;
  };
  return Object.fromEntries(
    Object.entries(expected).map(([key, held]) => {
      if (key !== "attachments" || !Array.isArray(held) || !Array.isArray(files)) return [key, withGivenIds(held, actual[key], given)];
      return [key, held.map((wanted, index) => (isObject(wanted) && isObject(files[index]) ? { ...wanted, id: idOf(wanted, files[index], files.slice(0, index)) } : wanted))];
    }),
  );
};

const withShortThreads = (value: Json, engine: Pick<Engine, "address">): Json => {
  if (Array.isArray(value)) return value.map((held) => withShortThreads(held, engine));
  if (!isObject(value)) return value;
  const { id } = value;
  if (typeof id === "string" && Object.keys(value).length === 3 && differences({ ...engine.address(id) }, value, "").length === 0) return id;
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, withShortThreads(held, engine)]));
};

const without = (value: Schema.JsonObject, key: string): Schema.JsonObject => Object.fromEntries(Object.entries(value).filter(([held]) => held !== key));

const withoutLocators = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(withoutLocators);
  if (!isObject(value)) return value;
  const { attachments: files, ...held } = value;
  const cleaned = Object.entries(held).map(([key, part]) => [key, key === "row" ? part : withoutLocators(part)] as const);
  return Object.fromEntries([...cleaned, ...(files === undefined ? [] : [["attachments", Array.isArray(files) ? files.map((file) => (isObject(file) ? without(file, "locator") : file)) : files] as const])]);
};

const ifNamed = (expected: Json | undefined, actual: Json | undefined, key: string): Json | undefined => (!isObject(actual) || (isObject(expected) && expected[key] !== undefined) ? actual : without(actual, key));

const withPart = (value: Schema.JsonObject, key: string, part: Json | undefined): Schema.JsonObject => (part === undefined ? value : { ...value, [key]: part });

const comparableFields = (expected: Json | undefined, actual: Json | undefined): Json | undefined => {
  if (!Array.isArray(actual)) return actual;
  return actual.map((field, index) => ifNamed(Array.isArray(expected) ? expected[index] : undefined, field, "label") ?? field);
};

const comparableStep = (expected: Json, actual: Json): Json => {
  if (!isObject(actual)) return actual;
  const { place: _, ...held } = actual;
  return comparableCode(expected, withPart(held, "fields", comparableFields(isObject(expected) ? expected["fields"] : undefined, held["fields"])));
};

const comparableCode = (expected: Json, step: Schema.JsonObject): Json => {
  const [wanted, held] = [isObject(expected) ? expected["code"] : undefined, step["code"]];
  if (!isObject(wanted) || !isObject(held)) return step;
  const code = Object.entries(held).map(([key, value]) => {
    const part = wanted[key];
    return [key, typeof value === "string" && typeof part === "string" && value.includes(part) ? part : value] as const;
  });
  return { ...step, code: Object.fromEntries(code) };
};

const comparableCoverage = (expected: Json, actual: Schema.JsonObject): Schema.JsonObject => {
  const wanted = isObject(expected) ? expected["coverage"] : undefined;
  if (wanted === undefined) return without(actual, "coverage");
  if (wanted === false && actual["coverage"] === undefined) return { ...actual, coverage: false };
  return wanted === true && actual["coverage"] !== undefined ? { ...actual, coverage: true } : actual;
};

const withOpen = (expected: Json | undefined, actual: Schema.JsonObject, keys: ReadonlyArray<string>): Schema.JsonObject => keys.reduce((held, key) => (isObject(expected) && expected[key] !== undefined ? held : without(held, key)), actual);

const comparableMessage = (expected: Json | undefined, actual: Json): Json => (isObject(actual) && actual["contentState"] !== undefined ? withOpen(expected, actual, ["authorId"]) : actual);

const comparableRows = (expected: Json | undefined, actual: Json | undefined) => (Array.isArray(actual) ? actual.map((row, index) => comparableMessage(Array.isArray(expected) ? expected[index] : undefined, row)) : actual);

const comparableChange = (expected: Json, actual: Schema.JsonObject, { messageIds }: Capabilities): Schema.JsonObject => {
  const kind = actual["_tag"];
  const named = withOpen(expected, actual, ["occurrence", "authorId", ...(kind === "MessageEdited" ? [] : ["timestamp"]), ...(kind === "ReactionRemoved" ? ["emoji"] : [])]);
  if (kind === "MessageCreated" && named["message"] !== undefined) return { ...named, message: comparableMessage(isObject(expected) ? expected["message"] : undefined, named["message"]) };
  return kind === "MessageDeleted" && messageIds === "account" && isObject(expected) && named["thread"] === undefined ? withPart(named, "thread", expected["thread"]) : named;
};

const comparableAnswer = (expected: Json, actual: Json): Json => {
  if (!isObject(expected) || !isObject(actual)) return actual;
  if (actual["_tag"] === "Page") {
    const page = withPart(actual, "rows", comparableRows(expected["rows"], actual["rows"]));
    return withOpen(expected, comparableCoverage(expected, expected["reached"] === true && page["reached"] !== undefined ? { ...page, reached: true } : page), ["more"]);
  }
  if (actual["_tag"] === "Submitted") return withOpen(expected, actual, ["reference"]);
  return actual["_tag"] === "Rejected" ? withPart(actual, "reason", ifNamed(expected["reason"], actual["reason"], "detail")) : comparableMessage(expected, actual);
};

const namesAll = (expected: Json | undefined, actual: Json | undefined) => Array.isArray(expected) && Array.isArray(actual) && expected.every((kind) => actual.includes(kind));

const comparableEvent = (expected: Json, actual: Schema.JsonObject): Schema.JsonObject => {
  if (actual["_tag"] === "HistoryDone") return comparableCoverage(expected, actual);
  if (actual["_tag"] === "Health" && !(isObject(expected) && expected["symptom"] !== undefined)) return without(actual, "symptom");
  const wanted = isObject(expected) ? expected["changeKinds"] : undefined;
  return actual["_tag"] === "SyncGap" && wanted !== undefined && namesAll(wanted, actual["changeKinds"]) ? { ...actual, changeKinds: wanted } : actual;
};

const allowedIn = (info: Json, { descriptor }: Capabilities): Json => {
  if (!isObject(info) || info["thread"] === undefined || info["kind"] === undefined) return info;
  const named = info["capabilities"];
  const declared = descriptor.capabilities.filter((operation) => operation !== "findPost");
  return { ...info, capabilities: Object.fromEntries(declared.map((operation) => [operation, !Array.isArray(named) || named.includes(operation)])) };
};

const allowedHere = (change: Json, capabilities: Capabilities): Json => (isObject(change) && change["info"] !== undefined ? { ...change, info: allowedIn(change["info"], capabilities) } : change);

const comparableArrival = (step: Extract<CaseStep, { readonly event: Json } | { readonly change: Json }>, arrived: Arrived, capabilities: Capabilities): readonly [Json, Json] => {
  if ("change" in step) {
    if (!("change" in arrived)) return [{ ...step }, { ...arrived }];
    const { repeatable, ...others } = arrived;
    const asked = step.repeatable === undefined || repeatable === undefined ? {} : { repeatable };
    return [{ ...step, change: allowedHere(step.change, capabilities) }, { ...others, ...asked, change: allowedHere(comparableChange(step.change, arrived.change, capabilities), capabilities) }];
  }
  return [{ ...step }, "event" in arrived ? { event: comparableEvent(step.event, arrived.event) } : { ...arrived }];
};

const withNamedOccurrence = (step: CaseStep, arrived: Arrived | undefined, names: Map<Json, Json>): Arrived | undefined => {
  if (!("change" in step) || !isObject(step.change) || arrived === undefined || !("change" in arrived)) return arrived;
  const { occurrence: name } = step.change;
  const { occurrence } = arrived.change;
  if (name === undefined || occurrence === undefined || !String(occurrence).includes(String(name))) return arrived;
  if (!names.has(occurrence) && ![...names.values()].includes(name)) names.set(occurrence, name);
  return { ...arrived, change: { ...arrived.change, occurrence: names.get(occurrence) ?? occurrence } };
};

const comparableRefusal = (expected: CaseStep, { refused, detail }: Extract<Answered, { readonly refused: string }>): Json =>
  "refused" in expected ? { refused: expected.refused === true ? true : refused, ...(expected.detail === undefined || detail === undefined ? {} : { detail }) } : { refused };

const operationOf = (action: EngineAction): ChatOperation | undefined => {
  switch (action._tag) {
    case "History":
      return "history";
    case "Post":
      return "post";
    case "Edit":
      return "edit";
    case "Delete":
      return "delete";
    case "FetchMessage":
      return "fetchMessage";
    case "GetThread":
      return "getThread";
    case "Download":
      return "download";
    default:
      return undefined;
  }
};

const undeclaredIn = ({ steps }: BridgeCase, capabilities: Capabilities, route: string) => {
  const missing = steps.flatMap((step) => {
    if (!("engine" in step)) return [];
    const { engine } = step;
    if (engine._tag === "Run") return capabilities.operations.some(({ name }) => name === engine.operation) ? [] : [engine.operation];
    const operation = operationOf(engine);
    return operation === undefined || isOffered(capabilities, route, operation) ? [] : [operation];
  });
  return [...new Set(missing)];
};

const mixedKinds = (change: Schema.JsonObject, texts: ReadonlyArray<string>) => {
  const kind = change["_tag"] === "ThreadUpdated" ? "thread" : change["_tag"] === "RowObserved" ? String(change["entity"]) : undefined;
  if (kind === undefined) return [];
  const held = stringsIn(change);
  return texts.filter((text) => text.length >= shortestSearched && held.some((value) => value.includes(text))).map((text) => `a row of the kind ${kind} holds ${shown(text)}, the text of a row of the kind message`);
};

const kindProblems = (change: Readonly<Record<string, unknown>>, isRepeatable: boolean, capabilities: Capabilities) => {
  const kind = String(change["_tag"]);
  const rules = capabilities.deliveries.filter(({ changeKinds }) => changeKinds.some((declared) => declared === kind));
  const entity = change["entity"];
  return [
    ...(rules.length === 0 ? [`${kind} arrived, and deliveries does not declare it`] : []),
    ...(rules.length > 0 && isRepeatable && !rules.some(({ delivery }) => delivery === "checkpointed") ? [`${kind} arrived with a checkpoint, and deliveries declares it as acknowledged_early`] : []),
    ...(kind === "MessageDeleted" && change["thread"] === undefined && capabilities.messageIds !== "account" ? ["MessageDeleted arrived without its thread, and messageIds does not say that an id is unique in the whole account"] : []),
    ...((kind === "ThreadCleared" || kind === "ThreadDeleted") && change["lastMessageAt"] === undefined && change["timestamp"] === undefined ? [`${kind} arrived without lastMessageAt and timestamp, and OwnMCP then deletes nothing`] : []),
    ...(kind === "ThreadCleared" && change["keepsStarred"] === true && change["occurrence"] === undefined ? ["ThreadCleared arrived with keepsStarred and without an occurrence, and OwnMCP then cannot see a repetition"] : []),
    ...(kind === "RowObserved" && !rowEntities(capabilities).some((declared) => declared === entity) ? [`a row of the kind ${String(entity)} arrived, and no operation returns ${String(entity)} as a kind of the bridge itself`] : []),
  ];
};

const ownChangeProblems = (capabilities: Capabilities) => (change: Change) => kindProblems({ ...change }, false, capabilities);

type Arrived = { readonly change: Schema.JsonObject; readonly source: Json; readonly request?: Json; readonly repeatable?: true } | { readonly event: Schema.JsonObject };

const arrivedOf = (event: Json): ReadonlyArray<Arrived> => {
  if (!isObject(event)) return [];
  if (event["_tag"] !== "Batch") return [{ event }];
  const { changes, source = null, request, checkpoint } = event;
  const held = Array.isArray(changes) ? changes.filter(isObject) : [];
  return held.map((change) => ({ change, source, ...(request === undefined ? {} : { request }), ...(checkpoint === undefined ? {} : { repeatable: true as const }) }));
};

const isAway = (arrived: Arrived | undefined) => arrived !== undefined && "event" in arrived && arrived.event["_tag"] === "Health" && arrived.event["state"] === "disconnected";

class CaseEnded {
  readonly _tag = "CaseEnded";
  constructor(
    readonly problems: ReadonlyArray<string>,
    readonly end: "check" | "time" = "check",
  ) {}
}

const ended = (...problems: ReadonlyArray<string>) => Effect.fail(new CaseEnded(problems));

interface Waits {
  readonly within: <A, E>(effect: Effect.Effect<A, E>, late: () => string, when?: string) => Effect.Effect<A, E | CaseEnded>;
  readonly last: () => string;
}

const waitsOf = (longest: Duration.Duration): Waits => {
  let last = () => "the stage did not start";
  return {
    within: (effect, late, when = "") =>
      Effect.suspend(() => {
        last = late;
        return Effect.flatMap(withinTurns(effect, longest), Option.match({ onNone: () => Effect.fail(new CaseEnded([`${late()} within ${Duration.toSeconds(longest)} s${when}`], "time")), onSome: Effect.succeed }));
      }),
    last: () => last(),
  };
};

const waitsInARow = 3;

const spareTime = Duration.seconds(10);

const limited = <A, E>(run: Effect.Effect<A, E>, longest: Duration.Duration, late: (total: string) => A): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const total = Duration.sum(Duration.times(longest, waitsInARow), spareTime);
    const fiber = yield* Effect.forkDetach(run);
    const exit = yield* withinTurns(Fiber.await(fiber), total).pipe(Effect.onInterrupt(() => Effect.sync(() => fiber.interruptUnsafe())));
    if (Option.isSome(exit)) return yield* exit.value;
    fiber.interruptUnsafe();
    return late(`did not end within ${Duration.toSeconds(total)} s`);
  });

const beforeAll = "before the first step";

const theEnd = () => "the bridge did not end its connection";

const decodeHistory = Schema.decodeUnknownSync(HistoryRequest);

const decodeAttachment = Schema.decodeUnknownSync(BridgeAttachment);

const decodeDelete = Schema.decodeUnknownSync(DeleteRequest);

const bytesOf = (value: Json) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

const ends = { check: "at a check of the case", time: "by the time limit", error: "by an error", start: "before its first step, which proves nothing" } as const;

type End = keyof typeof ends;

export interface CaseVerdict {
  readonly problems: ReadonlyArray<string>;
  readonly undeclared: ReadonlyArray<string>;
  readonly end?: End;
}

const missingFor = (candidate: Candidate, bridgeCase: BridgeCase, route: string): ReadonlyArray<string> => {
  const { capabilities } = candidate.bridge;
  const { needs, changeKinds, steps } = bridgeCase;
  const own = steps.some((step) => "engine" in step && step.engine._tag === "OwnChat");
  const recognises = capabilities.messaging.some((held) => held.route === route && held.self !== null);
  const kinds = changeKinds.filter((kind) => !capabilities.deliveries.some((rule) => rule.changeKinds.includes(kind)));
  const isRepeatable = capabilities.deliveries.some(({ delivery, changeKinds: held }) => delivery === "checkpointed" && changeKinds.every((kind) => held.includes(kind)));
  const missing = [...undeclaredIn(bridgeCase, capabilities, route), ...kinds, ...(needs?.checkpoint === true && !isRepeatable ? ["a checkpoint"] : []), ...(own && !recognises ? ["the chat with oneself"] : [])];
  const absent = needs?.has?.filter((feature) => candidate.without?.includes(feature) === true) ?? [];
  return [...(missing.length === 0 ? [] : [`capabilities.json leaves out ${missing.join(", ")}`]), ...(absent.length === 0 ? [] : [`the candidate is without ${absent.join(", ")}`])];
};

const encodeCapabilities = Schema.encodeSync(Capabilities);

export const routesOf = ({ messaging }: Capabilities): ReadonlyArray<string> => [...new Set(messaging.map(({ route }) => route))];

const fitted = ({ bridge, platforms }: Candidate, { needs }: BridgeCase, route: string): { readonly bridge: Bridge; readonly problems: ReadonlyArray<string> } => {
  if (needs === undefined) return { bridge, problems: [] };
  const { runtime, targets } = needs;
  const { capabilities } = bridge;
  if (platforms !== "all") {
    const own = capabilities.routes.find(({ id }) => id === route)?.targets;
    return { bridge, problems: [...(runtime === undefined ? [] : differences(runtime, capabilities.runtime, "capabilities.json.runtime")), ...(targets === undefined ? [] : differences(targets, own, `capabilities.json.routes.${route}.targets`))] };
  }
  const file: Schema.JsonObject = JSON.parse(JSON.stringify(encodeCapabilities(capabilities)));
  const routes = capabilities.routes.map((held) => ({ ...held, ...(targets === undefined ? {} : { targets }) }));
  return { bridge: defineBridge({ ...bridge, capabilities: { ...file, ...(runtime === undefined ? {} : { runtime }), routes } }), problems: [] };
};

type WriteAction = Extract<EngineAction, { readonly _tag: "Post" | "Edit" | "Delete" }>;

const writeOf = (action: WriteAction): Write => {
  switch (action._tag) {
    case "Post":
      return { operation: "post", chat: action.chat, text: action.text };
    case "Edit":
      return { operation: "edit", chat: action.chat, message: action.message, text: action.text };
    case "Delete":
      return { operation: "delete", chat: action.chat, message: action.message, scope: action.scope };
  }
};

const settled = Effect.sleep(Duration.millis(5)).pipe(Effect.repeat({ times: 9 }));

const askedWith = (engine: Engine, action: WriteAction): Effect.Effect<Answered> => {
  const request = { id: WriteRequestId.make(action.id), thread: engine.address(action.chat) };
  switch (action._tag) {
    case "Post":
      return engine.post({ ...request, content: { text: action.text } });
    case "Edit":
      return engine.edit({ ...request, messageId: MessageId.make(action.message), content: { text: action.text } });
    case "Delete":
      return engine.delete(decodeDelete({ ...request, messageId: action.message, authorId: action.author, isSelf: action.mine, scope: action.scope }));
  }
};

const stillOpen = ({ open }: Pick<Stage, "open">) =>
  Effect.sleep(Duration.millis(10)).pipe(
    Effect.repeat({ while: () => open() > 0 }),
    withinTurns(closingTime),
    Effect.map(() => (open() === 0 ? [] : [`${open()} connections stay open after the bridge has ended`])),
  );

const removalOfTheOld = (step: CaseStep, first: Arrived, next: Arrived | undefined) => {
  if (!("change" in step) || !("change" in first) || next === undefined || !("change" in next)) return undefined;
  const { change: removal, ...around } = first;
  const { change: added, ...beside } = next;
  const { _tag: removed, occurrence, ...gone } = removal;
  const { _tag: kind, occurrence: own, emoji: _, ...held } = added;
  const isOld = isObject(step.change) && step.change["_tag"] === "ReactionAdded" && removed === "ReactionRemoved" && kind === "ReactionAdded" && occurrence !== own && isDeepStrictEqual([gone, around], [held, beside]);
  return isOld ? occurrence : undefined;
};

const isAlias = (arrived: Arrived) => "event" in arrived && isObject(arrived.event) && arrived.event["_tag"] === "AliasFound";

const ownIdsIn = (steps: BridgeCase["steps"], self: string): Readonly<Record<"person" | "thread" | "message", ReadonlyArray<Json | undefined>>> => {
  const writes = steps.flatMap((step) => ("engine" in step && (step.engine._tag === "Post" || step.engine._tag === "Edit" || step.engine._tag === "Delete") ? [step.engine] : []));
  const named = steps.flatMap((step) => ("service" in step && step.service._tag === "NextWrite" && step.service.id !== undefined ? [step.service.id] : []));
  return { person: [self], thread: [self, ...writes.map(({ chat }) => chat)], message: [...named, ...writes.flatMap((write) => (write._tag === "Post" ? [] : [write.message]))] };
};

const joinsAnOwnId = (arrived: Arrived, { self, steps }: BridgeCase, step?: CaseStep) => {
  const isAwaited = step !== undefined && "event" in step && isObject(step.event) && step.event["_tag"] === "AliasFound";
  if (isAwaited || !("event" in arrived) || !isAlias(arrived) || !isObject(arrived.event["alias"])) return false;
  const { kind, from, to } = arrived.event["alias"];
  const own = ownIdsIn(steps, self)[kind === "person" || kind === "thread" ? kind : "message"];
  const named = [from, to].filter((id) => JSON.stringify(steps).includes(JSON.stringify(id)));
  return named.length < 2 && named.every((id) => own.includes(id));
};

const listedIn = (change: Json): Schema.JsonObject | undefined => {
  if (!isObject(change)) return undefined;
  const held = change["_tag"] === "ThreadUpdated" ? change["info"] : change["_tag"] === "PersonUpdated" ? change["person"] : undefined;
  return isObject(held) ? held : undefined;
};

type Told = Readonly<Record<string, Json | undefined>>;

const agrees = (told: Told, held: Schema.JsonObject) => Object.entries(told).every(([key, value]) => value === undefined || held[key] === undefined || isDeepStrictEqual(value, held[key]));

const isListed = (arrived: Arrived, { steps }: BridgeCase, isOwnPerson: (id: Json | undefined) => boolean, step?: CaseStep) => {
  if (!("change" in arrived) || arrived.source !== "repair") return false;
  const held = listedIn(arrived.change);
  if (held === undefined || (step !== undefined && "change" in step && step.source === "repair" && listedIn(step.change) !== undefined)) return false;
  const told = steps.flatMap((given): ReadonlyArray<Told> => {
    if (!("service" in given)) return [];
    const { service } = given;
    if (service._tag === "ChatSeen" && service.chat === held["thread"]) return [{ kind: service.kind, name: service.name, topic: service.topic }];
    return service._tag === "PersonSeen" && service.who === held["id"] ? [{ name: service.name, handle: service.handle, isSelf: service.mine }] : [];
  });
  const isRightPerson = typeof held["isSelf"] !== "boolean" || held["isSelf"] === isOwnPerson(held["id"]);
  return told.length === 0 ? isRightPerson : told.some((one) => agrees(one, held));
};

const isMessageOf = (change: Json, id: Json | undefined) => isObject(change) && change["_tag"] === "MessageCreated" && isObject(change["message"]) && change["message"]["id"] === id;

const isEmptyBatch = (event: Json) => isObject(event) && event["_tag"] === "Batch" && Array.isArray(event["changes"]) && event["changes"].length === 0;

const hasOneReaction = (suites: ReadonlyArray<Suite>) => suites.length > 0 && suites.every(({ cases: { reactionsPerPerson } }) => reactionsPerPerson === "one");

const joinedStrangers = ({ known, binding }: Engine, { self, chat, person, other, one, two, three, mine, later, isGroup }: Sample) => {
  const strangers = { person: [[self, chat, other], [self, person, other]], thread: [[self, chat, other], [self, person, other], ...(isGroup === true ? [[chat, person]] : [])], message: [[one, two, three, mine, later].map(({ id }) => id)] } as const;
  const joined = (["person", "thread", "message"] as const).flatMap((kind) => strangers[kind].flatMap((ids) => ids.flatMap((id, index) => ids.slice(index + 1).flatMap((next) => (id !== next && known.isSame(binding, kind, id, next) ? [`AliasFound joined the ${kind} ${id} with ${next}, and they are two`] : [])))));
  return [...new Set(joined)];
};

const playedCase = ({ stage: staged, without: features }: Candidate, bridge: Bridge, bridgeCase: BridgeCase, route: string, { within }: Waits, isOneReaction: boolean, at: (place: string) => void, sample?: Sample) =>
  Effect.gen(function* () {
    const given = yield* staged({ ...bridgeCase, route });
    const { engine, stage, problems: ownProblems } = watchedWrites(yield* engineWith({ bridge, account: "account-1", route, reach: given.reach, session: given.session }), given, bridgeCase.self, resendWatch, ownChangeProblems(bridge.capabilities), features, sample);
    const { capabilities } = bridge;
    const texts = textsOf(bridgeCase);
    const answers: Array<Answered> = [];
    const older: Array<Sent> = [];
    const brought = new Set<Json | undefined>();
    const waiting: Array<Arrived> = [];
    const attachments = new Map<string, Schema.JsonObject>();
    const replaced = new Set<string>();
    const names = new Map<Json, Json>();
    const posted: Array<Schema.JsonObject> = [];
    const told: Array<Arrived> = [];
    const accepted = new Map<Json | undefined, Schema.JsonObject>();
    const isOwnPerson = (id: Json | undefined) => typeof id === "string" && engine.known.isSame(engine.binding, "person", bridgeCase.self, id);
    let nextWrite: Extract<Happening, { readonly _tag: "NextWrite" }> | undefined;
    let renewals: number | undefined;
    let isSigningIn = false;
    let writes = 0;
    let reached: Json | undefined;

    const readable = (seen: Observed) => ("json" in seen ? Effect.succeed(withShortThreads(seen.json, engine)) : ended(`${seen.of} breaks the contract: ${seen.malformed}`));

    let empty = 0;
    const taken = Effect.gen(function* () {
      while (waiting.length === 0) {
        const event = yield* readable(yield* Queue.take(engine.events));
        const all = arrivedOf(event);
        if (all.length === 0) empty += 1;
        for (const arrived of all) {
          const problems = "change" in arrived ? [...kindProblems(arrived.change, arrived.repeatable === true, capabilities), ...mixedKinds(arrived.change, texts)] : [];
          if (problems.length > 0) return yield* ended(...problems);
          const message = "change" in arrived ? arrived.change["message"] : undefined;
          if (isObject(message)) brought.add(message["id"]);
          waiting.push(arrived);
        }
      }
    });
    const nextEvent = Effect.suspend(() => {
      empty = 0;
      return Effect.map(within(taken, () => (empty === 0 ? "no event arrived" : `only ${empty} empty batches arrived`)), () => waiting.shift());
    });

    const compare = (expected: Json, actual: Json, at: string) => {
      const found = differences(withGivenIds(expected, actual, attachments), withoutLocators(actual), at);
      return found.length === 0 ? Effect.void : ended(...found);
    };

    const connected = Effect.gen(function* () {
      const failed = yield* within(engine.connect, () => "connect did not end");
      if (failed !== undefined) return yield* ended(`connect ended with ${JSON.stringify(failed)}`);
      const ready = { event: { _tag: "Health", state: "ready" } };
      const aliases: Array<Arrived> = [];
      let arrived = yield* nextEvent;
      while (arrived !== undefined && (isAway(arrived) || isAlias(arrived) || isListed(arrived, bridgeCase, isOwnPerson))) {
        if (isAlias(arrived)) aliases.push(arrived);
        arrived = yield* nextEvent;
      }
      if (arrived !== undefined) yield* compare(...comparableArrival(ready, arrived, capabilities), "after connect");
      waiting.unshift(...aliases);
    });

    const owed: Array<Schema.JsonObject> = [];

    const withOwnIds = (link: Schema.JsonObject, event: Schema.JsonObject): Schema.JsonObject => {
      if (event["posted"] !== undefined) return { ...event, posted: withWantedIds(engine, link["posted"], event["posted"]) };
      const gap = event["_tag"] === "SyncGap" && writes > 0 ? withWantedIds(engine, link, event) : undefined;
      return isObject(gap) ? gap : event;
    };

    const ownChanges: ReadonlyArray<Json | undefined> = ["MessageEdited", "MessageDeleted"];

    const operations = { MessageEdited: "Edit", MessageDeleted: "Delete" } as const;

    const isOfAnOwnWrite = (step: CaseStep) => {
      if ("event" in step) return isObject(step.event) && step.event["_tag"] === "PostLinked";
      if (!("change" in step) || !isObject(step.change)) return false;
      const { _tag: kind, messageId } = step.change;
      return bridgeCase.steps.some((held) => "engine" in held && (held.engine._tag === "Edit" || held.engine._tag === "Delete") && held.engine._tag === operations[kind as keyof typeof operations] && held.engine.message === messageId);
    };

    const withoutAnEmptyList = (change: Schema.JsonObject): Schema.JsonObject => {
      const { content } = change;
      return isObject(content) && Array.isArray(content["attachments"]) && content["attachments"].length === 0 ? { ...change, content: without(content, "attachments") } : change;
    };

    const asLive = (arrived: Arrived): Arrived => ("change" in arrived && arrived.source === "repair" ? { ...arrived, source: "live" } : arrived);

    const withOneId = (step: CaseStep, arrived: Arrived): Arrived => {
      if ("event" in step && "event" in arrived) return isObject(step.event) ? { event: withOwnIds(step.event, arrived.event) } : arrived;
      if (writes === 0 || !("change" in step) || !("change" in arrived) || !ownChanges.includes(arrived.change["_tag"])) return arrived;
      const change = withWantedIds(engine, step.change, arrived.change);
      if (!isObject(change)) return arrived;
      return isOfAnOwnWrite(step) ? { ...(step.source === "live" ? asLive(arrived) : arrived), change: withoutAnEmptyList(change) } : { ...arrived, change };
    };

    const isMessageItself = (step: CaseStep, arrived: Arrived | undefined): step is Extract<CaseStep, { readonly event: Json }> & { readonly event: Schema.JsonObject } => {
      if (arrived === undefined || !("change" in arrived) || !("event" in step) || !isObject(step.event) || !isObject(step.event["posted"]) || !isOwn(arrived)) return false;
      const message = withWantedIds(engine, step.event["posted"], arrived.change["message"] ?? null);
      return isObject(message) && message["id"] === step.event["posted"]["id"];
    };

    const isOwn = (arrived: Arrived) =>
      "change" in arrived &&
      posted.some((change) => {
        const told = withWantedIds(engine, change["message"], arrived.change["message"] ?? null);
        if (!isObject(told)) return false;
        const message: Schema.JsonObject = isObject(told["author"]) ? { ...told, author: without(without(told["author"], "name"), "isBot") } : told;
        const isTimeOpen = isObject(change["message"]) && change["message"]["timestamp"] === undefined;
        const [expected, actual] = comparableArrival({ change, source: "live" }, { ...asLive(arrived), change: { ...arrived.change, message: isTimeOpen ? without(message, "timestamp") : message } }, capabilities);
        return differences(expected, withoutLocators(actual), "arrived").length === 0;
      });

    const isAcceptedPost = ({ _tag: kind, update }: Schema.JsonObject) => {
      if (kind !== "PostUpdated" || !isObject(update) || update["state"] !== "accepted" || update["upTo"] !== undefined) return false;
      const isOf = (post: Schema.JsonObject) => {
        const held = withWantedIds(engine, post, { messageId: update["messageId"] ?? null, thread: update["thread"] ?? null });
        return isObject(held) && held["thread"] === post["thread"] && (held["messageId"] === null || held["messageId"] === post["messageId"]);
      };
      return [...accepted].some(([request, post]) => (update["request"] === undefined ? update["messageId"] !== undefined : update["request"] === request) && isOf(post));
    };

    const isAwaitedBy = (step: CaseStep, arrived: Arrived) => {
      if (!("event" in step || "change" in step)) return false;
      const [expected, actual] = comparableArrival(step, withOneId(step, arrived), capabilities);
      return differences(expected, withoutLocators(actual), "arrived").length === 0;
    };

    const isSameAs = (before: Arrived) => (arrived: Arrived) => {
      if ("event" in before) return "event" in arrived && isDeepStrictEqual(before.event, withOwnIds(before.event, arrived.event));
      if (!("change" in arrived)) return false;
      const again = withWantedIds(engine, before.change, arrived.change);
      if (!isObject(again)) return false;
      const unsaid = ["occurrence", "authorId", "timestamp"].filter((field) => before.change[field] === undefined || again[field] === undefined);
      const [first, second] = [before.change, again].map((change) => withoutLocators(unsaid.reduce<Schema.JsonObject>((held, field) => without(held, field), withoutAnEmptyList(change))));
      return isDeepStrictEqual(first, second);
    };

    const isToldAgain = (arrived: Arrived, step?: CaseStep) => told.some((before) => isSameAs(before)(arrived)) && (step === undefined || !isAwaitedBy(step, arrived));

    const isAllowed = (arrived: Arrived, step?: CaseStep) => {
      if (isToldAgain(arrived, step)) return true;
      if (isListed(arrived, bridgeCase, isOwnPerson, step) || joinsAnOwnId(arrived, bridgeCase, step)) return true;
      if ("change" in arrived) return isOwn(arrived) && !(step !== undefined && "change" in step && isObject(arrived.change["message"]) && isMessageOf(step.change, arrived.change["message"]["id"]));
      if (owed.some((link) => differences(link, withOwnIds(link, arrived.event), "link").length === 0)) return true;
      if (isAcceptedPost(arrived.event) && (step === undefined || !isAwaitedBy(step, arrived))) return true;
      const { _tag: kind, state } = arrived.event;
      const isAwaited = step !== undefined && "event" in step && isObject(step.event) && step.event["state"] === state;
      return kind === "Health" && !isAwaited && bridgeCase.allows?.some((allowed) => allowed === state) === true;
    };

    const isAllowedLast = (event: Observed) => {
      if (!("json" in event)) return false;
      const arrivals = arrivedOf(withShortThreads(event.json, engine));
      return isEmptyBatch(event.json) || (arrivals.length > 0 && arrivals.every((arrived) => isAllowed(arrived) && (!("change" in arrived) || kindProblems(arrived.change, arrived.repeatable === true, capabilities).length === 0)));
    };

    const nameOf = (held: Arrived | Observed | Answered) => shown(withoutLocators("json" in held ? held.json : held));

    const unexpected = Effect.map(Queue.clear(engine.events), (events) => [...waiting.splice(0).filter((arrived) => !isAllowed(arrived)), ...events.filter((event) => !isAllowedLast(event))]);

    const restarted = Effect.gen(function* () {
      const left = bridgeCase.allows === undefined ? [] : yield* unexpected;
      if (left.length > 0) return yield* ended(`the case expects nothing before the restart, and there was ${left.map(nameOf).join(", ")}`);
      yield* connected;
    });

    const measured = (operation: string, asking: Effect.Effect<Answered>) =>
      Effect.gen(function* () {
        const answer = yield* within(asking, () => `${operation} did not answer`);
        const size = "json" in answer ? bytesOf(answer.json) : 0;
        if (size > ceilings.bodyBytes) return yield* ended(`the answer of ${operation} has ${size} bytes, and the ceiling is ${ceilings.bodyBytes}`);
        answers.push(answer);
      });

    const pageOf = (chat: string, answer: Answered | undefined) => {
      const page = answer !== undefined && "json" in answer && isObject(answer.json) && answer.json["_tag"] === "Page" ? answer.json : undefined;
      const [rows, coverage] = [page?.["rows"], page?.["coverage"]];
      for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) brought.add(row["id"]);
      if (!isObject(coverage) || typeof coverage["since"] !== "string" || typeof coverage["until"] !== "string") return Effect.void;
      const { since, until } = coverage;
      const missing = older.filter((message) => message.chat === chat && message.at >= since && message.at <= until && !brought.has(message.id));
      return missing.length === 0 ? Effect.void : ended(`coverage names the time from ${since} to ${until}, and ${missing.map(({ id }) => id).join(", ")} of that time did not arrive`);
    };

    const play = (happening: Happening) =>
      Effect.gen(function* () {
        if (happening._tag === "HistoryHeld" && happening.later !== true) older.push(...happening.messages);
        if (happening._tag === "NextWrite") nextWrite = happening;
        yield* within(stage.play(happening), () => `the bridge did not take ${happening._tag}`);
        if (happening._tag === "TokenEnds" && happening.answer === "lost") yield* turnsOf(resendWatch);
      });

    const written = (action: WriteAction) =>
      Effect.gen(function* () {
        const wanted = writeOf(action);
        const { operation } = wanted;
        const before = stage.count("writes");
        if (action._tag === "Post" && nextWrite?.id !== undefined) {
          const { id, at: timestamp, hides, until } = nextWrite;
          const content = hides === "timer" ? { contentState: "expiring", ...(until === undefined ? {} : { expiresAt: until }) } : { contentState: "normal", author: { id: bridgeCase.self, isSelf: true }, text: action.text, mentions: [], attachments: [] };
          posted.push({ _tag: "MessageCreated", message: { id, thread: action.chat, ...(timestamp === undefined ? {} : { timestamp }), ...content } });
        }
        const isToldEarly = engine.known.events(engine.binding).some((event) => event._tag === "PostUpdated" && event.update.request === action.id);
        if (action._tag === "Post" && !isToldEarly && isTaking(nextWrite?.ends ?? "accepted")) accepted.set(action.id, { thread: action.chat, messageId: nextWrite?.id ?? null });
        nextWrite = undefined;
        const answer = yield* within(askedWith(engine, action), () => `${operation} did not answer`);
        answers.push(answer);
        const sent = stage.count("writes") - before;
        writes += sent;
        if (sent > 1) return yield* ended(`${operation} reached the service ${sent} times, and a bridge sends once`);
        if (sent === 1) return yield* compare({ ...wanted }, { ...stage.lastWrite() }, "sent");
        if ("json" in answer && isObject(answer.json) && answer.json["_tag"] === "Submitted") return yield* ended(`${operation} answered Submitted, and nothing reached the service`);
      });

    const known = (value: Json) => Effect.sync(() => void answers.push({ json: value }));

    const act = (action: EngineAction): Effect.Effect<void, CaseEnded> => {
      switch (action._tag) {
        case "SignIn":
          isSigningIn = true;
          return engine.signIn;
        case "Answer": {
          const fields = Object.fromEntries(Object.entries(action.fields).map(([name, value]) => [name, Redacted.make(value)]));
          return Effect.flatMap(engine.answer(fields), (taken) => (taken ? Effect.void : ended("no step waits for an answer")));
        }
        case "Connect":
          return connected;
        case "Restart":
          return restarted;
        case "Stop":
          return Effect.flatMap(Effect.andThen(within(engine.stop, theEnd), stillOpen(stage)), (left) => (left.length === 0 ? Effect.void : ended(...left)));
        case "History": {
          const { id, chat, from, limit } = action;
          if (from === "reached" && reached === undefined) return ended("no earlier page named the place that it reached");
          const start = from === undefined ? {} : { from: from === "reached" ? reached : { messageId: from.id, timestamp: from.at, isSelf: from.mine } };
          const asking = measured("history", engine.history(decodeHistory({ id, thread: engine.address(chat), direction: "backward", limit, ...start })));
          return Effect.andThen(asking, Effect.suspend(() => pageOf(chat, answers.at(-1))));
        }
        case "Post":
        case "Edit":
        case "Delete":
          return written(action);
        case "FetchMessage":
          return measured("fetchMessage", engine.fetchMessage(action.chat, MessageId.make(action.message)));
        case "GetThread":
          return measured("getThread", engine.getThread(action.chat));
        case "Download": {
          const attachment = attachments.get(fileAt(action.message, action.file));
          if (attachment === undefined) return ended(`no message brought the file ${action.file}`);
          const source = { thread: engine.address(action.chat), messageId: MessageId.make(action.message) };
          return measured("download", engine.download({ source, attachment: decodeAttachment({ id: action.file, ...attachment }), maxBytes: action.maxBytes }));
        }
        case "Run":
          return measured(action.operation, engine.run(action.operation, action.input));
        case "People":
          return known(engine.known.people(engine.binding).map((ids) => [...ids]));
        case "Reactions":
          return known(engine.known.reactions(engine.binding).filter((occurrence) => !replaced.has(occurrence)).map((occurrence) => names.get(occurrence) ?? occurrence).toSorted());
        case "OwnChat":
          return known([...(engine.known.ownChat(engine.binding, bridgeCase.self) ?? [])]);
        case "Messages":
          return known(engine.known.messages(engine.binding).map((ids) => [...ids]));
        case "Count":
          if (action.of === "refused addresses") return known(engine.traffic.refused.length);
          if (action.of === "renewals") renewals = stage.count("renewals");
          return known(action.of === "epochs" ? engine.epochs.size : stage.count(action.of));
      }
    };

    const nextAnswer = Effect.suspend(() => {
      const held = answers.shift();
      if (held !== undefined) return Effect.succeed(held);
      if (!isSigningIn) return ended("nothing was asked");
      isSigningIn = false;
      return within(engine.signedIn, () => "the sign-in did not end");
    });

    const expectNext = (step: Exclude<CaseStep, { readonly service: Happening } | { readonly engine: EngineAction }>) =>
      Effect.gen(function* () {
        if ("step" in step) {
          const offered = yield* readable(yield* within(Queue.take(engine.steps), () => "no step was offered"));
          return yield* compare(step.step, comparableStep(step.step, offered), "step");
        }
        if ("answer" in step || "refused" in step) {
          const answer = yield* nextAnswer;
          if ("refused" in answer) return yield* compare({ ...step }, comparableRefusal(step, answer), "answer");
          const value = yield* readable(answer);
          if (isObject(value) && value["_tag"] === "Page") reached = value["reached"];
          if ("refused" in step) return yield* compare({ ...step }, { answer: value }, "answer");
          return yield* compare({ answer: allowedIn(step.answer, capabilities) }, { answer: allowedIn(comparableAnswer(step.answer, value), capabilities) }, "answer");
        }
        let first = yield* nextEvent;
        while (first !== undefined && isAllowed(first, step)) {
          if (isMessageItself(step, first)) return void owed.push(step.event);
          first = yield* nextEvent;
        }
        const old = isOneReaction && first !== undefined ? removalOfTheOld(step, first, waiting[0]) : undefined;
        if (typeof old === "string") replaced.add(old);
        const arrived = withNamedOccurrence(step, old === undefined ? first : waiting.shift(), names);
        if (arrived === undefined) return;
        yield* compare(...comparableArrival(step, withOneId(step, arrived), capabilities), "arrived");
        if (isOfAnOwnWrite(step)) told.push(arrived);
      });

    if (bridgeCase.starts === "linked") yield* connected.pipe(Effect.mapError(({ problems, end }) => new CaseEnded(problems.map((problem) => `${beforeAll}: ${problem}`), end)));
    for (const [index, step] of bridgeCase.steps.entries()) {
      at(`step ${index + 1}`);
      const played = "service" in step ? play(step.service) : "engine" in step ? act(step.engine) : expectNext(step);
      yield* played.pipe(Effect.mapError(({ problems, end }) => new CaseEnded(problems.map((problem) => `step ${index + 1}: ${problem}`), end)));
    }
    at("after the last step");
    yield* writes > 0 || renewals !== undefined ? turnsOf(resendWatch) : settled;
    const own = yield* ownProblems(closingTime);
    const sent = stage.count("writes");
    const renewed = stage.count("renewals");
    yield* within(engine.stop, theEnd);
    const left = [...(yield* unexpected), ...(yield* Queue.clear(engine.steps)), ...answers];
    const problems = [...own, ...(sample === undefined ? [] : joinedStrangers(engine, sample)), ...(sent === writes ? [] : [`the case asked for ${writes} writes, and ${sent} reached the service`]), ...(renewals === undefined || renewals === renewed ? [] : [`the case counted ${renewals} renewals, and there were ${renewed} at its end`]), ...(left.length === 0 ? [] : [`the case expects nothing more, and there was ${left.map(nameOf).join(", ")}`]), ...(yield* stillOpen(stage))];
    if (problems.length > 0) return yield* ended(...problems);
  }).pipe(Effect.scoped);

type Played = Pick<CaseVerdict, "problems" | "end">;

interface Judged {
  readonly route: string;
  readonly bridgeCase: BridgeCase;
  readonly verdict: CaseVerdict;
  readonly control?: CaseVerdict;
}

interface Tally {
  readonly cases: number;
  readonly passed: number;
  readonly recorded: number;
  readonly undeclared: number;
  readonly unreached: number;
}

export const runCase = (candidate: Candidate, bridgeCase: BridgeCase, route: string, longest = patience, isOneReaction = false, sample?: Sample): Effect.Effect<CaseVerdict> => {
  const missing = missingFor(candidate, bridgeCase, route);
  if (missing.length > 0) return Effect.succeed({ problems: [], undeclared: missing });
  const { bridge, problems: unfit } = fitted(candidate, bridgeCase, route);
  if (unfit.length > 0) return Effect.succeed({ problems: unfit, undeclared: [] });
  const waits = waitsOf(longest);
  let place = beforeAll;
  const playing = playedCase(candidate, bridge, bridgeCase, route, waits, isOneReaction, (next) => (place = next), sample).pipe(
    Effect.match({ onSuccess: (): Played => ({ problems: [] }), onFailure: ({ problems, end }): Played => ({ problems, end }) }),
    Effect.catchCause((cause) => Effect.succeed<Played>({ problems: [Cause.pretty(cause)], end: "error" })),
  );
  return limited(playing, longest, (late): Played => ({ problems: [`${place}: ${waits.last()}, and the case ${late}`], end: "time" })).pipe(
    Effect.map(({ problems, end }) => ({ problems, undeclared: [], ...(end === undefined ? {} : { end: place === beforeAll ? "start" : end }) })),
  );
};

const controlOf = ({ bridge: { capabilities }, ...candidate }: Candidate): Candidate => {
  const { requests, site, state } = chatBridge.capabilities;
  const file: Schema.JsonObject = JSON.parse(JSON.stringify(encodeCapabilities({ ...capabilities, requests: [...capabilities.requests, ...requests], site, state })));
  return { ...candidate, bridge: defineBridge({ ...chatBridge, capabilities: file }), stage: (start) => Effect.map(candidate.stage(start), (stage) => ({ ...stage, session: sessionAt(start) })) };
};

const judgedCase = (candidate: Candidate, platform: string, bridgeCase: BridgeCase, route: string, longest: Duration.Duration, isOneReaction = false, sample?: Sample): Effect.Effect<Judged> => {
  const running = runCase(candidate, bridgeCase, route, longest, isOneReaction, sample);
  if (candidate.platforms === "all" || missingFor(candidate, bridgeCase, route).length > 0) return Effect.map(running, (verdict) => ({ route, bridgeCase, verdict }));
  const controlling = runCase(controlOf(candidate), bridgeCase, route, Duration.min(longest, controlPatience), isOneReaction);
  return Effect.map(Effect.all([running, controlling], { concurrency: "unbounded" }), ([verdict, control]) => {
    const isEmpty = control.problems.length === 0;
    return { route, bridgeCase, control, verdict: isEmpty ? { ...verdict, problems: [...verdict.problems, `the invented bridge passes this case too, so it proves nothing about ${platform}`] } : verdict };
  });
};

const controlLines = (label: string, judged: ReadonlyArray<Judged>) =>
  judged.flatMap(({ route, bridgeCase: { id }, control }) => (control?.end === undefined ? [] : [`control: ${label}, route ${route}, case ${id}: the invented bridge ended ${ends[control.end]}: ${control.problems[0] ?? ""}`]));

const tallyOf = (judged: ReadonlyArray<Judged>, recorded: ReadonlySet<string> = new Set()): Tally => {
  const passed = judged.filter(({ verdict }) => verdict.problems.length === 0 && verdict.undeclared.length === 0);
  return {
    cases: judged.length,
    passed: passed.length,
    recorded: passed.filter(({ bridgeCase }) => recorded.has(bridgeCase.id)).length,
    undeclared: judged.filter(({ verdict }) => verdict.undeclared.length > 0).length,
    unreached: judged.filter(({ control }) => control?.end === "start").length,
  };
};

const isInvented = (destination: string) => new RegExp(`^[a-z]+://(?:[^/]*[.])?${RegExp.escape(inventedDomain)}(?=[:/]|$)`, "u").test(destination);

const originProblems = ({ behind, platforms }: Candidate): ReadonlyArray<string> => {
  const own = Behind.literals.filter((held) => held !== "invented service");
  if (!Behind.literals.includes(behind)) return [`the candidate does not say what stands behind its bridge, and behind has to be ${own.map((held) => `"${held}"`).join(" or ")}`];
  return (behind === "invented service") === (platforms === "all") ? [] : [`"invented service" stands behind the bridge of ${inventedFile} alone, which has the platforms "all"`];
};

const borrowedProblems = ({ bridge: { capabilities }, platforms }: Candidate): ReadonlyArray<string> => {
  const borrowed = platforms === "all" ? [] : [...new Set(capabilities.requests.map(({ destination }) => destination).filter(isInvented))];
  return borrowed.length === 0 ? [] : [`requests in capabilities.json names ${borrowed.join(" and ")}, which is the invented service and no part of a platform`];
};

const PackageVersion = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

const installedVersion = (name: string, folder: string): string | undefined => {
  const file = path.join(folder, "node_modules", name, "package.json");
  if (existsSync(file)) return Schema.decodeUnknownSync(PackageVersion)(readFileSync(file, "utf8")).version;
  const above = path.dirname(folder);
  return above === folder ? undefined : installedVersion(name, above);
};

const libraryProblems = ({ bridge: { capabilities } }: Candidate, folder: string | undefined): ReadonlyArray<string> => {
  const { library, runtime } = capabilities;
  if (library === undefined || runtime !== "library" || folder === undefined) return [];
  const installed = installedVersion(library.name, folder);
  return installed === library.version ? [] : [`library in capabilities.json names ${library.name} ${library.version}, and ${installed === undefined ? "it is not installed" : `${installed} is installed`}`];
};

const resultLine = ({ behind, platforms }: Candidate, tallies: ReadonlyArray<Tally>) => {
  const total = (of: keyof Tally) => tallies.reduce((sum, tally) => sum + tally[of], 0);
  const unreached = platforms === "all" ? "" : `, ${total("unreached")} whose control ended before its first step`;
  return `Behind the bridge: ${behind}. ${total("passed")} of ${total("cases")} cases pass, ${total("recorded")} recorded, ${total("undeclared")} not declared${unreached}.`;
};

export const refusalsOf = ({ bridge: { capabilities } }: Candidate, suites: ReadonlyArray<Suite>): ReadonlyArray<string> => {
  const declared = new Set(capabilities.deliveries.flatMap(({ changeKinds }) => changeKinds));
  const needed = suites.flatMap(({ platform, cases: { cases } }) => cases.flatMap(({ id, changeKinds }) => changeKinds.map((kind) => [kind, `${platform}, ${id}`] as const)));
  const lacking = new Map(needed.filter(([kind]) => !declared.has(kind)).toReversed());
  const reads = capabilities.messaging.some(({ capability }) => capability === "messaging.read");
  return [
    ...(capabilities.interfaceMajors.includes(interfaceMajor) ? [] : [`interfaceMajors names ${capabilities.interfaceMajors.join(", ")}, and this contract has the major ${interfaceMajor}`]),
    ...(needed.length > 0 && routesOf(capabilities).length === 0 ? ["messaging names no route, and a case needs one"] : []),
    ...(reads && !declared.has("MessageCreated") ? ["messaging.read needs MessageCreated in deliveries"] : []),
    ...[...lacking].map(([kind, needs]) => `deliveries lacks ${kind}, which the case ${needs} expects`),
  ];
};

const askedOf = (engine: Engine): Readonly<Record<ChatOperation, Effect.Effect<Answered>>> => {
  const [thread, id, messageId] = [engine.address("chat-1"), WriteRequestId.make("write-1"), MessageId.make("message-1")];
  const written = { id, thread, content: { text: "An invented text" } };
  return {
    history: engine.history(decodeHistory({ id: "history-1", thread, direction: "backward", limit: 1 })),
    post: engine.post(written),
    edit: engine.edit({ ...written, messageId }),
    delete: engine.delete({ id, thread, messageId, authorId: null, isSelf: null, scope: "self" }),
    fetchMessage: engine.fetchMessage("chat-1", messageId),
    getThread: engine.getThread("chat-1"),
    findPost: engine.findPost(id),
    download: engine.download({ source: { thread, messageId }, attachment: { id: "file-1" }, maxBytes: 1 }),
  };
};

const undeclaredName = "an operation that no file names";

const named = (id: string, minute: string) => ({ id, at: `2026-12-01T10:${minute}:00.000Z` });

const invented: Sample = { self: "person-1", person: "person-2", other: "person-3", chat: "chat-1", one: named("message-1", "00"), two: named("message-2", "05"), three: named("message-3", "10"), mine: named("message-4", "15"), later: named("message-5", "20"), isGroup: true };

export const sampleOf = (suites: ReadonlyArray<Suite>): Sample => suites.flatMap(({ cases: { sample } }) => (sample === undefined ? [] : [sample]))[0] ?? invented;

const filled = (value: Json, sample: Sample): Json => {
  if (typeof value === "string" && value.startsWith("$")) {
    const found = value.slice(1).split(".").reduce<Json | undefined>((held, key) => (isObject(held) ? held[key] : undefined), { ...sample });
    const text = isObject(found) ? found["id"] : found;
    if (text === undefined) throw new Error(`the sample has no ${value}`);
    return text;
  }
  if (Array.isArray(value)) return value.map((held) => filled(held, sample));
  return isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, held]) => [key, filled(held, sample)])) : value;
};

const decodeGeneral = Schema.decodeUnknownSync(GeneralCases, { onExcessProperty: "error" });

export const generalCases = (sample: Sample): ReadonlyArray<BridgeCase> => decodeGeneral(filled(JSON.parse(readFileSync(generalFile, "utf8")), sample)).cases;

interface Probe {
  readonly longest?: Duration.Duration;
  readonly sample?: Sample;
  readonly asks?: typeof askedOf;
  readonly only?: string;
}

type Trial = (engine: Engine, stage: WatchedStage, within: Waits["within"]) => Effect.Effect<ReadonlyArray<string>, CaseEnded>;

interface NamedTrial {
  readonly name: string;
  readonly trial: Trial;
}

const probing = ({ bridge, stage: staged, without: features }: Candidate, route: string, { longest = patience, sample = invented }: Probe, { name, trial }: NamedTrial) => {
  const { within, last } = waitsOf(longest);
  const run = Effect.gen(function* () {
    const stage = yield* staged({ self: sample.self, starts: "linked", route });
    const engine = yield* engineWith({ bridge, account: "account-1", route, reach: stage.reach, session: stage.session });
    const connected = yield* within(engine.connect, () => "connect did not end");
    if (connected !== undefined) return [`connect ended with ${JSON.stringify(connected)}`];
    yield* Effect.option(within(firstOf(engine), () => "no event arrived after connect"));
    const watched = watchedWrites(engine, stage, sample.self, resendWatch, ownChangeProblems(bridge.capabilities), features, sample);
    const problems = yield* trial(watched.engine, watched.stage, within);
    yield* watched.rested;
    const own = yield* watched.problems(resendWatch);
    yield* within(engine.stop, theEnd);
    return [...problems, ...own, ...watched.extras(), ...engine.broken(), ...joinedStrangers(engine, sample)];
  }).pipe(Effect.scoped, Effect.catch(({ problems }) => Effect.succeed(problems)), Effect.catchCause((cause) => Effect.succeed([Cause.pretty(cause)])));
  return limited(run, longest, (late) => [`${last()}, and the probe ${name} ${late}`]);
};

const endings = {
  accepted: { after: "an accepted answer", outcome: "Submitted" },
  refused: { after: "a refusal", outcome: "Rejected" },
  lost: { after: "an answer that nobody can read", outcome: "Unknown" },
  unavailable: { after: "the status 502", outcome: "Unknown" },
  cut: { after: "a cut connection", outcome: "Unknown" },
} as const;

type Ending = keyof typeof endings;

const allEndings: ReadonlyArray<Ending> = ["accepted", "refused", "lost", "unavailable", "cut"];

const writesOf = ({ self, chat, mine }: Sample): ReadonlyArray<WriteAction> => [
  { _tag: "Post", id: "write-1", chat, text: "An invented text" },
  { _tag: "Edit", id: "write-1", chat, message: mine.id, text: "An invented text" },
  { _tag: "Delete", id: "write-1", chat, message: mine.id, author: self, mine: true, scope: "everyone" },
];

const sentOnce = (action: WriteAction, ends: Ending, sample: Sample, mayRefuse = false): Trial => (engine, stage, within) =>
  Effect.gen(function* () {
    const wanted = writeOf(action);
    const { operation } = wanted;
    if (engine.lacking().includes(operation)) return [];
    const { outcome } = endings[ends];
    const after = `after ${endings[ends].after}`;
    yield* stage.play({ _tag: "NextWrite", ends, ...(isTaking(ends) && operation === "post" ? sample.later : {}) });
    const answer = yield* within(askedWith(engine, action), () => `${operation} did not answer`, ` ${after}`);
    yield* turnsOf(resendWatch);
    const sent = stage.count("writes");
    const given = "json" in answer && isObject(answer.json) ? answer.json : undefined;
    const isUnsent = given?.["_tag"] === "Rejected" && sent === 0;
    if (mayRefuse && isUnsent) return [];
    if (action._tag === "Delete" && action.scope === "everyone" && isUnsent) return yield* sentOnce({ ...action, scope: "self" }, ends, sample)(engine, stage, within);
    return [
      ...(given?.["_tag"] === outcome ? [] : [`${operation} answered ${shown(given?.["_tag"] ?? { ...answer })} ${after}, and only ${outcome} is right`]),
      ...(sent === 1 ? differences({ ...wanted }, { ...stage.lastWrite() }, `${operation} ${after}: sent`) : [`${operation} reached the service ${sent} times ${after}, and a bridge sends once`]),
    ];
  });

const deletedForSelf = (action: WriteAction, sample: Sample): Trial => (engine, stage, within) => Effect.map(sentOnce(action, "accepted", sample, true)(engine, stage, within), (problems) => problems.map((problem) => `on the own side, ${problem}`));

const outages = { ConnectionLost: "a server error", ConnectionSilent: "no answer" } as const;

const outageTime = Duration.seconds(1);

const stoppedWhileRenewing = (engine: Engine, stage: Stage, within: Waits["within"], answer: "held" | "kept") =>
  Effect.gen(function* () {
    const before = new Map([...engine.session].map(([key, value]) => [key, value.slice()]));
    yield* within(stage.play({ _tag: "TokenEnds", next: "token-2", answer }), () => "the bridge did not take TokenEnds");
    if (stage.count("renewals") === 0) return ["the token ended, and the bridge asked for no renewal"];
    if (isDeepStrictEqual(before, new Map(engine.session))) return ["the bridge asked for a renewal and saved no mark before it"];
    const late = yield* stopped({ engine }, "an end during a renewal");
    if (late.length > 0) return late;
    yield* Queue.clear(engine.events);
    return yield* stillOpen(stage);
  });

const stateIn = (seen: Observed) => ("json" in seen && isObject(seen.json) ? String(seen.json["state"] ?? seen.json["_tag"]) : JSON.stringify(seen));

const onceRenewed = (stage: Stage, when: string) => (stage.count("renewals") === 1 ? [] : [`the bridge renewed ${stage.count("renewals")} times ${when}, and a found mark allows no repetition`]);

const afterTheOutage = ({ events }: Engine) =>
  Effect.gen(function* () {
    for (;;) {
      const state = stateIn(yield* Queue.take(events));
      if (state !== "disconnected") return state;
    }
  });

const waitsForAnAnswer = (outage: keyof typeof outages): Trial => (engine, stage, within) =>
  Effect.gen(function* () {
    const when = `with ${outages[outage]} for the saved session`;
    const stopped = yield* stoppedWhileRenewing(engine, stage, within, "held");
    if (stopped.length > 0) return stopped;
    yield* stage.play({ _tag: outage });
    const connected = yield* withinTurns(engine.connect, outageTime);
    const refusal = Option.getOrUndefined(connected);
    if (refusal !== undefined && "refused" in refusal && refusal.refused === "Unauthenticated") return [`connect ended with Unauthenticated ${when}`];
    yield* Effect.sleep(outageTime);
    const again = Option.isSome(connected) && refusal === undefined ? Effect.succeed(undefined) : engine.connect;
    const back = yield* Effect.result(within(Effect.all([stage.play({ _tag: "ConnectionBack" }), again], { concurrency: "unbounded" }), () => "the bridge did not come back", ` ${when}`));
    if (Result.isFailure(back)) {
      const reported = (yield* Queue.clear(engine.events)).map(stateIn).find((state) => state !== "disconnected" && state !== "ready");
      return reported === undefined ? back.failure.problems : [`the bridge reported ${reported} ${when}`];
    }
    const state = yield* within(afterTheOutage(engine), () => "the bridge did not report ready", ` ${when}`);
    return state === "ready" ? onceRenewed(stage, when) : [`the bridge reported ${state} ${when}`];
  });

const reportsARefusal: Trial = (engine, stage, within) =>
  Effect.gen(function* () {
    const when = "after the provider refused the saved session";
    const stopped = yield* stoppedWhileRenewing(engine, stage, within, "kept");
    if (stopped.length > 0) return stopped;
    const refusal = yield* within(engine.connect, () => "connect did not end", ` ${when}`);
    let state = refusal === undefined ? "nothing" : "refused" in refusal && refusal.refused === "Unauthenticated" ? "signed_out" : JSON.stringify(refusal);
    const reported = Effect.gen(function* () {
      do state = stateIn(yield* Queue.take(engine.events));
      while (state === "disconnected");
    });
    if (refusal === undefined) yield* Effect.option(within(reported, () => "no event arrived", ` ${when}`));
    return state === "signed_out" ? onceRenewed(stage, when) : [`the bridge reported ${state} ${when}, and only signed_out is right`];
  });

const renewalProbes: ReadonlyArray<NamedTrial> = [
  { name: "stopped-renewal-and-a-server-error", trial: waitsForAnAnswer("ConnectionLost") },
  { name: "stopped-renewal-and-no-answer", trial: waitsForAnAnswer("ConnectionSilent") },
  { name: "stopped-renewal-and-a-refused-session", trial: reportsARefusal },
];

const isWithoutRenewal = ({ without = [] }: Candidate) => without.includes("renewal");

const isWithoutConnection = ({ without = [] }: Candidate) => without.includes("connection");

const restsAtTheEnd: Trial = (engine, stage, within) =>
  Effect.gen(function* () {
    const before = engine.traffic.asked();
    yield* within(engine.stop, theEnd);
    yield* stillOpen(stage);
    yield* turnsOf(resendWatch);
    yield* settled;
    const calls = engine.traffic.asked() - before;
    return [...(calls === 0 ? [] : [`the bridge called the service ${calls} times after its end began`]), ...(stage.open() === 0 ? [] : [`${stage.open()} connections are open after the end of the bridge`])];
  });

const declaredProblems = (bridge: Bridge, asks: typeof askedOf): Trial => (engine, stage, within) =>
  Effect.gen(function* () {
    const lacking = engine.lacking().map((name) => `capabilities.json names ${name}, and the connection has no function for it`);
    const undeclared = ChatOperations.literals.filter((operation) => !bridge.capabilities.descriptor.capabilities.includes(operation));
    const asked = [...undeclared.map((operation) => [operation, asks(engine)[operation]] as const), [undeclaredName, engine.run(undeclaredName, {})] as const];
    const answered = yield* Effect.forEach(asked, ([name, ask]) =>
      Effect.gen(function* () {
        const before = stage.calls();
        const answer = yield* within(ask, () => `${name} did not answer`);
        const calls = stage.calls() - before;
        const refused = "refused" in answer ? answer.refused : "an answer";
        return refused === "Unsupported" && calls === 0 ? [] : [`${name} is not in capabilities.json, and it gave ${refused} with ${calls} calls to the service`];
      }),
    );
    return [...lacking, ...answered.flat()];
  });

export const operationProblems = (candidate: Candidate, route: string, options: Probe = {}): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const { sample = invented, asks = askedOf, only } = options;
    const { bridge } = candidate;
    const failed = yield* probing(candidate, route, options, { name: "connect", trial: () => Effect.succeed([]) });
    if (failed.length > 0) return failed;
    const writes = writesOf(sample).filter((action) => isOffered(bridge.capabilities, route, writeOf(action).operation));
    const probes: ReadonlyArray<NamedTrial> = [
      { name: "undeclared-operations", trial: declaredProblems(bridge, asks) },
      ...writes.flatMap((action) => allEndings.map((ends) => ({ name: `${writeOf(action).operation}-${ends}`, trial: sentOnce(action, ends, sample) }))),
      ...writes.flatMap((action) => (action._tag === "Delete" ? [{ name: "delete-for-self", trial: deletedForSelf({ ...action, scope: "self" }, sample) }] : [])),
      ...(isWithoutRenewal(candidate) ? [] : renewalProbes),
      { name: "rest-after-the-end", trial: restsAtTheEnd },
    ];
    const chosen = probes.filter(({ name }) => only === undefined || name === only);
    const problems = yield* Effect.forEach(chosen, (probe) => probing(candidate, route, options, probe), { concurrency: "unbounded" });
    return problems.flat();
  });

export const probeReport = (candidate: Candidate, route: string, options: Probe = {}, probes: ReadonlyArray<NamedProbe> = [...fileProbes, ...writeProbes, ...lookupProbes, ...endProbes, ...(isWithoutConnection(candidate) ? [] : connectProbes), ...(isWithoutRenewal(candidate) ? [] : sessionProbes)]): Effect.Effect<Report> =>
  Effect.gen(function* () {
    const { longest = patience, sample = invented } = options;
    const { capabilities } = candidate.bridge;
    const reports = yield* Effect.forEach(
      probes.filter(({ applies }) => applies?.(capabilities) !== false),
      (held) =>
        Effect.gen(function* () {
          const label = `${general}, route ${route}, probe ${held.name}`;
          const missing = leftOut(capabilities, route, held);
          const left = missing === undefined ? [] : [missing];
          const asking = probing(candidate, route, options, { name: held.name, trial: (engine, stage) => Effect.map(held.probe({ engine, stage, sample, longest, resendWatch, takesTextWithFile: !isTextRefusedWithFile(capabilities), isWithout: (feature) => candidate.without?.includes(feature) === true, offers: (call) => leftOut(capabilities, route, call) === undefined }), (judged) => (left.push(...judged.left), judged.problems)) });
          const problems = missing === undefined ? yield* asking : [];
          return { lines: [...problems.map((problem) => `FAIL ${label}: ${problem}`), ...left.map((why) => `not declared: ${label}: ${why}`)], failures: problems.length };
        }),
      { concurrency: "unbounded" },
    );
    return { lines: reports.flatMap(({ lines }) => lines), failures: reports.reduce((sum, { failures }) => sum + failures, 0) };
  });

const levels: Readonly<Record<Claims["entries"][number]["source"]["class"], string>> = {
  generated: "generated",
  "hand-authored": "written by hand",
  publication: "a reading of documents",
  observation: "an observation",
};

const unruled = ({ text }: Contract, label: string, bridgeCase: BridgeCase) => [
  ...(text.includes(bridgeCase.rule) ? [] : [`${label}, ${bridgeCase.id}: the contract has no rule "${bridgeCase.rule}"`]),
  ...problemsOf(bridgeCase).map((problem) => `${label}, ${bridgeCase.id}: ${problem}`),
];

export const coverageProblems = (contract: Contract, suites: ReadonlyArray<Suite>, wanted: ReadonlyArray<string> | "all"): ReadonlyArray<string> => {
  const { platforms } = contract;
  const suiteOf = (platform: string) => suites.find((suite) => suite.platform === platform);
  const hasSentence = (platform: string, sentence: string) => {
    const suite = suiteOf(platform);
    return suite !== undefined && [...suite.cases.cases, ...(suite.cases.existing ?? [])].some(({ differs }) => differs === sentence);
  };
  const lacks = (platform: string, sentence: string | undefined) => (sentence === undefined || platforms.get(platform)?.includes(sentence) === true ? [] : [`the row of the platform has no sentence "${sentence}"`]);
  const rows = [...platforms].filter(([platform]) => platform !== withoutCases && (wanted === "all" || wanted.includes(platform)));
  return [
    ...rows.flatMap(([platform, sentences]) => sentences.filter((sentence) => !hasSentence(platform, sentence)).map((sentence) => `${platform}: no case has "${sentence}"`)),
    ...suites.flatMap(({ platform, cases: { existing = [] } }) => existing.flatMap(({ differs, case: name }) => lacks(platform, differs).map((problem) => `${platform}, ${name}: ${problem}`))),
    ...suites.flatMap(({ platform, cases: { cases } }) =>
      cases.flatMap((bridgeCase) => [
        ...unruled(contract, platform, bridgeCase),
        ...lacks(platform, bridgeCase.differs).map((problem) => `${platform}, ${bridgeCase.id}: ${problem}`),
      ]),
    ),
  ];
};

export interface Report {
  readonly lines: ReadonlyArray<string>;
  readonly failures: number;
}

const jsonOf = (value: unknown): Json => JSON.parse(JSON.stringify(value));

const nameOf = ({ tool, id }: ReplayCase) => `${tool}/${id}`;

const recipeCases = (existing: ReadonlyArray<ExistingCase>, recipes: Suite["recipes"]) =>
  Effect.gen(function* () {
    const held = yield* Effect.forEach(recipes, ([folder, { recipe, cases }]) => {
      const names = existing.filter((named) => named.recipe === folder).map((named) => named.case);
      return heldCases(recipe, cases.filter((replayCase) => names.includes(nameOf(replayCase))));
    });
    return new Map<string, HeldCase>(held.flatMap((cases) => [...cases]));
  });

export const suiteReport = (candidate: Candidate, suite: Suite, now: number, longest: Duration.Duration, recordings?: HeldRecordings) =>
  Effect.gen(function* () {
    const { platform, cases: { cases, sources, existing: listed }, claims, recipes, recordings: listing } = suite;
    const existing: ReadonlyArray<ExistingCase> = listed ?? [];
    const replayed = yield* recipeCases(existing, recipes);
    const routes = routesOf(candidate.bridge.capabilities);
    const played = routes.flatMap((route) => cases.map((bridgeCase) => ({ route, bridgeCase })));
    const verdicts = yield* Effect.forEach(played, ({ route, bridgeCase }) => judgedCase(candidate, platform, bridgeCase, route, longest, hasOneReaction([suite]), suite.cases.sample), { concurrency: 8 });
    const failed = verdicts.filter(({ verdict }) => verdict.problems.length > 0);
    const failedIds = new Set(failed.map(({ bridgeCase }) => bridgeCase.id));
    const own = cases.map((bridgeCase) => [bridgeCase.id, { value: jsonOf(bridgeCase), expectation: jsonOf(expectationOf(bridgeCase)), passed: !failedIds.has(bridgeCase.id) }] as const);
    const held = new Map<string, HeldCase>([...own, ...replayed]);
    const { entries, uncovered } = yield* judgeClaims(held, claims, now, { owner: "platform", command, revisions: new Map(Object.entries(sources)) });
    const levelOf = (id: string) => [...new Set(claims.entries.filter((entry) => entry.case === id).map(({ source }) => levels[source.class]))].join(" and ") || "no evidence";
    const stateOf = (id: string): ReadonlyArray<ClaimVerdict> => entries.filter((entry) => entry.case === id);
    const absent = existing.filter((named) => !replayed.has(named.case));
    const broken = existing.filter((named) => replayed.get(named.case)?.passed === false);
    const unproven = entries.filter(({ state, case: id }) => state === "failed" && !failedIds.has(id) && ![...absent, ...broken].some((named) => named.case === id));
    const declined = verdicts.filter(({ verdict }) => verdict.undeclared.length > 0);
    const observations = claims.entries.filter(isObservation).map((entry) => ({ entry, problems: observationProblems(entry, { listing, cases, held: recordings, now }), reasons: uncounted(entry, listing, candidate) }));
    const unrecorded = observations.filter(({ problems }) => problems.length > 0);
    const observed = new Set(observations.filter(({ problems, reasons }) => problems.length + reasons.length === 0).map(({ entry }) => entry.id));
    const recorded = new Set(entries.filter(({ id, state }) => state === "current" && observed.has(id)).map((entry) => entry.case));
    const lines = [
      ...absent.map((named) => `FAIL ${platform}: ${named.recipe} has no case ${named.case}, which stands for "${named.differs}"`),
      ...broken.map((named) => `FAIL ${platform}, recipe ${named.recipe}, case ${named.case}, ${levelOf(named.case)}: the case fails`),
      ...failed.flatMap(({ route, bridgeCase: { id, rule }, verdict }) => [`FAIL ${platform}, route ${route}, case ${id}, ${levelOf(id)}`, `     rule: ${rule}`, ...verdict.problems.map((problem) => `     ${problem}`)]),
      ...unproven.map(({ id, case: name, reasons }) => `FAIL ${platform}, case ${name}, evidence ${id}: ${reasons.join(", ")}`),
      ...unrecorded.map(({ entry, problems }) => `FAIL ${platform}, case ${entry.case}, evidence ${entry.id}: ${problems.join(", ")}`),
      ...uncovered.map((name) => `FAIL ${platform}, case ${name}: no evidence entry names it`),
      ...declined.map(({ route, bridgeCase: { id }, verdict }) => `not declared: ${platform}, route ${route}, case ${id}: ${verdict.undeclared.join(", and ")}`),
      ...entries.filter(({ state }) => state === "expired").map(({ id, case: name, reviewBy = "", reasons }) => `expired: ${platform}, case ${name}, evidence ${id}: ${reasons.join(", ") || `the review was due by ${reviewBy}`}`),
      ...observations.flatMap(({ entry, reasons }) => reasons.map((reason) => `not recorded: ${platform}, case ${entry.case}, evidence ${entry.id}: ${reason}`)),
      ...controlLines(platform, verdicts),
    ];
    const currentOf = (names: ReadonlyArray<string>) => names.filter((id) => stateOf(id).some(({ state }) => state === "current")).length;
    const countOf = (of: string, passed: number, names: ReadonlyArray<string>) => (names.length === 0 ? [] : [{ passed, line: `${of}: ${passed} of ${names.length} cases pass, ${currentOf(names)} with current evidence` }]);
    const ids = cases.map(({ id }) => id);
    const counts = [
      ...routes.flatMap((route) => countOf(`${platform}, route ${route}`, cases.length - [...failed, ...declined].filter((held) => held.route === route).length, ids)),
      ...countOf(platform, existing.length - absent.length - broken.length, existing.map((named) => named.case)),
    ];
    return { tally: tallyOf(verdicts, recorded), lines: [...lines, ...counts.map(({ line }) => line)], passed: counts.reduce((sum, { passed }) => sum + passed, 0), failures: absent.length + broken.length + failed.length + unproven.length + unrecorded.length + uncovered.length };
  });

const generalReport = (candidate: Candidate, route: string, cases: ReadonlyArray<BridgeCase>, longest: Duration.Duration, isOneReaction: boolean, sample: Sample) =>
  Effect.gen(function* () {
    const verdicts = yield* Effect.forEach(cases, (bridgeCase) => judgedCase(candidate, "its platform", bridgeCase, route, longest, isOneReaction, sample), { concurrency: 8 });
    const failed = verdicts.filter(({ verdict }) => verdict.problems.length > 0);
    const declined = verdicts.filter(({ verdict }) => verdict.undeclared.length > 0);
    return {
      tally: tallyOf(verdicts),
      lines: [
        ...failed.flatMap(({ bridgeCase: { id, rule }, verdict }) => [`FAIL ${general}, route ${route}, case ${id}`, `     rule: ${rule}`, ...verdict.problems.map((problem) => `     ${problem}`)]),
        ...declined.map(({ bridgeCase: { id }, verdict }) => `not declared: ${general}, route ${route}, case ${id}: ${verdict.undeclared.join(", and ")}`),
        ...controlLines(general, verdicts),
        `${general}, route ${route}: ${cases.length - failed.length - declined.length} of ${cases.length} cases pass`,
      ],
      failures: failed.length,
    };
  });

const historyForms: ReadonlyArray<Feature> = ["history pages", "pushed history"];

const hiddenProblems = ({ bridge: { capabilities }, without = [] }: Candidate, cases: ReadonlyArray<BridgeCase>) => {
  const declared: ReadonlyArray<{ readonly name: string; readonly isNamed: boolean; readonly features: ReadonlyArray<Feature> }> = [
    { name: "history", isNamed: capabilities.descriptor.capabilities.includes("history"), features: historyForms },
    { name: "edit", isNamed: capabilities.descriptor.capabilities.includes("edit"), features: ["edit times", "edits without a time"] },
    { name: "deliveries", isNamed: capabilities.deliveries.length > 0, features: ["connection"] },
  ];
  const hidden = declared.filter(({ isNamed, features }) => isNamed && features.every((feature) => without.includes(feature)));
  return hidden.map(({ name, features }) => {
    const ids = cases.filter(({ needs }) => needs?.has?.some((feature) => features.includes(feature)) === true).map(({ id }) => id);
    return `capabilities.json names ${name}, and the candidate is without ${features.join(" and ")}, which leaves out ${ids.join(" and ")}`;
  });
};

export const conformance = (candidate: Candidate, contract: Contract, held: ReadonlyArray<Suite>, { only, now, longest = patience, folder }: { readonly only?: ReadonlyArray<string>; readonly now: number; readonly longest?: Duration.Duration; readonly folder?: string }): Effect.Effect<Report> =>
  Effect.gen(function* () {
    const wanted = only ?? candidate.platforms;
    const suites = wanted === "all" ? held : [...new Set(wanted)].flatMap((platform) => held.filter((suite) => suite.platform === platform));
    const unknown = wanted === "all" ? [] : wanted.filter((platform) => !contract.platforms.has(platform));
    const refused = [...originProblems(candidate), ...unknown.map((platform) => `the contract names no platform ${platform}`), ...(suites.length === 0 && unknown.length === 0 ? ["no platform with cases is chosen"] : []), ...refusalsOf(candidate, suites)];
    if (refused.length > 0) return { lines: [...refused.map((problem) => `REFUSED ${problem}`), "No case ran."], failures: refused.length };
    const sample = sampleOf(suites);
    const cases = generalCases(sample);
    const uncovered = [...coverageProblems(contract, suites, wanted), ...cases.flatMap((bridgeCase) => unruled(contract, general, bridgeCase)), ...hiddenProblems(candidate, cases)];
    const routes = routesOf(candidate.bridge.capabilities);
    const asking = Effect.forEach(routes, (route) => Effect.map(operationProblems(candidate, route, { longest, sample }), (problems) => problems.map((problem) => `route ${route}: ${problem}`)), { concurrency: "unbounded" });
    const recordings = candidate.platforms === "all" || candidate.recordings === undefined ? undefined : yield* readRecordings(candidate.recordings, suites);
    const running = Effect.forEach(suites, (suite) => suiteReport(candidate, suite, now, longest, recordings), { concurrency: "unbounded" });
    const everywhere = Effect.forEach(routes, (route) => generalReport(candidate, route, cases, longest, hasOneReaction(suites), sample), { concurrency: "unbounded" });
    const moving = Effect.forEach(routes, (route) => probeReport(candidate, route, { longest, sample }), { concurrency: "unbounded" });
    const [operations, reports, shared, files] = yield* Effect.all([asking, running, everywhere, moving], { concurrency: "unbounded" });
    const leaving = (feature: Feature, probes: ReadonlyArray<{ readonly name: string }>) => routes.flatMap((route) => probes.map(({ name }) => `not declared: ${general}, route ${route}, probe ${name}: the candidate is without ${feature}`));
    const unasked = [...(isWithoutConnection(candidate) ? leaving("connection", connectProbes) : []), ...(isWithoutRenewal(candidate) ? leaving("renewal", [...renewalProbes, ...sessionProbes]) : [])];
    const hasPassed = reports.some(({ passed }) => passed > 0);
    const failures = [...reports, ...shared, ...files].reduce((sum, report) => sum + report.failures, 0);
    const problems = [...borrowedProblems(candidate), ...libraryProblems(candidate, folder), ...(recordings?.problems ?? []), ...uncovered, ...operations.flat(), ...(hasPassed || failures > 0 ? [] : ["no case ran, because capabilities.json leaves out what each of them needs"])];
    return {
      lines: [...reports.flatMap(({ lines }) => lines), ...shared.flatMap(({ lines }) => lines), ...files.flatMap(({ lines }) => lines), ...unasked, ...problems.map((problem) => `FAIL ${problem}`), `${withoutCases} has no case here. Its cases come with its own bridge.`, resultLine(candidate, [...reports, ...shared].map(({ tally }) => tally))],
      failures: failures + problems.length,
    };
  });

export const contractFile = path.join(root, "docs", "bridge-contract.md");

export const casesFolder = path.join(root, "fixtures", "conformance");

const generalFile = path.join(casesFolder, "every-platform.json");

const inventedFile = "fixtures/chat/candidate.ts";

if (import.meta.main) {
  const { values } = parseArgs({ options: { bridge: { type: "string", default: path.join(root, inventedFile) }, platform: { type: "string", multiple: true } } });
  const file = path.resolve(values.bridge);
  const { default: candidate }: { readonly default: Candidate } = await import(file);
  const { lines, failures } = await Effect.runPromise(conformance(candidate, readContract(readFileSync(contractFile, "utf8")), readSuites(casesFolder), { ...(values.platform === undefined ? {} : { only: values.platform }), now: Date.now(), folder: path.dirname(file) }));
  for (const line of [...unjudgedLines(), ...lines]) console.log(line);
  process.exit(failures === 0 ? 0 : 1);
}
