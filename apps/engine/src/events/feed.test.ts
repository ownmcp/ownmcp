import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { FeedSnapshot } from "@ownmcp.dev/contracts/feed";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { MirrorAnswers } from "@ownmcp.dev/core/mirror-answers";
import { pageStoreOf } from "@ownmcp.dev/core/page-store";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { ready, unavailable } from "@ownmcp.dev/mirror/credential";
import { search } from "@ownmcp.dev/mirror/search";
import { Unicode } from "@ownmcp.dev/mirror/unicode";
import { Deferred, Effect, Fiber, Result } from "effect";
import { siteRecipeWith, storedPeople } from "../../test/edited-recipe.ts";
import { fileCredentials, unicode } from "../../test/mirror-start.ts";
import { fixtureRecipe, type FixtureOptions, integration, storeRows } from "../../test/platform-engine.ts";
import { feedClient } from "../../test/stream/feed-client.ts";
import { type Answer, answerOf, both, callers, closing, digestIn, errorOf, type FeedEngine, feedsAt, forBoth, lineOf, linesOf, listed, messageReaders, others, ownerCaller, refusalOf, type Who, without, written } from "../../test/stream/feeds.ts";
import { closeRoutes } from "../../test/tailscale-route/harness.ts";
import { installationFile } from "../clients/installation.ts";
import { mirrorLayout } from "../mirror-layout.ts";
import { DispatchJournal } from "../platform.ts";
import type { ActionCaller } from "../profiles.ts";
import { readPage } from "./feed.ts";
import { makePositions } from "./position.ts";

afterEach(closeRoutes);

const unknownPosition = Buffer.alloc(45).toString("base64url");

const large = "x".repeat(600_000);

const shortOf = (line: string) => line.replace(/x{600000}/u, "large");

const heldIn = (page: FeedSnapshot) => page.entities.map(lineOf).map(shortOf);

const startOf = async (engine: FeedEngine, who: Who) => answerOf(await engine.snapshot(callers[who].caller));

const readFrom = (engine: FeedEngine, who: Who, position: string) => engine.read(callers[who].caller, position);

const linesFrom = async (engine: FeedEngine, who: Who, position: string) => linesOf(answerOf(await readFrom(engine, who, position)));

const restartOf = <A>(answer: Answer<A>) => {
  const error = errorOf(answer);
  if (error._tag !== "EventHistoryExpired") throw new Error(`The feed refused with ${error._tag}.`);
  return error.restartFrom;
};

const hidden: Partial<Grant> = { entries: [{ kind: "account", account: "a", integration, level: "none", exceptions: [] }] };

const lockedKeyring = (root: string) => {
  let isLocked = true;
  const keyring = Effect.sync(() => (isLocked ? unavailable("ItemLocked") : ready));
  const options: FixtureOptions = { credentials: { ...fileCredentials(root), keyring }, unavailable: ({ account }) => isLocked && account !== "registrations", cause: "ItemLocked" };
  return { options, unlock: () => void (isLocked = false) };
};

const closedTo = (engine: FeedEngine, exceptions: ReadonlyArray<string>) => forBoth((who) => engine.regrant(callers[who].principal, closing(exceptions)));

const rows = (engine: FeedEngine, account: string, statement: string) => storeRows(engine.root, account, statement);

const everyReader = [...messageReaders, "list_conversations"];

const statementsOf = () => {
  const run: { on: ((statement: string) => void) | undefined } = { on: undefined };
  return { run, options: { executed: (_: string, statement: string) => run.on?.(statement) } };
};

