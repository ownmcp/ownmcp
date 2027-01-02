import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, Exit, Fiber, Option, PubSub, Schema } from "effect";
import { attach, browserOf } from "../cdp.ts";
import { legacyLayout } from "../profile.ts";
import type { Generation } from "../supervisor.ts";
import { data, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";
import { after, blank, Created, labelled, openTabs, readerAt, servedBy, standing, visitTo, whole } from "./page-support.ts";

printSamplesAtTheEnd();

const Processes = Schema.Struct({ processInfo: Schema.Array(Schema.Struct({ type: Schema.String, id: Schema.Number })) });

const killPages = (browser: Generation) =>
  Effect.gen(function* () {
    const { processInfo } = yield* Effect.flatMap(browser.call("SystemInfo.getProcessInfo", {}), Schema.decodeUnknownEffect(Processes));
    for (const { type, id } of processInfo) if (type === "renderer") yield* Effect.exit(Effect.sync(() => process.kill(id, "SIGKILL")));
  });

const isCrash = ({ method, params }: { readonly method: string; readonly params?: unknown }, targetId: string) => method === "Target.targetCrashed" && Option.exists(Schema.decodeUnknownOption(Created)(params), (crashed) => crashed.targetId === targetId);

test("a read whose page processes all die ends within 2 s with SessionUnavailable, and the next read works", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const site = yield* servedBy({ "/": "<main>Ada</main>" });
      const browser = yield* started(yield* data);
      yield* blank(browser);
      const events = yield* browser.events;
      const lost = yield* Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* readerAt(browser, site.origin);
          const session = yield* attach(browser, reader.targetId);
          const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 10_000, withinMs: 20_000 } }))));
          yield* standing(browser, session.id, site.origin);
          yield* killPages(browser);
          while (!isCrash(yield* PubSub.take(events), reader.targetId));
          return Option.match(yield* Effect.timeoutOption(Fiber.join(reading), Duration.seconds(2)), { onNone: () => "still reading", onSome: labelled });
        }),
      );
      const next = yield* Effect.exit(Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`)))));
      return [lost, labelled(next)];
    }),
  );
  expect(seen).toEqual(["SessionUnavailable", "read"]);
}, 90_000);

test.skipIf(process.platform === "darwin")("a tab without an opener whose process dies is closed with the read, and sends nothing to the other origin", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const other = yield* servedBy({});
      const site = yield* servedBy({ "/": "<main>Ada</main>" });
      const browser = yield* started(yield* data);
      yield* blank(browser);
      const label = yield* Effect.scoped(
        Effect.gen(function* () {
          const reader = yield* readerAt(browser, site.origin);
          yield* browserOf(browser)("Target.setDiscoverTargets", { discover: true, filter: [{}] });
          const events = yield* browser.events;
          const session = yield* attach(browser, reader.targetId);
          const reading = yield* Effect.forkScoped(Effect.exit(reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 3_000, withinMs: 10_000 } }))));
          yield* standing(browser, session.id, site.origin);
          yield* browser.call("Runtime.evaluate", { expression: `open("${other.origin}/next", "_blank", "noopener"); open("about:blank", "_blank", "noopener"); 0`, userGesture: true }, session.id);
          yield* killPages(browser);
          while (!isCrash(yield* PubSub.take(events), reader.targetId));
          return labelled(yield* Fiber.join(reading));
        }),
      );
      return [label, yield* openTabs(browser), other.paths];
    }),
  );
  expect(seen).toEqual(["SessionUnavailable", 1, []]);
}, 90_000);

test("a read ends with SessionUnavailable when Chrome is gone, and nothing waits for it", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const site = yield* servedBy({ "/": "<main>Ada</main>" });
      const browser = yield* started(yield* data);
      const reading = yield* Effect.forkScoped(Effect.exit(Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 10_000, withinMs: 20_000 } }))))));
      yield* waitFor("the request of the page", Effect.sync(() => site.paths.includes("/")), (arrived) => arrived);
      process.kill(browser.pid, "SIGKILL");
      return Option.match(yield* Effect.timeoutOption(Fiber.join(reading), Duration.seconds(5)), { onNone: () => "still reading", onSome: labelled });
    }),
  );
  expect(seen).toBe("SessionUnavailable");
}, 90_000);

test("a profile from before gets the settings against loading ahead and keeping what was typed at its next start, and keeps its other settings", async () => {
  const settings = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const layout = legacyLayout(directory);
      const file = path.join(layout.profile, "Default", "Preferences");
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ net: { network_prediction_options: 0 }, intl: { accept_languages: "de" } }));
      yield* Effect.scoped(started(directory));
      return JSON.parse(readFileSync(file, "utf8"));
    }),
  );
  expect([settings.net.network_prediction_options, settings.autofill.profile_enabled, settings.credentials_enable_service, settings.intl.accept_languages]).toEqual([2, false, false, "de"]);
}, 60_000);

const settingsAfterStart = (place: (file: string) => void) =>
  run(
    Effect.gen(function* () {
      const directory = yield* data;
      const file = path.join(legacyLayout(directory).profile, "Default", "Preferences");
      mkdirSync(path.dirname(file), { recursive: true });
      place(file);
      const exit = yield* Effect.exit(Effect.scoped(Effect.asVoid(started(directory))));
      return { file, label: Exit.isSuccess(exit) ? "started" : Option.getOrElse(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag), () => "defect") };
    }).pipe(Effect.map(({ file, label }) => ({ label, isFolder: statSync(file).isDirectory(), kept: existsSync(`${file}.bad`) ? readFileSync(`${file}.bad`, "utf8") : undefined }))),
  );

test("a profile whose settings cannot be read keeps them, and its start fails by name", async () => {
  expect(await settingsAfterStart((file) => mkdirSync(file))).toEqual({ label: "SetupFailed", isFolder: true, kept: undefined });
}, 60_000);

test("a profile whose settings are damaged starts with new ones, and keeps the damaged file in place of an older one", async () => {
  const place = (file: string) => {
    writeFileSync(`${file}.bad`, "older");
    writeFileSync(file, "{ \"net\": ");
  };
  expect(await settingsAfterStart(place)).toEqual({ label: "started", isFolder: false, kept: "{ \"net\": " });
}, 60_000);

const Cookies = Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) });

test("a profile whose settings are damaged keeps its cookies", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const cookie = { name: "session", value: "kept", url: "https://site.example/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1_000) + 86_400 };
      yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => browser.call("Storage.setCookies", { cookies: [cookie] })));
      writeFileSync(path.join(legacyLayout(directory).profile, "Default", "Preferences"), "{ \"net\": ");
      return yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => Effect.flatMap(browser.call("Storage.getCookies", {}), Schema.decodeUnknownEffect(Cookies))));
    }),
  );
  expect(seen.cookies).toEqual([{ name: "session", value: "kept" }]);
}, 90_000);

test("50 reads leave the first tab, the same Chrome and no request that waits", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const site = yield* servedBy({ "/": "<main>Ada</main>", "/first": "<main>First</main>" });
      const browser = yield* started(yield* data);
      const targetId = yield* blank(browser);
      const first = yield* attach(browser, targetId);
      yield* first.send("Page.navigate", { url: `${site.origin}/first`, transitionType: "auto_toplevel" });
      const documentOf = Effect.map(first.send("Page.getFrameTree", {}), ({ frameTree }) => frameTree.frame.loaderId);
      const before = yield* documentOf;
      const labels = new Set<string>();
      for (let round = 0; round < 50; round += 1) labels.add(labelled(yield* Effect.exit(Effect.scoped(Effect.flatMap(readerAt(browser, site.origin), (reader) => reader.visit(visitTo(`${site.origin}/`, { ...whole, quiet: { forMs: 100, withinMs: 8_000 } })))))));
      const [after, tabs] = [yield* documentOf, yield* openTabs(browser)];
      const moved = yield* first.send("Page.navigate", { url: `${site.origin}/first?again`, transitionType: "auto_toplevel" }, Duration.seconds(5));
      process.kill(browser.pid, 0);
      return { labels: [...labels], sameDocument: before === after, tabs, moved: moved.errorText === undefined };
    }),
  );
  expect(seen).toEqual({ labels: ["read"], sameDocument: true, tabs: 1, moved: true });
}, 170_000);
