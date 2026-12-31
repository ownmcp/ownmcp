import { describe, expect, test } from "bun:test";
import { DateTime, Duration, Effect, Stream } from "effect";
import { chatBridge } from "../fixtures/chat/bridge.ts";
import defaultCandidate from "../fixtures/chat/candidate.ts";
import type { BridgeCase, Candidate } from "../fixtures/chat/case.ts";
import type { BridgeEvent, Change } from "../packages/bridge-sdk/connect.ts";
import { MessageId, PersonId, ThreadId } from "../packages/bridge-sdk/identity.ts";
import type { Bridge } from "../packages/bridge-sdk/index.ts";
import { casesFolder, generalCases, readSuites, runCase, sampleOf } from "./bridge-conformance.ts";

const sample = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "LINE"));

const cases = new Map(generalCases(sample).map((held) => [held.id, held]));

const problemsOf = (candidate: Candidate, id: string) => {
  const held: BridgeCase | undefined = cases.get(id);
  if (held === undefined) throw new Error(`no general case has the name ${id}`);
  return Effect.runPromise(Effect.map(runCase(candidate, held, "linked", Duration.seconds(10)), ({ problems }) => problems));
};

const { capabilities } = chatBridge;

const withEvents = (change: (event: BridgeEvent) => ReadonlyArray<BridgeEvent>, parts: Partial<Bridge> = {}): Candidate => ({
  ...defaultCandidate,
  bridge: { ...chatBridge, connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, events: Stream.flatMap(connection.events, (event) => Stream.fromIterable(change(event))) })), ...parts },
});

const live = (...changes: ReadonlyArray<Change>): BridgeEvent => ({ _tag: "Batch", source: "live", changes });

describe.concurrent("a change that its provider can repeat", () => {
  const repeating = (event: BridgeEvent): ReadonlyArray<BridgeEvent> => [event._tag === "Batch" ? { ...event, checkpoint: { scope: "account", epoch: "e1", after: null, value: "1" } } : event];

  test("passes where the case says nothing about it", async () => {
    expect(await problemsOf(withEvents(repeating), "message-edited")).toEqual([]);
  });

  test("fails without a rule in capabilities.json", async () => {
    const deliveries = capabilities.deliveries.map((rule) => ({ ...rule, delivery: "acknowledged_early" as const }));
    expect(await problemsOf(withEvents(repeating, { capabilities: { ...capabilities, deliveries } }), "message-edited")).toEqual(["step 2: MessageEdited arrived with a checkpoint, and deliveries declares it as acknowledged_early"]);
  });

  test("fails without a checkpoint where the case asks for one", async () => {
    const forgetful = withEvents((event) => {
      if (event._tag !== "Batch") return [event];
      const { checkpoint: _, ...others } = event;
      return [others];
    });
    expect(await problemsOf(forgetful, "goes-on-after-a-restart")).toEqual(["step 2: arrived.repeatable: expected true, got nothing"]);
  });
});

describe.concurrent("a batch after the last step", () => {
  test("passes if it is empty", async () => {
    expect(await problemsOf(withEvents((event) => (event._tag === "Batch" ? [event, live()] : [event])), "message-edited")).toEqual([]);
  });

  test("fails if it has a change", async () => {
    const [problem = ""] = await problemsOf(withEvents((event) => (event._tag === "Batch" ? [event, event] : [event])), "message-edited");
    expect(problem).toStartWith("the case expects nothing more, and there was ");
  });
});

