import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Cause, Duration, Effect, Option, Queue, Redacted, Result, Schema } from "effect";
import { type Answered, type Engine, engineWith, interfaceMajor, type Observed } from "../apps/engine/test/bridge/harness.ts";
import { type BridgeCase, BridgeCases, type Candidate, type CaseStep, type EngineAction, expectationOf, problemsOf, shortestSearched, type Stage, stringsIn, textsOf } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import { type ChatOperation, ChatOperation as ChatOperations, type Capabilities, rowEntities } from "../packages/bridge-sdk/capabilities.ts";
import { HistoryRequest } from "../packages/bridge-sdk/history.ts";
import { MessageId } from "../packages/bridge-sdk/identity.ts";
import { DeleteRequest, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { ceilings } from "../packages/core/dispatcher.ts";
import { type Claims, type ClaimVerdict, judgeClaims, validateClaims } from "../packages/format/claims.ts";
import type { Json } from "../packages/format/source.ts";

const root = path.resolve(import.meta.dir, "..");

const command = "test:bridge-conformance";

export const patience = Duration.seconds(30);

const withoutCases = "Moodle";

export interface Suite {
  readonly platform: string;
  readonly cases: BridgeCases;
  readonly claims: Claims;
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

export const readSuites = (folder: string): ReadonlyArray<Suite> =>
  readdirSync(folder)
    .filter((name) => existsSync(path.join(folder, name, "cases.json")))
    .toSorted()
    .map((name) => {
      const cases = decodeCases(JSON.parse(readFileSync(path.join(folder, name, "cases.json"), "utf8")));
      if (folderOf(cases.platform) !== name) throw new Error(`${name}/cases.json names the platform ${cases.platform}.`);
      const claims = Result.getOrThrowWith(validateClaims(readFileSync(path.join(folder, name, "evidence.json"))), (refusals) => new Error(refusals.map(({ pointer, reason }) => `${name}/evidence.json ${pointer}: ${reason}`).join("\n")));
      return { platform: cases.platform, cases, claims };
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

const comparableStep = (expected: Json, actual: Json): Json => {
  if (!isObject(actual)) return actual;
  const { place: _, ...step } = actual;
  const [wanted, held] = [isObject(expected) ? expected["code"] : undefined, step["code"]];
  if (!isObject(wanted) || !isObject(held)) return step;
  const code = Object.entries(held).map(([key, value]) => {
    const part = wanted[key];
    return [key, typeof value === "string" && typeof part === "string" && value.includes(part) ? part : value] as const;
  });
  return { ...step, code: Object.fromEntries(code) };
};

const comparablePage = (expected: Json, actual: Json): Json => (isObject(expected) && isObject(actual) && expected["reached"] === true && actual["reached"] !== undefined ? { ...actual, reached: true } : actual);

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

const playedCase = ({ bridge, stage: staged }: Candidate, bridgeCase: BridgeCase, longest: Duration.Duration) =>
  Effect.gen(function* () {
    const within = patient(longest);
    const stage = yield* staged(bridgeCase);
    const engine = yield* engineWith({ bridge, account: "account-1", route: bridgeCase.route, reach: stage.reach, session: stage.session });
    const { capabilities } = bridge;
    const texts = textsOf(bridgeCase);
    const answers: Array<Answered> = [];
    const waiting: Array<Arrived> = [];
    const attachments = new Map<string, Schema.JsonObject>();
    let isSigningIn = false;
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
      const failed = yield* engine.connect;
      if (failed !== undefined) return yield* ended(`connect ended with ${JSON.stringify(failed)}`);
      yield* compare({ event: { _tag: "Health", state: "ready" } }, { ...(yield* nextEvent) }, "after connect");
    });

    const measured = (operation: string, asking: Effect.Effect<Answered>) =>
      Effect.gen(function* () {
        const answer = yield* within(asking, `${operation} did not answer`);
        const size = "json" in answer ? bytesOf(answer.json) : 0;
        if (size > ceilings.bodyBytes) return yield* ended(`the answer of ${operation} has ${size} bytes, and the ceiling is ${ceilings.bodyBytes}`);
        answers.push(answer);
      });

    const written = (operation: string, asking: Effect.Effect<Answered>) =>
      Effect.gen(function* () {
        const before = stage.count("writes");
        answers.push(yield* within(asking, `${operation} did not answer`));
        const sent = stage.count("writes") - before;
        if (sent > 1) return yield* ended(`${operation} reached the service ${sent} times, and a bridge sends once`);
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
          return written("post", engine.post({ id: WriteRequestId.make(action.id), thread: engine.address(action.chat), content: { text: action.text } }));
        case "Edit":
          return written("edit", engine.edit({ id: WriteRequestId.make(action.id), thread: engine.address(action.chat), messageId: MessageId.make(action.message), content: { text: action.text } }));
        case "Delete":
          return written("delete", engine.delete(decodeDelete({ id: action.id, thread: engine.address(action.chat), messageId: action.message, authorId: action.author, isSelf: action.mine, scope: action.scope })));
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
        case "Count":
          return known(action.of === "refused addresses" ? engine.traffic.refused.length : stage.count(action.of));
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
          return yield* compare({ ...step }, { answer: "answer" in step ? comparablePage(step.answer, value) : value }, "answer");
        }
        const arrived = yield* nextEvent;
        noteFiles(arrived);
        yield* compare({ ...step }, { ...arrived }, "arrived");
      });

    if (bridgeCase.starts === "linked") yield* connected;
    for (const [index, step] of bridgeCase.steps.entries()) {
      const played = "service" in step ? within(stage.play(step.service), `the bridge did not take ${step.service._tag}`) : "engine" in step ? act(step.engine) : expectNext(step);
      yield* played.pipe(Effect.mapError(({ problems }) => new CaseEnded(problems.map((problem) => `step ${index + 1}: ${problem}`))));
    }
    yield* Effect.sleep(Duration.millis(1));
    yield* engine.disconnect;
    const left = [...waiting, ...(yield* Queue.clear(engine.events)), ...(yield* Queue.clear(engine.steps)), ...answers];
    if (left.length > 0) return yield* ended(`the case expects nothing more, and there was ${left.map((held) => JSON.stringify(held)).join(", ")}`);
  }).pipe(Effect.scoped);

export const runCase = (candidate: Candidate, bridgeCase: BridgeCase, longest = patience): Effect.Effect<CaseVerdict> => {
  const undeclared = undeclaredIn(bridgeCase, candidate.bridge.capabilities);
  const own = bridgeCase.steps.some((step) => "engine" in step && step.engine._tag === "OwnChat");
  const recognises = candidate.bridge.capabilities.messaging.some(({ route, self }) => route === bridgeCase.route && self !== null);
  const missing = [...undeclared, ...(own && !recognises ? ["the chat with oneself"] : [])];
  if (missing.length > 0) return Effect.succeed({ problems: [], undeclared: missing });
  return playedCase(candidate, bridgeCase, longest).pipe(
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

export const undeclaredProblems = ({ bridge, stage: staged }: Candidate, asks = askedOf): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const stage: Stage = yield* staged({ self: "person-1", starts: "linked" });
    const route = bridge.capabilities.routes[0].id;
    const engine = yield* engineWith({ bridge, account: "account-1", route, reach: stage.reach, session: stage.session });
    yield* engine.connect;
    yield* Effect.timeoutOption(Queue.take(engine.events), patience);
    const undeclared = ChatOperations.literals.filter((operation) => !bridge.capabilities.descriptor.capabilities.includes(operation));
    const asked = [...undeclared.map((operation) => [operation, asks(engine)[operation]] as const), [undeclaredName, engine.run(undeclaredName, {})] as const];
    return (yield* Effect.forEach(asked, ([name, ask]) =>
      Effect.gen(function* () {
        const before = stage.calls();
        const answer = yield* ask;
        const calls = stage.calls() - before;
        const refused = "refused" in answer ? answer.refused : "an answer";
        return refused === "Unsupported" && calls === 0 ? [] : [`${name} is not in capabilities.json, and it gave ${refused} with ${calls} calls to the service`];
      }),
    )).flat();
  }).pipe(Effect.scoped);

const levels: Readonly<Record<Claims["entries"][number]["source"]["class"], string>> = {
  generated: "generated",
  "hand-authored": "written by hand",
  publication: "a reading of documents",
  observation: "an observation",
};

export const coverageProblems = ({ text, platforms }: Contract, suites: ReadonlyArray<Suite>, wanted: ReadonlyArray<string> | "all"): ReadonlyArray<string> => {
  const suiteOf = (platform: string) => suites.find((suite) => suite.platform === platform);
  const rows = [...platforms].filter(([platform]) => platform !== withoutCases && (wanted === "all" || wanted.includes(platform)));
  return [
    ...rows.flatMap(([platform, sentences]) => sentences.filter((sentence) => suiteOf(platform)?.cases.cases.some(({ differs }) => differs === sentence) !== true).map((sentence) => `${platform}: no case has "${sentence}"`)),
    ...suites.flatMap(({ platform, cases: { cases } }) =>
      cases.flatMap((bridgeCase) => [
        ...(text.includes(bridgeCase.rule) ? [] : [`${platform}, ${bridgeCase.id}: the contract has no rule "${bridgeCase.rule}"`]),
        ...(bridgeCase.differs === undefined || platforms.get(platform)?.includes(bridgeCase.differs) === true ? [] : [`${platform}, ${bridgeCase.id}: the row of the platform has no sentence "${bridgeCase.differs}"`]),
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

const suiteReport = (candidate: Candidate, { platform, cases: { cases, sources }, claims }: Suite, now: number) =>
  Effect.gen(function* () {
    const verdicts = yield* Effect.forEach(cases, (bridgeCase) => Effect.map(runCase(candidate, bridgeCase), (verdict) => ({ bridgeCase, verdict })), { concurrency: 4 });
    const held = new Map(verdicts.map(({ bridgeCase, verdict }) => [bridgeCase.id, { value: jsonOf(bridgeCase), expectation: jsonOf(expectationOf(bridgeCase)), passed: verdict.problems.length === 0 }] as const));
    const { entries, uncovered } = yield* judgeClaims(held, claims, now, { owner: "platform", command, revisions: new Map(Object.entries(sources)) });
    const levelOf = (id: string) => [...new Set(claims.entries.filter((entry) => entry.case === id).map(({ source }) => levels[source.class]))].join(" and ") || "no evidence";
    const stateOf = (id: string): ReadonlyArray<ClaimVerdict> => entries.filter((entry) => entry.case === id);
    const failed = verdicts.filter(({ verdict }) => verdict.problems.length > 0);
    const unproven = entries.filter(({ state, case: id }) => state === "failed" && !failed.some(({ bridgeCase }) => bridgeCase.id === id));
    const declined = verdicts.filter(({ verdict }) => verdict.undeclared.length > 0);
    const lines = [
      ...failed.flatMap(({ bridgeCase: { id, route, rule }, verdict }) => [`FAIL ${platform}, route ${route}, case ${id}, ${levelOf(id)}`, `     rule: ${rule}`, ...verdict.problems.map((problem) => `     ${problem}`)]),
      ...unproven.map(({ id, case: name, reasons }) => `FAIL ${platform}, case ${name}, evidence ${id}: ${reasons.join(", ")}`),
      ...uncovered.map((name) => `FAIL ${platform}, case ${name}: no evidence entry names it`),
      ...declined.map(({ bridgeCase: { id }, verdict }) => `not declared: ${platform}, case ${id}: capabilities.json leaves out ${verdict.undeclared.join(", ")}`),
      ...entries.filter(({ state }) => state === "expired").map(({ id, case: name, reviewBy = "", reasons }) => `expired: ${platform}, case ${name}, evidence ${id}: ${reasons.join(", ") || `the review was due by ${reviewBy}`}`),
    ];
    const passed = cases.length - failed.length - declined.length;
    const current = cases.filter(({ id }) => stateOf(id).some(({ state }) => state === "current")).length;
    return { lines: [...lines, `${platform}: ${passed} of ${cases.length} cases pass, ${current} with current evidence`], failures: failed.length + unproven.length + uncovered.length };
  });

export const conformance = (candidate: Candidate, contract: Contract, held: ReadonlyArray<Suite>, { only, now }: { readonly only?: ReadonlyArray<string>; readonly now: number }): Effect.Effect<Report> =>
  Effect.gen(function* () {
    const wanted = only ?? candidate.platforms;
    const suites = held.filter(({ platform }) => wanted === "all" || wanted.includes(platform));
    const unknown = wanted === "all" ? [] : wanted.filter((platform) => !contract.platforms.has(platform));
    const refused = [...unknown.map((platform) => `the contract names no platform ${platform}`), ...refusalsOf(candidate, suites)];
    if (refused.length > 0) return { lines: [...refused.map((problem) => `REFUSED ${problem}`), "No case ran."], failures: refused.length };
    const uncovered = coverageProblems(contract, suites, wanted);
    const undeclared = yield* undeclaredProblems(candidate);
    const reports = yield* Effect.forEach(suites, (suite) => suiteReport(candidate, suite, now));
    return {
      lines: [...reports.flatMap(({ lines }) => lines), ...[...uncovered, ...undeclared].map((problem) => `FAIL ${problem}`), `${withoutCases} has no case here. Its cases come with its own bridge.`],
      failures: reports.reduce((sum, { failures }) => sum + failures, 0) + uncovered.length + undeclared.length,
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
