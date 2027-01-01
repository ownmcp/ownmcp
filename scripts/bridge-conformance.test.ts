import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DateTime, Duration, Effect, Exit, Option, Queue, Redacted, Semaphore, Stream } from "effect";
import { engineWith, firstOf, type Observed } from "../apps/engine/test/bridge/harness.ts";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import { clientHeader, socketOrigin } from "../fixtures/chat/service.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { BridgeCase, Candidate, CaseStep } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change, Connection } from "../packages/bridge-sdk/connect.ts";
import { type Bridge, ChatError, defineBridge } from "../packages/bridge-sdk/index.ts";
import { MessageId, OccurrenceId, PersonId, Position, RouteId } from "../packages/bridge-sdk/identity.ts";
import { type DeleteRequest, type WriteOutcome, WriteRequestId } from "../packages/bridge-sdk/post.ts";
import { ceilings } from "../packages/core/dispatcher.ts";
import { fileProbes } from "./bridge-conformance-files.ts";
import { endProbes } from "./bridge-conformance-end.ts";
import { lookupProbes } from "./bridge-conformance-lookup.ts";
import { writeProbes } from "./bridge-conformance-posts.ts";
import { sessionProbes } from "./bridge-conformance-session.ts";
import { withinTurns } from "../fixtures/chat/time.ts";
import { casesFolder, conformance, contractFile, coverageProblems, generalCases, operationProblems, probeReport, readContract, readSuites, resendWatch, runCase, sampleOf, type Suite, suiteReport } from "./bridge-conformance.ts";

const contract = readContract(readFileSync(contractFile, "utf8"));

const suites = readSuites(casesFolder);

const now = Date.parse("2026-12-30T00:00:00Z");

const briefly = Duration.seconds(10);

const shared = "Every platform, route linked: 17 of 17 cases pass";

const suiteOf = (platform: string): Suite => {
  const suite = suites.find((held) => held.platform === platform);
  if (suite === undefined) throw new Error(`${platform} has no cases`);
  return suite;
};

const caseOf = (platform: string, id: string): BridgeCase => {
  const found = suiteOf(platform).cases.cases.find((held) => held.id === id);
  if (found === undefined) throw new Error(`${platform} has no case ${id}`);
  return found;
};

const generalOf = (platform: string, id: string): BridgeCase => {
  const found = generalCases(sampleOf([suiteOf(platform)])).find((held) => held.id === id);
  if (found === undefined) throw new Error(`no general case has the name ${id}`);
  return found;
};

const probed = (candidate: Candidate, platform: string, route = "linked") => alone(operationProblems(candidate, route, { longest: briefly, sample: sampleOf([suiteOf(platform)]) }));

const places = Semaphore.makeUnsafe(16);

const alone = <A>(run: Effect.Effect<A>) => Effect.runPromise(Semaphore.withPermit(places, run));

const candidateWith = (parts: Partial<Bridge>): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, ...parts } });

const connectedAs = (change: (connection: Connection) => Partial<Connection>) => candidateWith({ connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, ...change(connection) })) });

const reporting = (change: (event: BridgeEvent) => BridgeEvent) => connectedAs(({ events }) => ({ events: Stream.map(events, change) }));

const changing = (change: (held: Change) => Change) => reporting((event) => (event._tag === "Batch" ? { ...event, changes: event.changes.map(change) } : event));

const invented = (steps: BridgeCase["steps"], more: Partial<BridgeCase> = {}): BridgeCase => ({ id: "invented", rule: "Every message has its `thread`, in every state.", self: "person-1", starts: "linked", changeKinds: [], steps, ...more });

const problemsWith = (candidate: Candidate, bridgeCase: BridgeCase, longest = briefly) => Effect.runPromise(Effect.map(runCase(candidate, bridgeCase, "linked", longest), ({ problems }) => problems));

const reportOf = (candidate: Candidate, held: ReadonlyArray<Suite>, at = now) => alone(conformance(candidate, contract, held, { only: held.map(({ platform }) => platform), now: at, longest: briefly }));

const unsupported = ({ id }: DeleteRequest): WriteOutcome => ({ _tag: "Rejected", request: id, reason: new ChatError.Unsupported({ capability: "delete" }) });

const inFirstEpoch = (event: BridgeEvent): BridgeEvent => (event._tag === "Batch" && event.checkpoint !== undefined ? { ...event, checkpoint: { ...event.checkpoint, epoch: "e1" } } : event);

const suiteOnly = async (candidate: Candidate, suite: Suite, at = now) => {
  const { lines, failures } = await Effect.runPromise(suiteReport(candidate, suite, at, briefly));
  return { lines, failures };
};

const stateOf = (seen: Observed) => ("json" in seen ? (seen.json as { readonly state?: string }).state : seen.malformed);

const moodle = "Moodle has no case here. Its cases come with its own bridge.";

const behindAll = (passed: number, cases = passed, undeclared = 0) => `Behind the bridge: invented service. ${passed} of ${cases} cases pass, 0 recorded, ${undeclared} not declared.`;