describe.concurrent("the message of a write", () => {
  const ownMessage = (event: BridgeEvent, parts: { readonly id?: string; readonly text?: string } = {}): ReadonlyArray<BridgeEvent> => {
    if (event._tag !== "PostLinked") return [];
    const { posted } = event;
    return [live({ _tag: "MessageCreated", message: { id: MessageId.make(parts.id ?? posted.id), thread: posted.thread, timestamp: posted.timestamp, contentState: "normal", author: { id: PersonId.make(sample.self), isSelf: true }, text: parts.text ?? "The key is under the pot", mentions: [], attachments: [] } })];
  };

  test.each<[string, (event: BridgeEvent) => ReadonlyArray<BridgeEvent>]>([
    ["before its link", (event) => [...ownMessage(event), event]],
    ["after its link", (event) => [event, ...ownMessage(event)]],
    ["twice", (event) => [...ownMessage(event), event, ...ownMessage(event)]],
  ])("may arrive %s", async (_, change) => {
    expect(await problemsOf(withEvents(change), "message-linked-by-its-id")).toEqual([]);
  });

  test.each<[string, { readonly id?: string; readonly text?: string }, string]>([
    ["another id", { id: "message-elsewhere" }, "message-elsewhere"],
    ["another text", { text: "The key is in the shed" }, sample.mine.id],
  ])("fails with %s", async (_, parts, id) => {
    const [problem] = await problemsOf(withEvents((event) => [event, ...ownMessage(event, parts)]), "message-linked-by-its-id");
    expect(problem).toBe(`step 6: arrived.change.message.id: expected "${sample.later.id}", got "${id}"`);
  });
});

describe.concurrent("a lost renewal", () => {
  const renewalLost = "answer-of-a-renewal-lost";

  const reporting = (...states: ReadonlyArray<"disconnected" | "signed_out" | "locked">) =>
    withEvents((event) => (event._tag === "Health" && event.state === "ready" ? [event, ...states.map((state): BridgeEvent => ({ _tag: "Health", state }))] : [event]));

  test("may end the connection and the session", async () => {
    expect(await problemsOf(reporting("disconnected", "signed_out"), renewalLost)).toEqual([]);
  });

  test("allows no other state", async () => {
    const [problem = ""] = await problemsOf(reporting("locked"), renewalLost);
    expect(problem).toStartWith("the case expects nothing more, and there was ");
  });

  test("allows both states in this case alone", async () => {
    expect(await problemsOf(reporting("signed_out"), "message-edited")).toContain('step 2: arrived.event: expected nothing, got {"_tag":"Health","state":"signed_out"}');
  });

  test("fails with a second renewal, also after the case has counted", async () => {
    const renewingLate: Candidate = {
      ...defaultCandidate,
      stage: (start) =>
        Effect.map(defaultCandidate.stage(start), (stage) => {
          const renew = () => fetch(stage.reach(new URL("https://chat.invented.example/renew")), { method: "POST", headers: { host: "chat.invented.example", authorization: "token-1" }, body: JSON.stringify({ token: "token-1" }) });
          let counted = 0;
          return {
            ...stage,
            count: (of) => {
              const count = stage.count(of);
              if (of === "renewals" && (counted += 1) === 1) setTimeout(() => void renew(), 1000);
              return count;
            },
          };
        }),
    };
    expect(await problemsOf(renewingLate, renewalLost)).toEqual(["the case counted 1 renewals, and there were 2 at its end"]);
  });
});

describe.concurrent("a restart after a lost renewal", () => {
  const restarting: BridgeCase = {
    id: "restart-after-a-lost-renewal",
    rule: "If it finds a mark at its start, it checks the saved session first and does not repeat the renewal.",
    self: sample.self,
    starts: "linked",
    changeKinds: [],
    allows: ["disconnected", "ready"],
    steps: [{ service: { _tag: "TokenEnds", next: "token-2", answer: "lost" } }, { engine: { _tag: "Restart" } }, { engine: { _tag: "Count", of: "renewals" } }, { answer: 1 }],
  };

  const health = (state: "disconnected" | "ready" | "locked"): BridgeEvent => ({ _tag: "Health", state });

  const reportingByConnection = (...reports: ReadonlyArray<ReadonlyArray<BridgeEvent>>): Candidate => {
    let connections = 0;
    return {
      ...defaultCandidate,
      bridge: {
        ...chatBridge,
        connect: (host, checkpoints) =>
          Effect.map(chatBridge.connect(host, checkpoints), (connection) => {
            const report = reports[connections++] ?? [];
            return { ...connection, events: Stream.flatMap(connection.events, (event) => Stream.fromIterable(event._tag === "Health" && event.state === "ready" ? report : [event])) };
          }),
      },
    };
  };

  const problemsAfter = (...reports: ReadonlyArray<ReadonlyArray<BridgeEvent>>) =>
    Effect.runPromise(Effect.map(runCase(reportingByConnection(...reports), restarting, "linked", Duration.seconds(5)), ({ problems }) => problems));

  const again = [health("ready"), health("disconnected"), health("ready")];

  test("passes if the bridge has connected again before it", async () => {
    expect(await problemsAfter(again, [health("ready")])).toEqual([]);
  });

  test("passes if the bridge rests before its next renewal", async () => {
    const resting = reportingByConnection([health("ready")], [health("ready"), health("disconnected"), health("ready")]);
    expect(await problemsOf(resting, "worker-stopped-during-a-renewal")).toEqual([]);
  });

  test("fails if the bridge is not ready after it", async () => {
    expect(await problemsAfter(again, [])).toEqual(["step 2: no event arrived within 5 s"]);
  });

  test("fails with another state before it", async () => {
    expect(await problemsAfter([...again, health("locked")], [health("ready")])).toEqual(['step 2: the case expects nothing before the restart, and there was {"_tag":"Health","state":"locked"}']);
  });
});