describe("what an assistant gets from an account", () => {
  test("a snapshot holds the state, a read from its position gives each later change once and in order, and a read at the end gives an empty page at the same place", async () => {
    const engine = await feedsAt();
    await engine.commit([listed("c1", "Pat"), written("m1", "first")]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "second"), { ...written("m2", "third"), occurrence: "o1" }]);
    await engine.commit([{ kind: "message", id: "m1", scope: "message", arrivedAt: 1, removed: true }]);
    const observed = await forBoth(async (who) => {
      const start = starts[who];
      const page = answerOf(await readFrom(engine, who, start.position));
      const end = answerOf(await readFrom(engine, who, page.position));
      const again = answerOf(await engine.snapshot(callers[who].caller));
      return {
        held: heldIn(start),
        changes: page.items.map((item) => `${item.sequence} ${item._tag} ${lineOf(item)}`),
        end: { items: end.items, isSame: end.position === page.position, sequence: end.sequence },
        generations: new Set([start.logGeneration, page.logGeneration, end.logGeneration, ...page.items.map(({ logGeneration }) => logGeneration)]).size,
        closed: [start.notSearched, page.notSearched],
        again: { held: heldIn(again), isAtTheEnd: again.position === end.position },
      };
    });
    const first = starts.profile.sequence;
    expect(observed).toEqual(
      both({
        held: ["conversation/c1 Pat", "message/m1 first"],
        changes: [`${first + 2} event message/m2 third`, `${first + 3} updated message/m1 removed`],
        end: { items: [], isSame: true, sequence: first + 3 },
        generations: 1,
        closed: [[], []],
        again: { held: ["conversation/c1 Pat", "message/m1 removed", "message/m2 third"], isAtTheEnd: true },
      }),
    );
  });

  test("the position of each item leads to the item after it", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "one"), written("m2", "two"), written("m3", "three")]);
    const observed = await forBoth(async (who) => {
      const { items } = answerOf(await readFrom(engine, who, starts[who].position));
      return Promise.all(items.map(({ position }) => linesFrom(engine, who, position)));
    });
    expect(observed).toEqual(both([["message/m2 two", "message/m3 three"], ["message/m3 three"], []]));
  });

  test("the head names one position from which a read gives the whole kept history, and one from which it gives nothing", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", "one"), written("m2", "two")]);
    const observed = await forBoth(async (who) => {
      const { retained, head } = answerOf(await engine.head(callers[who].caller));
      return { retained: await linesFrom(engine, who, retained), head: await linesFrom(engine, who, head) };
    });
    expect(observed).toEqual(both({ retained: ["message/m1 one", "message/m2 two"], head: [] }));
  });

  test("a read inside OwnMCP takes a limit of items and tells the end of the log it was cut from", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "one"), written("m2", "two"), written("m3", "three")]);
    const observed = await forBoth(async (who) => {
      const { page, head } = await engine.within(engine.feeds.read(callers[who].caller, { account: "a", after: starts[who].position, limit: 2 }));
      return { lines: linesOf(page), left: head.sequence - page.sequence, isSameLog: head.generation === page.logGeneration, rest: await linesFrom(engine, who, page.position) };
    });
    expect(observed).toEqual(both({ lines: ["message/m1 one", "message/m2 two"], left: 1, isSameLog: true, rest: ["message/m3 three"] }));
  });

  test("a read inside OwnMCP gives the stored row of each item with its time and the position before it, from which a read starts with that item", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([{ ...written("m1", "one"), occurrence: "o1", arrivedAt: 11 }, { ...written("m2", large), arrivedAt: 12 }, written("m3", large)]);
    const observed = await forBoth(async (who) => {
      const { page, rows, positionAt } = await engine.within(engine.feeds.read(callers[who].caller, { account: "a", after: starts[who].position }));
      const firsts = await Promise.all(page.items.map(async ({ sequence }) => (await linesFrom(engine, who, positionAt(sequence - 1)))[0]));
      return { items: linesOf(page).map(shortOf), rows: rows.map(({ kind, id, sequence, time }) => [`${kind}/${id}`, sequence, time]), hasTime: page.items.some((item) => "time" in item), firsts: firsts.map((line) => shortOf(line ?? "")), sequences: page.items.map(({ sequence }) => sequence), after: page.items.map(({ position }) => position), computed: page.items.map(({ sequence }) => positionAt(sequence)) };
    });
    for (const { items, rows, hasTime, firsts, sequences, after, computed } of Object.values(observed)) {
      expect(items).toEqual(["message/m1 one", "message/m2 large"]);
      expect({ firsts, rows, hasTime, computed }).toEqual({ firsts: items, rows: [["message/m1", sequences[0] ?? 0, 11], ["message/m2", sequences[1] ?? 0, 12]], hasTime: false, computed: after });
    }
  });

  test("an event that changed nothing arrives as kept with the text it brought", async () => {
    const engine = await feedsAt();
    await engine.commit([{ ...written("m1", "newer"), occurrence: "o2", revision: { epoch: "e1", number: 2 } }]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([{ ...written("m1", "older"), occurrence: "o1", revision: { epoch: "e1", number: 1 } }]);
    const observed = await forBoth(async (who) => answerOf(await readFrom(engine, who, starts[who].position)).items.map((item) => [lineOf(item), item._tag === "event" ? item.projection : undefined]));
    expect(observed).toEqual(both([["message/m1 older", "kept"]]));
  });

  test("a snapshot of several pages holds each entity once, keeps its first position, and its reader gets a change made between the pages from there", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large), listed("m2", large)]);
    const first = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "changed"), written("m0", "before the page"), written("m3", "after the page")]);
    const observed = await forBoth(async (who) => {
      const pages = [first[who]];
      for (let next = first[who].continuation; next !== null; next = pages.at(-1)?.continuation ?? null) pages.push(answerOf(await engine.snapshot(callers[who].caller, next)));
      return { pages: pages.map(heldIn), places: new Set(pages.map(({ position, sequence }) => `${position} ${sequence}`)).size, later: (await linesFrom(engine, who, first[who].position)).map(shortOf) };
    });
    expect(observed).toEqual(
      both({
        pages: [["message/m1 large"], ["conversation/m2 large"], ["message/m2 large", "message/m3 after the page"]],
        places: 1,
        later: ["message/m1 changed", "message/m0 before the page", "message/m3 after the page"],
      }),
    );
  });

  test("a snapshot of several pages and the reads after it equal the store while another writer changes, adds and removes without a pause", async () => {
    const engine = await feedsAt();
    const padding = "x".repeat(150_000);
    let step = 0;
    const observed = await forBoth(async (who) => {
      const seeded = (step += 1);
      await engine.commit(Array.from({ length: 24 }, (_, at) => ({ ...written(`m${at}`, `${at} ${padding}`), arrivedAt: seeded })));
      return engine.within(
        Effect.gen(function* () {
          const { caller } = callers[who];
          const once = Effect.suspend(() => {
            step += 1;
            const id = `m${(step * 7) % 30}`;
            const change = step % 5 === 0 ? { kind: "message", id, scope: "message", arrivedAt: step, removed: true as const } : { ...written(id, `${who} ${step}`), arrivedAt: step };
            return Effect.uninterruptible(Effect.promise(() => engine.commit([change])));
          });
          const writing = yield* Effect.forkChild(Effect.forever(Effect.andThen(once, Effect.sleep(0))));
          const client = feedClient();
          let page = answerOf(yield* engine.pageOf(caller));
          let pages = 1;
          for (; page.continuation !== null; pages += 1) {
            client.snapshot(page);
            for (const written = step + 3; step < written; ) yield* Effect.sleep(0);
            page = answerOf(yield* engine.pageOf(caller, page.continuation));
          }
          client.snapshot(page);
          const during = step - seeded;
          for (let turn = 0; turn < 20; turn += 1) {
            client.read(answerOf(yield* engine.readOf(caller, client.place()?.position ?? "")));
            yield* Effect.sleep(0);
          }
          yield* Fiber.interrupt(writing);
          client.read(answerOf(yield* engine.readOf(caller, client.place()?.position ?? "")));
          const whole = feedClient();
          for (let next: string | null | undefined; next !== null; ) {
            const each = answerOf(yield* engine.pageOf(caller, next));
            whole.snapshot(each);
            next = each.continuation;
          }
          return { isEqual: Bun.deepEquals(client.contents(), whole.contents()), hasPages: pages > 2, hasWrites: during > 5 && step - seeded > during, backwards: client.backwards(), entities: Object.keys(whole.contents()).length >= 24 };
        }),
      );
    });
    expect(observed).toEqual(both({ isEqual: true, hasPages: true, hasWrites: true, backwards: 0, entities: true }));
  }, 60_000);

  test("a body that no page can hold arrives as a size marker in a snapshot and in a read, and the rows beside it arrive whole", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "x".repeat(1_044_480)), written("m2", "small")]);
    const observed = await forBoth(async (who) => ({ snapshot: heldIn(await startOf(engine, who)), read: await linesFrom(engine, who, starts[who].position) }));
    const lines = ["message/m1 too large", "message/m2 small"];
    expect(observed).toEqual(both({ snapshot: lines, read: lines }));
  });

  test("only what a tool lists into the store arrives, and what a tool opened singly does not", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.stored(({ mirror }) => mirror.put({ kind: "message", id: "m1", scope: "message", retention: { class: "cache", maxAgeMs: 60_000 }, readAt: 0, attribution: { author: null }, body: "opened singly", revision: 1, digest: digestIn(fixtureRecipe, "getConversation") }));
    await engine.stored(({ mirror }) => mirror.put({ kind: "message", id: "m2", scope: "message", retention: { class: "log" }, readAt: 0, attribution: { author: null }, body: "listed", revision: 1, digest: digestIn(fixtureRecipe, "listMessages") }));
    const observed = await forBoth(async (who) => ({ snapshot: heldIn(await startOf(engine, who)), read: await linesFrom(engine, who, starts[who].position) }));
    expect(observed).toEqual(both({ snapshot: ["message/m2 listed"], read: ["message/m2 listed"] }));
  });

  test("rows from before the numbers are in the first snapshot, no read gives them, and a later change arrives", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", "old"), written("m2", "old")]);
    rows(engine, "a", "UPDATE entity SET seq = 0");
    rows(engine, "a", "UPDATE change_log SET sequence = 0");
    const starts = await forBoth((who) => startOf(engine, who));
    const before = await forBoth((who) => linesFrom(engine, who, starts[who].position));
    await engine.commit([written("m2", "new")]);
    const after = await forBoth((who) => linesFrom(engine, who, starts[who].position));
    expect({ sequences: starts.profile.entities.map(({ sequence }) => sequence), held: await forBoth(async (who) => heldIn(starts[who])), before, after }).toEqual({
      sequences: [0, 0],
      held: both(["message/m1 old", "message/m2 old"]),
      before: both([]),
      after: both(["message/m2 new"]),
    });
  });

  test("the owner reads the same account, and the positions of the owner and of an assistant open nothing for the other", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", "one")]);
    const owned = answerOf(await engine.snapshot(ownerCaller));
    const held = await startOf(engine, "profile");
    expect({
      owned: heldIn(owned),
      read: refusalOf(await engine.read(ownerCaller, owned.position)),
      crossed: [refusalOf(await engine.read(ownerCaller, held.position)), refusalOf(await readFrom(engine, "profile", owned.position))],
    }).toEqual({ owned: ["message/m1 one"], read: "answered", crossed: ["InputInvalid", "InputInvalid"] });
  });
});

