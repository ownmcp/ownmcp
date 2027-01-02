import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import { firstConnection } from "@ownmcp.dev/core/account";
import { memoryCustodian } from "@ownmcp.dev/core/redact";
import { Context, Effect, Layer, Logger, Result, Schema } from "effect";
import { Reactivity } from "effect/reactivity";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { every, makeKeys } from "../../../../packages/browser/test/author.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { chainOf, withStore } from "../../../../packages/core/test/author-chain.ts";
import { fencedBy, grantedFor, session } from "../../../../packages/core/test/dispatch.ts";
import { makeCaptures } from "../../../../packages/mirror/capture.ts";
import { Carrier } from "../../../../packages/mirror/carrier.ts";
import { Credentials } from "../../../../packages/mirror/credential.ts";
import { openFence } from "../../../../packages/mirror/test/lifetime-support.ts";
import { carrier, fixedGrowth } from "../../../../packages/mirror/test/support.ts";
import { AccountRegistry, unreadRegistry } from "../../src/accounts.ts";
import { type AuthorParts, makeAuthor, type Recognized, toolOf } from "../../src/author.ts";
import { AccountLease } from "../../src/dispatch.ts";
import type { Instrument } from "../../src/lease.ts";
import type { Ended } from "../../src/recordings.ts";
import { chromeEnrolment, enrolled, sourceWith } from "../platform-engine.ts";

const roots: Array<string> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeOnceReleased(root);
});

const temporary = () => {
  const root = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-author-"));
  roots.push(root);
  return root;
};

const account = "a";

const rights = { ...grantedFor(Object.fromEntries([...every].map((action) => [toolOf(action), "write" as const]))), accounts: [{ kind: "account" as const, account, integration: "fixture" }] };

const Targets = Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String })) }));
const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

const signedInAs = (chrome: Generation, person: string) =>
  Effect.gen(function* () {
    const { targetInfos } = yield* Effect.flatMap(chrome.call("Target.getTargets", {}), Targets);
    const page = targetInfos.find(({ type }) => type === "page");
    if (page === undefined) return yield* Effect.die(new Error("The window shows no page."));
    const { sessionId } = yield* Effect.flatMap(chrome.call("Target.attachToTarget", { targetId: page.targetId, flatten: true }), Attached);
    yield* chrome.call("Runtime.evaluate", { expression: `fetch("/session", { method: "POST", body: JSON.stringify({ account: "${person}" }) }).then(({ status }) => status)`, awaitPromise: true }, sessionId);
  });

const recording = (more: { readonly signedOut?: boolean; readonly alsoOpens?: boolean } = {}) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const root = temporary();
    const started: Array<Generation> = [];
    const instrument: Instrument = (_, chrome) => Effect.as(Effect.sync(() => started.push(chrome)), chrome);
    const one = enrolled(account);
    const known = Effect.sync(() => [{ account, integration: one.integration, number: 1, placement: "device" as const, held: { ...firstConnection, signedOut: more.signedOut === true } }]);
    const { enrolment } = chromeEnrolment(root, sourceWith([one]), instrument);
    const lease = Context.get(yield* Layer.build(Layer.provide(enrolment, Layer.succeed(AccountRegistry)({ ...unreadRegistry, known }))), AccountLease);
    return { site, root, started, lease };
  });

