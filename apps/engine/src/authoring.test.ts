import { describe, expect, test } from "bun:test";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { profileOf, scopeOf } from "@ownmcp.dev/core/grant";
import { type Context, Effect, Logger, Result } from "effect";
import { fixedPorts } from "../../../fixtures/site/ports.ts";
import { authoringIn, storedOf } from "../test/authoring-engine.ts";
import { scratch } from "../test/harness.ts";
import { integration, scriptedLease } from "../test/platform-engine.ts";
import { enrolmentWith, grantedIn, joinedIn, until } from "../test/registered-accounts.ts";
import { AccountData } from "./account-data.ts";
import { AccountTurns } from "./account-turns.ts";
import { inventory } from "./accounts.ts";
import { type Accounts, type PlatformTools } from "./admission.ts";
import { Authoring } from "./authoring.ts";
import { deleteCaptures } from "./capture-actions.ts";
import { Mirror } from "./daemon.ts";
import type { RecordingLease } from "./dispatch.ts";
import { EventAuthority } from "./events/authority.ts";
import { DispatchJournal } from "./platform.ts";
import { actingAs, owner, Principal, Profiles, stdio } from "./profiles.ts";

const origin = `http://127.0.0.1:${fixedPorts.origin}`;
const website = "https://shop.example/";

const empty: RecordingLease = {
  tab: () => Effect.never,
  doubt: Effect.undefined,
  doubted: Effect.void,
  answers: () => Effect.succeed({ reports: new Map(), isSameSignIn: true }),
  show: () => Effect.never,
  holdsSignIn: Effect.succeed(false),
};

type Services = Effect.Success<ReturnType<typeof authoringIn>> extends Context.Context<infer R> ? R : never;

const assistant = actingAs("default");

const world = async (label: string, count = 1) => {
  const root = scratch(`authoring-${label}`);
  const accounts = await joinedIn(root, count);
  grantedIn(root, Object.fromEntries(accounts.map((account) => [account, "readWrite"])));
  const lease = { ...scriptedLease(() => Effect.never).lease, recording: () => Effect.succeed(empty), siteRecording: () => Effect.succeed(empty) };
  const run = <A, E>(use: Effect.Effect<A, E, Services>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(authoringIn(root, enrolmentWith(lease), [origin]), (services) => Effect.provideContext(use, services))).pipe(Effect.provide(Logger.layer([]))));
  return { account: accounts[0] ?? "", other: accounts[1] ?? "", root, run };
};

const regranted = (change: (grant: Grant) => Grant) =>
  Effect.gen(function* () {
    const { access, save } = yield* Profiles;
    const services = yield* Effect.context<Accounts | PlatformTools>();
    const { grant, revision } = yield* access(stdio("default"));
    yield* save({ grant: change(grant), expectedRevision: revision, edit: { accepted: [], removed: [] } }, Effect.provideContext(inventory, services));
  });

const withEntry = (account: string, part: Partial<Pick<Grant["entries"][number], "level" | "exceptions">>) => (grant: Grant): Grant => ({ ...grant, entries: grant.entries.map((entry) => (entry.kind === "account" && entry.account === account ? { ...entry, ...part } : entry)) });

const ends = {
  "the account is paused": [(account: string) => Effect.flatMap(AccountTurns, ({ pause }) => pause(account)), "The account was paused.", "accountPaused"],
  "the account is disconnected": [(account: string) => Effect.flatMap(AccountTurns, ({ disconnect }) => disconnect(account)), "The account was disconnected.", "accountDisconnected"],
  "the access goes down to reading": [(account: string) => regranted(withEntry(account, { level: "read" })), "The access of this assistant to the account was lowered.", "accessLost"],
  "a changing tool is turned off": [(account: string) => regranted(withEntry(account, { exceptions: ["send_message"] })), "The access of this assistant to the account was lowered.", "accessLost"],
} as const;