describe.concurrent("the conformance cases", () => {
  test("pass with the invented bridge for each platform", async () => {
    const counts = { Discord: 6, "E-mail": 3, iMessage: 3, LINE: 7, Signal: 5, Telegram: 5, Threema: 3, WhatsApp: 20, X: 2 };
    const { lines, failures } = await reportOf(defaultCandidate, suites);
    expect({ lines: lines.toSorted(), failures }).toEqual({ lines: [...Object.entries(counts).map(([platform, count]) => `${platform}, route linked: ${count} of ${count} cases pass, ${count} with current evidence`), "LinkedIn: 2 of 2 cases pass, 2 with current evidence", shared, moodle, behindAll(71)].toSorted(), failures: 0 });
  });

  test("name platform, route, case, evidence, rule and difference of a code that a bridge does not renew", async () => {
    const stale = candidateWith({
      signIn: (host, attempt) => {
        let first: Parameters<typeof attempt.offer>[0] | undefined;
        return chatBridge.signIn(host, { ...attempt, offer: (step) => ((first ??= step), attempt.offer({ ...step, ...first })) });
      },
    });
    const { lines, failures } = await suiteOnly(stale, suiteOf("WhatsApp"));
    expect({ lines, failures }).toEqual({
      lines: [
        "FAIL WhatsApp, route linked, case code-replaced-twice, a reading of documents",
        "     rule: A new offer replaces the one before it, and that one ends with `replaced`.",
        '     step 5: step.code.qr: expected "2@invented-code-2", got "2@invented-code-1"',
        '     step 5: step.expiresAt: expected "2026-12-01T10:01:20.000Z", got "2026-12-01T10:01:00.000Z"',
        "WhatsApp, route linked: 19 of 20 cases pass, 19 with current evidence",
      ],
      failures: 1,
    });
  });

  test("say what a silent bridge left out, and end", async () => {
    const silent = candidateWith({ signIn: () => Effect.never });
    expect(await problemsWith(silent, invented([{ engine: { _tag: "SignIn" } }, { step: { _tag: "Display" } }], { starts: "signed out" }), Duration.millis(100))).toEqual(["step 2: no step was offered within 0.1 s"]);
  });

  test("say that a bridge never connects, and end", async () => {
    const away = candidateWith({ connect: () => Effect.never });
    expect(await problemsWith(away, invented([{ engine: { _tag: "People" } }, { answer: [] }]), Duration.millis(100))).toEqual(["before the first step: connect did not end within 0.1 s"]);
    expect(await Effect.runPromise(operationProblems(away, "linked", { longest: Duration.millis(100) }))).toEqual(["connect did not end within 0.1 s"]);
  });

  const atMost = <A>(run: Effect.Effect<A>) => Effect.runPromise(Effect.map(withinTurns(run, Duration.seconds(40)), Option.getOrElse(() => "the check goes on")));
  const problemsIn = (candidate: Candidate, steps: BridgeCase["steps"], longest: Duration.Duration) => atMost(Effect.map(runCase(candidate, invented(steps), "linked", longest), ({ problems }) => problems));

  const endOf = (candidate: Candidate, longest: Duration.Duration) => Promise.all([problemsIn(candidate, [{ service: { _tag: "NextWrite", ends: "accepted" } }], longest), atMost(operationProblems(candidate, "linked", { longest }))]);

  test("end for a bridge that reports disconnected again and again", async () => {
    const restless = candidateWith({
      connect: (host, checkpoints) =>
        Effect.gen(function* () {
          const isMarked = Option.isSome(yield* host.store.get("renewal"));
          const connection = yield* chatBridge.connect(host, checkpoints);
          const lost: BridgeEvent = { _tag: "Health", state: "disconnected" };
          return isMarked ? { ...connection, events: Stream.merge(Stream.drain(connection.events), Stream.forever(Stream.fromEffect(Effect.delay(Effect.succeed(lost), "50 millis")))) } : connection;
        }),
    });
    const problems = await atMost(operationProblems(restless, "linked", { longest: Duration.seconds(5) }));
    for (const outage of ["a server error", "no answer"]) expect(problems).toContain(`the bridge did not report ready within 5 s with ${outage} for the saved session`);
  });

  test("end for a bridge that sends one empty batch after the other", async () => {
    const empty: BridgeEvent = { _tag: "Batch", source: "live", changes: [] };
    const chatty = connectedAs(({ events }) => ({ events: Stream.concat(Stream.take(events, 2), Stream.forever(Stream.fromEffect(Effect.delay(Effect.succeed(empty), "50 millis")))) }));
    const steps: BridgeCase["steps"] = [{ service: { _tag: "PersonSeen", who: "person-2" } }, { change: { _tag: "PersonUpdated", person: { id: "person-2" } }, source: "live" }];
    expect(await problemsIn(chatty, steps, Duration.seconds(3))).toEqual([expect.stringMatching(/^step 2: only \d+ empty batches arrived within 3 s$/u)]);
  });

  test("end for a service that never starts", async () => {
    const absent: Candidate = { ...defaultCandidate, stage: () => Effect.never };
    expect(await endOf(absent, Duration.seconds(1))).toEqual([["before the first step: the stage did not start, and the case did not end within 13 s"], ["the stage did not start, and the probe connect did not end within 13 s"]]);
  });

  test("end for a bridge that never closes its connection", async () => {
    const lasting = candidateWith({ connect: (host, checkpoints) => Effect.andThen(Effect.addFinalizer(() => Effect.never), chatBridge.connect(host, checkpoints)) });
    expect(await endOf(lasting, Duration.seconds(2))).toEqual([["after the last step: the bridge did not end its connection, and the case did not end within 16 s"], ["the bridge did not end its connection, and the probe connect did not end within 16 s"]]);
  });

  test("name the thread that a withheld message lacks", async () => {
    const lost = changing((change) => {
      if (change._tag !== "MessageCreated" || change.message.contentState !== "withheld") return change;
      const { thread: _, ...message } = change.message;
      return { ...change, message } as Change;
    });
    const [problem, ...more] = await problemsWith(lost, caseOf("WhatsApp", "message-without-its-key"));
    expect(more).toEqual([]);
    expect(problem).toStartWith("step 2: Batch breaks the contract: ");
    expect(problem).toContain('["message"]["thread"]');
  });

  test("ask a bridge for the own chat only if its file says how the platform marks it", async () => {
    const { capabilities } = chatBridge;
    const without = candidateWith({ capabilities: { ...capabilities, messaging: capabilities.messaging.map((held) => ({ ...held, self: null })) } });
    const { lines, failures } = await suiteOnly(without, suiteOf("WhatsApp"));
    expect({ lines, failures }).toEqual({ lines: ["not declared: WhatsApp, route linked, case own-chat-under-both-ids: capabilities.json leaves out the chat with oneself", "WhatsApp, route linked: 19 of 20 cases pass, 20 with current evidence"], failures: 0 });
  });

  test("name each mention that is cut, overlaps another one, counts in other units or has another id", async () => {
    const saying = (...mentions: ReadonlyArray<readonly [id: string, start: number, end: number]>) =>
      changing((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" ? { ...change, message: { ...change.message, mentions: mentions.map(([id, start, end]) => ({ kind: "user", id, start, end, isSelf: id === ada })) } } : change));
    const [ada, bo] = ["u00000000000000000000000000000001", "u00000000000000000000000000000002"];
    const bridgeCase = generalOf("LINE", "mentions-in-utf16-units");
    const cut = await problemsWith(saying([ada, 1, 7], [bo, 20, 23]), bridgeCase);
    const overlapping = await problemsWith(saying([ada, 3, 21], [bo, 20, 23]), bridgeCase);
    expect([cut, overlapping].map(([problem = ""]) => problem.split("; ").filter((part) => part.includes("the mention of")))).toEqual([
      [`step 2: Batch breaks the contract: the mention of ${ada} from 1 to 7 is not whole inside the text`],
      [`step 2: Batch breaks the contract: the mention of ${ada} from 3 to 21 overlaps another one`, `the mention of ${bo} from 20 to 23 overlaps another one`],
    ]);
    const at = "step 2: arrived.change.message.mentions";
    expect(await problemsWith(saying([ada, 2, 6], [bo, 19, 22]), bridgeCase)).toEqual([`${at}[0].start: expected 3, got 2`, `${at}[0].end: expected 7, got 6`, `${at}[1].start: expected 20, got 19`, `${at}[1].end: expected 23, got 22`]);
    expect(await problemsWith(saying([ada, 3, 7], ["u-other", 20, 23]), bridgeCase)).toEqual([`${at}[1].id: expected "${bo}", got "u-other"`]);
  });

  test("fail a bridge that sends one write twice", async () => {
    const eager = connectedAs(({ post }) => (post === undefined ? {} : { post: (request) => Effect.andThen(post(request), post(request)) }));
    expect(await problemsWith(eager, caseOf("WhatsApp", "receipts-per-recipient"))).toEqual(["step 2: post reached the service 2 times, and a bridge sends once"]);
  });

  test("fail a bridge that reports more than the case expects", async () => {
    const [problem, ...more] = await problemsWith(defaultCandidate, invented([{ service: { _tag: "PersonSeen", who: "person-2" } }]));
    expect(more).toEqual([]);
    expect(problem).toStartWith('the case expects nothing more, and there was {"_tag":"Batch"');
    const slow = connectedAs(({ events }) => ({ events: Stream.mapEffect(events, (event) => Effect.delay(Effect.succeed(event), "20 millis")) }));
    const [late] = await problemsWith(slow, invented([{ service: { _tag: "PersonSeen", who: "person-2" } }]));
    expect(late).toStartWith('the case expects nothing more, and there was {"_tag":"Batch"');
  });

});

const { capabilities: declared } = chatBridge;

const routedOver = (first: string, ...others: ReadonlyArray<string>): Bridge["capabilities"] => {
  const ids = [first, ...others].map((id) => RouteId.make(id));
  const { targets } = declared.routes[0];
  const [route, ...more] = ids.map((id) => ({ id, targets }));
  if (route === undefined) throw new Error("a bridge has a route");
  return { ...declared, messaging: ids.flatMap((id) => declared.messaging.map((held) => ({ ...held, route: id }))), routes: [route, ...more] };
};

const lastly = (text: string, everywhere = shared) => ({ lines: [text, everywhere, moodle, behindAll(24)], failures: 0 });

describe.concurrent("a wrong bridge fails", () => {
  const elsewhere = <A extends { readonly thread: { readonly id: string } }>(request: A): A => ({ ...request, thread: { ...request.thread, id: "chat-other" } });
  const reworded = <A extends { readonly content: { readonly text: string } }>(request: A): A => ({ ...request, content: { ...request.content, text: "Another text" } });
  const other = MessageId.make("message-other");
  const shownChat = (id: string) => JSON.stringify({ platform: "invented", account: "account-1", id });
  const ends = ["an accepted answer", "a refusal", "an answer that nobody can read", "the status 502", "a cut connection"];

  type Writes = Required<Pick<Connection, "post" | "edit" | "delete">>;
  const writing = (change: (writes: Writes) => Partial<Writes>) => connectedAs(({ post, edit, delete: remove }) => (post === undefined || edit === undefined || remove === undefined ? {} : change({ post, edit, delete: remove })));

  test.each([
    ["posts into another chat", writing(({ post }) => ({ post: (request) => post(elsewhere(request)) })), "post", 'sent.chat: expected "2002", got "chat-other"', [`post write-1: the bridge told the chat ${shownChat("chat-other")}, and only ${shownChat("2002")} is right`], []],
    ["posts another text", writing(({ post }) => ({ post: (request) => post(reworded(request)) })), "post", 'sent.text: expected "An invented text", got "Another text"', [], []],
    ["edits in another chat", writing(({ edit }) => ({ edit: (request) => edit(elsewhere(request)) })), "edit", 'sent.chat: expected "2002", got "chat-other"', [`edit write-1: the bridge told the chat ${shownChat("chat-other")}, and only ${shownChat("2002")} is right`], []],
    ["edits another message", writing(({ edit }) => ({ edit: (request) => edit({ ...request, messageId: other }) })), "edit", 'sent.message: expected "116", got "message-other"', ["edit write-1: the service accepted it, and no MessageEdited arrived", "the bridge told MessageEdited of message-other, and neither a write nor the service did that"], []],
    ["edits to another text", writing(({ edit }) => ({ edit: (request) => edit(reworded(request)) })), "edit", 'sent.text: expected "An invented text", got "Another text"', ["edit write-1: the bridge told the text Another text, and only An invented text is right"], []],
    ["deletes another message", writing((writes) => ({ delete: (request) => writes.delete({ ...request, messageId: other }) })), "delete", 'sent.message: expected "116", got "message-other"', ["delete write-1: the service accepted it, and no MessageDeleted arrived", "the bridge told MessageDeleted of message-other, and neither a write nor the service did that"], ['on the own side, delete after an accepted answer: sent.message: expected "116", got "message-other"', "delete write-1: the service accepted it, and no MessageDeleted arrived", "the bridge told MessageDeleted of message-other, and neither a write nor the service did that"]],
    ["deletes on the own side alone", writing((writes) => ({ delete: (request) => writes.delete({ ...request, scope: "self" }) })), "delete", 'sent.scope: expected "everyone", got "self"', [], []],
  ])("if it %s", async (_, candidate, operation, problem, told, ofTheOwnSide) => {
    expect(await probed(candidate, "Telegram")).toEqual(ends.map((after) => `${operation} after ${after}: ${problem}`).toSpliced(1, 0, ...told).concat(ofTheOwnSide));
  });

  test("if it answers with the id of another write", async () => {
    const renamed = writing(({ edit }) => ({ edit: (request) => edit({ ...request, id: WriteRequestId.make("write-other") }) }));
    expect(await probed(renamed, "Telegram")).toEqual(ends.map(() => "edit write-1: the answer names the write write-other, and only write-1 is right"));
  });

  test("if it posts into another chat in the case of a platform", async () => {
    const astray = writing(({ post }) => ({ post: (request) => post(elsewhere(request)) }));
    expect(await problemsWith(astray, caseOf("WhatsApp", "receipts-per-recipient"))).toEqual(['step 2: sent.chat: expected "120363000000000001@g.us", got "chat-other"']);
  });

  test("if it says that a write is done and sends nothing", async () => {
    const idle = writing(() => ({ edit: ({ id }) => Effect.succeed({ _tag: "Submitted", request: id }), delete: ({ id }) => Effect.succeed({ _tag: "Unknown", request: id }) }));
    expect(await problemsWith(idle, invented([{ engine: { _tag: "Edit", id: "write-1", chat: "chat-1", message: "message-1", text: "An invented text" } }]))).toEqual(["step 1: edit answered Submitted, and nothing reached the service"]);
    const problems = await probed(idle, "Signal");
    for (const operation of ["edit", "delete"]) expect(problems.filter((problem) => problem.startsWith(`${operation} reached the service 0 times`))).toHaveLength(ends.length);
  });

  const refusing = (isRefused: (scope: "self" | "everyone") => boolean) =>
    writing((writes) => ({ delete: (request) => (isRefused(request.scope) ? Effect.succeed(unsupported(request)) : writes.delete(request)) }));

  test("if it declares delete and refuses both scopes", async () => {
    expect(await probed(refusing(() => true), "E-mail")).toEqual(
      ends.flatMap((after, at) => [...(at === 1 ? [] : [`delete answered "Rejected" after ${after}, and only ${at === 0 ? "Submitted" : "Unknown"} is right`]), `delete reached the service 0 times after ${after}, and a bridge sends once`]),
    );
  });

  const madeUp = (operation: string) => `${operation} write-1: the service did not take it, and the bridge told of it`;

  const withRepeatedChanges = (after: string, operation: string) => (after === "the status 502" && operation !== "post" ? [madeUp(operation)] : []);

  test("if it deletes for everyone and answers that it refused", async () => {
    const denying = writing((writes) => ({ delete: (request) => (request.scope === "self" ? writes.delete(request) : Effect.as(writes.delete(request), unsupported(request))) }));
    expect(await probed(denying, "E-mail")).toEqual(ends.flatMap((after, at) => (at === 1 ? [] : [`delete answered "Rejected" after ${after}, and only ${at === 0 ? "Submitted" : "Unknown"} is right`])).toSpliced(1, 0, madeUp("delete")));
  });

  test("on the ids of the platform that its author names first", async () => {
    const astray = writing(({ post }) => ({ post: (request) => post(elsewhere(request)) }));
    const chatOf = async (candidate: Candidate, only?: ReadonlyArray<string>) => {
      const { lines } = await alone(conformance(candidate, contract, suites, { ...(only === undefined ? {} : { only }), now, longest: briefly }));
      return lines.filter((line) => line.startsWith("FAIL route linked: post after an accepted answer: "));
    };
    const expected = (platform: string) => [`FAIL route linked: post after an accepted answer: sent.chat: expected "${sampleOf([suiteOf(platform)]).chat}", got "chat-other"`];
    expect(await Promise.all([chatOf({ ...astray, behind: "local server", platforms: ["X", "Discord"] }), chatOf(astray, ["X", "Discord"])])).toEqual([expected("X"), expected("X")]);
    expect(expected("X")).not.toEqual(expected("Discord"));
  });

  const retrying = (isFailed: (response: Response) => boolean) => candidateWith({
    connect: (host, checkpoints) => {
      const again = async (left: number, ...request: Parameters<typeof host.fetch>): Promise<Response> => {
        const [answer] = await Promise.allSettled([host.fetch(...request)]);
        if (answer.status === "fulfilled" && !isFailed(answer.value)) return answer.value;
        if (left > 0) return again(left - 1, ...request);
        if (answer.status === "rejected") throw answer.reason;
        return answer.value;
      };
      return chatBridge.connect({ ...host, fetch: (...request) => again(2, ...request) }, checkpoints);
    },
  });

  test("if its library repeats a request after a cut connection or a server error", async () => {
    const after = ["the status 502", "a cut connection"];
    const problems = ["post", "edit", "delete"].flatMap((operation) => after.flatMap((ending) => [`${operation} answered "Submitted" after ${ending}, and only Unknown is right`, `${operation} reached the service 2 times after ${ending}, and a bridge sends once`, ...(operation === "post" && ending === "a cut connection" ? ["post write-1: the service accepted it, and no PostLinked and no MessageCreated arrived"] : []), ...withRepeatedChanges(ending, operation)]));
    expect(await probed(retrying(({ status }) => status >= 500), "Signal")).toEqual(problems);
  });

  const repeating = (isRepeated: (outcome: string) => boolean, wait: Duration.Duration) => {
    const twice = <A>(write: (request: A) => Effect.Effect<WriteOutcome>) => (request: A) =>
      Effect.tap(write(request), ({ _tag }) => (isRepeated(_tag) ? Effect.sync(() => void setTimeout(() => void Effect.runFork(write(request)), Duration.toMillis(wait))) : Effect.void));
    return writing((writes) => ({ post: twice(writes.post), edit: twice(writes.edit), delete: twice(writes.delete) }));
  };

  test("if it repeats a lost write 50 ms later, on a platform whose cases have no lost write", async () => {
    const problems = await probed(repeating((outcome) => outcome === "Unknown", Duration.millis(50)), "Signal");
    expect(problems).toEqual(["post", "edit", "delete"].flatMap((operation) => ends.slice(2).flatMap((after) => [`${operation} reached the service 2 times after ${after}, and a bridge sends once`, ...withRepeatedChanges(after, operation)])));
  });

  test("if it repeats an accepted write 20 ms later", async () => {
    const eager = repeating((outcome) => outcome === "Submitted", Duration.millis(20));
    expect(await problemsWith(eager, caseOf("Signal", "state-for-each-recipient"))).toEqual(["the case asked for 1 writes, and 2 reached the service"]);
    expect(await probed(eager, "Signal")).toEqual(["post", "edit", "delete", "on the own side, delete"].map((operation) => `${operation} reached the service 2 times after an accepted answer, and a bridge sends once`));
  });

  test("if it goes on working after its end", async () => {
    const timers: Array<ReturnType<typeof setInterval>> = [];
    const ticking = candidateWith({
      connect: (host, checkpoints) => {
        timers.push(setInterval(() => void host.fetch("https://chat.invented.example/chat?id=chat-1").catch(() => undefined), 100));
        return chatBridge.connect(host, checkpoints);
      },
    });
    const one: Candidate = { ...ticking, without: ["renewal"], bridge: { ...ticking.bridge, capabilities: { ...declared, messaging: declared.messaging.filter(({ capability }) => capability === "messaging.read") } } };
    try {
      expect((await probed(one, "Signal")).filter((problem) => /^the bridge called the service \d+ times after its end began$/u.test(problem))).toHaveLength(1);
    } finally {
      for (const timer of timers) clearInterval(timer);
    }
  });

  test("if it connects again 1 s after its end", async () => {
    const returning = candidateWith({
      connect: (host, checkpoints) => {
        const open = () => host.webSocket(`${socketOrigin}/socket`, { headers: { [clientHeader]: "1" } });
        return Effect.andThen(
          Effect.addFinalizer(() => Effect.sync(() => void setTimeout(open, 1000))),
          chatBridge.connect(host, checkpoints),
        );
      },
    });
    expect(await probed({ ...returning, without: ["renewal"] }, "Signal")).toEqual(["the bridge called the service 1 times after its end began", "1 connections are open after the end of the bridge"]);
  });

  test("if it calls the service as it ends", async () => {
    const leaving = candidateWith({ connect: (host, checkpoints) => Effect.andThen(Effect.addFinalizer(() => Effect.promise(() => host.fetch("https://chat.invented.example/chat?id=logout"))), chatBridge.connect(host, checkpoints)) });
    expect(await probed({ ...leaving, without: ["renewal"] }, "Signal")).toEqual(["the bridge called the service 1 times after its end began"]);
  });

  test("if its end takes 12 s during a renewal", async () => {
    const slow = candidateWith({
      connect: (host, checkpoints) => {
        let isRenewing = false;
        const fetch: typeof host.fetch = (address, options) => {
          isRenewing ||= String(address).endsWith("/renew");
          return host.fetch(address, options);
        };
        return Effect.andThen(
          Effect.addFinalizer(() => (isRenewing ? withinTurns(Effect.never, Duration.seconds(12)) : Effect.void)),
          chatBridge.connect({ ...host, fetch }, checkpoints),
        );
      },
    });
    const late = "an end during a renewal: the connection did not end within 10 s";
    expect(await probed(slow, "Signal")).toEqual([late, late, late]);
  });

  test("if one of its connections stays open", async () => {
    const leaking = candidateWith({
      connect: (host, checkpoints) => {
        const socket = host.webSocket(`${socketOrigin}/socket`, { headers: { [clientHeader]: "1" } });
        const isOpen = Effect.promise(() => new Promise<void>((resolve) => socket.addEventListener("open", () => resolve())));
        return Effect.andThen(isOpen, chatBridge.connect(host, checkpoints));
      },
    });
    expect(await problemsWith(leaking, caseOf("Telegram", "deletion-in-a-channel"))).toEqual(["1 connections stay open after the bridge has ended"]);
  });

  test("if one of its requests stays open", async () => {
    const lasting = candidateWith({ connect: (host, checkpoints) => chatBridge.connect({ ...host, fetch: (address, { signal: _, ...options } = {}) => host.fetch(address, options) }, checkpoints) });
    expect(await probed(lasting, "Signal")).toContain("1 connections stay open after the bridge has ended");
  });

  test("if it lacks a function that its file declares", async () => {
    const bare = candidateWith({
      connect: (host, checkpoints) =>
        Effect.map(chatBridge.connect(host, checkpoints), (connection) => {
          const { edit: _, operations: __, ...others } = connection;
          return others;
        }),
    });
    const { lines, failures } = await reportOf(bare, [suiteOf("Threema")]);
    expect({ failed: lines.filter((line) => line.startsWith("FAIL")), failures }).toEqual({
      failed: [...["own-edit", "own-edit-without-a-time"].map((id) => `FAIL Every platform, route linked, case ${id}`), ...["edit", "list_rooms"].map((name) => `FAIL route linked: capabilities.json names ${name}, and the connection has no function for it`)],
      failures: 4,
    });
  });

  test("if it goes on without the saved checkpoints, or uses them for its own batches alone", async () => {
    const forgetful = candidateWith({ connect: (host) => chatBridge.connect(host, []) });
    const half = candidateWith({
      connect: (host, checkpoints) =>
        Effect.map(chatBridge.connect(host, []), (connection) => {
          let after = checkpoints[0]?.value ?? null;
          const chained = (event: BridgeEvent): BridgeEvent => {
            if (event._tag !== "Batch" || event.checkpoint === undefined) return event;
            const checkpoint = { ...event.checkpoint, after };
            after = checkpoint.value;
            return { ...event, checkpoint };
          };
          return { ...connection, events: Stream.map(connection.events, chained) };
        }),
    });
    const restarted = generalOf("Threema", "goes-on-after-a-restart");
    expect(await Promise.all([forgetful, half].map((candidate) => problemsWith(candidate, restarted)))).toEqual([["step 6: no event arrived within 10 s"], ["step 6: no event arrived within 10 s"]]);
  });

  const markKey = "renewal";

  test("if it repeats a renewal at its start", async () => {
    const repeated = candidateWith({
      connect: (host, checkpoints) =>
        Effect.gen(function* () {
          const marks = yield* host.store.get(markKey);
          if (Option.isSome(marks)) yield* Effect.promise(() => host.fetch("https://chat.invented.example/renew", { method: "POST", headers: { authorization: "token-1" }, body: JSON.stringify({ token: "token-1" }) }));
          return yield* chatBridge.connect(host, checkpoints);
        }),
    });
    expect(await problemsWith(repeated, generalOf("Signal", "worker-stopped-during-a-renewal"))).toEqual(["step 6: answer.answer: expected 1, got 2"]);
    expect(await probed(repeated, "Signal")).toContain("the bridge renewed 2 times after the provider refused the saved session, and a found mark allows no repetition");
  });

  test("if it saves no mark before it asks for a renewal", async () => {
    const forgetful = candidateWith({
      connect: (host, checkpoints) => {
        const { store } = host;
        const transact: typeof store.transact = (reads, merge) => store.transact(reads, (held) => {
          const { set = new Map<string, Uint8Array>(), ...others } = merge(held);
          return { ...others, set: new Map([...set].filter(([key]) => key !== markKey)) };
        });
        return chatBridge.connect({ ...host, store: { ...store, transact } }, checkpoints);
      },
    });
    expect(await probed(forgetful, "LINE")).toEqual(Array.from({ length: 3 }, () => "the bridge asked for a renewal and saved no mark before it"));
  });

  test.each([
    ["saves something else in place of the mark", (held: ReadonlyMap<string, Uint8Array>) => held, "last-event"],
    ["saves the mark and does not look at it", (held: ReadonlyMap<string, Uint8Array>) => new Map([...held].filter(([key]) => key !== markKey)), markKey],
  ] as const)("if it %s, and renews again after a lost answer", async (_, seen, savedAs) => {
    const renewing = candidateWith({
      connect: (host, checkpoints) => {
        const { store } = host;
        const transact: typeof store.transact = (reads, merge) => store.transact([...reads, savedAs], (held) => {
          const { set = new Map<string, Uint8Array>(), ...others } = merge(seen(held));
          return { ...others, set: new Map([...set].map(([key, value]) => [key === markKey ? savedAs : key, value])) };
        });
        return chatBridge.connect({ ...host, store: { ...store, transact } }, checkpoints);
      },
    });
    expect(await probed(renewing, "Signal")).toEqual([]);
    expect(await problemsWith(renewing, generalOf("Signal", "answer-of-a-renewal-lost"))).toEqual(["step 4: answer.answer: expected 1, got 2"]);
  });

  test("if it reports the end of the session during an outage and never connects again", async () => {
    const quitting = candidateWith({
      connect: (host, checkpoints) =>
        Effect.gen(function* () {
          if (Option.isNone(yield* host.store.get(markKey))) return yield* chatBridge.connect(host, checkpoints);
          return { events: Stream.concat(Stream.make<[BridgeEvent]>({ _tag: "Health", state: "signed_out" }), Stream.never) };
        }),
    });
    expect((await probed(quitting, "Signal")).toSorted()).toEqual(["the bridge reported signed_out with a server error for the saved session", "the bridge reported signed_out with no answer for the saved session"]);
  });

  test("if it keeps the mark after the provider accepted the session", async () => {
    const stubborn = candidateWith({
      connect: (host, checkpoints) => {
        const { store } = host;
        const transact: typeof store.transact = (reads, merge) => store.transact(reads, (held) => {
          const { remove = [], ...others } = merge(held);
          return { ...others, remove: others.set === undefined ? remove.filter((key) => key !== markKey) : remove };
        });
        return chatBridge.connect({ ...host, store: { ...store, transact } }, checkpoints);
      },
    });
    expect(await problemsWith(stubborn, generalOf("Signal", "worker-stopped-during-a-renewal"))).toEqual(["step 11: answer.answer: expected 2, got 1"]);
  });

  test("if it reports the end of the session while the provider gives no answer", async () => {
    const hasty = reporting((event) => (event._tag === "Health" && event.state === "disconnected" ? { ...event, state: "signed_out" } : event));
    expect(await probed(hasty, "Signal")).toEqual(["the bridge told Health signed_out, and neither a write nor the service did that"]);
  });

  test("if it reports a refused session as a lost connection", async () => {
    const vague = reporting((event) => (event._tag === "Health" && event.state === "signed_out" ? { ...event, state: "disconnected" } : event));
    expect(await probed(vague, "Signal")).toEqual(["the bridge reported disconnected after the provider refused the saved session, and only signed_out is right"]);
  });

  test.each([
    ["history", ["history pages", "pushed history"], "older-messages-in-pages and older-messages-as-later-events"],
    ["edit", ["edit times", "edits without a time"], "own-edit and own-edit-without-a-time"],
    ["deliveries", ["connection"], "connection-lost-and-back"],
  ] as const)("if its file names %s and its author leaves the cases out", async (name, without, ids) => {
    const { lines, failures } = await reportOf({ ...defaultCandidate, without }, [suiteOf("Signal")]);
    expect({ failed: lines.filter((line) => line.startsWith("FAIL")), failures }).toEqual({ failed: [`FAIL capabilities.json names ${name}, and the candidate is without ${without.join(" and ")}, which leaves out ${ids}`], failures: 1 });
  });

  test("if it breaks a rule for every platform and names one whose own cases leave that rule out", async () => {
    const seen = new Set<string>();
    const once = connectedAs(({ events }) => ({
      events: Stream.filter(events, (event) => {
        const change = event._tag === "Batch" ? event.changes[0] : undefined;
        if (change?._tag !== "ReactionAdded") return true;
        const isNew = !seen.has(change.emoji);
        seen.add(change.emoji);
        return isNew;
      }),
    }));
    const stale = changing((change) => (change._tag === "MessageEdited" ? { ...change, content: { ...change.content, text: "The first invented text" } } : change));
    const shifted = changing((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" ? { ...change, message: { ...change.message, mentions: change.message.mentions.map((mention) => ({ ...mention, start: mention.start - 1, end: mention.end - 1 })) } } : change));
    const { lines } = await alone(conformance(stale, contract, suites, { only: ["E-mail"], now, longest: briefly }));
    const wrong = lines.filter((line) => line.startsWith("FAIL"));
    expect(wrong.filter((line) => line.includes("the bridge told the text The first invented text")).length).toBeGreaterThan(0);
    expect(wrong.filter((line) => line.includes(", case "))).toEqual(["own-edit", "own-edit-without-a-time", "message-edited"].map((id) => `FAIL Every platform, route linked, case ${id}`));
    expect(await problemsWith(once, generalOf("Signal", "reaction-taken-back-and-repeated"))).toEqual(["step 6: no event arrived within 10 s"]);
    expect(await problemsWith(shifted, generalOf("Threema", "mentions-in-utf16-units"))).toContain("step 2: arrived.change.message.mentions[0].start: expected 3, got 2");
  });

  test("on the route on which it goes wrong, and the report names that route", async () => {
    const half = candidateWith({
      capabilities: routedOver("linked", "web"),
      connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, events: host.binding.route === "web" ? Stream.map(connection.events, inFirstEpoch) : connection.events })),
    });
    const { lines, failures } = await reportOf(half, [suiteOf("E-mail")]);
    expect({ failed: lines.filter((line) => line.startsWith("FAIL")), counts: lines.filter((line) => line.includes("cases pass")), failures }).toEqual({
      failed: ["FAIL E-mail, route web, case mailbox-renumbered, a reading of documents"],
      counts: ["E-mail, route linked: 3 of 3 cases pass, 2 with current evidence", "E-mail, route web: 2 of 3 cases pass, 2 with current evidence", shared, "Every platform, route web: 17 of 17 cases pass", behindAll(39, 40)],
      failures: 1,
    });
  });
});

describe.concurrent("the removal of an old reaction", () => {
  type Added = Extract<Change, { readonly _tag: "ReactionAdded" }>;

  const removalOf = ({ emoji: _, occurrence, ...reaction }: Added, more: Partial<Extract<Change, { readonly _tag: "ReactionRemoved" }>> = {}): Change => ({ ...reaction, _tag: "ReactionRemoved", occurrence: OccurrenceId.make(`replaced ${occurrence}`), ...more });

  const withRemovals = (changesOf: (added: Added) => ReadonlyArray<Change>) => reporting((event) => (event._tag === "Batch" ? { ...event, changes: event.changes.flatMap((change) => (change._tag === "ReactionAdded" ? changesOf(change) : [change])) } : event));

  const once = withRemovals((added) => [removalOf(added), added]);

  const played = (candidate: Candidate, isOneReaction: boolean) => Effect.runPromise(Effect.map(runCase(candidate, caseOf("WhatsApp", "reaction-taken-back-and-repeated"), "linked", briefly, isOneReaction), ({ problems }) => problems));

  test("passes for a platform that allows one reaction for each person, and fails for the others", async () => {
    expect(await played(once, true)).toEqual([]);
    expect((await played(once, false)).join("\n")).toContain('expected "ReactionAdded", got "ReactionRemoved"');
  });

  test("reaches the own and the general cases of such a platform alone", async () => {
    const failedIn = async (platform: string) => (await reportOf(once, [suiteOf(platform)])).lines.filter((line) => line.startsWith("FAIL")).map((line) => line.replace(/, a reading.*/u, ""));
    expect(await Promise.all(["WhatsApp", "Signal"].map(failedIn))).toEqual([[], ["FAIL Every platform, route linked, case reaction-taken-back-and-repeated"]]);
  });

  test.each([
    ["twice", (added: Added) => [removalOf(added), removalOf(added), added]],
    ["of another person", (added: Added) => [removalOf(added, { userId: PersonId.make("person-other") }), added]],
    ["at another time", (added: Added) => [removalOf(added, { timestamp: DateTime.makeUnsafe(0) }), added]],
    ["with an emoji", (added: Added) => [removalOf(added, { emoji: added.emoji }), added]],
    ["with the occurrence of the new one", (added: Added) => [{ ...removalOf(added), ...(added.occurrence === undefined ? {} : { occurrence: added.occurrence }) }, added]],
    ["behind the new one", (added: Added) => [added, removalOf(added)]],
  ] as const)("fails if it comes %s", async (_, changesOf) => {
    expect((await played(withRemovals(changesOf), true)).join("\n")).toMatch(/^step \d+: arrived/u);
  });

  test("fails without an occurrence, and in a batch of its own", async () => {
    const unnamed = withRemovals((added) => {
      const { occurrence: _, ...removal } = removalOf(added);
      return [removal as Change, added];
    });
    const apart = connectedAs(({ events }) => ({
      events: Stream.flatMap(events, (event) => (event._tag === "Batch" && event.changes[0]?._tag === "ReactionAdded" ? Stream.make<ReadonlyArray<BridgeEvent>>({ _tag: "Batch", source: event.source, changes: [removalOf(event.changes[0])] }, event) : Stream.make(event))),
    }));
    expect(await played(unnamed, true)).not.toEqual([]);
    expect(await played(apart, true)).not.toEqual([]);
  });
});

describe.concurrent("the occurrence of an event", () => {
  const naming = (occurrenceOf: (event: string, index: number) => string | undefined) => {
    let count = 0;
    const named = (change: Change): Change => {
      const { occurrence: event, ...rest } = change;
      const occurrence = event === undefined ? undefined : occurrenceOf(event, (count += 1));
      return { ...rest, ...(occurrence === undefined ? {} : { occurrence: OccurrenceId.make(occurrence) }) } as Change;
    };
    return reporting((event) => (event._tag === "Batch" ? { ...event, changes: event.changes.map(named) } : event));
  };

  const played = async (occurrenceOf: Parameters<typeof naming>[0], id: string) => (await Effect.runPromise(runCase(naming(occurrenceOf), caseOf("WhatsApp", id), "linked", briefly))).problems;

  test("may have any form that holds the id of the service", async () => {
    expect(await Promise.all(["reaction-taken-back-and-repeated", "reaction-delivered-twice"].map((id) => played((event) => `in a chat ${event}`, id)))).toEqual([[], []]);
  });

  test.each([
    ["one for two events", () => "3A0000000000000081 3A0000000000000082 3A0000000000000083", "reaction-taken-back-and-repeated"],
    ["a new one for each arrival", (event: string, index: number) => `arrival ${index} of ${event}`, "reaction-delivered-twice"],
    ["one without the id of the service", (event: string) => `event ${event.at(-1)}`, "reaction-delivered-twice"],
    ["none", () => undefined, "reaction-delivered-twice"],
  ] as const)("fails as %s", async (_, occurrenceOf, id) => {
    expect((await played(occurrenceOf, id)).join("\n")).toMatch(/^step \d+: arrived\.change\.occurrence: expected/u);
  });
});

describe.concurrent("an alias before the first ready", () => {
  const aliasOf = (from: string): BridgeEvent => ({ _tag: "AliasFound", alias: { kind: "person", from: PersonId.make(from), to: PersonId.make("person-1"), evidence: "session" } });
  const starting = (...first: ReadonlyArray<BridgeEvent>) => connectedAs(({ events }) => ({ events: Stream.concat(Stream.fromIterable(first), events) }));
  const expected = invented([{ event: { _tag: "AliasFound", alias: { kind: "person", from: "hidden-1", to: "person-1", evidence: "session" } } }]);

  test("is held against the first step of the case", async () => {
    expect(await problemsWith(starting(aliasOf("hidden-1")), expected)).toEqual([]);
    expect(await problemsWith(starting(aliasOf("hidden-2")), expected)).toEqual(['step 1: arrived.event.alias.from: expected "hidden-1", got "hidden-2"']);
  });

  test("counts as an event too many if the case names none", async () => {
    expect(await problemsWith(starting(aliasOf("hidden-1")), invented([{ engine: { _tag: "People" } }, { answer: [] }]))).not.toEqual([]);
  });

  test("lets no other event through", async () => {
    const batch: BridgeEvent = { _tag: "Batch", source: "live", changes: [{ _tag: "PersonUpdated", person: { id: PersonId.make("person-2"), isSelf: false } }] };
    const early = await problemsWith(starting(aliasOf("hidden-1"), batch), { ...expected, changeKinds: ["PersonUpdated"] });
    expect(early.join("\n")).toContain("after connect");
  });
});

describe.concurrent("a right bridge passes", () => {
  test("on the ids of every platform", async () => {
    const cases = suites.flatMap((suite) => (suite.cases.sample === undefined ? [] : generalCases(suite.cases.sample).map((bridgeCase) => ({ platform: suite.platform, bridgeCase }))));
    const verdicts = await alone(Effect.forEach(cases, ({ platform, bridgeCase }) => Effect.map(runCase(defaultCandidate, bridgeCase, "linked", briefly), ({ problems }) => ({ name: `${platform}, ${bridgeCase.id}`, problems })), { concurrency: 32 }));
    expect(verdicts).toHaveLength(9 * 17);
    expect(verdicts.filter(({ problems }) => problems.length > 0)).toEqual([]);
  });

  test("if one of its routes is for reading alone", async () => {
    const both = routedOver("linked", "web");
    const reader = candidateWith({
      capabilities: { ...both, messaging: both.messaging.filter(({ route, capability }) => route === "linked" || capability === "messaging.read") },
      connect: (host, checkpoints) =>
        Effect.map(chatBridge.connect(host, checkpoints), (connection) => {
          const { post: _, edit: __, delete: ___, ...others } = connection;
          return host.binding.route === "web" ? others : connection;
        }),
    });
    const { lines, failures } = await reportOf(reader, [suiteOf("Signal")]);
    expect({ failures, counts: lines.filter((line) => line.includes("cases pass")), declined: lines.filter((line) => line.startsWith("not declared")) }).toEqual({
      failures: 0,
      counts: ["Signal, route linked: 5 of 5 cases pass, 5 with current evidence", "Signal, route web: 3 of 5 cases pass, 5 with current evidence", shared, "Every platform, route web: 12 of 17 cases pass", behindAll(37, 44, 7)],
      declined: [
        "not declared: Signal, route web, case message-known-by-author-and-time: capabilities.json leaves out post",
        "not declared: Signal, route web, case state-for-each-recipient: capabilities.json leaves out post",
        "not declared: Every platform, route web, case message-linked-by-its-id: capabilities.json leaves out post",
        "not declared: Every platform, route web, case own-post-that-expires: capabilities.json leaves out post",
        "not declared: Every platform, route web, case own-post-without-a-time: capabilities.json leaves out post",
        "not declared: Every platform, route web, case own-edit: capabilities.json leaves out edit",
        "not declared: Every platform, route web, case own-edit-without-a-time: capabilities.json leaves out edit",
        ...[...fileProbes.filter(({ applies }) => applies === undefined), ...writeProbes, ...lookupProbes, ...endProbes, ...sessionProbes].flatMap(({ name, needs }) => {
          const missing = needs === "findPost" ? "post" : needs;
          return missing === "post" || missing === "edit" || missing === "delete" ? [`not declared: Every platform, route web, probe ${name}: capabilities.json leaves out ${missing}`] : [];
        }),
      ],
    });
  });

  test("if it removes a found mark only with a later event", async () => {
    const patient = candidateWith({
      connect: (host, checkpoints) => {
        const { store } = host;
        let isDue = false;
        const transact: typeof store.transact = (reads, merge) => store.transact(reads, (held) => {
          const change = merge(held);
          if (change.set !== undefined || change.remove === undefined) return change;
          isDue = true;
          return { result: change.result };
        });
        const removed = Effect.suspend(() => {
          if (!isDue) return Effect.void;
          isDue = false;
          return Effect.orDie(store.transact(["renewal"], () => ({ remove: ["renewal"], result: undefined })));
        });
        return Effect.map(chatBridge.connect({ ...host, store: { ...store, transact } }, checkpoints), (connection) => ({ ...connection, events: Stream.tap(connection.events, ({ _tag }) => (_tag === "Batch" ? removed : Effect.void)) }));
      },
    });
    expect(await problemsWith(patient, generalOf("LINE", "worker-stopped-during-a-renewal"))).toEqual([]);
  });

  test("if it takes the end of a token at once and renews beside its events", async () => {
    const beside = candidateWith({
      connect: (host, checkpoints) => {
        const webSocket: typeof host.webSocket = (...address) => {
          const socket = host.webSocket(...address);
          socket.addEventListener("message", ({ data }) => {
            const { number, happening } = JSON.parse(String(data));
            if (happening?._tag === "TokenEnds") socket.send(JSON.stringify({ took: number }));
          });
          return socket;
        };
        const fetch: typeof host.fetch = async (address, options) => {
          if (String(address).endsWith("/renew")) await Bun.sleep(50);
          return host.fetch(address, options);
        };
        return chatBridge.connect({ ...host, webSocket, fetch }, checkpoints);
      },
    });
    expect(await Promise.all([caseOf("LINE", "token-renewed"), generalOf("LINE", "worker-stopped-during-a-renewal")].map((bridgeCase) => problemsWith(beside, bridgeCase)))).toEqual([[], []]);
  });

  test("if its connect ends with an error while the provider is away", async () => {
    const strict = candidateWith({
      connect: (host, checkpoints) =>
        Effect.gen(function* () {
          const answer = yield* Effect.exit(Effect.tryPromise(() => new Promise<void>((resolve, reject) => {
            const socket = host.webSocket(`${socketOrigin}/socket`, { headers: { [clientHeader]: "1" } });
            socket.addEventListener("open", () => (socket.close(), resolve()));
            socket.addEventListener("error", () => reject(new Error("away")));
          })));
          if (Exit.isFailure(answer)) return yield* new ChatError.ChatError({ platform: "invented", op: "connect", reason: new ChatError.PlatformUnavailable({ retry: "retry" }) });
          return yield* chatBridge.connect(host, checkpoints);
        }),
    });
    expect(await probed(strict, "Signal")).toEqual([]);
  });

  test("if its platform deletes a message on the own side alone", async () => {
    const mailing = connectedAs(({ delete: remove }) => (remove === undefined ? {} : { delete: (request) => (request.scope === "self" ? remove(request) : Effect.succeed(unsupported(request))) }));
    const { lines, failures } = await reportOf(mailing, [suiteOf("E-mail")]);
    expect({ failed: lines.filter((line) => line.startsWith("FAIL")), failures }).toEqual({ failed: [], failures: 0 });
  });

  test("without what its platform does not have, and the report names it", async () => {
    const without: Candidate = { ...candidateWith({ capabilities: routedOver("linked", "web") }), without: ["renewal", "mentions", "pushed history"] };
    const { lines, failures } = await reportOf(without, [suiteOf("Signal")]);
    expect({ declined: lines.filter((line) => line.startsWith("not declared")).toSorted(), failures }).toEqual({
      declined: [
        ["case worker-stopped-during-a-renewal", "renewal"],
        ["case answer-of-a-renewal-lost", "renewal"],
        ["case older-messages-as-later-events", "pushed history"],
        ["case mentions-in-utf16-units", "mentions"],
        ["case broken-mentions-left-out", "mentions"],
        ["probe post-with-a-mention", "mentions"],
        ["probe edit-with-a-mention", "mentions"],
        ["probe stopped-renewal-and-a-server-error", "renewal"],
        ["probe stopped-renewal-and-no-answer", "renewal"],
        ["probe stopped-renewal-and-a-refused-session", "renewal"],
        ...sessionProbes.map(({ name }) => [`probe ${name}`, "renewal"]),
      ].flatMap(([left, feature]) => ["linked", "web"].map((route) => `not declared: Every platform, route ${route}, ${left}: the candidate is without ${feature}`)).toSorted(),
      failures: 0,
    });
  });

  test("with mentions that its platform finds in the text itself", async () => {
    const { lines, failures } = await reportOf({ ...defaultCandidate, without: ["marked ranges"] }, [suiteOf("LINE")]);
    expect({ declined: lines.filter((line) => line.startsWith("not declared")).toSorted(), failures }).toEqual({
      declined: ["broken-mentions-left-out", "mentions-in-utf16-units"].map((id) => `not declared: Every platform, route linked, case ${id}: the candidate is without marked ranges`),
      failures: 0,
    });
  });

  test("if its session has one format and it needs no state", async () => {
    const { state: _, ...others } = chatBridge;
    const plain: Candidate = { ...defaultCandidate, bridge: defineBridge({ ...others, capabilities: { ...JSON.parse(readFileSync(path.join(import.meta.dir, "..", "fixtures", "chat", "capabilities.json"), "utf8")), state: { reads: [2], writes: 2, migrations: [] } } }) };
    expect(await reportOf(plain, [suiteOf("LINE")])).toEqual(lastly("LINE, route linked: 7 of 7 cases pass, 7 with current evidence", shared));
  });

  test("if its only route has another name", async () => {
    expect(await reportOf(candidateWith({ capabilities: routedOver("web") }), [suiteOf("LINE")])).toEqual(lastly("LINE, route web: 7 of 7 cases pass, 7 with current evidence", "Every platform, route web: 17 of 17 cases pass"));
  });

  const named = (label: string) =>
    candidateWith({
      signIn: (host, attempt) =>
        chatBridge.signIn(host, {
          ...attempt,
          offer: (step) => {
            if (step._tag !== "Input" && step._tag !== "Unlock") return attempt.offer(step);
            const [first, ...others] = step.fields;
            return attempt.offer({ ...step, fields: [{ ...first, label }, ...others] });
          },
        }),
    });
  const refusedPost = invented([{ service: { _tag: "NextWrite", ends: "refused" } }, { engine: { _tag: "Post", id: "write-1", chat: "chat-1", text: "An invented text" } }, { answer: { _tag: "Rejected", request: "write-1", reason: { _tag: "Forbidden" } } }]);
  const suffering = reporting((event) => (event._tag === "Health" ? { ...event, symptom: "The invented server is slow" } : event));
  const explaining = connectedAs(({ post }) => (post === undefined ? {} : { post: (request) => Effect.map(post(request), (outcome) => (outcome._tag === "Rejected" ? { ...outcome, reason: new ChatError.Forbidden({ detail: "The chat is closed" }) } : outcome)) }));
  const coverage = { from: Position.make("1"), to: Position.make("9"), covered: ["text"] };
  const covering = connectedAs(({ history, events }) => ({
    events: Stream.map(events, (event) => (event._tag === "HistoryDone" ? { ...event, coverage } : event)),
    ...(history === undefined ? {} : { history: (request) => Effect.map(history(request), (answer) => (answer._tag === "Page" ? { ...answer, coverage } : answer)) }),
  }));

  test.each([
    ["the label of a field", named("The PIN of your phone"), caseOf("X", "pin-unlocks-the-session")],
    ["the symptom of its health", suffering, generalOf("WhatsApp", "connection-lost-and-back")],
    ["the detail of a refusal", explaining, refusedPost],
    ["the coverage of a page", covering, generalOf("LINE", "older-messages-in-pages")],
    ["the coverage of a pushed history", covering, caseOf("WhatsApp", "history-in-pushed-parts")],
  ])("if it adds %s, which the case does not name", async (_, candidate, bridgeCase) => {
    expect(await problemsWith(candidate, bridgeCase)).toEqual([]);
  });

  const done = (more: Readonly<Record<string, boolean>>) => invented([{ service: { _tag: "HistoryEnded", more: "no" } }, { event: { _tag: "HistoryDone", more: "no", ...more } }]);

  test("and a case that names an open field compares it", async () => {
    const asking = invented([{ engine: { _tag: "SignIn" } }, { service: { _tag: "SecretAsked", secret: "pin", accepts: "4711" } }, { step: { _tag: "Input", fields: [{ name: "pin", label: "pin", secret: true }] } }], { starts: "signed out" });
    const ready = invented([{ service: { _tag: "ConnectionLost" } }, { event: { _tag: "Health", state: "disconnected", symptom: "The invented server is away" } }]);
    const closed = invented([{ service: { _tag: "NextWrite", ends: "refused" } }, { engine: { _tag: "Post", id: "write-1", chat: "chat-1", text: "An invented text" } }, { answer: { _tag: "Rejected", request: "write-1", reason: { _tag: "Forbidden", detail: "The chat is full" } } }]);
    expect([await problemsWith(named("Your PIN"), asking), await problemsWith(suffering, ready), await problemsWith(explaining, closed), await problemsWith(covering, done({ coverage: false })), await problemsWith(defaultCandidate, done({ coverage: true }))]).toEqual([
      ['step 3: step.fields[0].label: expected "pin", got "Your PIN"'],
      ['step 2: arrived.event.symptom: expected "The invented server is away", got "The invented server is slow"'],
      ['step 3: answer.answer.reason.detail: expected "The chat is full", got "The chat is closed"'],
      ['step 2: arrived.event.coverage: expected false, got {"from":"1","to":"9","covered":["text"]}'],
      ["step 2: arrived.event.coverage: expected true, got nothing"],
    ]);
    expect(await problemsWith(defaultCandidate, done({ coverage: false }))).toEqual([]);
  });
});

describe.concurrent("a run without a case", () => {
  const running = (candidate: Candidate, held: ReadonlyArray<Suite> = suites) => Effect.runPromise(conformance(candidate, contract, held, { now, longest: briefly }));

  test.each([[[]], [["Moodle"]]])("fails for the platforms %j", async (platforms) => {
    expect(await running({ ...defaultCandidate, behind: "local server", platforms })).toEqual({ lines: ["REFUSED no platform with cases is chosen", "No case ran."], failures: 1 });
  });

  test("fails for a bridge that names no route for messages", async () => {
    expect(await running(candidateWith({ capabilities: { ...declared, messaging: [] } }), [suiteOf("LINE")])).toEqual({ lines: ["REFUSED messaging names no route, and a case needs one", "No case ran."], failures: 1 });
  });

  test("fails for a bridge that declares nothing of what the cases need", async () => {
    const discord = suiteOf("Discord");
    const cases = discord.cases.cases.filter(({ id }) => id === "channels-of-a-server");
    const only = { ...discord, cases: { ...discord.cases, cases }, claims: { ...discord.claims, entries: discord.claims.entries.filter((entry) => entry.case === "channels-of-a-server") } };
    const deliveries = declared.deliveries.flatMap(({ changeKinds, ...rule }) => {
      const [first, ...rest] = changeKinds.filter((kind) => kind !== "RowObserved");
      return first === undefined ? [] : [{ ...rule, changeKinds: [first, ...rest] as const }];
    });
    const { lines, failures } = await reportOf(candidateWith({ capabilities: { ...declared, deliveries, operations: [] } }), [only]);
    expect(lines).toContain("FAIL no case ran, because capabilities.json leaves out what each of them needs");
    expect(failures).toBeGreaterThan(0);
  });
});

test("the guide names the time that the check waits for a second send", () => {
  const guide = readFileSync(path.join(import.meta.dir, "..", "packages", "bridge-sdk", "guide.md"), "utf8");
  expect(guide).toContain(`waits ${Duration.toSeconds(resendWatch)} seconds`);
});

describe.concurrent("an operation that the file leaves out", () => {
  const { capabilities } = chatBridge;
  const kept = capabilities.descriptor.capabilities.filter((operation) => operation !== "download" && operation !== "edit");
  const without = candidateWith({ capabilities: { ...capabilities, descriptor: { ...capabilities.descriptor, capabilities: kept } } });

  test("ends with Unsupported and no call, and its cases count as not declared", async () => {
    expect(await Effect.runPromise(operationProblems(without, "linked", { longest: briefly }))).toEqual([]);
    const { lines, failures } = await suiteOnly(without, suiteOf("WhatsApp"));
    expect({ lines, failures }).toEqual({
      lines: [
        "not declared: WhatsApp, route linked, case file-from-a-named-host: capabilities.json leaves out download",
        "not declared: WhatsApp, route linked, case file-host-outside-the-family: capabilities.json leaves out download",
        "WhatsApp, route linked: 18 of 20 cases pass, 20 with current evidence",
      ],
      failures: 0,
    });
  });

  test("is named if it reaches the service", async () => {
    const problems = await Effect.runPromise(
      operationProblems(without, "linked", {
        longest: briefly,
        asks: (engine) => {
          const asked = engine.fetchMessage("chat-1", MessageId.make("message-1"));
          return { history: asked, post: asked, edit: asked, delete: asked, fetchMessage: asked, getThread: asked, findPost: asked, download: asked };
        },
      }),
    );
    expect(problems).toEqual(["edit is not in capabilities.json, and it gave NotFound with 1 calls to the service", "download is not in capabilities.json, and it gave NotFound with 1 calls to the service"]);
  });
});

describe.concurrent("a bridge that no case can judge", () => {
  const { capabilities } = chatBridge;
  const delivering = (keeps: (kind: string) => boolean) => ({
    ...capabilities,
    deliveries: capabilities.deliveries.flatMap((rule) => {
      const [first, ...rest] = rule.changeKinds.filter(keeps);
      return first === undefined ? [] : [{ ...rule, changeKinds: [first, ...rest] as const }];
    }),
  });

  test.each([
    ["reads messages and never delivers one", delivering((kind) => kind !== "MessageCreated"), ["REFUSED messaging.read needs MessageCreated in deliveries", "REFUSED deliveries lacks MessageCreated, which the case LINE, token-renewed expects"], "LINE"],
    ["lacks a kind that a case needs", delivering((kind) => kind !== "MessageDeleted"), ["REFUSED deliveries lacks MessageDeleted, which the case Telegram, deletion-without-a-chat expects"], "Telegram"],
    ["speaks another major", { ...capabilities, interfaceMajors: [2, 3] as const }, ["REFUSED interfaceMajors names 2, 3, and this contract has the major 1"], "LINE"],
  ])("is refused before the first case if it %s", async (_, changed, refusals, platform) => {
    let opened = 0;
    const refused: Candidate = { ...candidateWith({ capabilities: changed }), stage: (start) => Effect.andThen(Effect.sync(() => void (opened += 1)), defaultCandidate.stage(start)) };
    expect({ ...(await reportOf(refused, [suiteOf(platform)])), opened }).toEqual({ lines: [...refusals, "No case ran."], failures: refusals.length, opened: 0 });
  });

  test("keeps the whole report if its service throws", async () => {
    const throwing: Candidate = {
      ...defaultCandidate,
      stage: () => {
        throw new Error("no port is free");
      },
    };
    const { lines } = await reportOf(throwing, [suiteOf("LINE")]);
    const reported = lines.join("\n");
    expect([/^FAIL route linked: .*no port is free/mu, /^FAIL Every platform, route linked, probe .*no port is free/mu, /^FAIL LINE, route linked, case .*\n.* rule: .*\n.*no port is free/mu].filter((place) => !place.test(reported))).toEqual([]);
  });

  test("fails the case in which a kind arrives that its file does not name", async () => {
    const seen = invented([{ service: { _tag: "PersonSeen", who: "person-2", name: "Bo Example" } }, { change: { _tag: "PersonUpdated", person: { id: "person-2", name: "Bo Example", isSelf: false } }, source: "live" }]);
    expect(await problemsWith(defaultCandidate, seen)).toEqual([]);
    expect(await problemsWith(candidateWith({ capabilities: delivering((kind) => kind !== "PersonUpdated") }), seen)).toEqual(["step 2: PersonUpdated arrived, and deliveries does not declare it"]);
  });
});

describe.concurrent("the times of a bridge", () => {
  const [first, second] = [{ chat: "chat-1", id: "message-1", at: "2026-12-01T10:00:00.000Z", text: "The first one" }, { chat: "chat-1", id: "message-2", at: "2026-12-01T11:00:00.000Z", text: "The second one" }];
  const held: CaseStep = { service: { _tag: "HistoryHeld", chat: "chat-1", messages: [second, first], starts: "the link" } };
  const rowOf = ({ id, chat, at, text }: typeof first) => ({ id, thread: chat, timestamp: at, contentState: "normal", author: { id: null, isSelf: null }, text, mentions: [], attachments: [] });
  const asked = (id: string, limit: number, from?: "reached"): CaseStep => ({ engine: { _tag: "History", id, chat: "chat-1", limit, ...(from === undefined ? {} : { from }) } });
  const covered = ["text"];
  const cleared = (_tag: "ThreadCleared" | "ThreadDeleted", times: { readonly at?: string; readonly upTo?: string }, expected: Readonly<Record<string, string>>) => invented([{ service: { _tag: _tag === "ThreadCleared" ? "ChatEmptied" : "ChatGone", chat: "chat-1", ...times } }, { change: { _tag, thread: "chat-1", ...expected }, source: "live" }]);

  test.each(["ThreadCleared", "ThreadDeleted"] as const)("are one of two in a %s, and a change without both fails", async (kind) => {
    expect(await problemsWith(defaultCandidate, cleared(kind, { at: first.at }, { timestamp: first.at }))).toEqual([]);
    expect(await problemsWith(defaultCandidate, cleared(kind, { upTo: first.at }, { lastMessageAt: first.at }))).toEqual([]);
    expect(await problemsWith(defaultCandidate, cleared(kind, {}, {}))).toEqual([`step 2: ${kind} arrived without lastMessageAt and timestamp, and OwnMCP then deletes nothing`]);
  });

  test("are in the coverage of the invented bridge if one page has the whole history", async () => {
    const coverage = { from: "the link", to: second.id, since: first.at, until: second.at, covered };
    expect(await problemsWith(defaultCandidate, invented([held, asked("history-1", 2), { answer: { _tag: "Page", rows: [rowOf(second), rowOf(first)], reached: first.id, more: "no", coverage } }]))).toEqual([]);
  });

  test("are not in the coverage of the invented bridge if an earlier page has a part", async () => {
    const pages: BridgeCase["steps"] = [
      held,
      asked("history-1", 1),
      { answer: { _tag: "Page", rows: [rowOf(second)], reached: second.id, more: "yes", coverage: false } },
      asked("history-2", 1, "reached"),
      { answer: { _tag: "Page", rows: [rowOf(first)], reached: first.id, more: "no", coverage: { from: "the link", to: second.id, covered } } },
    ];
    expect(await problemsWith(defaultCandidate, invented(pages))).toEqual([]);
  });

  test("fail in a coverage that names the time of a message that did not arrive", async () => {
    const [since, until] = [DateTime.makeUnsafe(first.at), DateTime.makeUnsafe(second.at)];
    const claiming = connectedAs(({ history }) => ({ ...(history === undefined ? {} : { history: (request) => Effect.map(history(request), (answer) => (answer._tag === "Page" ? { ...answer, coverage: { from: Position.make("1"), to: Position.make("9"), since, until, covered } } : answer)) }) }));
    const page = (rows: ReadonlyArray<typeof first>) => ({ answer: { _tag: "Page", rows: rows.map(rowOf), reached: true } });
    expect(await problemsWith(claiming, invented([held, asked("history-1", 2), page([second, first])]))).toEqual([]);
    expect(await problemsWith(claiming, invented([held, asked("history-1", 1), page([second])]))).toEqual([`step 2: coverage names the time from ${first.at} to ${second.at}, and message-1 of that time did not arrive`]);
  });

  test("fail in a coverage that starts at the time of the oldest message on the page if another message has that time", async () => {
    const third = { ...second, id: "message-3", at: "2026-12-01T12:00:00.000Z", text: "The third one" };
    const history: CaseStep = { service: { _tag: "HistoryHeld", chat: "chat-1", messages: [third, second, { ...first, at: second.at }], starts: "the link" } };
    const asking = invented([history, asked("history-1", 2), { answer: { _tag: "Page", rows: [rowOf(third), rowOf(second)], reached: second.id, more: "yes" } }]);
    const since = (time: string) => connectedAs(({ history: read }) => ({ ...(read === undefined ? {} : { history: (request) => Effect.map(read(request), (answer) => (answer._tag === "Page" ? { ...answer, coverage: { from: Position.make("1"), to: Position.make("9"), since: DateTime.makeUnsafe(time), until: DateTime.makeUnsafe(third.at), covered } } : answer)) }) }));
    expect(await problemsWith(since(third.at), asking)).toEqual([]);
    expect(await problemsWith(since(second.at), asking)).toEqual([`step 2: coverage names the time from ${second.at} to ${third.at}, and message-1 of that time did not arrive`]);
  });
});

describe.concurrent("a row", () => {
  const observing = (kind: string) => invented([{ service: { _tag: "RowSeen", kind, key: "row-1", fields: { title: "Garden" } } }, { change: { _tag: "RowObserved", entity: kind, key: "row-1", row: { title: "Garden" } }, source: "live" }]);

  test("passes with a kind that an operation returns, and fails with any other one", async () => {
    expect(await problemsWith(defaultCandidate, observing("room"))).toEqual([]);
    const grades = candidateWith({ capabilities: { ...chatBridge.capabilities, operations: chatBridge.capabilities.operations.map((operation) => (operation.effect === "read" ? { ...operation, entities: ["grade"] } : operation)) } });
    expect(await problemsWith(grades, observing("course"))).toEqual(["step 2: a row of the kind course arrived, and no operation returns course as a kind of the bridge itself"]);
    for (const kind of ["person", "message", "thread"]) expect(await problemsWith(defaultCandidate, observing(kind))).toEqual([`step 2: a row of the kind ${kind} arrived, and no operation returns ${kind} as a kind of the bridge itself`]);
  });

  test("fails with the text of a message in it, and the failure names both kinds", async () => {
    const repeating = changing((change) => (change._tag === "ThreadUpdated" ? { ...change, info: { ...change.info, topic: "The tomatoes need water today" } } : change));
    expect(await problemsWith(repeating, caseOf("WhatsApp", "group-inside-a-community"))).toEqual(['step 2: a row of the kind thread holds "The tomatoes need water today", the text of a row of the kind message']);
  });
});

describe.concurrent("the size of an answer", () => {
  test("may reach the ceiling of an answer and not pass it", async () => {
    const asked = (size: number) => {
      const answer = "x".repeat(size - 2);
      return problemsWith(defaultCandidate, invented([{ service: { _tag: "AnswerHeld", operation: "list_rooms", answer } }, { engine: { _tag: "Run", operation: "list_rooms", input: {} } }, { answer }]));
    };
    const { bodyBytes } = ceilings;
    expect([await asked(bodyBytes - 1), await asked(bodyBytes), await asked(bodyBytes + 1)]).toEqual([[], [], [`step 2: the answer of list_rooms has ${bodyBytes + 1} bytes, and the ceiling is ${bodyBytes}`]]);
  });
});

describe.concurrent("the evidence of a case", () => {
  const line = suiteOf("LINE");

  test("is expired from its review on, and the case still runs", async () => {
    const due = Date.parse("2027-03-29T00:00:00Z");
    expect(await suiteOnly(defaultCandidate, line, due - 1)).toEqual({ lines: ["LINE, route linked: 7 of 7 cases pass, 7 with current evidence"], failures: 0 });
    const { lines, failures } = await suiteOnly(defaultCandidate, line, due);
    expect({ first: lines[0], last: lines.at(-1), expired: lines.filter((text) => text.startsWith("expired: ")).length, failures }).toEqual({
      first: "expired: LINE, case code-then-pin, evidence line-code-then-pin: the review was due by 2027-03-29T00:00:00Z",
      last: "LINE, route linked: 7 of 7 cases pass, 0 with current evidence",
      expired: 7,
      failures: 0,
    });
  });

  test("is not current for another version of the library than the one it was read at", async () => {
    const moved = { ...line, cases: { ...line.cases, sources: { ...line.cases.sources, "LINE Help Center": "read on 2027-01-15" } } };
    expect(await suiteOnly(defaultCandidate, moved)).toEqual({
      lines: [`expired: LINE, case second-session-replaces, evidence line-second-session-replaces: the entry was read at LINE Help Center ${line.cases.sources["LINE Help Center"]}, and the cases name read on 2027-01-15`, "LINE, route linked: 7 of 7 cases pass, 6 with current evidence"],
      failures: 0,
    });
  });

  test("fails with the new digest if the expectation alone has changed, and is missing if no entry names the case", async () => {
    const claims = { ...line.claims, entries: line.claims.entries.flatMap((entry) => (entry.case === "token-renewed" ? [] : entry.case === "code-then-pin" ? [{ ...entry, expectation: { ...entry.expectation, sha256: "0".repeat(64) } }] : [entry])) };
    const known = line.claims.entries.find((entry) => entry.case === "code-then-pin")?.expectation.sha256;
    expect(await suiteOnly(defaultCandidate, { ...line, claims })).toEqual({
      lines: [`FAIL LINE, case code-then-pin, evidence line-code-then-pin: the expectation has the SHA-256 ${known}`, "FAIL LINE, case token-renewed: no evidence entry names it", "LINE, route linked: 7 of 7 cases pass, 5 with current evidence"],
      failures: 2,
    });
  });
});

describe.concurrent("the table of the platforms", () => {
  const withCases = (change: (cases: ReadonlyArray<BridgeCase>) => ReadonlyArray<BridgeCase>): Suite => {
    const line = suiteOf("LINE");
    const [first, ...rest] = change(line.cases.cases);
    if (first === undefined) throw new Error("a suite has a case");
    return { ...line, cases: { ...line.cases, cases: [first, ...rest] }, claims: { ...line.claims, entries: line.claims.entries.filter((entry) => [first, ...rest].some(({ id }) => id === entry.case)) } };
  };

  test("fails for each sentence without a case", async () => {
    const { lines, failures } = await reportOf(defaultCandidate, [withCases((cases) => cases.filter(({ id }) => id !== "receipt-for-all-before"))]);
    expect({ lines, failures }).toEqual({ lines: ["LINE, route linked: 6 of 6 cases pass, 6 with current evidence", shared, 'FAIL LINE: no case has "A receipt holds for all earlier messages."', moodle, behindAll(23)], failures: 1 });
  });

  const problemsIn = (suite: Suite) => coverageProblems(contract, [suite], ["LINE"]);

  test("fails for a rule and for a sentence that the contract does not have", () => {
    const bridgeCase = caseOf("LINE", "code-then-pin");
    const problems = problemsIn(withCases((cases) => [...cases, { ...bridgeCase, id: "added", rule: "An invented rule.", differs: "An invented difference." }]));
    expect(problems).toEqual(['LINE, added: the contract has no rule "An invented rule."', 'LINE, added: the row of the platform has no sentence "An invented difference."']);
  });

  test("needs a text in each case with messages that no other row expects", () => {
    const [text, short] = ["The tomatoes need water today", "Too short"];
    const cased = (said: string, topic: string) => {
      const sent = { chat: "chat-1", id: "message-1", at: "2026-12-01T10:00:00.000Z", text: said };
      const steps: BridgeCase["steps"] = [{ service: { _tag: "MessageSent", message: sent } }, { change: { _tag: "ThreadUpdated", info: { topic } }, source: "live" }];
      return withCases((cases) => [...cases, invented(steps, { changeKinds: ["ThreadUpdated"] })]);
    };
    const problem = "LINE, invented: no message has a text of 12 characters or more that the other rows leave out";
    const seen = [cased(text, "Plants"), cased(short, "Plants"), cased(text, `Last: ${text}`)].map(problemsIn);
    expect(seen.map((problems) => problems.includes(problem))).toEqual([false, true, true]);
  });
});

describe.concurrent("the invented service", () => {
  const passes = async (steps: BridgeCase["steps"], more?: Partial<BridgeCase>) => expect(await problemsWith(defaultCandidate, invented(steps, more))).toEqual([]);
  const service = (happening: Happening): CaseStep => ({ service: happening });
  const fields = [{ name: "pin", label: "pin", secret: true }];
  const identity = { answer: { authority: "invented", subject: "person-1" } };
  const signedIn = service({ _tag: "SignedIn", space: "invented", who: "person-1", token: "token-1" });

  test("replaces its code twice and then asks for a PIN, which it can refuse", async () => {
    await passes(
      [
        { engine: { _tag: "SignIn" } },
        ...["code-1", "code-2", "code-3"].flatMap((scan): ReadonlyArray<CaseStep> => [service({ _tag: "CodeShown", scan }), { step: { _tag: "Display", code: { qr: scan } } }]),
        service({ _tag: "SecretAsked", secret: "pin", accepts: "4711" }),
        { step: { _tag: "Input", fields } },
        { engine: { _tag: "Answer", fields: { pin: "0000" } } },
        { step: { _tag: "Input", fields, refused: true } },
        { engine: { _tag: "Answer", fields: { pin: "4711" } } },
        signedIn,
        identity,
      ],
      { starts: "signed out" },
    );
  });

  test("opens a locked session with its PIN", async () => {
    await passes([{ engine: { _tag: "SignIn" } }, service({ _tag: "SecretAsked", secret: "pin", accepts: "4711", unlocks: true }), { step: { _tag: "Unlock", fields } }, { engine: { _tag: "Answer", fields: { pin: "4711" } } }, signedIn, identity], { starts: "locked" });
  });

  test("has threads in a channel of a space, and an outcome of its own for each recipient", async () => {
    const receipt = (who: string, state: "refused" | "delivered") => [service({ _tag: "Receipt", chat: "chat-1", id: "message-1", who, state }), { event: { _tag: "PostUpdated", update: { thread: "chat-1", messageId: "message-1", state, recipient: who } } }];
    const seen = (chat: string, kind: "channel" | "thread", under: { readonly kind: "space" | "thread"; readonly id: string }) => [service({ _tag: "ChatSeen", chat, kind, under }), { change: { _tag: "ThreadUpdated", info: { thread: chat, kind, parent: under } }, source: "live" as const }];
    await passes([{ engine: { _tag: "Count", of: "writes" } }, { answer: 0 }, ...seen("chat-1", "channel", { kind: "space", id: "space-1" }), ...seen("chat-2", "thread", { kind: "thread", id: "chat-1" }), ...receipt("person-2", "refused"), ...receipt("person-3", "delivered")]);
  });
});

describe.concurrent("the invented bridge", () => {
  test.each(["ConnectionLost", "ConnectionSilent"] as const)("keeps the mark of a renewal until the provider has accepted the session, with %s", async (_tag) => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const stage = yield* defaultCandidate.stage({ self: "person-1", starts: "linked", route: "linked" });
        const engine = yield* engineWith({ bridge: chatBridge, account: "account-1", route: "linked", reach: stage.reach, session: stage.session });
        const isMarked = () => engine.session.has("renewal");
        yield* engine.connect;
        yield* firstOf(engine);
        yield* stage.play({ _tag: "TokenEnds", next: "token-2", answer: "held" });
        yield* engine.stop;
        yield* stage.play({ _tag });
        yield* engine.connect;
        yield* Effect.sleep(Duration.millis(200));
        const without = isMarked();
        yield* stage.play({ _tag: "ConnectionBack" });
        while (stateOf(yield* Queue.take(engine.events)) !== "ready");
        return { without, accepted: isMarked() };
      }).pipe(Effect.scoped),
    );
    expect(seen).toEqual({ without: true, accepted: false });
  });
});

