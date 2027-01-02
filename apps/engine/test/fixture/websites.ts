import { afterEach } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { type Context, Effect, Exit, Layer, Logger, Option, Result } from "effect";
import { Reactivity } from "effect/reactivity";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { makeKeys } from "../../../../packages/browser/test/author.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { alive } from "../../../../packages/browser/test/support.ts";
import { Carrier } from "../../../../packages/mirror/carrier.ts";
import { Credentials } from "../../../../packages/mirror/credential.ts";
import { carrier } from "../../../../packages/mirror/test/support.ts";
import { inventory, Recipes } from "../../src/accounts.ts";
import type { Accounts, PlatformTools } from "../../src/admission.ts";
import { Authoring } from "../../src/authoring.ts";
import { Mirror } from "../../src/daemon.ts";
import { AccountLease } from "../../src/dispatch.ts";
import type { Instrument } from "../../src/lease.ts";
import { actingAs, Profiles, stdio } from "../../src/profiles.ts";
import { SavedAccounts } from "../../src/saved-accounts.ts";
import { foundIn } from "../../src/sign-in-finding.ts";
import { authoringIn } from "../authoring-engine.ts";
import { chromeBrowser, enrolmentWith } from "../connect-engine.ts";
import { fixtureRecipes, integration } from "../platform-engine.ts";
import { closesWindow, inPageOf, temporary } from "./recording.ts";

const roots: Array<string> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeOnceReleased(root);
});

export const assistant = actingAs("default");

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

export type Services = Effect.Success<ReturnType<typeof authoringIn>> extends Context.Context<infer R> ? R : never;

export const websiteOrigin = `http://127.0.0.1:${fixedPorts.origin}`;

export const secondOrigin = `http://127.0.0.1:${fixedPorts.transport}`;

interface World {
  readonly root: string;
  readonly site: FixtureSite["Service"];
  readonly started: ReadonlyArray<Generation>;
}

interface More {
  readonly seam?: Parameters<typeof authoringIn>[3];
  readonly ports?: Parameters<typeof layerWith>[0]["ports"];
  readonly recipe?: CompiledRecipe;
}

export const engineAt = (recipe?: CompiledRecipe) => {
  const root = temporary("ownmcp-authoring-");
  roots.push(root);
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [everyAccount] }));
  const started: Array<Generation> = [];
  const instrument: Instrument = (_, chrome) => Effect.as(Effect.sync(() => started.push(chrome)), chrome);
  const recipes = recipe === undefined ? fixtureRecipes : new Map([...fixtureRecipes, [integration, recipe]]);
  return { root, started, enrolment: enrolmentWith(chromeBrowser(root, instrument), "installed", recipes) };
};

export const inEngine = <A, E>(use: (world: World) => Effect.Effect<A, E, Services>, { seam, ports = fixedPorts, recipe }: More = {}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const site = yield* FixtureSite;
      const { root, started, enrolment } = engineAt(recipe);
      const services = yield* authoringIn(root, enrolment, [site.origin, site.secondOrigin, websiteOrigin, secondOrigin], seam);
      return yield* Effect.provideContext(use({ root, site, started }), services);
    }).pipe(
      Effect.provideService(Credentials, makeKeys().service),
      Effect.provideService(Carrier, carrier),
      Effect.provide(Reactivity.layer),
      Effect.scoped,
      Effect.provide(Layer.merge(layerWith({ ports }), Logger.layer([]))),
    ),
  );

export const connectedAccount = (origins: ReadonlyArray<string> = [websiteOrigin, secondOrigin]) =>
  Effect.gen(function* () {
    const [saved, recipes] = [yield* SavedAccounts, yield* Recipes];
    const recipe = Option.getOrThrow(recipes.of(integration));
    const found = foundIn(recipe, recipes.sameIdOf(recipe), new Map(origins.map((origin) => [origin, { _tag: "Subject", subject: "a" }] as const)));
    if (found._tag !== "Expected") return yield* Effect.die(new Error("The recipe finds nobody."));
    const published = yield* saved.publish(yield* saved.prepare(integration), found.person, "several");
    if (published._tag !== "Connected") return yield* Effect.die(new Error(`The account did not connect: ${published._tag}.`));
    return published;
  });

