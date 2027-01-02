import { type AppChromeTab, bindAppChromeTab } from "@ownmcp.dev/browser/executor";
import type { Event, Generation } from "@ownmcp.dev/browser/supervisor";
import { type Executor, type SessionRequest, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { compileRecipe } from "@ownmcp.dev/core/recipe";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Effect, Layer, Option, PubSub, Result } from "effect";
import { inPage, type PageOutcome, type PageRequest } from "../../../packages/browser/page.ts";
import { AccountRegistry, AccountSource, Recipes } from "../src/accounts.ts";
import { Candidates } from "../src/candidates.ts";
import { AccountLease, noPause } from "../src/dispatch.ts";
import { reported } from "../src/identity.ts";
import { askedBeside } from "../src/sign-in-check.ts";
import { signInOrigin } from "../src/sign-in-finding.ts";
import { watchingAt } from "../src/witness.ts";
import { scriptedBrowser } from "./connect-engine.ts";
import { signedInAs } from "./saved-accounts.ts";

export type PageAnswer = { readonly status: number; readonly body?: string; readonly headers?: Readonly<Record<string, string>> } | { readonly redirect: string } | { readonly lost: string } | { readonly cookie: string; readonly header: string };

type Running = { readonly tabs: ReadonlyMap<string, AppChromeTab>; readonly subjects: ReadonlyMap<string, string | undefined> };

const keyOf = (request: Pick<SessionRequest, "method" | "url">, origin: string) => `${request.method} ${new URL(request.url, origin).href}`;