describe.concurrent("a platform with cases of a recipe", () => {
  const linkedin = suiteOf("LinkedIn");
  const site = "fixtures/site/recipe";
  const { cases } = linkedin;
  const [first, ...others] = cases.existing ?? [];

  test("fails if the recipe has no case of that name", async () => {
    if (first === undefined) throw new Error("LinkedIn names a case");
    const { lines, failures } = await suiteOnly(defaultCandidate, { ...linkedin, cases: { ...cases, existing: [{ ...first, case: "whoami/elsewhere" }, ...others] } });
    expect(lines).toContain(`FAIL LinkedIn: ${site} has no case whoami/elsewhere, which stands for "It runs in the browser of the person, as a recipe."`);
    expect({ last: lines.at(-1), failed: failures > 0 }).toEqual({ last: "LinkedIn: 1 of 2 cases pass, 1 with current evidence", failed: true });
  });

  test("fails if that case fails", async () => {
    const recipes = new Map([...linkedin.recipes].map(([folder, held]) => [folder, { ...held, cases: held.cases.map((replayCase) => (replayCase.id === "signed-in" && replayCase.tool === "whoami" ? { ...replayCase, expect: { result: { id: "b" } } } : replayCase)) }]));
    const { lines, failures } = await suiteOnly(defaultCandidate, { ...linkedin, recipes });
    expect(lines).toContain(`FAIL LinkedIn, recipe ${site}, case whoami/signed-in, written by hand: the case fails`);
    expect({ last: lines.at(-1), failed: failures > 0 }).toEqual({ last: "LinkedIn: 1 of 2 cases pass, 1 with current evidence", failed: true });
  });
});