describe("a gap in what the source sent", () => {
  const conversationsApart = siteRecipeWith({ "operations.getConversation.rows": [], "operations.readConversation.rows": [], "operations.conversationDetail.rows": [] });

  const gapOf = (end: string | null, kinds: ReadonlyArray<string> = ["message"]) => ({ scope: null, epoch: "e1", start: "s1", end, noticedAt: 0, kinds });

  test("a read gives what came before the gap together with the gap, the next read is refused with the same gap, and its way past leads to what came after", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "before")]);
    await engine.commit([written("m2", "after")], { gaps: [gapOf("s9")] });
    const observed = await forBoth(async (who) => {
      const page = answerOf(await readFrom(engine, who, starts[who].position));
      const refused = errorOf(await readFrom(engine, who, page.position));
      const resumed = page.gap?.resumeAfterGap ?? "";
      return {
        before: linesOf(page),
        isAtTheGap: page.gap?.after === page.position,
        extent: page.gap?.sourceExtent,
        isSame: Bun.deepEquals(refused, { _tag: "EventRangeUnavailable", reason: "source_gap", gap: page.gap }),
        after: await linesFrom(engine, who, resumed),
        through: Bun.deepEquals(page.gap?.sourceExtent, { through: resumed }),
      };
    });
    expect(observed).toEqual(both({ before: ["message/m1 before"], isAtTheGap: true, extent: expect.anything(), isSame: true, after: ["message/m2 after"], through: true }));
  });

  test("a gap without a known end names no way past it, and a new snapshot leads past", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "after")], { gaps: [gapOf(null)] });
    const observed = await forBoth(async (who) => {
      const refused = errorOf(await readFrom(engine, who, starts[who].position));
      const again = await startOf(engine, who);
      return { refused, held: heldIn(again), next: await linesFrom(engine, who, again.position) };
    });
    const refusedAt = (after: string) => ({ refused: { _tag: "EventRangeUnavailable", reason: "source_gap", gap: { after, sourceExtent: "unknown" } }, held: ["message/m1 after"], next: [] });
    expect<unknown>(observed).toEqual({ profile: refusedAt(starts.profile.position), registration: refusedAt(starts.registration.position) });
  });

  test("a gap of a kind that is closed to the assistant stays unnamed", async () => {
    const engine = await feedsAt(undefined, conversationsApart);
    await closedTo(engine, ["list_messages", "read_receipt"]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([], { gaps: [gapOf("s9")] });
    expect(await forBoth(async (who) => answerOf(await readFrom(engine, who, starts[who].position)).gap)).toEqual(both(undefined));
  });

  test("a gap that names no kind reaches an assistant with an open kind and says nothing about a closed one", async () => {
    const engine = await feedsAt(undefined, conversationsApart);
    await closedTo(engine, ["list_messages", "read_receipt"]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([], { gaps: [gapOf("s9", [])] });
    const observed = await forBoth(async (who) => {
      const refused = errorOf(await readFrom(engine, who, starts[who].position));
      const beyond = refused._tag === "EventRangeUnavailable" && refused.reason === "source_gap" ? (refused.gap.resumeAfterGap ?? "") : "";
      const expected = { _tag: "EventRangeUnavailable", reason: "source_gap", gap: { after: starts[who].position, resumeAfterGap: beyond, sourceExtent: { through: beyond } } };
      const next = answerOf(await readFrom(engine, who, beyond));
      return { isBareGap: Bun.deepEquals(refused, expected), closed: [starts[who].notSearched, next.notSearched], left: next.items };
    });
    expect<unknown>(observed).toEqual(both({ isBareGap: true, closed: [["message"], ["message"]], left: [] }));
  });

  test("a gap that names no kind stays unnamed to an assistant that may read none", async () => {
    const engine = await feedsAt();
    await closedTo(engine, everyReader);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([], { gaps: [gapOf("s9", [])] });
    const observed = await forBoth(async (who) => {
      const page = answerOf(await readFrom(engine, who, starts[who].position));
      return { items: page.items, gap: page.gap, moved: page.sequence - starts[who].sequence };
    });
    expect(observed).toEqual(both({ items: [], gap: undefined, moved: 1 }));
  });
});