describe.concurrent("the list of chats and people after a connection", () => {
  const chatOf = (id: string, info: { readonly kind: "channel" | "direct"; readonly name?: string }): Change => ({ _tag: "ThreadUpdated", info: { thread: { platform: "invented", account: "account-1", id: ThreadId.make(id) }, ...info } });

  const listing = (source: "repair" | "live", ...changes: ReadonlyArray<Change>) =>
    withEvents((event) => (event._tag === "Health" && event.state === "ready" ? [{ _tag: "Batch", source, changes }, event, { _tag: "Batch", source, changes }] : [event]));

  const all = [chatOf(sample.chat, { kind: "channel", name: "Garden" }), chatOf("chat-elsewhere", { kind: "direct" }), { _tag: "PersonUpdated", person: { id: PersonId.make(sample.person), name: "Ada", isSelf: false } }] as const;

  const named: BridgeCase = {
    id: "chat-with-a-name",
    rule: "Every message has its `thread`, in every state.",
    self: sample.self,
    starts: "linked",
    changeKinds: ["ThreadUpdated"],
    steps: [{ service: { _tag: "ChatSeen", chat: sample.chat, kind: "channel", name: "Garden" } }, { change: { _tag: "ThreadUpdated", info: { thread: sample.chat, kind: "channel", name: "Garden" } }, source: "live" }],
  };

  const play = (candidate: Candidate, held: BridgeCase) => Effect.runPromise(Effect.map(runCase(candidate, held, "linked", Duration.seconds(10)), ({ problems }) => problems));

  test("passes as a repair, before ready and after it", async () => {
    expect(await Promise.all([problemsOf(listing("repair", ...all), "message-edited"), problemsOf(listing("repair", ...all), "answer-of-a-renewal-lost"), play(listing("repair", ...all), named)])).toEqual([[], [], []]);
  });

  test("fails as a live change", async () => {
    const [problem = ""] = await problemsOf(listing("live", ...all), "message-edited");
    expect(problem).toStartWith("before the first step: after connect.event: expected ");
  });

  test("fails with a message in it", async () => {
    const message: Change = { _tag: "MessageCreated", message: { id: MessageId.make("message-elsewhere"), thread: { platform: "invented", account: "account-1", id: ThreadId.make(sample.chat) }, timestamp: DateTime.makeUnsafe(sample.one.at), contentState: "normal", author: { id: PersonId.make(sample.person), isSelf: false }, text: "An invented text", mentions: [], attachments: [] } };
    const [problem = ""] = await problemsOf(listing("repair", ...all, message), "message-edited");
    expect(problem).toStartWith("before the first step: after connect.event: expected ");
  });

  test.each<[string, { readonly kind: "channel" | "direct"; readonly name?: string }]>([
    ["kind", { kind: "direct", name: "Garden" }],
    ["name", { kind: "channel", name: "Shed" }],
  ])("fails if it gives the chat of the case another %s", async (_, info) => {
    const [problem = ""] = await play(listing("repair", chatOf(sample.chat, info)), named);
    expect(problem).toStartWith("before the first step: after connect.event: expected ");
  });
});