type Forward = () => Promise<Response>;

export type Answer = (forward: Forward) => Response | Promise<Response>;

export interface Website {
  readonly answers: (answer: Answer | undefined, at?: string) => void;
  readonly answersTools: (answer: Answer | undefined) => void;
  readonly answersStart: (answer: Answer | undefined) => void;
  readonly signsIn: (reply: (answer: Response) => Response | Promise<Response>) => void;
  readonly questions: () => number;
  readonly seen: () => ReadonlyArray<string>;
}

const names = new Map([["a", "Ada"], ["b", "Ben"]]);

const notesPage = `<!doctype html><html lang="en"><head><title>Notes</title></head><body><h1 id="who">nobody</h1><button id="send">Send</button><script>
fetch("/own/who").then((reply) => reply.json()).then(({ viewer }) => { document.querySelector("#who").textContent = "Private notes of " + viewer; });
document.querySelector("#send").addEventListener("click", () => fetch("/own/send", { method: "POST" }));
</script></body></html>`;

export const signedInAtSecond = (person: string) => `fetch("/own/second", { method: "POST", body: "${person}" }).then(({ status }) => status)`;

export const ownWebsites = (site: FixtureSite["Service"]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const seen: Array<string> = [];
      const answers = new Map<string, Answer>();
      let answersTools: Answer | undefined;
      let answersStart: Answer | undefined;
      let signsIn: Parameters<Website["signsIn"]>[0] = (answer) => answer;
      let questions = 0;
      const servedAt = (origin: string, upstream: string) =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: Number(new URL(origin).port),
          idleTimeout: 0,
          fetch: async (request) => {
            const { pathname, search } = new URL(request.url);
            const cookie = request.headers.get("cookie") ?? "";
            const body = request.method === "GET" ? undefined : await request.text();
            const headers = new Headers(request.headers);
            headers.delete("host");
            const forward: Forward = () => fetch(`${upstream}${pathname}${search}`, { method: request.method, headers, redirect: "manual", ...(body === undefined ? {} : { body }) });
            const apart = origin === secondOrigin ? /(?:^|; )second=(\w+)/u.exec(cookie)?.[1] : undefined;
            const viewer = async () => names.get(apart ?? "") ?? ((await (await fetch(`${site.origin}/open/stations`, { headers: { cookie } })).json()) as { readonly viewer: string }).viewer;
            if (pathname === "/own/second") return new Response("", { headers: { "set-cookie": `second=${body}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600` } });
            if (pathname === "/own/who") return Response.json({ viewer: await viewer() });
            if (pathname.startsWith("/own/")) {
              seen.push(`${origin === secondOrigin ? "second " : ""}${pathname} as ${await viewer()}`);
              return pathname === "/own/send" ? Response.json({ sent: true }) : new Response(notesPage, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
            }
            if (pathname === "/session" && request.method === "GET") {
              questions += 1;
              const own: Forward = apart === undefined ? forward : () => Promise.resolve(Response.json({ account: { id: apart } }));
              return (answers.get(origin) ?? ((asked) => asked()))(own);
            }
            if (pathname === "/session") return signsIn(await forward());
            if (pathname === "/" && answersStart !== undefined) return answersStart(forward);
            return pathname.startsWith("/api/") && answersTools !== undefined ? answersTools(forward) : forward();
          },
        });
      const servers = [servedAt(websiteOrigin, site.origin), servedAt(secondOrigin, site.transportOrigin)];
      const website: Website = {
        answers: (answer, at) => {
          for (const origin of at === undefined ? [websiteOrigin, secondOrigin] : [at]) if (answer === undefined) answers.delete(origin);
            else answers.set(origin, answer);
        },
        answersTools: (answer) => void (answersTools = answer),
        answersStart: (answer) => void (answersStart = answer),
        signsIn: (reply) => void (signsIn = reply),
        questions: () => questions,
        seen: () => [...seen],
      };
      return { website, stop: () => Promise.all(servers.map((server) => server.stop(true))) };
    }),
    ({ stop }) => Effect.promise(stop),
  ).pipe(Effect.map(({ website }) => website));