const authored = <A, E>(
  use: (given: {
    readonly site: FixtureSite["Service"];
    readonly started: ReadonlyArray<Generation>;
    readonly act: (input: AuthorInput) => Effect.Effect<Record<string, unknown>>;
    readonly id: string;
    readonly show: Effect.Effect<unknown, unknown>;
    readonly end: Effect.Effect<Ended, unknown>;
    readonly captured: Effect.Effect<ReadonlyArray<string>, unknown>;
  }) => Effect.Effect<A, E>,
  more: Parameters<typeof recording>[0] = {},
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { site, root, started, lease } = yield* recording(more);
        return yield* withStore(
          path.join(root, "journal.db"),
          (journal) =>
            Effect.gen(function* () {
              const fence = yield* openFence(root, "fresh");
              const growth = yield* fixedGrowth([root], 2 ** 40);
              const captures = yield* makeCaptures({ directory: path.join(root, "capture"), fence, growth });
              yield* captures.recover;
              const owner = { _tag: "Account", account } as const;
              const scope = session.scope;
              const opened: Array<string> = [];
              const parts: AuthorParts<unknown> = {
                rows: {
                  begin: () => journal.openSession({ account, scope }),
                  end: (owner, id) => journal.endSession(owner, id),
                  unended: Effect.succeed([]),
                },
                store: { openIn: (_, __, opening) => Effect.tap(captures.open(owner, opening), ({ id }) => Effect.sync(() => opened.push(id))), step: () => Effect.void },
                leaseOf: (held) => lease.recording(held),
                originsOf: () => Effect.succeed(new Set(more.alsoOpens === true ? [site.origin, site.secondOrigin] : [site.origin])),
                named: Effect.succeed(new Set([site.origin, site.secondOrigin])),
                recognized: (_, reports) =>
                  Effect.sync((): Recognized => {
                    const report = reports.get(site.origin);
                    return report?._tag !== "Subject" ? "unknown" : report.subject === account ? "own" : "other";
                  }),
                required: ["accounts"],
                custodiansOf: () => Effect.succeed([memoryCustodian("accounts", [])]),
                offered: every,
                isOpen: (held, id) => journal.isSessionOpen(held, id),
                cools: (held, cooldown) => journal.coolDown(held, site.origin, cooldown),
              };
              const author = yield* makeAuthor(parts);
              const chain = yield* chainOf(journal, { ...session, account, authorities: fencedBy(Effect.succeed(rights)) });
              const id = yield* author.start({ author: { scope, chain, allows: () => Effect.succeed(true) }, account, address: `${site.origin}/`, tasks: ["Save a note"] });
              return yield* use({
                site,
                started,
                id,
                act: (input) => Effect.map(Effect.result(author.act(scope, id, input)), (answer): Record<string, unknown> => (Result.isSuccess(answer) ? { ...answer.success } : { ...answer.failure })),
                show: author.show(scope, id),
                end: author.end(scope, id),
                captured: Effect.map(Effect.forEach(opened, (capture) => captures.read(owner, capture)), (kept) => kept.flatMap((entries) => (entries ?? []).map(({ detail }) => JSON.stringify(detail)))),
              });
            }).pipe(Effect.provideService(Credentials, makeKeys().service), Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)),
          { generation: "fresh" },
        );
      }),
    ).pipe(Effect.provide(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])))),
  );

const idOf = (answer: Record<string, unknown>) => String(answer["id"]);

const seenIn = ({ outcome, cause, standing, address, closed, line, next }: Record<string, unknown>) => ({
  ...(outcome === undefined ? { cause: (cause as { readonly _tag: string })._tag, next: (next as { readonly kind: string }).kind } : { outcome }),
  ...(standing === undefined ? {} : { standing }),
  ...(address === undefined ? {} : { at: new URL(String(address)).pathname }),
  ...(closed === undefined ? {} : { closed: (closed as ReadonlyArray<string>).map((each) => new URL(each).pathname) }),
  line,
});