describe("a listen that has read up to a gap", () => {
  const gapWith = (end: string | null) => ({ gaps: [{ scope: null, epoch: "e1", start: "s1", end, noticedAt: 0, kinds: [] }] });

  const isBehindAt = (engine: FeedEngine, who: Who, sequence: number) => engine.within(engine.feeds.isBehind(callers[who].caller, "a", () => sequence));

  const readUpToGap = async (end: string | null) => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "before")]);
    const read = await forBoth(async (who) => answerOf(await readFrom(engine, who, starts[who].position)));
    const caughtUp = await forBoth((who) => isBehindAt(engine, who, read[who].sequence));
    await engine.commit([], gapWith(end));
    return { engine, read, caughtUp };
  };

  test.each(["s9", null])("is behind for the gap alone and with a message after it, when the gap ends at %p", async (end) => {
    const { engine, read, caughtUp } = await readUpToGap(end);
    const alone = await forBoth((who) => isBehindAt(engine, who, read[who].sequence));
    await engine.commit([written("m2", "after")]);
    const followed = await forBoth((who) => isBehindAt(engine, who, read[who].sequence));
    expect({ caughtUp, alone, followed }).toEqual({ caughtUp: both(false), alone: both(true), followed: both(true) });
  });

  test("has caught up once it has read on from the end of the gap", async () => {
    const { engine, read } = await readUpToGap("s9");
    await engine.commit([written("m2", "after")]);
    const observed = await forBoth(async (who) => {
      const refused = errorOf(await readFrom(engine, who, read[who].position));
      const beyond = refused._tag === "EventRangeUnavailable" && refused.reason === "source_gap" ? (refused.gap.resumeAfterGap ?? "") : "";
      const page = answerOf(await readFrom(engine, who, beyond));
      return { lines: linesOf(page), isBehind: await isBehindAt(engine, who, page.sequence) };
    });
    expect(observed).toEqual(both({ lines: ["message/m2 after"], isBehind: false }));
  });

  test("has caught up once it has taken a new snapshot and read to its end, when the gap has no known end", async () => {
    const { engine } = await readUpToGap(null);
    await engine.commit([written("m2", "after")]);
    const observed = await forBoth(async (who) => {
      const again = await startOf(engine, who);
      const page = answerOf(await readFrom(engine, who, again.position));
      return { held: heldIn(again), items: page.items, isBehind: await isBehindAt(engine, who, page.sequence) };
    });
    expect(observed).toEqual(both({ held: ["message/m1 before", "message/m2 after"], items: [], isBehind: false }));
  });

  test("is not behind for a gap when it may read no kind", async () => {
    const engine = await feedsAt();
    await closedTo(engine, everyReader);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([], gapWith("s9"));
    expect(await forBoth((who) => isBehindAt(engine, who, starts[who].sequence))).toEqual(both(false));
  });
});

describe("a position that no longer leads on", () => {
  test("a text OwnMCP did not give out, a position of another assistant and one of another account are refused as input", async () => {
    const engine = await feedsAt();
    const observed = await forBoth(async (who) => {
      const { caller } = callers[who];
      const { position } = await startOf(engine, who);
      const other = answerOf(await engine.snapshot(others[who].caller));
      const elsewhere = answerOf(await engine.snapshot(caller, undefined, "b"));
      const asked = ["", unknownPosition, `${position}A`, other.position, elsewhere.position];
      return { read: await Promise.all(asked.map(async (after) => refusalOf(await engine.read(caller, after)))), page: refusalOf(await engine.snapshot(caller, position)) };
    });
    expect(observed).toEqual(both({ read: Array.from({ length: 5 }, () => "InputInvalid"), page: "InputInvalid" }));
  });

  test("a store with another log is named with its number", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large)]);
    const starts = await forBoth((who) => startOf(engine, who));
    rows(engine, "a", "UPDATE change_log SET generation = generation + 1");
    const retired = { _tag: "EventRangeUnavailable", reason: "log_retired", logGeneration: starts.profile.logGeneration + 1 };
    const observed = await forBoth(async (who) => [errorOf(await readFrom(engine, who, starts[who].position)), errorOf(await engine.snapshot(callers[who].caller, starts[who].continuation ?? ""))]);
    expect<unknown>(observed).toEqual(both([retired, retired]));
  });

  test("after an older copy of the store came back, a read and the next page of a snapshot are refused, and the named restart leads to a new snapshot", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large)]);
    await engine.stop();
    const directory = mirrorLayout(engine.root).directoryOf("a");
    const copy = `${engine.root}-copy`;
    fs.cpSync(directory, copy, { recursive: true });
    const later = await feedsAt(engine.root);
    await later.commit([written("m3", "later")]);
    const starts = await forBoth((who) => startOf(later, who));
    await later.stop();
    fs.rmSync(directory, { recursive: true });
    fs.renameSync(copy, directory);
    const back = await feedsAt(engine.root);
    const observed = await forBoth(async (who) => {
      const read = await readFrom(back, who, starts[who].position);
      const page = await back.snapshot(callers[who].caller, starts[who].continuation ?? "");
      const again = await startOf(back, who);
      return { read: restartOf(read) === again.position, page: restartOf(page) === again.position, next: await linesFrom(back, who, again.position) };
    });
    expect(observed).toEqual(both({ read: true, page: true, next: [] }));
  });

  test("a position from before the kept history is refused with a restart, and the first kept one still leads on", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", "one"), written("m2", "two"), written("m3", "three")]);
    const rights = { installation: "one", grant: 1, kinds: ["message"], accepted: [{ digest: digestIn(fixtureRecipe, "listMessages"), entity: "message" }] };
    const reader = { surface: "mcp", principal: callers.profile.principal, integration, account: "a" } as const;
    const positions = makePositions(new Uint8Array(32), reader, rights);
    const at = (sequence: number) => positions.position({ generation: 1, sequence });
    const [first = 0, , last = 0] = (await startOf(engine, "profile")).entities.map(({ sequence }) => sequence);
    const asked = (sequence: number) =>
      engine.stored(({ read }) =>
        Effect.match(readPage(at(sequence))({ read, positions, log: { generation: 1, sequence: last, retained: first }, checked: { ...rights, reader, open: rights.kinds, closed: [] } }), {
          onFailure: (failure): unknown => ("error" in failure ? failure.error : failure),
          onSuccess: ({ page }) => linesOf(page),
        }),
      );
    expect({ before: await asked(first - 1), kept: await asked(first) }).toEqual({ before: { _tag: "EventHistoryExpired", restartFrom: at(last) }, kept: ["message/m2 two", "message/m3 three"] });
  });

  test("a restart of OwnMCP between two pages loses and repeats nothing", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large)]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m3", "later")]);
    await engine.stop();
    const again = await feedsAt(engine.root);
    const observed = await forBoth(async (who) => ({ page: heldIn(answerOf(await again.snapshot(callers[who].caller, starts[who].continuation ?? ""))), read: await linesFrom(again, who, starts[who].position) }));
    expect(observed).toEqual(both({ page: ["message/m2 large", "message/m3 later"], read: ["message/m3 later"] }));
  });

  test("a new number of the installation ends the positions and the snapshots from before it", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large)]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.stop();
    fs.rmSync(installationFile(engine.root));
    const again = await feedsAt(engine.root);
    const observed = await forBoth(async (who) => {
      const [read, page] = [await readFrom(again, who, starts[who].position), await again.snapshot(callers[who].caller, starts[who].continuation ?? "")];
      const { position } = await startOf(again, who);
      return { read: restartOf(read) === position, page: restartOf(page) === position };
    });
    expect(observed).toEqual(both({ read: true, page: true }));
  });

  test.each(["read", "snapshot", "head"] as const)("with a keyring that is locked at the start says so to those with the right alone, and the first %s after the unlock answers", async (first) => {
    const engine = await feedsAt();
    await engine.commit([written("m1", "first")]);
    const starts = await forBoth((who) => startOf(engine, who));
    await forBoth((who) => engine.regrant(others[who].principal, hidden));
    await engine.stop();
    const observed = await forBoth(async (who) => {
      const { options, unlock } = lockedKeyring(engine.root);
      const again = await feedsAt(engine.root, fixtureRecipe, options);
      const asks = { read: (caller: ActionCaller) => again.read(caller, starts[who].position), snapshot: (caller: ActionCaller) => again.snapshot(caller), head: (caller: ActionCaller) => again.head(caller) };
      const locked = { seeing: errorOf(await asks[first](callers[who].caller)), hidden: errorOf(await asks[first](others[who].caller)) };
      unlock();
      const answer = refusalOf(await asks[first](callers[who].caller));
      await again.stop();
      return { locked, answer };
    });
    expect(observed).toEqual(both({ locked: { seeing: { _tag: "StoreLocked", keyringLocked: true }, hidden: { _tag: "GrantDenied" } }, answer: "answered" }));
  });
});

