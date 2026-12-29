import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { BridgeCase, Candidate, CaseStep } from "../fixtures/chat/case.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import type { BridgeEvent, Change, Connection } from "../packages/bridge-sdk/connect.ts";
import type { Bridge } from "../packages/bridge-sdk/index.ts";
import { MessageId } from "../packages/bridge-sdk/identity.ts";
import { ceilings } from "../packages/core/dispatcher.ts";
import { casesFolder, conformance, contractFile, readContract, readSuites, runCase, type Suite, undeclaredProblems } from "./bridge-conformance.ts";

const contract = readContract(readFileSync(contractFile, "utf8"));

const suites = readSuites(casesFolder);

const now = Date.parse("2026-12-30T00:00:00Z");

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

const candidateWith = (parts: Partial<Bridge>): Candidate => ({ ...defaultCandidate, bridge: { ...chatBridge, ...parts } });

const connectedAs = (change: (connection: Connection) => Partial<Connection>) => candidateWith({ connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, ...change(connection) })) });

const reporting = (change: (event: BridgeEvent) => BridgeEvent) => connectedAs(({ events }) => ({ events: Stream.map(events, change) }));

const changing = (change: (held: Change) => Change) => reporting((event) => (event._tag === "Batch" ? { ...event, changes: event.changes.map(change) } : event));

const invented = (steps: BridgeCase["steps"], more: Partial<BridgeCase> = {}): BridgeCase => ({ id: "invented", route: "linked", rule: "Every message has its `thread`, in every state.", self: "person-1", starts: "linked", changeKinds: [], steps, ...more });

const problemsWith = (candidate: Candidate, bridgeCase: BridgeCase, longest?: Duration.Duration) => Effect.runPromise(Effect.map(runCase(candidate, bridgeCase, longest), ({ problems }) => problems));

const reportOf = (candidate: Candidate, held: ReadonlyArray<Suite>, at = now) => Effect.runPromise(conformance(candidate, contract, held, { only: held.map(({ platform }) => platform), now: at }));

const moodle = "Moodle has no case here. Its cases come with its own bridge.";

