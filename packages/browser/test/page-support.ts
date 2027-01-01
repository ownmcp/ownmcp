import { afterAll, beforeAll } from "bun:test";
import { createServer } from "node:http";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import type { Page } from "@ownmcp.dev/format/page";
import { Duration, Effect, Exit, Option, Schedule, Schema, Scope } from "effect";
import { browserOf } from "../cdp.ts";
import { type PageFound, pageReader, type PageVisit } from "../page/reader.ts";
import type { Generation } from "../supervisor.ts";
import { account, data, run, started, waitFor } from "./chrome.ts";

export const Created = Schema.Struct({ targetId: Schema.String });

export const place: { readonly background: true; readonly hidden?: true; readonly newWindow?: true } = process.platform === "darwin" ? { background: true, hidden: true } : { background: true, newWindow: true };

export const Listed = Schema.Struct({ targetInfos: Schema.Array(Schema.Unknown) });

export const isTrue = Schema.is(Schema.Struct({ result: Schema.Struct({ value: Schema.Literal(true) }) }));

export const made = new Set<string>();

export const blank = (browser: Generation, where: object = place) =>
  browser.call("Target.createTarget", { url: "about:blank", ...where }).pipe(
    Effect.retry({ while: ({ _tag }) => _tag === "Refused", schedule: Schedule.spaced(Duration.millis(25)), times: 200 }),
    Effect.flatMap((created) => Effect.orDie(Schema.decodeUnknownEffect(Created)(created))),
    Effect.map(({ targetId }) => targetId),
    Effect.tap((targetId) => Effect.sync(() => made.add(targetId))),
  );

export const prepared = (browser: Generation) => (sessionId: string) =>
  Effect.andThen(browser.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId), place.hidden === undefined ? Effect.void : browser.call("Emulation.setVisibleSize", { width: 1280, height: 720 }, sessionId));

export const readerAt = (browser: Generation, origin: string) => pageReader(browser, { account, origin, create: blank(browser), prepare: prepared(browser) });

export const openTabs = (browser: Generation) => Effect.map(browserOf(browser)("Target.getTargets", { filter: [{}] }), ({ targetInfos }) => targetInfos.filter(({ type, subtype, targetId }) => subtype === undefined && (type === "page" || made.has(targetId))).length);

export const standing = (browser: Generation, sessionId: string, origin: string) =>
  waitFor("the page", Effect.option(browser.call("Runtime.evaluate", { expression: `location.origin === "${origin}" && document.readyState === "complete"`, returnByValue: true }, sessionId)), Option.exists(isTrue));

export const whole: Page = { regions: { main: { select: "main", characters: 10_000 } } };

export const quick = { forMs: 400, withinMs: 8_000 };

export const visitTo = (url: string, page: Page = { ...whole, quiet: quick }, more: Partial<PageVisit> = {}): PageVisit => ({ operation: "page", url, page, ...more });

export const labelled = (exit: Exit.Exit<PageFound, { readonly _tag: string }>) => (Exit.isSuccess(exit) ? exit.value.kind : Option.getOrElse(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag), () => "defect"));

export const textIn = (found: PageFound) => (found.kind === "read" ? found.page.regions["main"]?.text : found.kind);

export const endless = Symbol("endless");

export const broken = Symbol("broken");

export type Answer = { readonly status?: number; readonly headers?: Readonly<Record<string, string>>; readonly body?: string | ReadableStream<string> | typeof endless | typeof broken };

export type Handler = (url: URL) => Answer | Promise<Answer>;

export const html = (body: string, { status, headers }: Answer = {}): Answer => ({ status: status ?? 200, headers: { "content-type": "text/html", ...headers }, body: `<!doctype html><html><head><meta charset="utf-8"><title>Page</title></head><body>${body}</body></html>` });

export const json = (value: unknown, status = 200): Answer => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

export const sentTo = (location: string): Answer => ({ status: 302, headers: { location } });

