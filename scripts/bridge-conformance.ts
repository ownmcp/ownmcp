import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Cause, Duration, Effect, Option, Queue, Redacted, Result, Schema } from "effect";
import { type Answered, type Engine, engineWith, interfaceMajor, type Observed } from "../apps/engine/test/bridge/harness.ts";
import { type BridgeCase, BridgeCases, type Candidate, type CaseStep, type EngineAction, type ExistingCase, expectationOf, problemsOf, shortestSearched, type Stage, stringsIn, textsOf, type Write } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import { type ChatOperation, ChatOperation as ChatOperations, Capabilities, rowEntities } from "../packages/bridge-sdk/capabilities.ts";
import { HistoryRequest } from "../packages/bridge-sdk/history.ts";
import { type Bridge, defineBridge } from "../packages/bridge-sdk/index.ts";
import { MessageId } from "../packages/bridge-sdk/identity.ts";
import { DeleteRequest, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { ceilings } from "../packages/core/dispatcher.ts";
import { type ReplayCase, validateCases } from "../packages/format/cases.ts";
import { type Claims, type ClaimVerdict, type HeldCase, heldCases, judgeClaims, validateClaims } from "../packages/format/claims.ts";
import { casesFile, recipeFile } from "../packages/format/directory.ts";
import { type CompiledRecipe, type Refusals, validateRecipe } from "../packages/format/document.ts";
import type { Json } from "../packages/format/source.ts";

const root = path.resolve(import.meta.dir, "..");

const command = "test:bridge-conformance";

export const patience = Duration.seconds(30);

export const resendWatch = Duration.seconds(3);

const closingTime = Duration.seconds(5);

const withoutCases = "Moodle";

export interface HeldRecipe {
  readonly recipe: CompiledRecipe;
  readonly cases: ReadonlyArray<ReplayCase>;
}

export interface Suite {
  readonly platform: string;
  readonly cases: BridgeCases;
  readonly claims: Claims;
  readonly recipes: ReadonlyMap<string, HeldRecipe>;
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
      return { platform: cases.platform, cases, claims, recipes };
    });

const isObject = (value: Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const shown = (value: Json | undefined) => (value === undefined ? "nothing" : JSON.stringify(value));

export const differences = (expected: Json | undefined, actual: Json | undefined, at: string): ReadonlyArray<string> => {
  if (isObject(expected) && isObject(actual)) return [...new Set([...Object.keys(expected), ...Object.keys(actual)])].flatMap((key) => differences(expected[key], actual[key], `${at}.${key}`));
  if (Array.isArray(expected) && Array.isArray(actual)) return Array.from({ length: Math.max(expected.length, actual.length) }, (_, index) => differences(expected[index], actual[index], `${at}[${index}]`)).flat();
  return Object.is(expected, actual) ? [] : [`${at}: expected ${shown(expected)}, got ${shown(actual)}`];
};

const withShortThreads = (value: Json, engine: Pick<Engine, "address">): Json => {
  if (Array.isArray(value)) return value.map((held) => withShortThreads(held, engine));
  if (!isObject(value)) return value;
  const { id } = value;
  if (typeof id === "string" && Object.keys(value).length === 3 && differences({ ...engine.address(id) }, value, "").length === 0) return id;
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, withShortThreads(held, engine)]));
};

const without = (value: Schema.JsonObject, key: string): Schema.JsonObject => Object.fromEntries(Object.entries(value).filter(([held]) => held !== key));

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

const comparableAnswer = (expected: Json, actual: Json): Json => {
  if (!isObject(expected) || !isObject(actual)) return actual;
  if (actual["_tag"] === "Page") return comparableCoverage(expected, expected["reached"] === true && actual["reached"] !== undefined ? { ...actual, reached: true } : actual);
  return actual["_tag"] === "Rejected" ? withPart(actual, "reason", ifNamed(expected["reason"], actual["reason"], "detail")) : actual;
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
  const declared = descriptor.capabilities;
  return { ...info, capabilities: Object.fromEntries(declared.map((operation) => [operation, !Array.isArray(named) || named.includes(operation)])) };
};

const allowedHere = (change: Json, capabilities: Capabilities): Json => (isObject(change) && change["info"] !== undefined ? { ...change, info: allowedIn(change["info"], capabilities) } : change);