describe("the conformance cases", () => {
  test("pass with the invented bridge for each platform", async () => {
    const counts = { Discord: 3, "E-mail": 3, iMessage: 3, LINE: 11, LinkedIn: 2, Signal: 5, Telegram: 5, Threema: 3, WhatsApp: 20, X: 2 };
    const { lines, failures } = await reportOf(defaultCandidate, suites);
    expect({ lines: lines.toSorted(), failures }).toEqual({ lines: [...Object.entries(counts).map(([platform, count]) => `${platform}: ${count} of ${count} cases pass, ${count} with current evidence`), moodle].toSorted(), failures: 0 });
  });

  test("name platform, route, case, evidence, rule and difference of a code that a bridge does not renew", async () => {
    const stale = candidateWith({
      signIn: (host, attempt) => {
        let first: Parameters<typeof attempt.offer>[0] | undefined;
        return chatBridge.signIn(host, { ...attempt, offer: (step) => ((first ??= step), attempt.offer({ ...step, ...first })) });
      },
    });
    const { lines, failures } = await reportOf(stale, [suiteOf("WhatsApp")]);
    expect({ lines, failures }).toEqual({
      lines: [
        "FAIL WhatsApp, route linked, case code-replaced-twice, a reading of documents",
        "     rule: A new offer replaces the one before it, and that one ends with `replaced`.",
        '     step 5: step.code.qr: expected "2@invented-code-2", got "2@invented-code-1"',
        '     step 5: step.expiresAt: expected "2026-12-01T10:01:20.000Z", got "2026-12-01T10:01:00.000Z"',
        "WhatsApp: 19 of 20 cases pass, 19 with current evidence",
        moodle,
      ],
      failures: 1,
    });
  });

  test("say what a silent bridge left out, and end", async () => {
    const silent = candidateWith({ signIn: () => Effect.never });
    expect(await problemsWith(silent, invented([{ engine: { _tag: "SignIn" } }, { step: { _tag: "Display" } }], { starts: "signed out" }), Duration.millis(100))).toEqual(["step 2: no step was offered within 0.1 s"]);
  });

  test("name the thread that a withheld message lacks", async () => {
    const lost = changing((change) => {
      if (change._tag !== "MessageCreated" || change.message.contentState !== "withheld") return change;
      const { thread: _, ...message } = change.message;
      return { ...change, message } as Change;
    });
    const [problem, ...more] = await problemsWith(lost, caseOf("WhatsApp", "hidden-content-keeps-its-thread"));
    expect(more).toEqual([]);
    expect(problem).toStartWith("step 8: Batch breaks the contract: ");
    expect(problem).toContain('["message"]["thread"]');
  });

  test("ask a bridge for the own chat only if its file says how the platform marks it", async () => {
    const { capabilities } = chatBridge;
    const without = candidateWith({ capabilities: { ...capabilities, messaging: capabilities.messaging.map((held) => ({ ...held, self: null })) } });
    const { lines, failures } = await reportOf(without, [suiteOf("WhatsApp")]);
    expect({ lines, failures }).toEqual({ lines: ["not declared: WhatsApp, case own-chat-under-both-ids: capabilities.json leaves out the chat with oneself", "WhatsApp: 19 of 20 cases pass, 20 with current evidence", moodle], failures: 0 });
  });

  test("name each mention that is cut, overlaps another one, counts in other units or has another id", async () => {
    const saying = (...mentions: ReadonlyArray<readonly [id: string, start: number, end: number]>) =>
      changing((change) => (change._tag === "MessageCreated" && change.message.contentState === "normal" ? { ...change, message: { ...change.message, mentions: mentions.map(([id, start, end]) => ({ kind: "user", id, start, end, isSelf: id === ada })) } } : change));
    const [ada, bo] = ["u00000000000000000000000000000001", "u00000000000000000000000000000002"];
    const bridgeCase = caseOf("LINE", "mentions-in-utf16-units");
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
    expect(problem).toStartWith('the case expects nothing more, and there was {"json":{"_tag":"Batch"');
  });

  test("fail a bridge that gives a checkpoint for a change that nothing can repeat", async () => {
    const sure = reporting((event) => (event._tag === "Batch" ? { ...event, checkpoint: { scope: "account", epoch: "e1", after: null, value: "1" } } : event));
    expect(await problemsWith(sure, caseOf("WhatsApp", "message-edited-and-deleted"))).toEqual(["step 2: arrived.repeatable: expected nothing, got true"]);
  });
});

describe("an operation that the file leaves out", () => {
  const { capabilities } = chatBridge;
  const kept = capabilities.descriptor.capabilities.filter((operation) => operation !== "download" && operation !== "edit");
  const without = candidateWith({ capabilities: { ...capabilities, descriptor: { ...capabilities.descriptor, capabilities: kept } } });

  test("ends with Unsupported and no call, and its cases count as not declared", async () => {
    expect(await Effect.runPromise(undeclaredProblems(without))).toEqual([]);
    const { lines, failures } = await reportOf(without, [suiteOf("WhatsApp")]);
    expect({ lines, failures }).toEqual({
      lines: [
        "not declared: WhatsApp, case file-from-a-named-host: capabilities.json leaves out download",
        "not declared: WhatsApp, case file-host-outside-the-family: capabilities.json leaves out download",
        "WhatsApp: 18 of 20 cases pass, 20 with current evidence",
        moodle,
      ],
      failures: 0,
    });
  });

  test("is named if it reaches the service", async () => {
    const problems = await Effect.runPromise(
      undeclaredProblems(without, (engine) => {
        const asked = engine.fetchMessage("chat-1", MessageId.make("message-1"));
        return { history: asked, post: asked, edit: asked, delete: asked, fetchMessage: asked, getThread: asked, download: asked };
      }),
    );
    expect(problems).toEqual(["edit is not in capabilities.json, and it gave NotFound with 1 calls to the service", "download is not in capabilities.json, and it gave NotFound with 1 calls to the service"]);
  });
});