export const probedBrowser = (root: string, recipe: CompiledRecipe) => {
  const scripted = scriptedBrowser(root);
  const probed = signInOrigin(recipe);
  const requests: Array<string> = [];
  const script: { probe?: Effect.Effect<PageAnswer | undefined> | undefined; otherProbe?: PageAnswer | undefined; reply?: ((operation: string) => PageAnswer | undefined) | undefined; cookies: Array<{ readonly name: string; readonly httpOnly: boolean }> } = { cookies: [] };
  const known = new Map<string, SessionRequest>();
  const running = new Map<string, Running>();
  let [starts, rests, tabsBeside] = [0, 0, 0];

  const pageAt = (origin: string, folder: string) =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<Event>();
      const outcomeOf = (request: PageRequest, answer: PageAnswer): Effect.Effect<PageOutcome> => {
        if ("cookie" in answer) return Effect.succeed({ kind: "cookie", name: answer.cookie, header: answer.header, url: request.url });
        requests.push(`${request.method} ${origin === probed ? "" : origin}${new URL(request.url).pathname}`);
        if ("status" in answer) return Effect.succeed({ kind: "reply", status: answer.status, headers: answer.headers ?? {}, body: answer.body ?? "{}" });
        if ("lost" in answer) return Effect.succeed({ kind: "failed", message: answer.lost });
        const to = new URL(answer.redirect, origin).href;
        return Effect.as(PubSub.publish(events, { method: "Network.requestWillBeSent", sessionId: "s", params: { request: { url: to }, redirectResponse: { url: request.url, status: 302 } } }), { kind: "redirected" });
      };
      const signedIn = Effect.sync((): PageAnswer => {
        const person = signedInAs(root, folder);
        return person === undefined ? { status: 401 } : { status: 200, body: JSON.stringify({ account: { id: person, name: person } }) };
      });
      const evaluated = (request: PageRequest) =>
        Effect.gen(function* () {
          if (!request.send) return { kind: "ready" } satisfies PageOutcome;
          const { pathname } = new URL(request.url);
          if (pathname === "/session") return yield* outcomeOf(request, (origin === probed ? yield* script.probe ?? Effect.succeed(undefined) : script.otherProbe) ?? (yield* signedIn));
          const asked = known.get(keyOf(request, origin));
          if (asked === undefined) return yield* Effect.die(new Error(`No call asked for ${request.method} ${request.url}.`));
          const given = script.reply?.(asked.operation);
          if (given !== undefined) return yield* outcomeOf(request, given);
          const { status, body } = yield* Effect.orDie(scripted.site.executor.read({ ...asked, account: signedInAs(root, folder) ?? "" }));
          return yield* outcomeOf(request, { status, body });
        });
      const generation: Generation = {
        connection: {},
        pid: 1,
        directory: `double ${starts}`,
        crashDumps: "double",
        version: { product: "Chrome/0", revision: "0", protocolVersion: "1.3" },
        ended: Effect.never,
        stopped: Effect.never,
        events: PubSub.subscribe(events),
        call: (method, params) =>
          Effect.suspend(() => {
            switch (method) {
              case "Target.attachToTarget":
                return Effect.succeed({ sessionId: "s" });
              case "Target.getTargetInfo":
                return Effect.succeed({ targetInfo: { targetId: "t", type: "page" } });
              case "Page.getFrameTree":
                return Effect.succeed({ frameTree: { frame: { id: "f", loaderId: "l", url: `${origin}/` } } });
              case "Page.createIsolatedWorld":
                return Effect.succeed({ executionContextId: 1 });
              case "Network.getCookies":
                return Effect.succeed({ cookies: script.cookies });
              case "Runtime.evaluate": {
                const expression = String(Reflect.get(params ?? {}, "expression"));
                if (!expression.includes(inPage.toString())) return Effect.succeed({ result: { value: true } });
                const [, request]: [string, PageRequest] = JSON.parse(`[${expression.slice(expression.lastIndexOf(")(") + 2, -1)}]`);
                return Effect.map(evaluated(request), (value) => ({ result: { value } }));
              }
              default:
                return Effect.succeed({});
            }
          }),
      };
      return generation;
    });

  const lease = Layer.effect(AccountLease)(
    Effect.gen(function* () {
      const inner = yield* AccountLease;
      const source = yield* AccountSource;
      const candidates = yield* Candidates;
      const registry = yield* AccountRegistry;
      const recipes = yield* Recipes;
      running.clear();
      const heldOf = (account: string) =>
        Effect.gen(function* () {
          const held = [...(yield* source.current), ...(yield* candidates.current)].find((one) => one.account === account);
          return held?.folder === undefined ? yield* new SessionUnavailable({ account }) : { ...held, folder: held.folder };
        });
      const bindingOf = ({ account, integration, bindings }: Effect.Success<ReturnType<typeof heldOf>>, origin: string) => {
        const current = Option.getOrElse(recipes.of(integration), () => recipe);
        const subject = bindings.find((binding) => binding.origin === origin)?.subject;
        const proof = Result.getOrThrow(compileRecipe(current, { account, device: source.device, generation: 0, subject })).probes[origin];
        if (proof === undefined) throw new Error(`The recipe declares no probe for ${origin}.`);
        return { origin, subject, proof, watching: watchingAt(origin, current, recipes, registry, account, Effect.sync(() => void (rests += 1))) };
      };
      scripted.script.beside = (account, pause) =>
        Effect.gen(function* () {
          const held = yield* Effect.orDie(heldOf(account));
          const generation = yield* pageAt(probed, held.folder);
          return yield* askedBeside(bindingOf(held, probed), { generation, account, targetType: "page" }, { open: Effect.sync(() => (tabsBeside += 1, { targetId: "t" })), close: Effect.void }, pause);
        });
      const chromeOf = (account: string) =>
        Effect.gen(function* () {
          const found = running.get(account);
          if (found !== undefined) return found;
          const held = yield* heldOf(account);
          starts += 1;
          const tabs = new Map<string, AppChromeTab>();
          const subjects = new Map<string, string | undefined>();
          const made: Running = { tabs, subjects };
          for (const origin of recipe.origins.keys()) {
            const { subject, proof, watching } = bindingOf(held, origin);
            const generation = yield* pageAt(origin, held.folder);
            const current = Effect.sync(() => (running.get(account) === made ? Option.some(generation) : Option.none()));
            tabs.set(origin, yield* Effect.orDie(bindAppChromeTab({ generation, current, target: "t", targetType: "page", account, origin, proof, ...watching })));
            subjects.set(origin, subject);
          }
          running.set(account, made);
          return made;
        });
      const executorOf = (account: string, origin: string) =>
        Effect.gen(function* () {
          const { tabs, subjects } = yield* chromeOf(account);
          const [tab, subject] = [tabs.get(origin), subjects.get(origin)];
          if (tab === undefined || subject === undefined) return yield* new SessionUnavailable({ account });
          const { prepare, read, write } = tab.executorFor({ _tag: "Subject", subject });
          const asking = <A, E>(send: (request: SessionRequest) => Effect.Effect<A, E>) => (request: SessionRequest) =>
            Effect.suspend(() => {
              known.set(keyOf(request, origin), request);
              return send(request);
            });
          return { prepare: asking(prepare), read: asking(read), write: asking(write) } satisfies Executor;
        });
      const ended = (account: string) => Effect.sync(() => void running.delete(account));
      return {
        ...inner,
        leaseOf: (account) => ({ acquire: (origin) => executorOf(account, origin) }),
        window: (account, origin, pause) => Effect.andThen(ended(account), inner.window(account, origin, pause)),
        identify: (account, pause = noPause) =>
          Effect.flatMap(chromeOf(account), ({ tabs }) =>
            Effect.map(
              Effect.forEach(tabs, ([origin, { identify }]) => Effect.map(reported(identify(pause.at(origin)), new SessionUnavailable({ account })), (report) => [origin, report] as const)),
              (reports) => new Map(reports),
            ),
          ),
        rest: (account) => Effect.andThen(ended(account), inner.rest(account)),
        retire: (account) => Effect.andThen(ended(account), inner.retire(account)),
        renew: (accounts, change) => Effect.andThen(Effect.forEach(accounts, ended, { discard: true }), inner.renew(accounts, change)),
      };
    }),
  ).pipe(Layer.provide(scripted.lease));

  return {
    lease,
    scripted,
    script,
    requests: (): ReadonlyArray<string> => [...requests],
    starts: () => starts,
    rests: () => rests,
    tabsBeside: () => tabsBeside,
    endsChrome: () => running.clear(),
  };
};

export type ProbedBrowser = ReturnType<typeof probedBrowser>;