describe("a recording of an account", () => {
  test("opens, types, clicks and follows a link in one tab, records each page once, keeps its tab when an address is closed, and names the text that is gone", async () => {
    const seen = await authored(({ site, id, act, end, captured }) =>
      Effect.gen(function* () {
        const before = (yield* site.count("page")).requests;
        const early = yield* act({ action: "click", after: id, target: { role: "button", name: "Save" } });
        const opened = yield* act({ action: "navigate", after: id, address: `${site.origin}/controls` });
        const typed = yield* act({ action: "type", after: idOf(opened), target: { role: "textbox", name: "Note" }, text: "Tamsin" });
        const saved = yield* act({ action: "click", after: idOf(typed), target: { role: "button", name: "Save" } });
        const closed = yield* act({ action: "navigate", after: idOf(saved), address: `${site.secondOrigin}/landing` });
        const followed = yield* act({ action: "click", after: idOf(saved), target: { role: "link", name: "Next" } });
        const pages = (yield* site.count("page")).requests - before;
        const requests = (yield* captured).filter((entry) => entry.includes("/controls/saved")).length;
        return { answers: [early, opened, typed, saved, closed, followed].map(seenIn), pages, recorded: requests > 0, second: yield* site.secondOriginRequests, effects: (yield* site.count("saved")).effects, ended: yield* end };
      }),
    );
    expect(seen).toEqual({
      answers: [
        { cause: "SessionUnavailable", next: "navigate", line: 1 },
        { outcome: "navigated", standing: "signedOut", at: "/controls", line: 2 },
        { outcome: "delivered", standing: "signedOut", at: "/controls", line: 3 },
        { outcome: "delivered", standing: "signedOut", at: "/controls", line: 4 },
        { cause: "OriginDenied", next: "correct_input", standing: "signedOut", at: "/controls", closed: ["/landing"], line: 5 },
        { outcome: "delivered", standing: "signedOut", at: "/next", line: 6 },
      ],
      pages: 2,
      recorded: true,
      second: 0,
      effects: 1,
      ended: { state: "done", reason: "Task done.", at: expect.any(Number), last: { id: expect.any(String), action: expect.stringContaining("click link"), at: expect.any(Number), answer: "delivered" }, lost: "Text that was typed and not sent is gone." },
    });
  }, 120_000);

  test("goes on in a new tab after Chrome is gone, and in another one for another origin that it may open", async () => {
    const seen = await authored(
      ({ site, started, id, act, end }) =>
        Effect.gen(function* () {
          const first = yield* act({ action: "navigate", after: id, address: `${site.origin}/home` });
          process.kill(started[0]?.pid ?? 0, "SIGKILL");
          yield* Effect.sleep("1 second");
          const gone = yield* act({ action: "click", after: idOf(first), target: { role: "link", name: "Next" } });
          const again = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
          const other = yield* act({ action: "navigate", after: idOf(again), address: `${site.secondOrigin}/landing` });
          const replayed = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
          const still = yield* act({ action: "snapshot" });
          yield* end;
          return { answers: [first, gone, again, other, still].map(seenIn).map(({ line: _, standing: __, ...rest }) => rest), isReplayed: idOf(replayed) === idOf(again), starts: started.length };
        }),
      { alsoOpens: true },
    );
    expect(seen).toEqual({
      answers: [{ outcome: "navigated", at: "/home" }, { cause: "SessionUnavailable", next: "navigate" }, { outcome: "navigated", at: "/next" }, { outcome: "navigated", at: "/landing" }, { outcome: "observed", at: "/landing" }],
      isReplayed: true,
      starts: 2,
    });
  }, 120_000);

  for (const person of ["a", "b"] as const)
    test(`lets the person sign in at its address while the account is marked as signed out, and ${person === account ? "goes on" : "refuses another person"}: ${person}`, async () => {
      const seen = await authored(
        ({ site, started, id, act, show, end }) =>
          Effect.gen(function* () {
            const first = yield* act({ action: "navigate", after: id, address: `${site.origin}/home` });
            yield* show;
            const during = yield* act({ action: "snapshot" });
            const window = started[1];
            if (window === undefined) return yield* Effect.die(new Error("No window opened."));
            yield* signedInAs(window, person);
            const before = (yield* site.count("page")).requests;
            yield* Effect.ignore(window.call("Browser.close", {}));
            yield* Effect.exit(window.ended);
            yield* Effect.sleep("500 millis");
            const next = yield* act({ action: "navigate", after: idOf(first), address: `${site.origin}/next` });
            const nextPages = (yield* site.count("page")).requests - before;
            yield* end;
            return { answers: [first, during, next].map(seenIn), nextPages };
          }),
        { signedOut: true },
      );
      expect(seen).toEqual({
        answers: [
          { outcome: "navigated", standing: "signedOut", at: "/home", line: 1 },
          { cause: "SessionUnavailable", next: "navigate", line: 2 },
          person === account ? { outcome: "navigated", standing: "signedIn", at: "/next", line: 3 } : { cause: "SessionChanged", next: "sign_in_again", line: 3 },
        ],
        nextPages: person === account ? 1 : 0,
      });
    }, 120_000);
});