interface Recorded {
  readonly website: Website;
  readonly started: ReadonlyArray<Generation>;
  readonly kept: (account: string) => Effect.Effect<string, unknown, Services>;
}

export const onOwnWebsite = <A, E>(use: (world: Recorded) => Effect.Effect<A, E, Services>, more: Pick<More, "recipe"> = {}) => {
  const opened: Array<string> = [];
  const kept = (account: string) =>
    Effect.gen(function* () {
      const { captures } = yield* Effect.flatMap(Mirror, ({ ensure }) => ensure);
      return JSON.stringify(yield* Effect.forEach(opened, (capture) => captures.read({ _tag: "Account", account }, capture)));
    });
  return inEngine(({ site, started }) => Effect.flatMap(ownWebsites(site), (website) => use({ website, started, kept })).pipe(Effect.scoped), {
    ...more,
    seam: (store) => ({ ...store, openIn: (...given) => Effect.tap(store.openIn(...given), (capture) => Effect.sync(() => void opened.push(capture.id))) }),
    ports: { origin: 0, transport: 0 },
  });
};

export const recordedIn = (account: string, origin = websiteOrigin) =>
  Effect.gen(function* () {
    const { start, act, show, end } = yield* Authoring;
    const id = yield* start(assistant, { account, address: `${origin}/`, tasks: [] });
    const answers: Array<string> = [];
    let after = id;
    const step = (input: (after: string) => AuthorInput) =>
      Effect.map(Effect.result(Effect.suspend(() => act(assistant, id, input(after)))), (answer) => {
        answers.push(JSON.stringify(Result.isSuccess(answer) ? answer.success : answer.failure));
        if (Result.isSuccess(answer)) {
          if ("after" in input(after)) after = answer.success.id;
          return { said: answer.success.outcome as string, standing: answer.success.standing };
        }
        const { failure } = answer;
        return failure._tag === "AuthorFailure" ? { said: failure.cause._tag as string, next: failure.next.kind as string } : { said: failure._tag as string };
      });
    return {
      answers,
      opens: step((after) => ({ action: "navigate", after, address: `${origin}/own/notes` })),
      sends: step((after) => ({ action: "click", after, target: { role: "button", name: "Send" } })),
      looks: step(() => ({ action: "snapshot" })),
      show: show(assistant, id),
      end: end(assistant, id),
    };
  });

export const inWindow = (started: ReadonlyArray<Generation>, expression: string) => Effect.andThen(Effect.suspend(() => inPageOf(started.at(-1), expression)), Effect.suspend(() => closesWindow(started.at(-1))));

export const lowered = (account: string) =>
  Effect.gen(function* () {
    const { access, save } = yield* Profiles;
    const services = yield* Effect.context<Accounts | PlatformTools>();
    const { grant, revision } = yield* access(stdio("default"));
    yield* save({ grant: { ...grant, entries: [{ kind: "account", account, integration, level: "read", exceptions: [] }] }, expectedRevision: revision, edit: { accepted: [], removed: [] } }, Effect.provideContext(inventory, services));
  });

export const reads = (account: string) =>
  Effect.flatMap(AccountLease, ({ leaseOf }) =>
    Effect.map(
      Effect.exit(Effect.scoped(Effect.flatMap(leaseOf(account).acquire(websiteOrigin, { unpaused: Effect.void }), (executor) => executor.read({ account, operation: "compose", method: "GET", url: "/api/compose?conversation=c-1", subject: { reply: ["account"] } })))),
      (exit) => (Exit.isSuccess(exit) ? exit.value.status : undefined),
    ),
  );

export const living = (started: ReadonlyArray<Generation>) => started.filter(({ pid }) => alive(pid)).length;

export const inAnotherForm: Answer = () => Response.json({ notice: "maintenance" });