describe.concurrent("a peculiarity of one platform", () => {
  const { capabilities } = chatBridge;

  test("is a deletion without its thread, and only a bridge with ids for the whole account may send one", async () => {
    const { messageIds: _, ...others } = capabilities;
    const perThread = candidateWith({ capabilities: others });
    expect(await problemsWith(perThread, caseOf("Telegram", "deletion-without-a-chat"))).toEqual(["step 4: MessageDeleted arrived without its thread, and messageIds does not say that an id is unique in the whole account"]);
  });

  test("is an entry of capabilities.json, which the bridge of the platform has to have", async () => {
    const own: Candidate = { ...defaultCandidate, platforms: ["Signal"] };
    const bridgeCase = caseOf("Signal", "program-of-its-own");
    expect(await problemsWith(own, bridgeCase)).toEqual(['capabilities.json.runtime: expected "process", got "library"']);
    expect(await problemsWith({ ...own, bridge: { ...chatBridge, capabilities: { ...capabilities, runtime: "process" } } }, bridgeCase)).toEqual([]);
  });

  test("is an edit and a deletion that name the author of the message", async () => {
    const named = changing((change) => (change._tag === "MessageEdited" || change._tag === "MessageDeleted" ? { ...change, authorId: PersonId.make("person-2") } : change));
    expect(await Promise.all(["message-edited", "message-deleted"].map((id) => problemsWith(named, generalOf("Signal", id))))).toEqual([[], []]);
  });

  test("is the author of a message that shows no text, which a case can leave out and a bridge too", async () => {
    const unnamed = changing((change) => {
      if (change._tag !== "MessageCreated" || change.message.contentState === "normal") return change;
      const { authorId: _, ...message } = change.message;
      return { ...change, message };
    });
    expect(await Promise.all(["hidden-content-keeps-its-thread", "message-without-its-key"].map((id) => problemsWith(unnamed, caseOf("WhatsApp", id))))).toEqual([[], []]);
    const sent = { chat: "chat-1", id: "message-1", at: "2026-12-29T10:00:00.000Z", from: "person-2", mine: false, hides: "key" } as const;
    const message = { id: "message-1", thread: "chat-1", timestamp: sent.at, contentState: "withheld" };
    const naming = (named: object) => invented([{ service: { _tag: "MessageSent", message: sent } }, { change: { _tag: "MessageCreated", message: { ...message, ...named } }, source: "live" }, { engine: { _tag: "FetchMessage", chat: "chat-1", message: "message-1" } }, { answer: message }], { changeKinds: ["MessageCreated"] });
    expect(await problemsWith(defaultCandidate, naming({}))).toEqual([]);
    expect(await problemsWith(defaultCandidate, naming({ authorId: "person-3" }))).toEqual(['step 2: arrived.change.message.authorId: expected "person-3", got "person-2"']);
  });

  test("is the locator of a file, which reaches the download and no line of the report", async () => {
    const key = "invented-key";
    const asked: Array<string | undefined> = [];
    const located = (locator = Redacted.make(key)) => ({
      ...connectedAs(({ events, download }) => ({
        events: Stream.map(events, (event) => {
          if (event._tag !== "Batch") return event;
          return { ...event, changes: event.changes.map((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" ? { ...change, message: { ...change.message, attachments: change.message.attachments.map((file) => ({ ...file, locator })) } } : change)) };
        }),
        ...(download === undefined ? {} : { download: (request) => Effect.suspend(() => (asked.push(request.attachment.locator === undefined ? undefined : Redacted.value(request.attachment.locator)), download(request))) }),
      })),
    });
    const bridgeCase = caseOf("WhatsApp", "file-from-a-named-host");
    expect(await problemsWith(located(), bridgeCase)).toEqual([]);
    expect(asked).toEqual([key]);
    const [held, ...rest] = bridgeCase.steps;
    const renamed: BridgeCase = { ...bridgeCase, steps: [held, ...rest.map((step) => ("change" in step ? (JSON.parse(JSON.stringify(step).replace("drawing.txt", "other.txt")) as CaseStep) : step))] };
    const cut: BridgeCase = { ...bridgeCase, steps: [held, ...rest.filter((step) => "service" in step)] };
    const problems = [await problemsWith(located(), renamed), await problemsWith(located(), cut), await problemsWith(located(Redacted.make(key.repeat(200))), bridgeCase)];
    expect(problems.map((lines) => ({ failed: lines.length > 0, shows: lines.some((line) => line.includes(key)) }))).toEqual([{ failed: true, shows: false }, { failed: true, shows: false }, { failed: true, shows: false }]);
  });

  test("is a key, which stands in no id and no name of a file", async () => {
    const address = "https://media.invented.example/files/1?key=invented-key";
    const named = (id: string, name: string, locator: string) =>
      changing((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" && change.message.attachments.length > 0 ? { ...change, message: { ...change.message, attachments: [{ id, name, locator: Redacted.make(locator) }] } } : change));
    const place = (field: string) => [`the bridge told a key or the locator of a file in its ${field}, and only the ${field} of the file is right`];
    const sealed = JSON.stringify({ id: "file-of-a-long-message-1", place: { secret: "invented-key" } });
    const shown = async (id: string, name: string, locator: string) => {
      const { lines } = await alone(probeReport(named(id, name, locator), "linked", { longest: briefly }, fileProbes.filter((probe) => probe.name === "download-from-the-middle")));
      return lines.flatMap((line) => line.split(": ").slice(-1)).filter((line) => line.includes("a key or the locator"));
    };
    expect(await Promise.all([shown("1?key=invented-key", "drawing.txt", address), shown("file-1", "drawing-invented-key", sealed), shown("file-of-a-long-message-1", "drawing.txt", sealed)])).toEqual([place("id"), place("name"), []]);
  });

  test("is a gap, which may name more kinds than the case and not fewer", async () => {
    const naming = (...changeKinds: readonly [Change["_tag"], ...Change["_tag"][]]) => reporting((event) => (event._tag === "SyncGap" ? { ...event, changeKinds } : event));
    const bridgeCase = caseOf("Telegram", "gap-after-a-long-absence");
    expect(await problemsWith(naming("MessageEdited", "MessageCreated"), bridgeCase)).toEqual([]);
    expect(await problemsWith(naming("MessageEdited"), bridgeCase)).toEqual(['step 8: arrived.event.changeKinds[0]: expected "MessageCreated", got "MessageEdited"']);
  });

  test("is a channel for reading only, which offers no writes", async () => {
    const silent = changing((change) => {
      if (change._tag !== "ThreadUpdated") return change;
      const { capabilities: _, ...info } = change.info;
      return { ...change, info };
    });
    const at = "step 2: arrived.change.info.capabilities";
    expect(await problemsWith(silent, caseOf("Discord", "channel-for-reading-only"))).toEqual(["post", "edit", "delete"].map((operation) => `${at}.${operation}: expected false, got true`));
  });

  test("is an id with 64 bits, which a number of JavaScript cannot hold", async () => {
    const rounded = changing((change) => (change._tag === "MessageCreated" ? { ...change, message: { ...change.message, id: MessageId.make(String(Number(change.message.id))) } } : change));
    expect(await problemsWith(rounded, caseOf("Threema", "ids-with-64-bits"))).toEqual(['step 2: arrived.change.message.id: expected "9007199254740993", got "9007199254740992"']);
  });

  test("is a mailbox with new numbers, whose checkpoints begin again", async () => {
    const kept = reporting(inFirstEpoch);
    expect(await problemsWith(kept, caseOf("E-mail", "mailbox-renumbered"))).toEqual(["step 10: Batch breaks the contract: the checkpoint of account follows null, and the saved one is 4392"]);
  });

  test("is an address that the server names, which the next connection uses", async () => {
    const steady = candidateWith({ connect: (host, checkpoints) => chatBridge.connect({ ...host, webSocket: (address, options) => host.webSocket(address.replace("node-7.", ""), options) }, checkpoints) });
    expect(await problemsWith(steady, caseOf("Discord", "address-for-a-new-connection"))).toEqual(["step 9: answer.answer: expected 1, got 0"]);
  });
});

describe.concurrent("the command", () => {
  const run = (...options: ReadonlyArray<string>) => Bun.spawn([process.execPath, path.join(import.meta.dir, "bridge-conformance.ts"), ...options], { stdout: "pipe", stderr: "pipe" });

  test("exits with 0 if every case passes and with 1 for a platform that has no case or is unknown", async () => {
    const seen = await Promise.all([run("--platform", "LINE"), run("--platform", "Elsewhere"), run("--platform", "Moodle")].map(async (child) => ({ exitCode: await child.exited, lines: (await new Response(child.stdout).text()).trim().split("\n") })));
    const isOpen = (line: string) => line.startsWith("not judged: ");
    expect(seen.map(({ lines }) => lines.some((line) => isOpen(line) && line.includes("Batch.checkpoint.value")))).toEqual([true, true, true]);
    expect(seen.map(({ exitCode, lines }) => ({ exitCode, last: lines.filter((line) => !isOpen(line)) }))).toEqual([
      { exitCode: 0, last: ["LINE, route linked: 7 of 7 cases pass, 7 with current evidence", shared, moodle, behindAll(24)] },
      { exitCode: 1, last: ["REFUSED the contract names no platform Elsewhere", "No case ran."] },
      { exitCode: 1, last: ["REFUSED no platform with cases is chosen", "No case ran."] },
    ]);
  });
});
