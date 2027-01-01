import { expect, test } from "bun:test";
import path from "node:path";
import { Effect } from "effect";
import { type Fence, fenceMigrations, type FileRow, type FileSource, makeFence, type Person } from "./fence.ts";
import { open } from "./store.ts";
import { fenceKey, makeLog, openFence, runLifetime, vaultOf } from "./test/lifetime-support.ts";
import { before } from "./test/migration-sets.ts";
import { scratch } from "./test/support.ts";

const personOf = (probe: string, { subject = "ann", selector = "#/id", sameId = [] }: { readonly subject?: string; readonly selector?: string; readonly sameId?: ReadonlyArray<string> } = {}): Person => ({
  scope: { recipe: "site", origin: "https://site.example", selector, probe },
  sameId,
  subject,
  bindings: [{ origin: "https://site.example", subject }],
});

const within = <A>(work: (fence: Fence, root: string) => Effect.Effect<A, unknown>) => scratch((root) => runLifetime(makeLog(), vaultOf([]), Effect.flatMap(openFence(root, "fresh"), (fence) => work(fence, root))));

const connected = (fence: Fence, folder: string, person: Person) => Effect.andThen(fence.proposed(folder, folder, "g1"), Effect.andThen(fence.claimed(folder, person, []), fence.finished(folder)));

const probesOf = (fence: Fence, account: string) => Effect.map(fence.identities, (rows) => rows.find((row) => row.account === account)?.probes);

test("an account is the same person under a listed request that reads the id at another place, and another id there proves nothing", async () => {
  const place = { selector: "#/person/urn" };
  const observed = await within((fence) =>
    Effect.gen(function* () {
      yield* connected(fence, "a", personOf("d0"));
      const compare = (person: Person) => fence.compared("a", person);
      return {
        listed: yield* compare(personOf("d1", { ...place, sameId: ["d0"] })),
        otherId: yield* compare(personOf("d1", { ...place, sameId: ["d0"], subject: "bob" })),
        unlisted: yield* compare(personOf("d1", place)),
        sameRequest: yield* compare(personOf("d0", { subject: "bob" })),
        found: yield* fence.accountsOf(personOf("d1", { ...place, sameId: ["d0"] })),
        notFound: yield* fence.accountsOf(personOf("d1", place)),
      };
    }),
  );
  expect(observed).toEqual({ listed: "same", otherId: "incomparable", unlisted: "incomparable", sameRequest: "other", found: ["a"], notFound: [] });
});

test("an account keeps every request that has proven its person, after a repair and after a return", async () => {
  const observed = await within((fence) =>
    Effect.gen(function* () {
      yield* connected(fence, "a", personOf("d0"));
      yield* connected(fence, "b", personOf("d0", { subject: "bob" }));
      yield* fence.reproven("a", personOf("d1", { selector: "#/urn", sameId: ["d0"] }));
      yield* fence.reproven("a", personOf("d9", { subject: "somebody else" }));
      const repaired = yield* probesOf(fence, "a");
      yield* fence.proposed("back", "c", "g1");
      yield* fence.rejoined("back", "a", 1, personOf("d2").scope);
      const returned = yield* probesOf(fence, "a");
      const back = yield* fence.compared("a", personOf("d0"));
      return { repaired, returned, back, other: yield* probesOf(fence, "b") };
    }),
  );
  expect(observed).toEqual({ repaired: ["d0", "d1"], returned: ["d0", "d1", "d2"], back: "same", other: ["d0"] });
});

test("the store of an earlier version keeps the request of each account", async () => {
  const observed = await scratch((root) =>
    runLifetime(
      makeLog(),
      vaultOf([]),
      Effect.gen(function* () {
        const file = path.join(root, "fence.db");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* open({ path: file, key: fenceKey, identity: "fence", generation: "fresh", migrations: before(fenceMigrations, "0004_proofs") });
            yield* sql`INSERT INTO identity (account, scope, subject, bindings, label, folder) VALUES ('a', '["site","https://site.example","#/id","d0"]', 'ann', '[]', '', 'a'), ('b', 'a former scope', 'bob', '[]', '', 'b')`;
          }),
        );
        const sql = yield* open({ path: file, key: fenceKey, identity: "fence", generation: "retained", migrations: fenceMigrations });
        return yield* sql`SELECT account, probe FROM proof`;
      }),
    ),
  );
  expect(observed).toEqual([{ account: "a", probe: "d0" }]);
});

const attachment: FileSource = { _tag: "Attachment", conversation: "c", message: "m", attachment: "1" };

const upload = (id: string): FileSource => ({ _tag: "Upload", principal: "p", upload: id });

const partOf = (id: string, source: FileSource): FileRow => ({ id, account: "a", generation: "g1", source, version: null, class: "retained", type: "image/png", size: 8, committed: 0, sha256: "0", state: "incomplete", path: `${id}.png`, inode: null, modified: null, progressed: 1 });