describe("a change of the rights", () => {
  test("after the access ended a read is refused without an item, and after the next sign-in the old position is refused with a restart", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "later")]);
    const observed = await forBoth(async (who) => {
      await engine.signOut(who);
      const ended = [await readFrom(engine, who, starts[who].position), await engine.snapshot(callers[who].caller)].map(refusalOf);
      await engine.signInAgain(who);
      const old = await readFrom(engine, who, starts[who].position);
      return { ended, restart: restartOf(old) === (await startOf(engine, who)).position };
    });
    expect(observed).toEqual(both({ ended: ["GrantDenied", "GrantDenied"], restart: true }));
  });

  test("a right that was taken away and given back between two pages ends the read and the snapshot", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large)]);
    const starts = await forBoth((who) => startOf(engine, who));
    await closedTo(engine, messageReaders);
    await forBoth((who) => engine.regrant(callers[who].principal, {}));
    const observed = await forBoth(async (who) => [await readFrom(engine, who, starts[who].position), await engine.snapshot(callers[who].caller, starts[who].continuation ?? "")].map(refusalOf));
    expect(observed).toEqual(both(["EventHistoryExpired", "EventHistoryExpired"]));
  });

  test("a narrower grant that has the number of a former one after an older file came back gives no item of a kind it closes", async () => {
    const engine = await feedsAt();
    await engine.stop();
    const copy = `${engine.root}-copy`;
    fs.cpSync(engine.root, copy, { recursive: true, filter: (file) => !file.startsWith(mirrorLayout(engine.root).root) });
    const wide = await feedsAt(engine.root);
    await forBoth((who) => wide.regrant(callers[who].principal, closing(["whoami"])));
    const starts = await forBoth((who) => startOf(wide, who));
    const numbers = await forBoth((who) => wide.numberOf(callers[who].principal));
    await wide.commit([written("m1", "closed later")]);
    await wide.stop();
    fs.cpSync(copy, engine.root, { recursive: true, force: true });
    fs.rmSync(copy, { recursive: true });
    const back = await feedsAt(engine.root);
    await closedTo(back, messageReaders);
    const observed = await forBoth(async (who) => ({ isSameNumber: (await back.numberOf(callers[who].principal)) === numbers[who], read: refusalOf(await readFrom(back, who, starts[who].position)) }));
    expect(observed).toEqual(both({ isSameNumber: true, read: "EventHistoryExpired" }));
  });

  test("an account without a right, an account that was disconnected and an unknown one are refused alike, and a pause is told only to those who see the account", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    const asked = (who: Who) => Promise.all([readFrom(engine, who, starts[who].position), readFrom(engine, who, unknownPosition), engine.snapshot(callers[who].caller)]).then((answers) => answers.map(errorOf));
    await engine.pause(true);
    const paused = await forBoth(asked);
    await forBoth((who) => engine.regrant(callers[who].principal, hidden));
    const [hiddenPaused, unknown] = [await forBoth(asked), await forBoth(async (who) => errorOf(await engine.snapshot(callers[who].caller, undefined, "ghost")))];
    await engine.pause(false);
    const hiddenOpen = await forBoth(asked);
    await forBoth((who) => engine.regrant(callers[who].principal, {}));
    await engine.disconnect();
    const disconnected = await forBoth(asked);
    const all = (error: { readonly _tag: string }) => both([error, error, error]);
    const denied = { _tag: "GrantDenied" };
    expect<unknown>({ paused, hiddenPaused, hiddenOpen, disconnected, unknown }).toEqual({ paused: all({ _tag: "AccountPaused" }), hiddenPaused: all(denied), hiddenOpen: all(denied), disconnected: all(denied), unknown: both(denied) });
  });

  test("a read follows the integration of its account, also while an account of another one is connected", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.connectOther();
    await engine.commit([written("m1", "hello")]);
    const beside = await forBoth((who) => linesFrom(engine, who, starts[who].position));
    await engine.withdraw(fixtureRecipe);
    const gone = await forBoth(async (who) => refusalOf(await engine.read(callers[who].caller, starts[who].position)));
    expect({ beside, gone }).toEqual({ beside: both(["message/m1 hello"]), gone: both("RecipeRemoved") });
  });

  test("an account whose integration is gone is refused in every read and never empty, only those who see it learn why, and the same integration back leads on from the old position", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large)]);
    const starts = await forBoth((who) => startOf(engine, who));
    await forBoth((who) => engine.regrant(others[who].principal, hidden));
    const asked = async (caller: ActionCaller, { position, continuation }: FeedSnapshot) =>
      new Set([await engine.read(caller, position), await engine.read(caller, unknownPosition), await engine.snapshot(caller), await engine.snapshot(caller, continuation ?? ""), await engine.head(caller)].map(refusalOf));
    const told = () => forBoth(async (who) => ({ seeing: [...(await asked(callers[who].caller, starts[who]))], hidden: [...(await asked(others[who].caller, starts[who]))] }));
    await engine.withdraw(fixtureRecipe);
    const [gone, owned] = [await told(), refusalOf(await engine.snapshot(ownerCaller))];
    await engine.pause(true);
    const paused = await told();
    await engine.pause(false);
    await engine.install(fixtureRecipe);
    await engine.commit([written("m3", "later")]);
    const back = await forBoth((who) => linesFrom(engine, who, starts[who].position));
    expect({ gone, owned, paused, back }).toEqual({
      gone: both({ seeing: ["RecipeRemoved"], hidden: ["GrantDenied"] }),
      owned: "RecipeRemoved",
      paused: both({ seeing: ["AccountPaused"], hidden: ["GrantDenied"] }),
      back: both(["message/m3 later"]),
    });
  });

  test("the accounts that an assistant may follow are those with a right, a paused one included, and none after its access ended", async () => {
    const engine = await feedsAt();
    const followed = () => forBoth(async (who) => (await engine.within(engine.feeds.granted(callers[who].caller))).map(({ account }) => account));
    const all = await followed();
    await engine.pause(true);
    const paused = await followed();
    await closedTo(engine, everyReader);
    const withoutReads = await followed();
    await forBoth((who) => engine.regrant(callers[who].principal, { entries: [{ kind: "account", account: "a", integration, level: "none", exceptions: [] }] }));
    const without = await followed();
    await forBoth((who) => engine.regrant(callers[who].principal, {}));
    await engine.disconnect();
    const disconnected = await followed();
    await forBoth((who) => engine.signOut(who));
    expect({ all, paused, withoutReads, without, disconnected, ended: await followed() }).toEqual({ all: both(["a", "b"]), paused: both(["a", "b"]), withoutReads: both(["a", "b"]), without: both(["b"]), disconnected: both(["b"]), ended: both([]) });
  });

  test("200 reads and 200 snapshots while the grant changes again and again each show one saved state", async () => {
    const engine = await feedsAt();
    await engine.commit([listed("c1", "Pat"), written("m1", "one")]);
    const wideStates = JSON.stringify({ notSearched: [], held: ["conversation/c1 Pat", "message/m1 one"] });
    const closedState = JSON.stringify({ notSearched: ["conversation", "message"], held: [] });
    const observed = await forBoth((who) =>
      engine.within(
        Effect.gen(function* () {
          const { caller, principal } = callers[who];
          let step = 0;
          const changing = yield* Effect.forkChild(Effect.forever(Effect.andThen(Effect.suspend(() => engine.granted(principal, (step += 1) % 2 === 0 ? {} : closing(messageReaders))), Effect.suspend(() => Effect.sleep(step % 3 === 0 ? 10 : 0)))));
          const seen: Record<string, number> = {};
          const counted = (name: string) => void (seen[name] = (seen[name] ?? 0) + 1);
          for (let turn = 0; turn < 200; turn += 1) {
            const page = answerOf(yield* engine.pageOf(caller));
            const state = JSON.stringify({ notSearched: page.notSearched, held: heldIn(page) });
            counted(state === wideStates ? "wide" : state === closedState ? "closed" : state);
            const read = yield* engine.readOf(caller, page.position);
            counted(Result.isSuccess(read) ? (Bun.deepEquals(read.success.notSearched, page.notSearched) ? "read" : "read of another state") : read.failure._tag);
            yield* Effect.sleep(0);
          }
          yield* Fiber.interrupt(changing);
          return { kinds: Object.keys(seen).filter((name) => name !== "EventHistoryExpired").toSorted(), changed: step > 20 };
        }),
      ),
    );
    expect(observed).toEqual(both({ kinds: ["closed", "read", "wide"], changed: true }));
  }, 120_000);

  test("a change of the grant waits for a read that is past its check, and the read shows the state of its check", async () => {
    const engine = await feedsAt();
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m1", "one")]);
    const observed = await forBoth(async (who) => {
      const [reached, released] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
      let checks = 0;
      engine.seam.beforeAccounts = Effect.suspend(() => ((checks += 1) === 2 ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)) : Effect.void));
      const reading = readFrom(engine, who, starts[who].position);
      await Effect.runPromise(Deferred.await(reached));
      engine.seam.beforeAccounts = Effect.void;
      let isSaved = false;
      const saving = engine.regrant(callers[who].principal, closing(messageReaders)).then(() => void (isSaved = true));
      await Bun.sleep(50);
      const waited = !isSaved;
      Deferred.doneUnsafe(released, Effect.void);
      const read = await reading;
      await saving;
      return { waited, lines: Result.isSuccess(read) ? linesOf(read.success) : refusalOf(read), next: refusalOf(await readFrom(engine, who, starts[who].position)) };
    });
    expect(observed).toEqual(both({ waited: true, lines: ["message/m1 one"], next: "EventHistoryExpired" }));
  });

  test("a change that is stored between the check and the first row stays out of this page, and the next read gives it", async () => {
    const { run, options } = statementsOf();
    const engine = await feedsAt(undefined, fixtureRecipe, options);
    await engine.commit([written("m1", "first")]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m2", "second")]);
    const observed = await forBoth(async (who) => {
      let isDone = false;
      let heads = 0;
      run.on = (statement) => {
        if (isDone || !statement.includes("FROM change_log") || (heads += 1) < 2) return;
        isDone = true;
        rows(engine, "a", `UPDATE entity SET body = 'meanwhile ${who}', seq = seq + 1 WHERE id = 'm2'`);
        rows(engine, "a", "UPDATE change_log SET sequence = sequence + 1");
      };
      const page = answerOf(await readFrom(engine, who, starts[who].position));
      run.on = undefined;
      const next = answerOf(await readFrom(engine, who, page.position));
      return { isDone, kept: linesOf(page).length, isMixed: linesOf(page).includes(`message/m2 meanwhile ${who}`), next: linesOf(next) };
    });
    expect(observed).toEqual({ profile: { isDone: true, kept: 1, isMixed: false, next: ["message/m2 meanwhile profile"] }, registration: { isDone: true, kept: 1, isMixed: false, next: ["message/m2 meanwhile registration"] } });
  });
});

