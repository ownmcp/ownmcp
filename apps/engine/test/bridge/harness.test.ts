import { describe, expect, test } from "bun:test";
import type { SignIn, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import { BridgeEvent } from "@ownmcp.dev/bridge-sdk/connect";
import { MessageId } from "@ownmcp.dev/bridge-sdk/identity";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { Effect, Option, Queue, Redacted, Schema, Stream } from "effect";
import candidate from "../../../../fixtures/chat/candidate.ts";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import type { Happening, Sent } from "../../../../fixtures/chat/happening.ts";
import { digestOf, engineWith, firstOf, type Known, openKnown } from "./harness.ts";

const sentBy = (from: string, id: string): Sent => ({ chat: "chat-1", id, at: "2026-12-01T10:00:00.000Z", from, mine: false, text: "An invented message" });

const reacted = (event: string, sign: string | null): Happening => ({ _tag: "Reacted", event, chat: "chat-1", id: "message-1", who: "person-2", sign });

const live = (known: Known, account: string, route: string, happenings: ReadonlyArray<Happening>) =>
  Effect.gen(function* () {
    const stage = yield* candidate.stage({ self: "person-1", starts: "linked", route: "linked" });
    const engine = yield* engineWith({ bridge: chatBridge, account, route, reach: stage.reach, session: stage.session, known });
    expect(yield* engine.connect).toBeUndefined();
    yield* firstOf(engine);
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

  const engineOf = (bridge: typeof chatBridge) =>
    Effect.gen(function* () {
      const stage = yield* candidate.stage({ self: "person-1", starts: "linked", route: "linked" });
      const engine = yield* engineWith({ bridge, account: "account-1", route: "linked", reach: stage.reach, session: stage.session });
      yield* engine.connect;
      return engine;
    });

  test("checks each reading of an upload, and stops the one whose bytes have changed", async () => {
    const readings: Array<string> = [];
    const twice: typeof chatBridge = {
      ...chatBridge,
      connect: (host, checkpoints) =>
        Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({
          ...connection,
          post: ({ id, content: { files = [] } }) =>
            Effect.forEach([...files, ...files], ({ content }) => Stream.runDrain(content).pipe(Effect.match({ onSuccess: () => "whole", onFailure: ({ _tag }) => _tag }), Effect.map((ended) => void readings.push(ended)))).pipe(Effect.as({ _tag: "Unknown", request: id } as const)),
        })),
    };
    const [first, second] = [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])];
    let read = 0;
    const content = Stream.suspend(() => Stream.make((read += 1) === 1 ? first : second));
    const file = { name: "invented.bin", contentType: "application/octet-stream", size: 3, sha256: digestOf(first), content };
    await Effect.runPromise(Effect.flatMap(engineOf(twice), (engine) => engine.post({ id: WriteRequestId.make("write-1"), thread: engine.address("chat-1"), content: { text: "", files: [file] } })).pipe(Effect.scoped));
    expect(readings).toEqual(["whole", "FileStopped"]);
  });

  test("gets a repeatable refusal from the invented bridge if an upload meets an error of the server", async () => {
    const sent: Array<string> = [];
    const refusing: typeof chatBridge = {
      ...chatBridge,
      connect: (host, checkpoints) =>
        chatBridge.connect(
          {
            ...host,
            fetch: (input, init) => {
              const { pathname } = new URL(input instanceof Request ? input.url : input);
              if (init?.method === "POST") sent.push(pathname);
              return pathname === "/part" ? Promise.resolve(new Response("", { status: 502 })) : host.fetch(input, init);
            },
          },
          checkpoints,
        ),
    };
    const bytes = new Uint8Array([1, 2, 3]);
    const file = { name: "invented.bin", contentType: "application/octet-stream", size: 3, sha256: digestOf(bytes), content: Stream.make(bytes) };
    const answer = await Effect.runPromise(Effect.flatMap(engineOf(refusing), (engine) => engine.post({ id: WriteRequestId.make("write-1"), thread: engine.address("chat-1"), content: { text: "", files: [file] } })).pipe(Effect.scoped));
    expect({ answer, sent }).toEqual({ answer: { json: { _tag: "Rejected", request: "write-1", reason: { _tag: "Transport", retry: "retry" } } }, sent: ["/part"] });
  });

  const signingIn = (signIn: (attempt: SignIn) => ReturnType<typeof chatBridge.signIn>, answer: string) =>
    Effect.gen(function* () {
      const stage = yield* candidate.stage({ self: "person-1", starts: "signed out", route: "linked" });
      const capabilities = { ...chatBridge.capabilities, signIn: { pages: ["https://school.example"], schemes: ["invented"] } };
      const engine = yield* engineWith({ bridge: { ...chatBridge, capabilities, signIn: (_, attempt) => signIn(attempt) }, account: "account-1", route: "linked", reach: stage.reach });
      yield* engine.signIn;
      yield* Queue.take(engine.steps);
      yield* engine.answer({ address: Redacted.make(answer) });
      return yield* engine.signedIn;
    }).pipe(Effect.scoped, Effect.runPromise);

  const page = { _tag: "Browser", place: { device: "this_device", destination: "An invented school", action: "Sign in", outcome: "Your courses" }, address: "https://school.example/launch?attempt=own", scheme: "invented" } as const;

  test.each([
    ["the key in the address of this attempt", "invented://own/person-7", { json: { authority: "invented", subject: "person-7" } }],
    ["the end of the sign-in for the address of another attempt", "invented://other/person-7", { refused: "Unauthenticated" }],
  ])("gives a bridge %s", async (_, address, end) => {
    const signIn = ({ offer }: SignIn) =>
      Effect.map(offer(page, (found) => Option.fromUndefinedOr(/^invented:\/\/own\/(.+)$/u.exec(Redacted.value(found))?.[1])), (subject) => ({ authority: "invented", subject }));
    expect(await signingIn(signIn, address)).toEqual(end);
  });

  test("ends the sign-in of a bridge that asks for the address without a check", async () => {
    const unchecked = ({ offer }: SignIn) => Effect.map(Reflect.apply(offer, undefined, [page]) as Effect.Effect<string, WaitEnded>, (subject) => ({ authority: "invented", subject }));
    expect(await signingIn(unchecked, "invented://own/person-7")).toEqual({ refused: "Unauthenticated" });
  });

  const askedOf = (answer: (request: Request) => Response, init: RequestInit) =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: answer,
          }),
        ),
        (listening) => Effect.promise(() => listening.stop(true)),
      );
      const stage = yield* candidate.stage({ self: "person-1", starts: "linked", route: "linked" });
      const hosts: Array<Parameters<typeof chatBridge.connect>[0]> = [];
      const bridge: typeof chatBridge = { ...chatBridge, connect: (host, checkpoints) => (hosts.push(host), chatBridge.connect(host, checkpoints)) };
      const engine = yield* engineWith({ bridge, account: "account-1", route: "linked", reach: (address) => (["/from", "/to"].includes(address.pathname) ? `http://127.0.0.1:${server.port}${address.pathname}` : stage.reach(address)), session: stage.session });
      yield* engine.connect;
      return yield* Effect.promise(async () =>
        hosts[0]?.fetch("https://chat.invented.example/from", init).then(
          (response) => response.status,
          () => "rejected",
        ),
      );
    }).pipe(Effect.scoped);

  const asked = async (method: string, status: number, redirect: "follow" | "error" | "manual") => {
    const requests: Array<string> = [];
    const redirecting = (request: Request) => {
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname}`);
      return pathname === "/from" ? new Response(null, { status, headers: { location: "/to" } }) : new Response(null, { status: 204 });
    };
    return { answer: await Effect.runPromise(askedOf(redirecting, { method, redirect })), requests };
  };

  test("sends a form with its content type", async () => {
    const types: Array<string | null> = [];
    const taking = ({ headers }: Request) => (types.push(headers.get("content-type")), new Response(null, { status: 204 }));
    expect(await Effect.runPromise(askedOf(taking, { method: "POST", body: new URLSearchParams({ text: "An invented text" }) }))).toBe(204);
    expect(types).toEqual(["application/x-www-form-urlencoded;charset=UTF-8"]);
  });

  test.each([
    ...[300, 304, 305].map((status) => ["GET", status, "follow", status, ["GET /from"]] as const),
    ...[301, 302, 303].map((status) => ["POST", status, "follow", 204, ["POST /from", "GET /to"]] as const),
    ...[307, 308].map((status) => ["POST", status, "follow", 204, ["POST /from", "POST /to"]] as const),
    ...[301, 302, 303, 307, 308].map((status) => ["POST", status, "error", "rejected", ["POST /from"]] as const),
    ...[303, 307].map((status) => ["POST", status, "manual", status, ["POST /from"]] as const),
  ])("treats the answer to a %s with a %i as redirect %s says", async (method, status, redirect, answer, requests) => {
    expect(await asked(method, status, redirect)).toEqual({ answer, requests: [...requests] });
  });

  test.each([
    ["a start that nobody asked for", { from: 2 }, "from is 2, and only 0 or 3 is right"],
    ["a size that the file does not have", { from: 3, version: "version-1", size: 9 }, "size is 9, and the file has 5 bytes"],
    ["a digest of other bytes", { from: 0, sha256: "0" }, `sha256 is 0, and the file has ${digestOf(new Uint8Array([4, 5]))}`],
    ["the rest of a file whose version has changed", { from: 3, version: "version-2" }, "from is 3 with the version version-2, and resume has version-1"],
    ["an empty version", { from: 0, version: "" }, "version is empty, and a bridge without one leaves it out"],
  ])("refuses a download with %s", async (_, stated, malformed) => {
    const wrong: typeof chatBridge = { ...chatBridge, connect: (host, checkpoints) => Effect.map(chatBridge.connect(host, checkpoints), (connection) => ({ ...connection, download: () => Effect.succeed({ ...stated, content: Stream.make(new Uint8Array([4, 5])) }) })) };
    const seen = await Effect.runPromise(Effect.flatMap(engineOf(wrong), (engine) => engine.fetchFile({ source: { thread: engine.address("chat-1"), messageId: MessageId.make("message-1") }, attachment: { id: "file-1" }, maxBytes: 10 }, { bytes: new Uint8Array([1, 2, 3]), version: "version-1" })).pipe(Effect.scoped));
    expect(seen).toEqual({ malformed, of: "download" });
  });
});