test("a store of an earlier version keeps file records with every kind of source over a restart", async () => {
  const inode = "9007199254740993";
  const started = [partOf("f1", attachment), partOf("f2", { _tag: "Entity", entity: "person", key: "k" }), partOf("f3", upload("u1"))] as const;
  const ready: FileRow = { ...started[0], version: "v1", committed: 8, sha256: "f", state: "ready", path: "x.png", inode, modified: "1798605057367673499", progressed: 2 };
  const observed = await scratch((root) =>
    runLifetime(
      makeLog(),
      vaultOf([]),
      Effect.gen(function* () {
        const file = path.join(root, "fence.db");
        yield* Effect.scoped(open({ path: file, key: fenceKey, identity: "fence", generation: "fresh", migrations: before(fenceMigrations, "0006_files") }));
        const opened = Effect.map(open({ path: file, key: fenceKey, identity: "fence", generation: "retained", migrations: fenceMigrations }), makeFence);
        const saved = yield* Effect.scoped(
          Effect.gen(function* () {
            const fence = yield* opened;
            yield* Effect.forEach(started, fence.fileAdded);
            return { known: yield* fence.fileSaved(ready), unknown: yield* fence.fileSaved({ ...ready, id: "gone" }) };
          }),
        );
        return { saved, files: yield* Effect.flatMap(opened, (fence) => fence.files) };
      }),
    ),
  );
  expect(observed).toEqual({ saved: { known: true, unknown: false }, files: [ready, started[1], started[2]] });
});

test("one source of an account has one unfinished file, and two uploads of a principal have one each", async () => {
  const observed = await within((fence) =>
    Effect.gen(function* () {
      const isAdded = (row: FileRow) => Effect.isSuccess(fence.fileAdded(row));
      return {
        first: yield* isAdded(partOf("f1", attachment)),
        again: yield* isAdded(partOf("f2", attachment)),
        otherAccount: yield* isAdded({ ...partOf("f3", attachment), account: "b" }),
        upload: yield* isAdded(partOf("f4", upload("u1"))),
        beside: yield* isAdded(partOf("f5", upload("u2"))),
        gone: yield* Effect.andThen(fence.fileGone("f1"), isAdded(partOf("f6", attachment))),
      };
    }),
  );
  expect(observed).toEqual({ first: true, again: false, otherAccount: true, upload: true, beside: true, gone: true });
});

test("a start keeps its first result, and its row leaves once both its attempt and its result are too old", async () => {
  const row = (attempt: string, issued: number) => ({ attempt, caller: "owner", arguments: "same", integration: "site", account: null, number: null, issued });
  const observed = await within((fence) =>
    Effect.gen(function* () {
      for (const [attempt, issued] of [["old", 10], ["young", 100], ["open", 10]] as const) yield* fence.startAccepted(row(attempt, issued));
      yield* fence.startEnded(row("old", 10), { _tag: "Expired", source: "engine" }, 20);
      yield* fence.startEnded(row("old", 10), { _tag: "Cancelled", by: "engine" }, 30);
      yield* fence.startEnded(row("young", 100), { _tag: "Cancelled", by: "caller" }, 20);
      const first = (yield* fence.start("old"))?.result;
      yield* fence.startsLeft(20);
      const kept = (yield* fence.start("old"))?.ended;
      yield* fence.startsLeft(21);
      return { first, kept, left: yield* Effect.forEach(["old", "young", "open"], (attempt) => Effect.map(fence.start(attempt), (held) => held !== undefined)) };
    }),
  );
  expect(observed).toEqual({ first: { _tag: "Expired", source: "engine" }, kept: 20, left: [false, true, true] });
});

test("old starts are looked for in a time that does not grow with the kept ones", async () => {
  const row = (at: number) => ({ attempt: `a${at}`, caller: "owner", arguments: "same", integration: "site", account: null, number: null, issued: at });
  const took = (count: number) =>
    within((fence) =>
      Effect.gen(function* () {
        for (let at = 100; at < 100 + count; at += 1) yield* fence.startEnded(row(at), { _tag: "Cancelled", by: "caller" }, at);
        const rounds: Array<number> = [];
        for (let round = 0; round < 5; round += 1) {
          const began = performance.now();
          for (let call = 0; call < 50; call += 1) yield* fence.startsLeft(50);
          rounds.push(performance.now() - began);
        }
        return Math.min(...rounds);
      }),
    );
  const [few, many] = [await took(10), await took(10_000)];
  expect(many / few).toBeLessThan(4);
}, 60_000);

test("the newest start that has left is known, and an earlier one that leaves later does not replace it", async () => {
  const row = (attempt: string, issued: number) => ({ attempt, caller: "owner", arguments: "same", integration: "site", account: null, number: null, issued });
  const seen = await within((fence) =>
    Effect.gen(function* () {
      const none = yield* fence.newestStartLeft;
      yield* fence.startEnded(row("late", 50), { _tag: "Cancelled", by: "caller" }, 60);
      yield* fence.startsLeft(100);
      yield* fence.startEnded(row("early", 10), { _tag: "Cancelled", by: "caller" }, 60);
      yield* fence.startsLeft(100);
      return { none, newest: yield* fence.newestStartLeft, early: yield* fence.start("early") };
    }),
  );
  expect(seen).toEqual({ none: undefined, newest: 50, early: undefined });
});