const comparableArrival = (step: Extract<CaseStep, { readonly event: Json } | { readonly change: Json }>, arrived: Arrived, capabilities: Capabilities): readonly [Json, Json] => {
  if ("change" in step) return [{ ...step, change: allowedHere(step.change, capabilities) }, "change" in arrived ? { ...arrived, change: allowedHere(arrived.change, capabilities) } : { ...arrived }];
  return [{ ...step }, "event" in arrived ? { event: comparableEvent(step.event, arrived.event) } : { ...arrived }];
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

const undeclaredIn = ({ steps }: BridgeCase, { descriptor, operations }: Capabilities) => {
  const missing = steps.flatMap((step) => {
    if (!("engine" in step)) return [];
    const { engine } = step;
    if (engine._tag === "Run") return operations.some(({ name }) => name === engine.operation) ? [] : [engine.operation];
    const operation = operationOf(engine);
    return operation === undefined || descriptor.capabilities.includes(operation) ? [] : [operation];
  });
  return [...new Set(missing)];
};

const mixedKinds = (change: Schema.JsonObject, texts: ReadonlyArray<string>) => {
  const kind = change["_tag"] === "ThreadUpdated" ? "thread" : change["_tag"] === "RowObserved" ? String(change["entity"]) : undefined;
  if (kind === undefined) return [];
  const held = stringsIn(change);
  return texts.filter((text) => text.length >= shortestSearched && held.some((value) => value.includes(text))).map((text) => `a row of the kind ${kind} holds ${shown(text)}, the text of a row of the kind message`);
};

const kindProblems = (change: Schema.JsonObject, isRepeatable: boolean, capabilities: Capabilities) => {
  const kind = String(change["_tag"]);
  const rules = capabilities.deliveries.filter(({ changeKinds }) => changeKinds.some((declared) => declared === kind));
  const entity = change["entity"];
  return [
    ...(rules.length === 0 ? [`${kind} arrived, and deliveries does not declare it`] : []),
    ...(rules.length > 0 && isRepeatable && !rules.some(({ delivery }) => delivery === "checkpointed") ? [`${kind} arrived with a checkpoint, and deliveries declares it as acknowledged_early`] : []),
    ...(kind === "MessageDeleted" && change["thread"] === undefined && capabilities.messageIds !== "account" ? ["MessageDeleted arrived without its thread, and messageIds does not say that an id is unique in the whole account"] : []),
    ...(kind === "RowObserved" && !rowEntities(capabilities).some((declared) => declared === entity) ? [`a row of the kind ${String(entity)} arrived, and no operation returns ${String(entity)} as a kind of the bridge itself`] : []),
  ];
};

type Arrived = { readonly change: Schema.JsonObject; readonly source: Json; readonly request?: Json; readonly repeatable?: true } | { readonly event: Schema.JsonObject };

const arrivedOf = (event: Json): ReadonlyArray<Arrived> => {
  if (!isObject(event)) return [];
  if (event["_tag"] !== "Batch") return [{ event }];
  const { changes, source = null, request, checkpoint } = event;
  const held = Array.isArray(changes) ? changes.filter(isObject) : [];
  return held.map((change) => ({ change, source, ...(request === undefined ? {} : { request }), ...(checkpoint === undefined ? {} : { repeatable: true as const }) }));
};

class CaseEnded {
  readonly _tag = "CaseEnded";
  constructor(readonly problems: ReadonlyArray<string>) {}
}

const ended = (...problems: ReadonlyArray<string>) => Effect.fail(new CaseEnded(problems));

const patient = (longest: Duration.Duration) => <A, E>(effect: Effect.Effect<A, E>, late: string) => Effect.flatMap(Effect.timeoutOption(effect, longest), Option.match({ onNone: () => ended(`${late} within ${Duration.toSeconds(longest)} s`), onSome: Effect.succeed }));

const decodeHistory = Schema.decodeUnknownSync(HistoryRequest);

const decodeDelete = Schema.decodeUnknownSync(DeleteRequest);

const bytesOf = (value: Json) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

export interface CaseVerdict {
  readonly problems: ReadonlyArray<string>;
  readonly undeclared: ReadonlyArray<string>;
}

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

const writeOf = (action: Extract<EngineAction, { readonly _tag: "Post" | "Edit" | "Delete" }>): Write => {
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

const stillOpen = ({ open }: Pick<Stage, "open">) =>
  Effect.sleep(Duration.millis(10)).pipe(
    Effect.repeat({ while: () => open() > 0 }),
    Effect.timeoutOption(closingTime),
    Effect.map(() => (open() === 0 ? [] : [`${open()} connections stay open after the bridge has ended`])),
  );

const playedCase = ({ stage: staged }: Candidate, bridge: Bridge, bridgeCase: BridgeCase, route: string, longest: Duration.Duration) =>
  Effect.gen(function* () {
    const within = patient(longest);
    const stage = yield* staged({ ...bridgeCase, route });
    const engine = yield* engineWith({ bridge, account: "account-1", route, reach: stage.reach, session: stage.session });
    const { capabilities } = bridge;
    const texts = textsOf(bridgeCase);
    const answers: Array<Answered> = [];
    const waiting: Array<Arrived> = [];
    const attachments = new Map<string, Schema.JsonObject>();
    let isSigningIn = false;
    let losesAnswer = false;
    let reached: Json | undefined;

    const readable = (seen: Observed) => ("json" in seen ? Effect.succeed(withShortThreads(seen.json, engine)) : ended(`${seen.of} breaks the contract: ${seen.malformed}`));

    const nextEvent = Effect.gen(function* () {
      while (waiting.length === 0) {
        const event = yield* readable(yield* within(Queue.take(engine.events), "no event arrived"));
        for (const arrived of arrivedOf(event)) {
          const problems = "change" in arrived ? [...kindProblems(arrived.change, arrived.repeatable === true, capabilities), ...mixedKinds(arrived.change, texts)] : [];
          if (problems.length > 0) return yield* ended(...problems);
          waiting.push(arrived);
        }
      }
      return waiting.shift();
    });

    const compare = (expected: Json, actual: Json, at: string) => {
      const found = differences(expected, actual, at);
      return found.length === 0 ? Effect.void : ended(...found);
    };

    const connected = Effect.gen(function* () {
      const failed = yield* within(engine.connect, "connect did not end");
      if (failed !== undefined) return yield* ended(`connect ended with ${JSON.stringify(failed)}`);
      const ready = { event: { _tag: "Health", state: "ready" } };
      const arrived = yield* nextEvent;
      if (arrived !== undefined) yield* compare(...comparableArrival(ready, arrived, capabilities), "after connect");
    });

    const measured = (operation: string, asking: Effect.Effect<Answered>) =>
      Effect.gen(function* () {
        const answer = yield* within(asking, `${operation} did not answer`);
        const size = "json" in answer ? bytesOf(answer.json) : 0;
        if (size > ceilings.bodyBytes) return yield* ended(`the answer of ${operation} has ${size} bytes, and the ceiling is ${ceilings.bodyBytes}`);
        answers.push(answer);
      });

    const play = (happening: Happening) =>
      Effect.gen(function* () {
        yield* within(stage.play(happening), `the bridge did not take ${happening._tag}`);
        if (happening._tag === "NextWrite") losesAnswer = happening.ends === "lost";
        if (happening._tag === "TokenEnds" && happening.answer === "lost") yield* Effect.sleep(resendWatch);
      });

    const written = (action: Parameters<typeof writeOf>[0], asking: Effect.Effect<Answered>) =>
      Effect.gen(function* () {
        const wanted = writeOf(action);
        const { operation } = wanted;
        const before = stage.count("writes");
        const answer = yield* within(asking, `${operation} did not answer`);
        answers.push(answer);
        if (losesAnswer) yield* Effect.sleep(resendWatch);
        losesAnswer = false;
        const sent = stage.count("writes") - before;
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
        case "Restart":
          return connected;
        case "History": {
          const { id, chat, from, limit } = action;
          if (from === "reached" && reached === undefined) return ended("no earlier page named the place that it reached");
          const start = from === undefined ? {} : { from: from === "reached" ? reached : { messageId: from.id, timestamp: from.at, isSelf: from.mine } };
          return measured("history", engine.history(decodeHistory({ id, thread: engine.address(chat), direction: "backward", limit, ...start })));
        }
        case "Post":
          return written(action, engine.post({ id: WriteRequestId.make(action.id), thread: engine.address(action.chat), content: { text: action.text } }));
        case "Edit":
          return written(action, engine.edit({ id: WriteRequestId.make(action.id), thread: engine.address(action.chat), messageId: MessageId.make(action.message), content: { text: action.text } }));
        case "Delete":
          return written(action, engine.delete(decodeDelete({ id: action.id, thread: engine.address(action.chat), messageId: action.message, authorId: action.author, isSelf: action.mine, scope: action.scope })));
        case "FetchMessage":
          return measured("fetchMessage", engine.fetchMessage(action.chat, MessageId.make(action.message)));
        case "GetThread":
          return measured("getThread", engine.getThread(action.chat));
        case "Download": {
          const attachment = attachments.get(action.file);
          if (attachment === undefined) return ended(`no message brought the file ${action.file}`);
          const source = { thread: engine.address(action.chat), messageId: MessageId.make(action.message) };
          return measured("download", engine.download({ source, attachment: { id: action.file, ...attachment }, maxBytes: action.maxBytes }));
        }
        case "Run":
          return measured(action.operation, engine.run(action.operation, action.input));
        case "People":
          return known(engine.known.people(engine.binding).map((ids) => [...ids]));
        case "Reactions":
          return known([...engine.known.reactions(engine.binding)]);
        case "OwnChat":
          return known([...(engine.known.ownChat(engine.binding, bridgeCase.self) ?? [])]);
        case "Messages":
          return known(engine.known.messages(engine.binding).map((ids) => [...ids]));
        case "Count":
          if (action.of === "refused addresses") return known(engine.traffic.refused.length);
          return known(action.of === "epochs" ? engine.epochs.size : stage.count(action.of));
      }
    };

    const nextAnswer = Effect.suspend(() => {
      const held = answers.shift();
      if (held !== undefined) return Effect.succeed(held);
      if (!isSigningIn) return ended("nothing was asked");
      isSigningIn = false;
      return within(engine.signedIn, "the sign-in did not end");
    });

    const noteFiles = (arrived: Arrived | undefined) => {
      const message = arrived !== undefined && "change" in arrived ? arrived.change["message"] : undefined;
      const files = isObject(message) ? message["attachments"] : undefined;
      for (const file of Array.isArray(files) ? files.filter(isObject) : []) attachments.set(String(file["id"]), file);
    };

    const expectNext = (step: Exclude<CaseStep, { readonly service: Happening } | { readonly engine: EngineAction }>) =>
      Effect.gen(function* () {
        if ("step" in step) {
          const offered = yield* readable(yield* within(Queue.take(engine.steps), "no step was offered"));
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
        const arrived = yield* nextEvent;
        noteFiles(arrived);
        if (arrived === undefined) return;
        yield* compare(...comparableArrival(step, arrived, capabilities), "arrived");
      });

    if (bridgeCase.starts === "linked") yield* connected;
    for (const [index, step] of bridgeCase.steps.entries()) {
      const played = "service" in step ? play(step.service) : "engine" in step ? act(step.engine) : expectNext(step);
      yield* played.pipe(Effect.mapError(({ problems }) => new CaseEnded(problems.map((problem) => `step ${index + 1}: ${problem}`))));
    }
    yield* settled;
    yield* engine.disconnect;
    const left = [...waiting, ...(yield* Queue.clear(engine.events)), ...(yield* Queue.clear(engine.steps)), ...answers];
    const problems = [...(left.length === 0 ? [] : [`the case expects nothing more, and there was ${left.map((held) => JSON.stringify(held)).join(", ")}`]), ...(yield* stillOpen(stage))];
    if (problems.length > 0) return yield* ended(...problems);
  }).pipe(Effect.scoped);

export const runCase = (candidate: Candidate, bridgeCase: BridgeCase, route: string, longest = patience): Effect.Effect<CaseVerdict> => {
  const undeclared = undeclaredIn(bridgeCase, candidate.bridge.capabilities);
  const own = bridgeCase.steps.some((step) => "engine" in step && step.engine._tag === "OwnChat");
  const recognises = candidate.bridge.capabilities.messaging.some((held) => held.route === route && held.self !== null);
  const missing = [...undeclared, ...(own && !recognises ? ["the chat with oneself"] : [])];
  if (missing.length > 0) return Effect.succeed({ problems: [], undeclared: missing });
  const { bridge, problems: unfit } = fitted(candidate, bridgeCase, route);
  if (unfit.length > 0) return Effect.succeed({ problems: unfit, undeclared: [] });
  return playedCase(candidate, bridge, bridgeCase, route, longest).pipe(
    Effect.match({ onSuccess: () => [], onFailure: ({ problems }) => problems }),
    Effect.catchCause((cause) => Effect.succeed([Cause.pretty(cause)])),
    Effect.map((problems) => ({ problems, undeclared: [] })),
  );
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
    download: engine.download({ source: { thread, messageId }, attachment: { id: "file-1" }, maxBytes: 1 }),
  };
};

const undeclaredName = "an operation that no file names";

export const operationProblems = ({ bridge, stage: staged }: Candidate, route: string, longest = patience, asks = askedOf): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const stage = yield* staged({ self: "person-1", starts: "linked", route });
    const engine = yield* engineWith({ bridge, account: "account-1", route, reach: stage.reach, session: stage.session });
    const connected = yield* Effect.timeoutOption(engine.connect, longest);
    if (Option.isNone(connected)) return [`connect did not end within ${Duration.toSeconds(longest)} s`];
    if (connected.value !== undefined) return [`connect ended with ${JSON.stringify(connected.value)}`];
    yield* Effect.timeoutOption(Queue.take(engine.events), longest);
    const lacking = engine.lacking().map((name) => `capabilities.json names ${name}, and the connection has no function for it`);
    const undeclared = ChatOperations.literals.filter((operation) => !bridge.capabilities.descriptor.capabilities.includes(operation));
    const asked = [...undeclared.map((operation) => [operation, asks(engine)[operation]] as const), [undeclaredName, engine.run(undeclaredName, {})] as const];
    const answered = yield* Effect.forEach(asked, ([name, ask]) =>
      Effect.gen(function* () {
        const before = stage.calls();
        const answer = yield* ask;
        const calls = stage.calls() - before;
        const refused = "refused" in answer ? answer.refused : "an answer";
        return refused === "Unsupported" && calls === 0 ? [] : [`${name} is not in capabilities.json, and it gave ${refused} with ${calls} calls to the service`];
      }),
    );
    return [...lacking, ...answered.flat()];
  }).pipe(Effect.scoped);

