import { describe, expect, test } from "bun:test";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { type Context, Effect, Logger } from "effect";
import { authoringIn, recordedEnds } from "../test/authoring-engine.ts";
import { scratch } from "../test/harness.ts";
import { integration, scriptedLease } from "../test/platform-engine.ts";
import { enrolmentWith, grantedIn, joinedIn, until } from "../test/registered-accounts.ts";
import { AccountTurns } from "./account-turns.ts";
import { inventory } from "./accounts.ts";
import { type Accounts, type PlatformTools } from "./admission.ts";
import { Authoring } from "./authoring.ts";
import type { RecordingLease } from "./dispatch.ts";
import { EventAuthority } from "./events/authority.ts";
import { actingAs, Profiles, stdio } from "./profiles.ts";

const origin = "http://127.0.0.1:8787";
const website = "https://shop.example/";

const empty: RecordingLease = {
  tab: () => Effect.never,
  reports: () => Effect.succeed(new Map()),
  show: () => Effect.never,
  holdsSignIn: Effect.succeed(false),
};

type Services = Effect.Success<ReturnType<typeof authoringIn>> extends Context.Context<infer R> ? R : never;

const assistant = actingAs("default");

const world = async (label: string, count = 1) => {
  const root = scratch(`authoring-${label}`);
  const accounts = await joinedIn(root, count);
  grantedIn(root, Object.fromEntries(accounts.map((account) => [account, "readWrite"])));
  const { ends, store } = recordedEnds();
  const lease = { ...scriptedLease(() => Effect.never).lease, recording: () => Effect.succeed(empty), siteRecording: () => Effect.succeed(empty) };
  const run = <A, E>(use: Effect.Effect<A, E, Services>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(authoringIn(root, enrolmentWith(lease), store, [origin]), (services) => Effect.provideContext(use, services))).pipe(Effect.provide(Logger.layer([]))));
  return { account: accounts[0] ?? "", other: accounts[1] ?? "", ends, run };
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
  "the account is paused": [(account: string) => Effect.flatMap(AccountTurns, ({ pause }) => pause(account)), "The account was paused."],
  "the account is disconnected": [(account: string) => Effect.flatMap(AccountTurns, ({ disconnect }) => disconnect(account)), "The account was disconnected."],
  "the access goes down to reading": [(account: string) => regranted(withEntry(account, { level: "read" })), "The access of this assistant to the account was lowered."],
  "a changing tool is turned off": [(account: string) => regranted(withEntry(account, { exceptions: ["send_message"] })), "The access of this assistant to the account was lowered."],
} as const;

describe("a recording in an account", () => {
  for (const [what, [change, reason]] of Object.entries(ends))
    test(`ends when ${what}, and says so`, async () => {
      const { account, ends, run } = await world("ends");
      const answer = await run(
        Effect.gen(function* () {
          const authoring = yield* Authoring;
          const id = yield* authoring.start(assistant, { account, address: `${origin}/`, tasks: [] });
          yield* change(account);
          yield* Effect.promise(() => until(async () => ends.has(id)));
          const next = yield* Effect.flip(authoring.end(assistant, id));
          const again = yield* Effect.result(authoring.start(assistant, { account, address: `${origin}/`, tasks: [] }));
          return { stored: ends.get(id), next, again: again._tag };
        }),
      );
      expect(answer).toMatchObject({ stored: { state: "interrupted", reason }, next: { _tag: "RecordingOver", ended: { reason } }, again: "Failure" });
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