describe("a bridge that no case can judge", () => {
  const { capabilities } = chatBridge;
  const delivering = (keeps: (kind: string) => boolean) => ({
    ...capabilities,
    deliveries: capabilities.deliveries.flatMap((rule) => {
      const [first, ...rest] = rule.changeKinds.filter(keeps);
      return first === undefined ? [] : [{ ...rule, changeKinds: [first, ...rest] as const }];
    }),
  });

  test.each([
    ["reads messages and never delivers one", delivering((kind) => kind !== "MessageCreated"), ["REFUSED messaging.read needs MessageCreated in deliveries", "REFUSED deliveries lacks MessageCreated, which the case LINE, token-renewed expects"]],
    ["lacks a kind that a case needs", delivering((kind) => kind !== "MessageDeleted"), ["REFUSED deliveries lacks MessageDeleted, which the case LINE, message-unsent expects"]],
    ["speaks another major", { ...capabilities, interfaceMajors: [2, 3] as const }, ["REFUSED interfaceMajors names 2, 3, and this contract has the major 1"]],
  ])("is refused before the first case if it %s", async (_, changed, refusals) => {
    let opened = 0;
    const refused: Candidate = { ...candidateWith({ capabilities: changed }), stage: (start) => Effect.andThen(Effect.sync(() => void (opened += 1)), defaultCandidate.stage(start)) };
    expect({ ...(await reportOf(refused, [suiteOf("LINE")])), opened }).toEqual({ lines: [...refusals, "No case ran."], failures: refusals.length, opened: 0 });
  });

  test("fails the case in which a kind arrives that its file does not name", async () => {
    const seen = invented([{ service: { _tag: "PersonSeen", who: "person-2", name: "Bo Example" } }, { change: { _tag: "PersonUpdated", person: { id: "person-2", name: "Bo Example", isSelf: false } }, source: "live" }]);
    expect(await problemsWith(defaultCandidate, seen)).toEqual([]);
    expect(await problemsWith(candidateWith({ capabilities: delivering((kind) => kind !== "PersonUpdated") }), seen)).toEqual(["step 2: PersonUpdated arrived, and deliveries does not declare it"]);
  });
});