const levels: Readonly<Record<Claims["entries"][number]["source"]["class"], string>> = {
  generated: "generated",
  "hand-authored": "written by hand",
  publication: "a reading of documents",
  observation: "an observation",
};

export const coverageProblems = ({ text, platforms }: Contract, suites: ReadonlyArray<Suite>, wanted: ReadonlyArray<string> | "all"): ReadonlyArray<string> => {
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
        ...(text.includes(bridgeCase.rule) ? [] : [`${platform}, ${bridgeCase.id}: the contract has no rule "${bridgeCase.rule}"`]),
        ...lacks(platform, bridgeCase.differs).map((problem) => `${platform}, ${bridgeCase.id}: ${problem}`),
        ...problemsOf(bridgeCase).map((problem) => `${platform}, ${bridgeCase.id}: ${problem}`),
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

const suiteReport = (candidate: Candidate, { platform, cases: { cases, sources, existing: listed }, claims, recipes }: Suite, now: number, longest: Duration.Duration) =>
  Effect.gen(function* () {
    const existing: ReadonlyArray<ExistingCase> = listed ?? [];
    const replayed = yield* recipeCases(existing, recipes);
    const routes = routesOf(candidate.bridge.capabilities);
    const played = routes.flatMap((route) => cases.map((bridgeCase) => ({ route, bridgeCase })));
    const verdicts = yield* Effect.forEach(played, ({ route, bridgeCase }) => Effect.map(runCase(candidate, bridgeCase, route, longest), (verdict) => ({ route, bridgeCase, verdict })), { concurrency: 4 });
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
    const lines = [
      ...absent.map((named) => `FAIL ${platform}: ${named.recipe} has no case ${named.case}, which stands for "${named.differs}"`),
      ...broken.map((named) => `FAIL ${platform}, recipe ${named.recipe}, case ${named.case}, ${levelOf(named.case)}: the case fails`),
      ...failed.flatMap(({ route, bridgeCase: { id, rule }, verdict }) => [`FAIL ${platform}, route ${route}, case ${id}, ${levelOf(id)}`, `     rule: ${rule}`, ...verdict.problems.map((problem) => `     ${problem}`)]),
      ...unproven.map(({ id, case: name, reasons }) => `FAIL ${platform}, case ${name}, evidence ${id}: ${reasons.join(", ")}`),
      ...uncovered.map((name) => `FAIL ${platform}, case ${name}: no evidence entry names it`),
      ...declined.map(({ route, bridgeCase: { id }, verdict }) => `not declared: ${platform}, route ${route}, case ${id}: capabilities.json leaves out ${verdict.undeclared.join(", ")}`),
      ...entries.filter(({ state }) => state === "expired").map(({ id, case: name, reviewBy = "", reasons }) => `expired: ${platform}, case ${name}, evidence ${id}: ${reasons.join(", ") || `the review was due by ${reviewBy}`}`),
    ];
    const currentOf = (names: ReadonlyArray<string>) => names.filter((id) => stateOf(id).some(({ state }) => state === "current")).length;
    const countOf = (of: string, passed: number, names: ReadonlyArray<string>) => (names.length === 0 ? [] : [{ passed, line: `${of}: ${passed} of ${names.length} cases pass, ${currentOf(names)} with current evidence` }]);
    const ids = cases.map(({ id }) => id);
    const counts = [
      ...routes.flatMap((route) => countOf(`${platform}, route ${route}`, cases.length - [...failed, ...declined].filter((held) => held.route === route).length, ids)),
      ...countOf(platform, existing.length - absent.length - broken.length, existing.map((named) => named.case)),
    ];
    return { lines: [...lines, ...counts.map(({ line }) => line)], passed: counts.reduce((sum, { passed }) => sum + passed, 0), failures: absent.length + broken.length + failed.length + unproven.length + uncovered.length };
  });

export const conformance = (candidate: Candidate, contract: Contract, held: ReadonlyArray<Suite>, { only, now, longest = patience }: { readonly only?: ReadonlyArray<string>; readonly now: number; readonly longest?: Duration.Duration }): Effect.Effect<Report> =>
  Effect.gen(function* () {
    const wanted = only ?? candidate.platforms;
    const suites = held.filter(({ platform }) => wanted === "all" || wanted.includes(platform));
    const unknown = wanted === "all" ? [] : wanted.filter((platform) => !contract.platforms.has(platform));
    const refused = [...unknown.map((platform) => `the contract names no platform ${platform}`), ...(suites.length === 0 && unknown.length === 0 ? ["no platform with cases is chosen"] : []), ...refusalsOf(candidate, suites)];
    if (refused.length > 0) return { lines: [...refused.map((problem) => `REFUSED ${problem}`), "No case ran."], failures: refused.length };
    const uncovered = coverageProblems(contract, suites, wanted);
    const operations = yield* Effect.forEach(routesOf(candidate.bridge.capabilities), (route) => Effect.map(operationProblems(candidate, route, longest), (problems) => problems.map((problem) => `route ${route}: ${problem}`)));
    const reports = yield* Effect.forEach(suites, (suite) => suiteReport(candidate, suite, now, longest));
    const hasPassed = reports.some(({ passed }) => passed > 0);
    const failures = reports.reduce((sum, report) => sum + report.failures, 0);
    const problems = [...uncovered, ...operations.flat(), ...(hasPassed || failures > 0 ? [] : ["no case ran, because capabilities.json leaves out what each of them needs"])];
    return {
      lines: [...reports.flatMap(({ lines }) => lines), ...problems.map((problem) => `FAIL ${problem}`), `${withoutCases} has no case here. Its cases come with its own bridge.`],
      failures: failures + problems.length,
    };
  });

export const contractFile = path.join(root, "docs", "bridge-contract.md");

export const casesFolder = path.join(root, "fixtures", "conformance");

if (import.meta.main) {
  const { values } = parseArgs({ options: { bridge: { type: "string", default: path.join(root, "fixtures", "chat", "candidate.ts") }, platform: { type: "string", multiple: true } } });
  const { default: candidate }: { readonly default: Candidate } = await import(path.resolve(values.bridge));
  const { lines, failures } = await Effect.runPromise(conformance(candidate, readContract(readFileSync(contractFile, "utf8")), readSuites(casesFolder), { ...(values.platform === undefined ? {} : { only: values.platform }), now: Date.now() }));
  for (const line of lines) console.log(line);
  process.exitCode = failures === 0 ? 0 : 1;
}
