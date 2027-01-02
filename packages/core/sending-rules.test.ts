import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Task } from "@ownmcp.dev/format/document";
import { Clock, Effect, Fiber } from "effect";
import { type Edit, refusedAt } from "../format/test/people.ts";
import { ReplyLost } from "./executor.ts";
import type { Presses } from "./page-press.ts";
import { assistantsOf, type Input, type Parts, reached, second, tagOf } from "./test/changes.ts";
import { advance } from "./test/journal-store.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-rules-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const origin = "https://people.example";
const text = { type: "string" };
const fields = (...names: ReadonlyArray<string>) => ({ type: "object", properties: Object.fromEntries(names.map((name) => [name, name === "person" ? { ...text, minLength: 1 } : text])), required: names });
const input = (...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [name, { from: "input", field: name }]));
const writes = { effect: "write", class: "changes", weight: 1, route: "api", condition: "exclusive_session" };

interface Sender {
  readonly edits: ReadonlyArray<Edit>;
  readonly at: ReadonlyArray<string>;
  readonly once: Edit;
  readonly input: (text: string) => Input;
}

const senders: { readonly [Kind in Task["kind"]]: Sender | "reads" } = {
  single: "reads",
  lookupThenRead: "reads",
  listPaged: "reads",
  listThenDetail: "reads",
  page: "reads",
  sections: "reads",
  tokenThenWrite: {
    edits: [
      [["operations", "relation", "output", "entity"], "person"],
      [["operations", "token"], { origin, method: "GET", path: "/api/token", input: { type: "object" }, projection: { token: "#/token" }, output: { schema: fields("token") }, effect: "read", class: "reads", weight: 1, route: "api" }],
      [["operations", "change"], {
        origin, method: "POST", path: "/api/notes", input: fields("person", "text"),
        request: { body: { kind: "json", value: { text: "{text}", token: "{token}" } }, slots: { ...input("text"), token: { from: "role", role: "token", field: "token" } } },
        projection: { id: "#/id" }, output: { schema: fields("id") }, ...writes,
        outcomes: [{ status: 201, equal: { "#/text": { from: "input", field: "text" } }, outcome: "committed" }], invalidates: [{ entity: "person", key: "person" }],
      }],
      [["tools", "change"], { description: "Leaves a note.", task: { kind: "tokenThenWrite", live: "relation", token: "token", write: "change" } }],
    ],
    at: ["operations", "change"],
    once: [["operations", "change", "request", "body", "value", "once"], "{once}"],
    input: (note) => ({ person: "pat", text: note }),
  },
  write: {
    edits: [
      [["operations", "change"], {
        origin, method: "POST", path: "/api/notes", input: fields("text"), request: { body: { kind: "json", value: { text: "{text}" } }, slots: input("text") },
        projection: { id: "#/id" }, output: { schema: fields("id") }, ...writes, outcomes: [{ status: 201, equal: { "#/text": { from: "input", field: "text" } }, outcome: "committed" }],
      }],
      [["tools", "change"], { description: "Leaves a note.", task: { kind: "write", write: "change" } }],
    ],
    at: ["operations", "change"],
    once: [["operations", "change", "request", "body", "value", "once"], "{once}"],
    input: (note) => ({ text: note }),
  },
  press: {
    edits: [
      [["presses", "archive", "repeatable"], undefined],
      [["tools", "change"], { description: "Archives a job.", task: { kind: "press", press: "archive" } }],
    ],
    at: ["presses", "archive"],
    once: [["presses", "archive", "request", "query"], [{ name: "stage", value: "{once}" }]],
    input: (title) => ({ job: title, title }),
  },
};

const sending = Object.entries(senders).flatMap(([kind, sender]) => (sender === "reads" ? [] : [[kind, sender] as const]));

