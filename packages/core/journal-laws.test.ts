import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { ReplyLost } from "./executor.ts";
import type { Journal } from "./journal.ts";
import { budgetOf, runAt, withJournal, writeOf } from "./test/journal-store.ts";

const kinds = ["call", "lose", "cutAfterSend", "cutBeforeMark", "restart"] as const;
const intents = ["a", "b"] as const;

type Event = { readonly kind: (typeof kinds)[number]; readonly intent: (typeof intents)[number] };

const ends = (event: Event) => event.kind === "cutAfterSend" || event.kind === "cutBeforeMark" || event.kind === "restart";

const generator = (seed: number) => {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % bound;
  };
};

const sequences = (count: number, seed: number) => {
  const next = generator(seed);
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + next(12) }, (): Event => ({ kind: kinds[next(kinds.length)] ?? "call", intent: intents[next(intents.length)] ?? "a" })),
  );
};

const segments = (events: ReadonlyArray<Event>) =>
  events.reduce<Event[][]>(
    (parts, event) => {
      const last = parts.at(-1) ?? [];
      last.push(event);
      return ends(event) ? [...parts, []] : parts;
    },
    [[]],
  );

const budget = budgetOf({ classLimit: 1000, routeLimit: 1000, dayLimit: 1000 });

const apply = (journal: Journal, event: Event, sends: Map<string, number>) =>
  Effect.gen(function* () {
    if (event.kind === "restart") return;
    const entry = yield* journal.admit(budget, writeOf({ intent: event.intent, identity: event.intent }));
    if (entry._tag === "Duplicate" || event.kind === "cutBeforeMark") return;
    const send = Effect.sync(() => sends.set(event.intent, (sends.get(event.intent) ?? 0) + 1));
    if (event.kind === "cutAfterSend") return yield* journal.handoff(entry.claim.id, send);
    if (event.kind === "call") {
      yield* journal.handoff(entry.claim.id, send);
      return yield* journal.settle(entry.claim.id, { outcome: "committed" }, "succeeded");
    }
    yield* journal
      .handoff(entry.claim.id, Effect.andThen(send, Effect.fail(new ReplyLost({ operation: "message.send" }))))
      .pipe(Effect.catchTag("ReplyLost", () => journal.settle(entry.claim.id, { outcome: "maybe_committed" }, "outcomeUnknown")));
  });

const violation = (events: ReadonlyArray<Event>) =>
  Effect.promise(async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-journal-laws-"));
    const file = path.join(directory, "dispatch.sqlite");
    const sends = new Map<string, number>();
    try {
      return await runAt(
        Effect.gen(function* () {
          yield* withJournal(file, (journal) => journal.claims, { generation: "fresh" });
          for (const part of segments(events)) {
            yield* withJournal(file, (journal) =>
              Effect.gen(function* () {
                yield* journal.recover;
                for (const event of part) yield* apply(journal, event, sends);
              }),
            );
          }
          const [claims, balances] = yield* withJournal(file, (journal) => Effect.andThen(journal.recover, Effect.all([journal.claims, journal.balances("account-a", budget, { class: "message", route: "send" })])));
          for (const intent of intents) {
            if ((sends.get(intent) ?? 0) > 1) return { law: "one send per intent", detail: `intent ${intent} reached the origin ${sends.get(intent)} times` };
          }
          if (balances.class.spent !== claims.length) return { law: "one reservation per claim", detail: `class spent ${balances.class.spent} for ${claims.length} claims` };
          const sentClaims = claims.filter(({ state }) => state !== "claimed").length;
          const sentIntents = intents.filter((intent) => (sends.get(intent) ?? 0) > 0).length;
          if (sentClaims !== sentIntents) return { law: "marker for every send", detail: `${sentClaims} claims past the marker for ${sentIntents} sent intents` };
          return undefined;
        }).pipe(Effect.catch((error) => Effect.succeed({ law: "no failure", detail: String(error) }))),
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

const shrunk = (events: ReadonlyArray<Event>, law: string): Effect.Effect<ReadonlyArray<Event>> =>
  Effect.gen(function* () {
    for (const index of events.keys()) {
      const smaller = events.toSpliced(index, 1);
      if (smaller.length > 0 && (yield* violation(smaller))?.law === law) return yield* shrunk(smaller, law);
    }
    return events;
  });

const show = (events: ReadonlyArray<Event>) => events.map(({ kind, intent }) => `${kind}(${intent})`).join(", ");

test(
  "200 generated sequences of up to 12 events with cuts and restarts keep one origin send per intent and a balance per claim",
  async () => {
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        for (const events of sequences(200, 1518)) {
          const found = yield* violation(events);
          if (found !== undefined) {
            const smallest = yield* shrunk(events, found.law);
            const shown = yield* violation(smallest);
            return `${found.law}: ${shown?.detail} after [${show(smallest)}]`;
          }
        }
        return "all laws hold";
      }),
    );
    expect(report).toBe("all laws hold");
  },
  600_000,
);
