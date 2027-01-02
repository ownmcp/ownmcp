import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import { Effect, Layer, Result, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { Digest } from "effect/crypto";
import { type Edit, people, written } from "../../format/test/people.ts";
import { makeDispatcher, settingsOf } from "../dispatcher.ts";
import { type Executor, type ExecutorFailure, ExecutorLease, fixedLease, ReplyLost, SessionUnavailable, type SessionReply, type SessionRequest } from "../executor.ts";
import { profileOf, scopeOf } from "../grant.ts";
import type { Journal } from "../journal.ts";
import { compileRecipe, type RecipeContext } from "../recipe.ts";
import type { Presses } from "../page-press.ts";
import { layerZones } from "../schedule.ts";
import { always, fencedBy, grantedFor, session } from "./dispatch.ts";
import { runAt, withJournal } from "./journal-store.ts";

type Json = Schema.Json;
export type Input = { readonly [name: string]: Json };
export type Reply = "arrives" | "arrives unseen" | "is lost on the way" | "hangs" | "finds no browser" | "is refused" | number | Promise<void>;

export const second = 1_000;
export const minute = 60 * second;
const { tools, presses, limits } = written();
const wide = { ...limits, classes: { ...limits.classes, reads: { window: "utcDay", recommended: 90, maximum: 100 }, changes: { window: "utcDay", recommended: 50, maximum: 100 } }, routes: { page: { perMinute: 60 }, api: { perMinute: 60 } } };
const namesIn = (kept: ReadonlyArray<string>, all: { readonly [name: string]: unknown } | undefined) => Object.fromEntries(Object.entries(all ?? {}).filter(([name]) => kept.includes(name)));
const context: RecipeContext = { account: "a", device: "d", generation: 1, subject: "m-0" };

export const pat = { id: "pat", member: "m-7", name: "Pat  Ray", relation: "NONE" };
const own = { id: "m-0", first: "Own", last: "Person" };
const conversation = { id: "c-1", group: false, title: null, people: [own, { id: "m-7", first: "Pat", last: "Ray" }] };
const group = { id: "c-2", group: true, title: "Lunch", people: [own, { id: "m-7", first: "Pat", last: "Ray" }, { id: "m-8", first: "Ada", last: "Test" }] };
const invitation = { id: "pat", name: "Pat Ray", invitation: "i-1", secret: "s-1" };

export const makeSite = (presses?: Presses) => {
  const sent: Array<{ readonly path: string; readonly body: Input; readonly exclusive: boolean; readonly at: number }> = [];
  const replies: Reply[] = [];
  const onRead: Array<() => void> = [];
  const answers: { [path: string]: Json } = { "/api/people/pat": pat, "/api/conversations/c-1": conversation, "/api/conversations/c-2": group, "/api/invitations": { elements: [invitation] } };
  let reads = 0;
  const replied = (body: Json, status = 200): SessionReply => ({ status, headers: {}, body: JSON.stringify(body) });
  const resultOf = ({ pathname, searchParams }: URL, body: Input): SessionReply => {
    if (pathname === "/api/invitations/i-1") return { status: 200, headers: {}, body: "" };
    if (pathname.startsWith("/api/jobs/")) return replied({ included: [{ dismissed: searchParams.get("action") === "dismiss" }] });
    return replied({ id: "x-1", ...body }, 201);
  };
  const write = (request: SessionRequest): Effect.Effect<SessionReply, ExecutorFailure> =>
    Effect.gen(function* () {
      const reply = replies.shift() ?? "arrives";
      if (reply === "finds no browser") return yield* new SessionUnavailable({ account: "a" });
      const url = new URL(request.url);
      const body = request.body === undefined ? {} : (JSON.parse(request.body) as Input);
      if (reply !== "is lost on the way") sent.push({ path: url.pathname + url.search, body, exclusive: request.subject !== undefined && "exclusive" in request.subject, at: yield* Effect.clockWith((clock) => clock.currentTimeMillis) });
      if (reply === "hangs") return yield* Effect.never;
      if (reply instanceof Promise) yield* Effect.promise(() => reply);
      if (typeof reply === "number") return replied({}, reply);
      if (reply === "is refused") return replied({ sent: false, token: body["token"] ?? null }, 422);
      return reply === "arrives" || reply instanceof Promise ? resultOf(url, body) : yield* new ReplyLost({ operation: request.operation });
    });
  const executor: Executor = {
    prepare: () => Effect.void,
    read: (request) =>
      Effect.sync(() => {
        reads += 1;
        onRead.shift()?.();
        return replied(answers[new URL(request.url).pathname] ?? null);
      }),
    write,
    visits: () => Effect.die("a change opens no page"),
    ...(presses === undefined ? {} : { presses }),
  };
  return { sent, replies, onRead, answers, executor, reads: () => reads };
};

export type Parts = { readonly site: ReturnType<typeof makeSite>; readonly journal: Journal; readonly first: Caller; readonly second: Caller; readonly elsewhere: Caller; readonly withdraw: () => void; readonly waits: (isWaiting: boolean) => void; readonly updated: (...edits: ReadonlyArray<Edit>) => Effect.Effect<Caller, unknown> };

export interface Offered {
  readonly tools: ReadonlyArray<string>;
  readonly presses?: ReadonlyArray<string>;
  readonly reads: ReadonlyArray<string>;
}

export const compiledWith = ({ tools: kept, presses: pressed }: Offered, ...edits: ReadonlyArray<Edit>) =>
  Result.getOrThrow(compileRecipe(people([["tools"], namesIn(kept, tools)], [["presses"], pressed === undefined ? undefined : namesIn(pressed, presses)], [["limits"], wide], ...edits), context));

export const reached = (holds: () => boolean): Effect.Effect<void> => Effect.suspend(() => (holds() ? Effect.void : Effect.andThen(TestClock.withLive(Effect.sleep(1)), reached(holds))));

export type Scratch = <A>(use: (file: string) => Promise<A>) => Promise<A>;

export const assistantsOf = (scratch: Scratch, offered: Offered, pressing?: () => Presses, generation: "fresh" | "retained" = "fresh") => async <A>(use: (parts: Parts) => Effect.Effect<A, unknown>, ...edits: ReadonlyArray<Edit>) => {
  const compiled = compiledWith(offered, ...edits);
  return scratch((file) =>
    runAt(
      withJournal(
        file,
        (journal) => {
          const site = makeSite(pressing?.());
          let level: "readWrite" | "read" = "readWrite";
          let wanted = true;
          const callerFor = (profile: string, granted: ReadonlyArray<string>, account = session.account, { limits, bindings } = compiled) =>
            Effect.gen(function* () {
              const principal = Result.getOrThrow(profileOf(profile));
              const rights = grantedFor(Object.fromEntries(granted.map((name) => [name, offered.reads.includes(name) ? "read" : "write"] as const)));
              const authority = { ...rights, accounts: rights.accounts.map((entry) => ({ ...entry, account })), principal, grant: { ...rights.grant, principal: { entry: "stdio" as const, profile } } };
              const dispatcher = yield* makeDispatcher<never>(journal, settingsOf(limits, always), bindings, { ...session, account, wanted: Effect.sync(() => wanted), scope: scopeOf(principal), authorities: fencedBy(Effect.sync(() => ({ ...authority, grant: { ...authority.grant, selection: { kind: "allAccounts" as const, defaultLevel: level } } }))) });
              return callerOf(dispatcher.dispatch);
            });
          return Effect.gen(function* () {
            const context = yield* Effect.context<Effect.Services<ReturnType<typeof callerFor>>>();
            return yield* use({ site, journal, withdraw: () => void (level = "read"), waits: (isWaiting) => void (wanted = isWaiting), first: yield* callerFor("profile-1", offered.tools), second: yield* callerFor("profile-2", offered.tools.filter((name) => !offered.reads.includes(name))), elsewhere: yield* callerFor("profile-1", offered.tools, "account-b"), updated: (...more) => Effect.provideContext(callerFor("profile-3", offered.tools, session.account, compiledWith(offered, ...edits, ...more)), context) });
          }).pipe(Effect.provideService(ExecutorLease, fixedLease(site.executor)), Effect.provide(Layer.mergeAll(Digest.layerWebCrypto, layerZones)), Effect.scoped);
        },
        { generation },
      ),
    ),
  );
};

export type Outcome = { readonly value: Json; readonly attemptId?: string } | ToolResultError;

const callerOf =
  (dispatch: (call: { readonly tool: string; readonly input: Json }) => Effect.Effect<{ readonly value: Json; readonly attemptId?: string }, ToolResultError>) =>
  (tool: string, input: Input): Effect.Effect<Outcome> =>
    Effect.map(Effect.result(dispatch({ tool, input })), (result) => (Result.isSuccess(result) ? result.success : result.failure));
export type Caller = ReturnType<typeof callerOf>;

export const hello = { person: "pat", name: "Pat Ray", text: "Hello" };
export const answer = { conversation: "c-1", name: "Pat Ray", text: "Hello" };
export const tagOf = (outcome: Outcome): string => ("_tag" in outcome ? outcome._tag : "sent");
export const namedIn = (outcome: Outcome | undefined) => (outcome !== undefined && "attempt" in outcome ? outcome.attempt : "");
export const idOf = (outcome: Outcome) => ("attemptId" in outcome ? (outcome.attemptId ?? "") : "");
export const tokens = ({ sent }: ReturnType<typeof makeSite>) => sent.map(({ body }) => body["token"]);
