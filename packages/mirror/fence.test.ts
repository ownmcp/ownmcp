import { expect, test } from "bun:test";
import path from "node:path";
import { Effect } from "effect";
import { type Fence, fenceMigrations, type Person } from "./fence.ts";
import { open } from "./store.ts";
import { fenceKey, makeLog, openFence, runLifetime, vaultOf } from "./test/lifetime-support.ts";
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
  const { "0004_proofs": _proofs, "0005_captures": _captures, ...former } = fenceMigrations;
  const observed = await scratch((root) =>
    runLifetime(
      makeLog(),
      vaultOf([]),
      Effect.gen(function* () {
        const file = path.join(root, "fence.db");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* open({ path: file, key: fenceKey, identity: "fence", generation: "fresh", migrations: former });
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
