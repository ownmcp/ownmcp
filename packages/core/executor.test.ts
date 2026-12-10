import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Schema } from "effect";
import { listPaged, listThenDetail, lookupThenRead, type Role, SessionExecutor, type SessionReply, single, tokenThenWrite, UpstreamChanged } from "./executor.ts";
import { Admitted } from "./journal.ts";
import { budgetOf, runAt, withJournal, writeOf } from "./test/journal-store.ts";
import { makeOrigin, ok, type Sent } from "./test/origin.ts";

const Keys = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeKeys = Schema.decodeUnknownEffect(Keys);

const role = <I>(operation: string, url: (input: I) => string): Role<I, string> => ({
  request: (input) => ({ account: "account-a", operation, method: "GET", url: url(input) }),
  decode: (reply: SessionReply) => Effect.succeed(reply.body),
});

const listRole: Role<number, ReadonlyArray<string>> = {
  request: (length) => ({ account: "account-a", operation: "conversation.list", method: "GET", url: `/list?length=${length}` }),
  decode: (reply) => Effect.mapError(decodeKeys(reply.body), () => new UpstreamChanged({ operation: "conversation.list" })),
};

const answer = ({ request }: Sent) => {
  const length = /length=(\d+)/u.exec(request.url)?.[1];
  if (length !== undefined) return ok(JSON.stringify(Array.from({ length: Number(length) }, (_, index) => `c${index}`)));
  if (request.operation === "conversation.live") return ok("c1");
  return ok(request.url.split("/").at(-1) ?? "");
};

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-executor-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const roles = (target: string) => ({
  live: role<string>("conversation.live", (key) => `/live/${key}`),
  token: role<string>("csrf.token", () => "/token"),
  write: { request: ({ input }: { readonly input: string }) => ({ account: "account-a", operation: "message.send", method: "POST", url: `/send/${input}`, body: "hello" }), decode: (reply: SessionReply) => Effect.succeed(reply.status) },
  target,
});

describe("task kinds", () => {
  test("single, listPaged, lookupThenRead, listThenDetail with cap 2 and tokenThenWrite send their declared requests", async () => {
    const origin = makeOrigin(answer);
    const sends = (run: Effect.Effect<unknown, unknown, SessionExecutor>) =>
      Effect.gen(function* () {
        const before = origin.sent().length;
        const exit = yield* Effect.exit(run);
        return { sends: origin.sent().length - before, failed: exit._tag === "Failure" ? "failed" : "ok" };
      });
    const detail = role<string>("conversation.read", (key) => `/read/${key}`);
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const one = yield* sends(single(detail, "c0"));
        const pages = yield* sends(Effect.forEach(["p1", "p2", "p3"], (cursor) => listPaged(role<string>("conversation.page", (next) => `/page/${next}`), cursor)));
        const lookup = yield* sends(lookupThenRead(role<string>("profile.lookup", (name) => `/lookup/${name}`), detail, "c0"));
        const lists = yield* Effect.forEach([0, 1, 2, 3], (length) => sends(listThenDetail(listRole, detail, 2, length)));
        const write = yield* sends(tokenThenWrite(roles("c1"), "c1", (send) => Effect.provideService(send, Admitted, { claim: "stand-in", account: "account-a" })));
        return { one, pages, lookup, lists, write };
      }).pipe(Effect.provideService(SessionExecutor, origin.executor)),
    );
    expect(results).toEqual({
      one: { sends: 1, failed: "ok" },
      pages: { sends: 3, failed: "ok" },
      lookup: { sends: 2, failed: "ok" },
      lists: [
        { sends: 1, failed: "ok" },
        { sends: 2, failed: "ok" },
        { sends: 3, failed: "ok" },
        { sends: 1, failed: "failed" },
      ],
      write: { sends: 3, failed: "ok" },
    });
    expect(origin.mutations()).toBe(1);
  });

  test("tokenThenWrite compares the live key before the marker: a mismatch sends no write and releases the claim as not_sent", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const origin = makeOrigin(answer);
              const budget = budgetOf();
              const attempt = (target: string) =>
                Effect.gen(function* () {
                  const entry = yield* journal.admit(budget, writeOf({ identity: target }));
                  return yield* tokenThenWrite(roles(target), "c1", (send) => journal.handoff(entry.claim.id, send)).pipe(
                    Effect.as("sent"),
                    Effect.catchTag("TargetMismatch", () => Effect.as(journal.release(entry.claim.id, "platformRefused"), "released")),
                  );
                }).pipe(Effect.provideService(SessionExecutor, origin.executor));
              expect(yield* attempt("c2")).toBe("released");
              expect(origin.mutations()).toBe(0);
              expect((yield* journal.claims).map(({ state, outcome }) => [state, outcome])).toEqual([["released", "not_sent"]]);
              expect(yield* journal.balances("account-a", budget, { class: "message", route: "send" })).toMatchObject({ class: { spent: 0 }, route: { spent: 0 }, day: { spent: 0 } });
              expect(yield* attempt("c1")).toBe("sent");
              expect(origin.mutations()).toBe(1);
            }),
          { generation: "fresh" },
        ),
      ),
    );
  });
});