describe("the kinds an assistant may read", () => {
  test("with every tool that returns messages closed to one assistant, it gets no message and learns the closed kinds, and another assistant gets all", async () => {
    const engine = await feedsAt();
    await closedTo(engine, messageReaders);
    const starts = await forBoth((who) => startOf(engine, who));
    const widest = await forBoth(async (who) => answerOf(await engine.snapshot(others[who].caller)));
    const empty = await forBoth(async (who) => starts[who].notSearched);
    await engine.commit([listed("c1", "Pat"), written("m1", "secret text")]);
    const observed = await forBoth(async (who) => {
      const page = answerOf(await readFrom(engine, who, starts[who].position));
      const again = await startOf(engine, who);
      const other = answerOf(await engine.read(others[who].caller, widest[who].position));
      return { read: linesOf(page), moved: page.sequence - starts[who].sequence, snapshot: heldIn(again), closed: [empty[who], page.notSearched, again.notSearched], other: linesOf(other), otherClosed: other.notSearched };
    });
    const closed = ["conversation", "message"];
    expect(observed).toEqual(both({ read: [], moved: 2, snapshot: [], closed: [closed, closed, closed], other: ["conversation/c1 Pat", "message/m1 secret text"], otherClosed: [] }));
  });

  test("one open tool that returns messages keeps them open", async () => {
    const engine = await feedsAt();
    await closedTo(engine, everyReader.filter((name) => name !== "list_messages"));
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([listed("c1", "Pat"), written("m1", "one")]);
    const observed = await forBoth(async (who) => {
      const page = answerOf(await readFrom(engine, who, starts[who].position));
      return { read: linesOf(page), closed: page.notSearched };
    });
    expect(observed).toEqual(both({ read: ["message/m1 one"], closed: ["conversation"] }));
  });

  test.each([
    ["the grant opens a kind", (engine: FeedEngine): Promise<unknown> => forBoth((who) => engine.regrant(callers[who].principal, {})), closing(messageReaders), fixtureRecipe],
    ["an update of the integration opens a kind", (engine: FeedEngine): Promise<unknown> => engine.install(fixtureRecipe), {}, siteRecipeWith({ tools: without(fixtureRecipe, ...messageReaders) })],
  ] as const)("a snapshot ends when %s between two of its pages", async (_, opens, fields, recipe) => {
    const engine = await feedsAt(undefined, recipe);
    await forBoth((who) => engine.regrant(callers[who].principal, fields));
    const starts = await forBoth((who) => startOf(engine, who));
    await opens(engine);
    expect(await forBoth(async (who) => refusalOf(await readFrom(engine, who, starts[who].position)))).toEqual(both("EventHistoryExpired"));
  });

  test("a new tool stays closed to an assistant that takes no new tools, and so does the kind it alone returns", async () => {
    const recipe = siteRecipeWith({ tools: without(fixtureRecipe, ...messageReaders), "operations.getConversation.rows": [], "operations.readConversation.rows": [], "operations.conversationDetail.rows": [] });
    const engine = await feedsAt(undefined, recipe);
    await forBoth((who) => engine.regrant(callers[who].principal, { newTools: "off", known: Object.keys(recipe.document.tools) }));
    await engine.install(siteRecipeWith({ tools: { ...without(fixtureRecipe, ...messageReaders), list_messages: fixtureRecipe.document.tools["list_messages"] }, "operations.getConversation.rows": [], "operations.readConversation.rows": [], "operations.conversationDetail.rows": [] }));
    await engine.commit([listed("c1", "Pat"), written("m1", "secret text")]);
    const observed = await forBoth(async (who) => {
      const page = await startOf(engine, who);
      return { held: heldIn(page), closed: page.notSearched };
    });
    expect(observed).toEqual(both({ held: ["conversation/c1 Pat"], closed: ["message"] }));
  });

  test("a kind that only a former version of the integration returned is given to nobody and named nowhere", async () => {
    const engine = await feedsAt();
    await engine.commit([listed("c1", "Pat"), written("m1", "secret text")]);
    const only = Object.fromEntries(Object.entries(fixtureRecipe.document.tools).filter(([name]) => name === "list_conversations"));
    await engine.install(siteRecipeWith({ tools: only, "operations.getConversation.rows": [], "operations.readConversation.rows": [], "operations.conversationDetail.rows": [] }));
    const answers = await forBoth((who) => engine.snapshot(callers[who].caller));
    const observed = await forBoth(async (who) => ({ held: heldIn(answerOf(answers[who])), names: JSON.stringify(answerOf(answers[who])).includes("message") }));
    expect(observed).toEqual(both({ held: ["conversation/c1 Pat"], names: false }));
  });

  test.each([
    ["the page of a person", "read_person"],
    ["parts of a person", "read_person_parts"],
  ])("a tool that reads %s opens no row of a list that is closed, and no stored page comes out of a feed or a search", async (_, open) => {
    const recipe = siteRecipeWith(storedPeople);
    const engine = await feedsAt(undefined, recipe);
    await closedTo(engine, ["read_person", "read_person_parts", "list_people"].filter((name) => name !== open));
    const starts = await forBoth((who) => startOf(engine, who));
    const now = Date.now();
    const pages = ["person", "contact"];
    const found = await engine.within(
      Effect.gen(function* () {
        const journal = yield* DispatchJournal.use((held) => held.use(Effect.succeed));
        const store = pageStoreOf(yield* MirrorAnswers, journal, "a");
        const rules = pages.map((page) => ({ page, entity: "person", key: "ada", address: `https://people.example/${page}/ada`, digest: page, maxAgeMs: 60_000 }));
        for (const rule of rules) yield* store.keep(rule, { read: { landing: rule.address, fields: {}, regions: { main: { text: "hidden harbour", links: [] } }, entries: 0 }, readAt: now, end: now }, yield* store.markOf(rule));
        return [...(yield* store.stored(rules, now)).keys()];
      }),
    );
    await engine.commit([{ ...written("p1", "a listed person"), kind: "person", digest: digestIn(recipe, "listPeople") }]);
    const searched = await engine.stored(({ mirror }) => search({ query: "harbour", accounts: [{ account: "a", scopes: ["message", ...pages.map((page) => `person.${page}`)], mirror }] }).pipe(Effect.provideService(Unicode, unicode)));
    const observed = await forBoth(async (who) => {
      const page = answerOf(await readFrom(engine, who, starts[who].position));
      const again = await startOf(engine, who);
      return { read: linesOf(page), snapshot: heldIn(again), closed: [page.notSearched.includes("person"), again.notSearched.includes("person")] };
    });
    expect({ found, searched: searched.hits, observed }).toEqual({ found: pages, searched: [], observed: both({ read: [], snapshot: [], closed: [true, true] }) });
  });

  test("the closed kinds are the same with and without stored rows of them", async () => {
    const engine = await feedsAt();
    await closedTo(engine, messageReaders);
    const closed = () => forBoth(async (who) => (await startOf(engine, who)).notSearched);
    const before = await closed();
    await engine.commit([written("m1", "secret text")]);
    expect({ before, after: await closed() }).toEqual({ before: both(["conversation", "message"]), after: both(["conversation", "message"]) });
  });
});