describe("a row", () => {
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

describe("the size of an answer", () => {
  test("may reach the ceiling of an answer and not pass it", async () => {
    const asked = (size: number) => {
      const answer = "x".repeat(size - 2);
      return problemsWith(defaultCandidate, invented([{ service: { _tag: "AnswerHeld", operation: "list_rooms", answer } }, { engine: { _tag: "Run", operation: "list_rooms", input: {} } }, { answer }]));
    };
    const { bodyBytes } = ceilings;
    expect([await asked(bodyBytes - 1), await asked(bodyBytes), await asked(bodyBytes + 1)]).toEqual([[], [], [`step 2: the answer of list_rooms has ${bodyBytes + 1} bytes, and the ceiling is ${bodyBytes}`]]);
  });
});

describe("the evidence of a case", () => {
  const line = suiteOf("LINE");

  test("is expired from its review on, and the case still runs", async () => {
    const due = Date.parse("2027-03-29T00:00:00Z");
    expect(await reportOf(defaultCandidate, [line], due - 1)).toEqual({ lines: ["LINE: 11 of 11 cases pass, 11 with current evidence", moodle], failures: 0 });
    const { lines, failures } = await reportOf(defaultCandidate, [line], due);
    expect({ first: lines[0], last: lines.at(-2), expired: lines.filter((text) => text.startsWith("expired: ")).length, failures }).toEqual({
      first: "expired: LINE, case code-then-pin, evidence line-code-then-pin: the review was due by 2027-03-29T00:00:00Z",
      last: "LINE: 11 of 11 cases pass, 0 with current evidence",
      expired: 11,
      failures: 0,
    });
  });

  test("is not current for another version of the library than the one it was read at", async () => {
    const moved = { ...line, cases: { ...line.cases, sources: { ...line.cases.sources, "LINE Help Center": "read on 2027-01-15" } } };
    expect(await reportOf(defaultCandidate, [moved])).toEqual({
      lines: ["expired: LINE, case second-session-replaces, evidence line-second-session-replaces: the entry was read at LINE Help Center read on 2026-12-29, and the cases name read on 2027-01-15", "LINE: 11 of 11 cases pass, 10 with current evidence", moodle],
      failures: 0,
    });
  });

  test("fails with the new digest if the expectation alone has changed, and is missing if no entry names the case", async () => {
    const claims = { ...line.claims, entries: line.claims.entries.flatMap((entry) => (entry.case === "message-unsent" ? [] : entry.case === "code-then-pin" ? [{ ...entry, expectation: { ...entry.expectation, sha256: "0".repeat(64) } }] : [entry])) };
    const known = line.claims.entries.find((entry) => entry.case === "code-then-pin")?.expectation.sha256;
    expect(await reportOf(defaultCandidate, [{ ...line, claims }])).toEqual({
      lines: [`FAIL LINE, case code-then-pin, evidence line-code-then-pin: the expectation has the SHA-256 ${known}`, "FAIL LINE, case message-unsent: no evidence entry names it", "LINE: 11 of 11 cases pass, 9 with current evidence", moodle],
      failures: 2,
    });
  });
});

describe("the table of the platforms", () => {
  const withCases = (change: (cases: ReadonlyArray<BridgeCase>) => ReadonlyArray<BridgeCase>): Suite => {
    const line = suiteOf("LINE");
    const [first, ...rest] = change(line.cases.cases);
    if (first === undefined) throw new Error("a suite has a case");
    return { ...line, cases: { ...line.cases, cases: [first, ...rest] }, claims: { ...line.claims, entries: line.claims.entries.filter((entry) => [first, ...rest].some(({ id }) => id === entry.case)) } };
  };

  test("fails for each sentence without a case", async () => {
    const { lines, failures } = await reportOf(defaultCandidate, [withCases((cases) => cases.filter(({ id }) => id !== "receipt-for-all-before"))]);
    expect({ lines, failures }).toEqual({ lines: ["LINE: 10 of 10 cases pass, 10 with current evidence", 'FAIL LINE: no case has "A receipt holds for all earlier messages."', moodle], failures: 1 });
  });

  test("fails for a rule and for a sentence that the contract does not have", async () => {
    const bridgeCase = caseOf("LINE", "code-then-pin");
    const report = await reportOf(defaultCandidate, [withCases((cases) => [...cases, { ...bridgeCase, id: "added", rule: "An invented rule.", differs: "An invented difference." }])]);
    expect(report.lines.filter((text) => text.startsWith("FAIL LINE, added"))).toEqual(['FAIL LINE, added: the contract has no rule "An invented rule."', 'FAIL LINE, added: the row of the platform has no sentence "An invented difference."']);
  });

  test("needs a text in each case with messages that no other row expects", async () => {
    const [text, short] = ["The tomatoes need water today", "Too short"];
    const cased = (said: string, topic: string) => {
      const sent = { chat: "chat-1", id: "message-1", at: "2026-12-01T10:00:00.000Z", text: said };
      const steps: BridgeCase["steps"] = [{ service: { _tag: "MessageSent", message: sent } }, { change: { _tag: "ThreadUpdated", info: { topic } }, source: "live" }];
      return withCases((cases) => [...cases, invented(steps, { changeKinds: ["ThreadUpdated"] })]);
    };
    const problem = "FAIL LINE, invented: no message has a text of 12 characters or more that the other rows leave out";
    const seen = await Promise.all([cased(text, "Plants"), cased(short, "Plants"), cased(text, `Last: ${text}`)].map((suite) => reportOf(defaultCandidate, [suite])));
    expect(seen.map(({ lines }) => lines.includes(problem))).toEqual([false, true, true]);
  });
});

describe("the invented service", () => {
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

describe("a platform with cases of a recipe", () => {
  const linkedin = suiteOf("LinkedIn");
  const site = "fixtures/site/recipe";
  const { cases } = linkedin;
  const [first, ...others] = cases.existing ?? [];

  test("fails if the recipe has no case of that name", async () => {
    if (first === undefined) throw new Error("LinkedIn names a case");
    const { lines, failures } = await reportOf(defaultCandidate, [{ ...linkedin, cases: { ...cases, existing: [{ ...first, case: "whoami/elsewhere" }, ...others] } }]);
    expect(lines).toContain(`FAIL LinkedIn: ${site} has no case whoami/elsewhere, which stands for "It runs in the browser of the person, as a recipe."`);
    expect({ last: lines.at(-2), failed: failures > 0 }).toEqual({ last: "LinkedIn: 1 of 2 cases pass, 1 with current evidence", failed: true });
  });

  test("fails if that case fails", async () => {
    const recipes = new Map([...linkedin.recipes].map(([folder, held]) => [folder, { ...held, cases: held.cases.map((replayCase) => (replayCase.id === "signed-in" && replayCase.tool === "whoami" ? { ...replayCase, expect: { result: { id: "b" } } } : replayCase)) }]));
    const { lines, failures } = await reportOf(defaultCandidate, [{ ...linkedin, recipes }]);
    expect(lines).toContain(`FAIL LinkedIn, recipe ${site}, case whoami/signed-in, written by hand: the case fails`);
    expect({ last: lines.at(-2), failed: failures > 0 }).toEqual({ last: "LinkedIn: 1 of 2 cases pass, 1 with current evidence", failed: true });
  });
});

describe("a peculiarity of one platform", () => {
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
    const [problem, ...more] = await problemsWith(silent, caseOf("Discord", "channel-for-reading-only"));
    expect(more).toEqual([]);
    expect(problem).toBe('step 2: arrived.change.info.capabilities: expected ["download","fetchMessage","getThread","history"], got nothing');
  });

  test("is an id with 64 bits, which a number of JavaScript cannot hold", async () => {
    const rounded = changing((change) => (change._tag === "MessageCreated" ? { ...change, message: { ...change.message, id: MessageId.make(String(Number(change.message.id))) } } : change));
    expect(await problemsWith(rounded, caseOf("Threema", "ids-with-64-bits"))).toEqual(['step 2: arrived.change.message.id: expected "9007199254740993", got "9007199254740992"']);
  });

  test("is a mailbox with new numbers, whose checkpoints begin again", async () => {
    const kept = reporting((event) => (event._tag === "Batch" && event.checkpoint !== undefined ? { ...event, checkpoint: { ...event.checkpoint, epoch: "e1" } } : event));
    expect(await problemsWith(kept, caseOf("E-mail", "mailbox-renumbered"))).toEqual(["step 10: Batch breaks the contract: the checkpoint of account follows null, and the saved one is 4392"]);
  });

  test("is an address that the server names, which the next connection uses", async () => {
    const steady = candidateWith({ connect: (host, checkpoints) => chatBridge.connect({ ...host, webSocket: (address, options) => host.webSocket(address.replace("node-7.", ""), options) }, checkpoints) });
    expect(await problemsWith(steady, caseOf("Discord", "address-for-a-new-connection"))).toEqual(["step 9: answer.answer: expected 1, got 0"]);
  });
});

describe("the command", () => {
  const run = (...options: ReadonlyArray<string>) => Bun.spawn([process.execPath, path.join(import.meta.dir, "bridge-conformance.ts"), ...options], { stdout: "pipe", stderr: "pipe" });

  test("exits with 0 if every case passes and with 1 for a platform that the contract does not have", async () => {
    const seen = await Promise.all([run("--platform", "LINE"), run("--platform", "Elsewhere")].map(async (child) => ({ exitCode: await child.exited, last: (await new Response(child.stdout).text()).trim().split("\n") })));
    expect(seen).toEqual([
      { exitCode: 0, last: ["LINE: 11 of 11 cases pass, 11 with current evidence", moodle] },
      { exitCode: 1, last: ["REFUSED the contract names no platform Elsewhere", "No case ran."] },
    ]);
  });
});