describe("a recording in an account", () => {
  for (const [what, [change, reason, cause]] of Object.entries(ends))
    test(`ends when ${what}, and says so`, async () => {
      const { account, run } = await world("ends");
      const answer = await run(
        Effect.gen(function* () {
          const authoring = yield* Authoring;
          const id = yield* authoring.start(assistant, { account, address: `${origin}/`, tasks: [] });
          yield* change(account);
          const stored = Effect.map(storedOf({ _tag: "Account", account }), (rows) => rows.find((row) => row.id === id));
          const services = yield* Effect.context<Mirror>();
          yield* Effect.promise(() => until(async () => (await Effect.runPromise(Effect.provideContext(stored, services)))?.state !== "open"));
          const next = yield* Effect.flip(authoring.end(assistant, id));
          const again = yield* Effect.result(authoring.start(assistant, { account, address: `${origin}/`, tasks: [] }));
          return { stored: yield* stored, next, again: again._tag };
        }),
      );
      expect(answer).toMatchObject({ stored: { state: "interrupted", cause, reason, website: new URL(origin).host }, next: { _tag: "RecordingOver", ended: { reason } }, again: "Failure" });
    });

  test("goes on when a reading tool is turned off, when another account is paused and when its integration gets other tools", async () => {
    const { account, other, run } = await world("stays", 2);
    const answer = await run(
      Effect.gen(function* () {
        const authoring = yield* Authoring;
        const id = yield* authoring.start(assistant, { account, address: `${origin}/`, tasks: [] });
        yield* regranted(withEntry(account, { exceptions: ["whoami"] }));
        yield* Effect.flatMap(AccountTurns, ({ pause }) => pause(other));
        yield* Effect.flatMap(EventAuthority, ({ change }) => change<void, never>("every", () => [{ _tag: "ToolsChanged", integration }])(Effect.void));
        yield* Effect.sleep("50 millis");
        return yield* authoring.end(assistant, id);
      }),
    );
    expect(answer).toMatchObject({ state: "done", reason: "Task done." });
  });

  test("starts only with the right to write, with every changing tool on, and at an address of its integration", async () => {
    const { account, run } = await world("rights");
    const answer = await run(
      Effect.gen(function* () {
        const authoring = yield* Authoring;
        const refusal = (place: Parameters<typeof authoring.start>[1]) => Effect.map(Effect.flip(authoring.start(assistant, { ...place })), (failure) => failure);
        const mailbox = yield* refusal({ account, address: "https://mail.example/", tasks: [] });
        const withoutAccount = yield* refusal({ address: `${origin}/home`, tasks: [] });
        yield* regranted(withEntry(account, { level: "read" }));
        const reading = yield* refusal({ account, address: `${origin}/`, tasks: [] });
        yield* regranted(withEntry(account, { level: "readWrite", exceptions: ["send_message"] }));
        const toolOff = yield* refusal({ account, address: `${origin}/`, tasks: [] });
        return { mailbox, withoutAccount, reading, toolOff };
      }),
    );
    expect(answer).toMatchObject({ mailbox: { _tag: "AddressClosed" }, withoutAccount: { _tag: "AccountNeeded", accounts: [account] }, reading: { _tag: "GrantDenied" }, toolOff: { _tag: "GrantDenied" } });
  });
});

describe("a recording of a website without an account", () => {
  test("goes on while the access to accounts changes, and a second assistant finds nothing of it", async () => {
    const { account, run } = await world("website");
    const answer = await run(
      Effect.gen(function* () {
        const authoring = yield* Authoring;
        const id = yield* authoring.start(assistant, { address: website, tasks: [] });
        yield* regranted(withEntry(account, { level: "read" }));
        yield* Effect.sleep("50 millis");
        const stranger = yield* Effect.flip(authoring.end(actingAs("other"), id));
        return { stranger, end: yield* authoring.end(assistant, id) };
      }),
    );
    expect(answer).toMatchObject({ stranger: { _tag: "RecordingUnknown" }, end: { state: "done" } });
  });
});

const inJournal = Effect.flatMap(DispatchJournal, ({ use }) => use((journal) => journal.recordedAccounts));

const inShop = { _tag: "Site", site: "shop.example", profile: scopeOf(Result.getOrThrow(profileOf("default"))) } as const;