describe("rows from before an update of the integration", () => {
  const listMessages = JSON.parse(JSON.stringify(fixtureRecipe.document.operations["listMessages"]));

  const listing = (operation: string) => ({ description: "Lists one page.", task: { kind: "listPaged", list: operation } });

  const noting = (edits: Readonly<Record<string, unknown>> = {}) =>
    siteRecipeWith({
      "operations.listNotes": { ...listMessages, output: { ...listMessages.output, entity: "note" } },
      "operations.listParts": { ...listMessages, path: "/api/parts/{conversation}" },
      "tools.list_notes": listing("listNotes"),
      "tools.list_parts": listing("listParts"),
      "entities.note": fixtureRecipe.document.entities?.["message"],
      ...edits,
    });

  const [apart, swapped] = [noting(), noting({ "operations.listMessages.output.entity": "note" })];

  const stored = (id: string, body: string, recipe: CompiledRecipe, operation: string) => ({ ...written(id, body), digest: digestIn(recipe, operation) });

  test("a row stays out while an update asks the site in another way, and once the former way is back the old position is refused and a new snapshot holds the row", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", "one")]);
    await engine.install(siteRecipeWith({ "operations.listMessages.path": "/api/other/{conversation}/messages" }));
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.install(fixtureRecipe);
    const observed = await forBoth(async (who) => ({ during: heldIn(starts[who]), read: refusalOf(await readFrom(engine, who, starts[who].position)), after: heldIn(await startOf(engine, who)) }));
    expect(observed).toEqual(both({ during: [], read: "EventHistoryExpired", after: ["message/m1 one"] }));
  });

  test("two operations with one way of asking and different kinds stay apart, and an entity that comes back ends the old position", async () => {
    expect(digestIn(apart, "listMessages")).toBe(digestIn(apart, "listNotes"));
    const engine = await feedsAt(undefined, apart);
    const before = await forBoth((who) => startOf(engine, who));
    await engine.install(swapped);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([stored("m1", "former", apart, "listMessages"), stored("m2", "of the third", apart, "listParts")]);
    const during = await forBoth(async (who) => ({ read: await linesFrom(engine, who, starts[who].position), snapshot: heldIn(await startOf(engine, who)), closed: starts[who].notSearched, old: refusalOf(await readFrom(engine, who, before[who].position)) }));
    const held = await forBoth((who) => startOf(engine, who));
    await engine.install(apart);
    const after = await forBoth(async (who) => ({ read: refusalOf(await readFrom(engine, who, held[who].position)), snapshot: heldIn(await startOf(engine, who)) }));
    expect({ during, after }).toEqual({
      during: both({ read: ["message/m2 of the third"], snapshot: ["message/m2 of the third"], closed: [], old: "EventHistoryExpired" }),
      after: both({ read: "EventHistoryExpired", snapshot: ["message/m1 former", "message/m2 of the third"] }),
    });
  });

  test("a conversation that held messages stays out after an update that returns it without them", async () => {
    const engine = await feedsAt();
    await engine.commit([{ ...listed("c1", "with secret messages"), digest: digestIn(fixtureRecipe, "getConversation") }, listed("c2", "a title")]);
    const wide = await forBoth(async (who) => heldIn(await startOf(engine, who)));
    await engine.install(siteRecipeWith({ "operations.getConversation.rows": [], "operations.readConversation.rows": [], "operations.conversationDetail.rows": [] }));
    await closedTo(engine, ["list_messages", "read_receipt"]);
    const observed = await forBoth(async (who) => {
      const page = await startOf(engine, who);
      return { held: heldIn(page), closed: page.notSearched };
    });
    expect({ wide, observed }).toEqual({ wide: both(["conversation/c1 with secret messages", "conversation/c2 a title"]), observed: both({ held: ["conversation/c2 a title"], closed: ["message"] }) });
  });

  test("an update of an operation that returns no entity keeps the rows and the positions", async () => {
    const engine = await feedsAt();
    await engine.commit([written("m1", large), written("m2", large)]);
    const starts = await forBoth((who) => startOf(engine, who));
    await engine.commit([written("m3", "later")]);
    await engine.install(siteRecipeWith({ "operations.composeToken.path": "/api/compose/next" }));
    const observed = await forBoth(async (who) => ({ read: await linesFrom(engine, who, starts[who].position), page: heldIn(answerOf(await engine.snapshot(callers[who].caller, starts[who].continuation ?? ""))) }));
    expect(observed).toEqual(both({ read: ["message/m3 later"], page: ["message/m2 large", "message/m3 later"] }));
  });
});