const played = <A>({ edits }: Sender, more: ReadonlyArray<Edit>, use: (parts: Parts & { readonly sent: () => ReadonlyArray<number>; readonly loses: () => void; readonly hangs: () => void }) => Effect.Effect<A, unknown>) => {
  const pressed: number[] = [];
  const ends: Array<"lost" | "never"> = [];
  const presses: Presses = (visit, handOver) =>
    Effect.as(
      Effect.catchTag(
        handOver(() => Effect.gen(function* () {
          pressed.push(yield* Clock.currentTimeMillis);
          const end = ends.shift();
          if (end === "never") return yield* Effect.never;
          if (end === "lost") return yield* new ReplyLost({ operation: visit.operation });
        })),
        "NotPressed",
        () => Effect.die("the press was handed over"),
      ),
      { kind: "did", did: { state: "done" } } as const,
    );
  return assistantsOf(scratch, { tools: ["change", "get_messages"], presses: ["archive"], reads: ["get_messages"] }, () => presses)((parts) => {
    parts.site.answers["/api/token"] = { token: "t-1" };
    const loses = () => {
      ends.push("lost");
      parts.site.replies.push("arrives unseen");
    };
    const hangs = () => {
      ends.push("never");
      parts.site.replies.push("hangs");
    };
    return use({ ...parts, loses, hangs, sent: () => [...pressed, ...parts.site.sent.map(({ at }) => at)] });
  }, ...edits, ...more);
};

const spaced: ReadonlyArray<Edit> = [[["limits", "classes", "changes", "apartSeconds"], 10]];
const spacedElsewhere: ReadonlyArray<Edit> = [[["limits", "classes", "weekly", "apartSeconds"], 10]];

describe.each(sending)("a %s task", (_, sender) => {
  test.each<readonly [string, ReadonlyArray<Edit>]>([
    ["its class", spaced],
    ["a further class", [...spacedElsewhere, [[...sender.at, "furtherClasses"], ["weekly"]]]],
  ])("keeps the smallest distance of %s", async (_, edits) => {
    const seen = await played(sender, edits, ({ first, sent }) => Effect.gen(function* () {
      const calls = yield* Effect.forkChild(Effect.all(["1", "2"].map((name) => first("change", sender.input(name))), { concurrency: "unbounded" }));
      for (let passed = 0; passed < 25; passed += 1) yield* advance(second);
      const outcomes = (yield* Fiber.join(calls)).map(tagOf);
      const [one = 0, two = 0] = sent();
      return { outcomes, isApart: two - one >= 10 * second };
    }));
    expect(seen).toEqual({ outcomes: ["sent", "sent"], isApart: true });
  });

  test.each<readonly [string, ReadonlyArray<Edit>, number]>([
    ["once", [], 1],
    ["each time if it may be repeated", [[[...sender.at, "repeatable"], true]], 2],
  ])("sends an equal change %s", async (_, edits, times) => {
    const seen = await played(sender, edits, ({ first, sent }) => Effect.gen(function* () {
      for (let call = 0; call < 2; call += 1) yield* first("change", sender.input("1"));
      return sent().length;
    }));
    expect(seen).toBe(times);
  });

  test("asks the person before a second copy of a change without an answer, also under a new intent", async () => {
    const seen = await played(sender, [], ({ first, sent, loses }) => Effect.gen(function* () {
      loses();
      const outcomes = [yield* first("change", sender.input("1"))];
      yield* advance(61 * second);
      for (const intentId of ["new", "new", "yes"]) outcomes.push(yield* first("change", { ...sender.input("1"), intentId }));
      return { outcomes: outcomes.map(tagOf), sent: sent().length };
    }));
    expect(seen).toEqual({ outcomes: ["OutcomeUnknown", "AttemptOpen", "AttemptOpen", "sent"], sent: 2 });
  });

  test("sends no second copy under a new intent while the first one is at the site", async () => {
    const seen = await played(sender, [], ({ first, sent, hangs }) => Effect.gen(function* () {
      hangs();
      yield* Effect.forkChild(first("change", sender.input("1")));
      yield* reached(() => sent().length === 1);
      const outcome = tagOf(yield* first("change", { ...sender.input("1"), intentId: "new" }));
      return { isSent: outcome === "sent", sent: sent().length };
    }));
    expect(seen).toEqual({ isSent: false, sent: 1 });
  });

  test("draws a new value for each change, or its recipe is refused", async () => {
    const edits: ReadonlyArray<Edit> = [[[...sender.at, "request", "slots", "once"], { from: "unique", as: "uuid" }], sender.once];
    if (refusedAt(...sender.edits, ...edits).length > 0) return;
    const drawn = await played(sender, edits, ({ first, site }) => Effect.gen(function* () {
      for (const name of ["1", "2"]) yield* first("change", sender.input(name));
      return new Set(site.sent.map(({ body }) => body["once"]).filter((value) => typeof value === "string")).size;
    }));
    expect(drawn).toBe(2);
  });
});