describe("the record of a recording", () => {
  test("is gone from both stores once the person deletes the recordings of its website, and the open recording says so", async () => {
    const { run } = await world("deleted");
    const answer = await run(
      Effect.gen(function* () {
        const authoring = yield* Authoring;
        const id = yield* authoring.start(assistant, { address: website, tasks: ["Order a cable", "Cancel an order"] });
        const before = { rows: yield* storedOf(inShop), steps: (yield* inJournal).length };
        const { deletion } = yield* Effect.provideService(deleteCaptures({ site: "shop.example" }), Principal, owner);
        const over = yield* Effect.flip(authoring.end(assistant, id));
        return { before, deletion, over, after: { rows: yield* storedOf(inShop), steps: yield* inJournal } };
      }),
    );
    expect(answer).toMatchObject({
      before: { rows: [{ profile: inShop.profile, website: "shop.example", tasks: ["Order a cable", "Cancel an order"], state: "open" }], steps: 1 },
      deletion: { result: "erased" },
      over: { _tag: "RecordingOver", ended: { state: "interrupted", cause: "closed", reason: "The recording was deleted." } },
      after: { rows: [], steps: [] },
    });
  });

  test("leaves the journal at the next start when OwnMCP stopped between the two stores", async () => {
    const { run } = await world("swept");
    const left = await run(
      Effect.gen(function* () {
        const authoring = yield* Authoring;
        yield* authoring.end(assistant, yield* authoring.start(assistant, { address: website, tasks: [] }));
        yield* authoring.end(assistant, yield* authoring.start(assistant, { address: "https://books.example/", tasks: [] }));
        yield* Effect.flatMap(AccountData, ({ eraseCaptures }) => eraseCaptures(inShop));
        return yield* inJournal;
      }),
    );
    const after = await run(
      Effect.gen(function* () {
        const services = yield* Effect.context<DispatchJournal>();
        yield* Effect.promise(() => until(async () => (await Effect.runPromise(Effect.provideContext(inJournal, services))).length < 2));
        return yield* inJournal;
      }),
    );
    expect([left.length, after.length]).toEqual([2, 1]);
    expect(left).toContain(after[0] ?? "");
  });

  test("keeps what an account sent at the next start, also when the account has no recording", async () => {
    const { account, run } = await world("sent");
    const day = () => ({ start: 0, end: Number.MAX_SAFE_INTEGER });
    const roomy = { classLimit: 9, classWindow: day, routeLimit: 9, dayLimit: 9, dayWindow: day };
    const before = await run(
      Effect.flatMap(DispatchJournal, ({ use }) =>
        use((journal) =>
          Effect.gen(function* () {
            const { claim } = yield* journal.admit(roomy, { account, scope: inShop.profile, tool: "send_message", operation: "send", effect: "write", origin, class: "send", route: "/send", weight: 1, requests: 1, identity: "m-1", intent: "say-1" });
            yield* journal.handoff(claim.id, Effect.void);
            yield* journal.settle(claim.id, { outcome: "committed", value: { text: "Lunch" } }, "succeeded");
            return yield* journal.writesOf({ limit: 5 });
          }),
        ),
      ),
    );
    const after = await run(Effect.andThen(Effect.flatMap(Authoring, ({ start }) => start(assistant, { address: website, tasks: [] })), Effect.flatMap(DispatchJournal, ({ use }) => use((journal) => journal.writesOf({ limit: 5 })))));
    expect(before.writes).toHaveLength(1);
    expect(after.writes).toEqual(before.writes);
  });

  test("settles a step whose end OwnMCP missed before the next recording starts", async () => {
    const { run } = await world("settled");
    const pending = Effect.flatMap(DispatchJournal, ({ use }) => use((journal) => journal.pendingCaptures));
    const before = await run(
      Effect.scoped(Effect.gen(function* () {
        const id = yield* Effect.flatMap(Authoring, ({ start }) => start(assistant, { address: website, tasks: [] }));
        const { captures } = yield* Effect.flatMap(Mirror, ({ ensure }) => ensure);
        const capture = yield* captures.openIn(inShop, id, { purpose: "externalMutation" });
        const [account = ""] = yield* inJournal;
        const step = { account, scope: inShop.profile, session: id, after: id, tool: "author_click", fingerprint: "f" } as const;
        yield* Effect.flatMap(DispatchJournal, ({ use }) => use((journal) => journal.markAction("018f0000-0000-7000-8000-000000000001", step, { origin: account, capture: capture.id, invalidates: [] })));
        return (yield* pending).length;
      })),
    );
    const after = await run(Effect.andThen(Effect.flatMap(Authoring, ({ start }) => start(assistant, { address: website, tasks: [] })), pending));
    expect([before, after]).toEqual([1, []]);
  });

  test("says that OwnMCP stopped when it was open at that moment, and the website is free again", async () => {
    const { run } = await world("stopped");
    const id = await run(Effect.flatMap(Authoring, ({ start }) => start(assistant, { address: website, tasks: [] })));
    const answer = await run(
      Effect.gen(function* () {
        const authoring = yield* Authoring;
        const again = yield* authoring.start(assistant, { address: website, tasks: [] });
        return { rows: yield* storedOf(inShop), again };
      }),
    );
    expect(answer.rows).toMatchObject([{ id, state: "interrupted", cause: "stopped", reason: "OwnMCP stopped." }, { id: answer.again, state: "open" }]);
  });
});