export const servedBy = (routes: Readonly<Record<string, Handler | string>>) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const paths: Array<string> = [];
      const server = createServer(async (incoming, outgoing) => {
        const url = new URL(incoming.url ?? "/", "http://site.invalid");
        paths.push(url.pathname);
        const route = routes[url.pathname];
        const { status = 200, headers, body } = route === undefined ? html("<main>Nothing here</main>", { status: 404 }) : typeof route === "string" ? html(route) : await route(url);
        outgoing.writeHead(status, headers);
        if (body === endless) outgoing.write("begun");
        else if (body === broken) outgoing.write("<main>Ada</main>", () => setTimeout(() => outgoing.destroy(), 100));
        else if (body instanceof ReadableStream) {
          outgoing.flushHeaders();
          for await (const part of body) outgoing.write(part);
          outgoing.end();
        } else outgoing.end(body);
      });
      yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
      const address = server.address();
      const port = typeof address === "object" ? address?.port : undefined;
      return { origin: `http://127.0.0.1:${port}`, paths, stop: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
    }),
    ({ stop }) => Effect.promise(stop),
  );

export const after = (milliseconds: number, answer: () => Answer) => () => Bun.sleep(milliseconds).then(answer);

export let browser: Generation;

export const readsInOneChrome = () => {
  const scope = Scope.makeUnsafe();

  beforeAll(async () => {
    browser = await run(Scope.provide(Effect.flatMap(data, (directory) => started(directory)), scope));
    await Effect.runPromise(blank(browser));
  }, 90_000);

  afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)), 60_000);
};

export const upToMost = ({ entries }: Page, { pager }: Partial<PageVisit>) => (entries === undefined || pager !== undefined ? {} : { limit: entries.most });

export const read = (routes: Readonly<Record<string, Handler | string>>, page: Page, more: Partial<PageVisit> = {}) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const site = yield* servedBy(routes);
        const reader = yield* readerAt(browser, site.origin);
        const exit = yield* Effect.exit(reader.visit(visitTo(`${site.origin}/`, { quiet: quick, ...page }, { ...upToMost(page, more), ...more })));
        return { site, exit, found: Exit.isSuccess(exit) ? exit.value : undefined, label: labelled(exit) };
      }),
    ),
  );

export const mainOf = ({ found }: { readonly found: PageFound | undefined }) => (found === undefined ? undefined : textIn(found));

export const pageOf = ({ found }: { readonly found: PageFound | undefined }) => (found?.kind === "read" ? found.page : undefined);

export const entriesOf = (seen: { readonly found: PageFound | undefined }) => pageOf(seen)?.entries;

export const linksOf = (seen: { readonly found: PageFound | undefined }) => pageOf(seen)?.regions["main"]?.links;

export const inView = (selector: string) => `const observer = new IntersectionObserver((seen) => { for (const { isIntersecting, target } of seen) if (isIntersecting) { observer.unobserve(target); fetch("/card").then((reply) => reply.json()).then((text) => { target.append(" " + text + target.id); }); } }); for (const part of document.querySelectorAll("${selector}")) observer.observe(part);`;

export const lateCard = { "/card": after(300, () => json("Text ")) };

export const tall = (tag: string, count: number, height: number) => Array.from({ length: count }, (_, index) => `<${tag} id="${index + 1}" style="display:block;height:${height}px">Title ${index + 1}</${tag}>`).join("");

export const textsOf = (seen: { readonly found: PageFound | undefined }) => mainOf(seen)?.match(/Text \d+/gu)?.length ?? 0;

export const onSite = (query: string, page: Page, more: Partial<PageVisit> = {}) =>
  run(
    Effect.gen(function* () {
      const site = yield* FixtureSite;
      yield* site.clearArrivals;
      const reader = yield* readerAt(browser, site.origin);
      const exit = yield* Effect.exit(reader.visit(visitTo(`${site.origin}/reading/${query}`, { quiet: quick, ...page }, { ...upToMost(page, more), ...more })));
      return { found: Exit.isSuccess(exit) ? exit.value : undefined, label: labelled(exit), presses: (yield* site.arrivals).flatMap(({ method, path: at }) => (method === "POST" ? [at.replace("/reading/pressed/", "")] : [])) };
    }),
  );

export const posts: Page = { regions: { main: { select: "#list", characters: 100_000 } } };
