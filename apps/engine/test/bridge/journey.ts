import { fileURLToPath } from "node:url";
import { Effect, Queue, Redacted, Schema } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import { type Service, startService } from "../../../../fixtures/chat/service.ts";
import { HistoryRequest } from "@ownmcp.dev/bridge-sdk/history";
import { MessageId, PersonId } from "@ownmcp.dev/bridge-sdk/identity";
import { WriteRequestId } from "@ownmcp.dev/bridge-sdk/post";
import { type Answered, type Engine, engineWith, firstOf, type Observed } from "./harness.ts";
import { clashingLinks, hiddenWrites } from "./own-writes.ts";

export const Rows = Schema.Array(Schema.Struct({ name: Schema.String, passed: Schema.Boolean, observed: Schema.String }));

type Row = (typeof Rows.Type)[number];

const chat = "room-1";

const person = "person-1";

const decodeHistory = Schema.decodeUnknownSync(HistoryRequest);

const isObject = Schema.is(Schema.Record(Schema.String, Schema.Json));

const partsOf = (value: Schema.Json | undefined): Schema.JsonObject => (isObject(value) ? value : {});

const jsonOf = (seen: Observed | Answered): Schema.JsonObject => partsOf("json" in seen ? seen.json : { ...seen });

const judged = (name: string, passed: boolean, ...observed: ReadonlyArray<Schema.Json>): Row => ({ name, passed, observed: observed.map((value) => JSON.stringify(value)).join(" ") });

const nextOf = (queue: Queue.Dequeue<Observed>) => Effect.map(Queue.take(queue), jsonOf);

const closedAgain = (service: Service) => Effect.sleep("10 millis").pipe(Effect.repeat({ while: () => service.open() > 0 }), Effect.timeoutOption("5 seconds"));

const signedIn = (engine: Engine, service: Service) =>
  Effect.gen(function* () {
    const steps: Array<Schema.JsonObject> = [];
    const offered = Effect.map(nextOf(engine.steps), (step) => void steps.push(step));
    const codes = ["code-1", "code-2", "code-3"];
    yield* engine.signIn;
    for (const scan of codes) {
      yield* service.play({ _tag: "CodeShown", scan });
      yield* offered;
    }
    yield* service.play({ _tag: "SecretAsked", secret: "pin", accepts: "4711" });
    yield* offered;
    yield* engine.answer({ pin: Redacted.make("4711") });
    yield* service.play({ _tag: "SignedIn", space: "invented", who: person, token: "token-1" });
    const identity = jsonOf(yield* engine.signedIn);
    const shown = steps.map((step) => partsOf(step["code"])["qr"] ?? step["_tag"] ?? null);
    const places = steps.map(({ place }) => partsOf(place));
    return [
      judged("the sign-in passes two replaced codes and a PIN", JSON.stringify(shown) === JSON.stringify([...codes, "Input"]) && identity["subject"] === person, shown, identity),
      judged("each offer has a step id of its own", engine.stepIds.length === steps.length && new Set(engine.stepIds).size === steps.length, engine.stepIds),
      judged("each step names its device, its destination and its action", places.length === steps.length && places.every((place) => ["device", "destination", "action"].every((part) => typeof place[part] === "string" && place[part] !== "")), places),
    ];
  });

const read = (engine: Engine, service: Service) =>
  Effect.gen(function* () {
    const asking = (id: string) => Effect.map(engine.history(decodeHistory({ id, thread: engine.address(chat), direction: "backward", limit: 50 })), jsonOf);
    const older = { chat, id: "message-1", at: "2026-12-01T10:00:00.000Z", from: "person-2", mine: false, text: "The first one after the link" };
    yield* service.play({ _tag: "HistoryHeld", chat, messages: [], later: true });
    const pending = yield* asking("history-1");
    yield* service.play({ _tag: "HistoryPushed", request: "history-1", messages: [older] });
    yield* service.play({ _tag: "HistoryEnded", request: "history-1", more: "no" });
    const [batch, done] = [yield* nextOf(engine.events), yield* nextOf(engine.events)];
    yield* service.play({ _tag: "HistoryHeld", chat, messages: [older], starts: "the link" });
    const page = yield* asking("history-2");
    const requests = [pending, batch, done].map(({ _tag = null, request = null }) => [_tag, request]);
    const coverage = partsOf(page["coverage"]);
    return [
      judged("a pending history arrives by event under the request id of the host", JSON.stringify(requests) === JSON.stringify(["Pending", "Batch", "HistoryDone"].map((tag) => [tag, "history-1"])), requests),
      judged("the coverage starts with the link", coverage["from"] === "the link" && page["more"] === "no", coverage),
    ];
  });

