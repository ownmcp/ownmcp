import { describe, expect, test } from "bun:test";
import { BridgeEvent } from "@ownmcp.dev/bridge-sdk/connect";
import { Effect, Queue, Schema } from "effect";
import candidate from "../../../../fixtures/chat/candidate.ts";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import type { Happening, Sent } from "../../../../fixtures/chat/happening.ts";
import { engineWith, type Known, openKnown } from "./harness.ts";

const sentBy = (from: string, id: string): Sent => ({ chat: "chat-1", id, at: "2026-12-01T10:00:00.000Z", from, mine: false, text: "An invented message" });

const reacted = (event: string, sign: string | null): Happening => ({ _tag: "Reacted", event, chat: "chat-1", id: "message-1", who: "person-2", sign });

const live = (known: Known, account: string, route: string, happenings: ReadonlyArray<Happening>) =>
  Effect.gen(function* () {
    const stage = yield* candidate.stage({ self: "person-1", starts: "linked", route: "linked" });
    const engine = yield* engineWith({ bridge: chatBridge, account, route, reach: stage.reach, session: stage.session, known });
    expect(yield* engine.connect).toBeUndefined();
    yield* Queue.take(engine.events);
    return yield* Effect.forEach(happenings, (happening) => Effect.andThen(stage.play(happening), Queue.take(engine.events)));
  }).pipe(Effect.scoped);

const decodeEvent = Schema.decodeUnknownSync(Schema.toCodecJson(BridgeEvent));

describe("the small engine of the conformance cases", () => {
  test("hands on what a bridge reports as the JSON of the published schema", async () => {
    const [seen] = await Effect.runPromise(live(openKnown(), "account-1", "linked", [{ _tag: "MessageSent", message: sentBy("person-2", "message-1") }]));
    if (seen === undefined || !("json" in seen)) throw new Error("the event is malformed");
    expect(decodeEvent(seen.json)._tag).toBe("Batch");
  });

  test("keeps the same ids of two accounts and of two routes apart", async () => {
    const known = openKnown();
    const alias: Happening = { _tag: "SameAs", kind: "person", old: "person-2", now: "person-3", learned: "event" };
    const both: ReadonlyArray<Happening> = [{ _tag: "MessageSent", message: sentBy("person-2", "message-1") }, { _tag: "MessageSent", message: sentBy("person-3", "message-2") }];
    await Effect.runPromise(live(known, "account-1", "linked", [...both, alias, reacted("event-1", "👍")]));
    await Effect.runPromise(live(known, "account-2", "linked", both));
    await Effect.runPromise(live(known, "account-1", "local", both));
    const seen = (account: string, route: string) => ({ people: known.people({ account, route }), reactions: known.reactions({ account, route }) });
    const apart = { people: [["person-2"], ["person-3"]], reactions: [] };
    expect([seen("account-1", "linked"), seen("account-2", "linked"), seen("account-1", "local")]).toEqual([{ people: [["person-2", "person-3"]], reactions: ["event-1"] }, { ...apart }, { ...apart }]);
  });

  test("holds two ids of one message as one, and only in their thread", async () => {
    const known = openKnown();
    const alias: Happening = { _tag: "SameAs", kind: "message", old: "message-2", now: "message-1", learned: "event" };
    const row = (event: string, message: Sent): Happening => ({ _tag: "MessageSent", event, message });
    const elsewhere = { ...sentBy("person-2", "message-1"), chat: "chat-2" };
    await Effect.runPromise(live(known, "account-1", "linked", [row("row-1", sentBy("person-2", "message-1")), row("row-2", sentBy("person-2", "message-2")), row("row-3", elsewhere), alias, row("row-4", sentBy("person-2", "message-3"))]));
    expect(known.messages({ account: "account-1", route: "linked" })).toEqual([["message-1", "message-2", "row-1", "row-2"], ["message-1", "row-3"], ["message-3", "row-4"]]);
  });

  test("counts a reaction, its removal and an equal one after it as three, and a repeated event once", async () => {
    const known = openKnown();
    await Effect.runPromise(live(known, "account-1", "linked", [reacted("event-1", "👍"), reacted("event-2", null), reacted("event-3", "👍"), reacted("event-3", "👍")]));
    expect(known.reactions({ account: "account-1", route: "linked" })).toEqual(["event-1", "event-2", "event-3"]);
  });

  test("lets a bridge that lost its place write nothing more into the session", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const stage = yield* candidate.stage({ self: "person-1", starts: "linked", route: "linked" });
        const stores: Array<Parameters<typeof chatBridge.connect>[0]["store"]> = [];
        const bridge: typeof chatBridge = { ...chatBridge, connect: (host, checkpoints) => (stores.push(host.store), chatBridge.connect(host, checkpoints)) };
        const engine = yield* engineWith({ bridge, account: "account-1", route: "linked", reach: stage.reach, session: stage.session });
        yield* engine.connect;
        yield* engine.connect;
        return yield* Effect.forEach(stores, (store) => store.keys("").pipe(Effect.match({ onSuccess: (keys) => keys.join(), onFailure: ({ _tag }) => _tag })));
      }).pipe(Effect.scoped),
    );
    expect(seen).toEqual(["WriterRetired", "session"]);
  });
});