const written = (engine: Engine, service: Service) =>
  Effect.gen(function* () {
    yield* service.play({ _tag: "NextWrite", ends: "accepted", id: "message-2", at: "2026-12-01T11:00:00.000Z" });
    const outcome = jsonOf(yield* engine.post({ id: WriteRequestId.make("write-1"), thread: engine.address(chat), content: { text: "An invented answer" } }));
    const linked = yield* nextOf(engine.events);
    yield* service.play({ _tag: "Receipt", chat, id: "message-2", who: "person-2", state: "delivered" });
    const update = partsOf((yield* nextOf(engine.events))["update"]);
    const id = partsOf(linked["posted"])["id"] ?? null;
    return [
      judged("a post carries the request id of the host, and so does the link to its message", outcome["request"] === "write-1" && linked["_tag"] === "PostLinked" && linked["request"] === "write-1", outcome, linked),
      judged("a later state names the message of that link", id === "message-2" && update["messageId"] === id && update["state"] === "delivered", update),
    ];
  });

const told = (engine: Engine, service: Service) =>
  Effect.gen(function* () {
    const [thread, id] = [engine.address(chat), "message-3"];
    const [at, text] = ["2026-12-01T12:00:00.000Z", "An invented text of one's own"];
    const after = engine.known.events(engine.binding).length;
    const own = { thread: chat, message: id, after };
    yield* service.play({ _tag: "NextWrite", ends: "accepted", id, at });
    yield* engine.post({ id: WriteRequestId.make("write-2"), thread, content: { text } });
    yield* service.play({ _tag: "MessageSent", message: { chat, id, at, from: person, mine: true, text } });
    yield* engine.edit({ id: WriteRequestId.make("write-3"), thread, messageId: MessageId.make(id), content: { text: "A corrected text" } });
    yield* engine.delete({ id: WriteRequestId.make("write-4"), thread, messageId: MessageId.make(id), authorId: PersonId.make(person), isSelf: true, scope: "everyone" });
    for (let arrived = 0; arrived < 4; arrived += 1) yield* nextOf(engine.events);
    const hidden = hiddenWrites(engine, [{ ...own, operation: "post", request: "write-2" }, { ...own, operation: "edit", request: "write-3" }, { ...own, operation: "delete", request: "write-4" }]);
    const clashing = clashingLinks(engine);
    return [judged("the bridge tells of an own post, an own edit and an own deletion", hidden.length === 0, hidden), judged("the link to a post agrees with the message that the service sends back", clashing.length === 0, clashing)];
  });

const journey = Effect.gen(function* () {
  const service = yield* startService();
  let open = 0;
  const rows = yield* Effect.gen(function* () {
    const engine = yield* engineWith({ bridge: chatBridge, account: "account-1", route: "linked", reach: service.reach });
    const first = yield* signedIn(engine, service);
    yield* closedAgain(service);
    yield* engine.connect;
    yield* firstOf(engine);
    open = service.open();
    return [...first, ...(yield* read(engine, service)), ...(yield* written(engine, service)), ...(yield* told(engine, service))];
  }).pipe(Effect.scoped);
  yield* closedAgain(service);
  const left = service.open();
  return [...rows, judged("the connection of the bridge is released after its scope", open === 1 && left === 0, { open, left })];
}).pipe(Effect.scoped, Effect.timeout("60 seconds"));

if (import.meta.main) {
  const sdk = fileURLToPath(import.meta.resolve("@ownmcp.dev/bridge-sdk"));
  console.log(JSON.stringify({ sdk, rows: await Effect.runPromise(journey) }));
  process.exit(0);
}
