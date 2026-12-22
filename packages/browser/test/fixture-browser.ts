import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { FixtureSite, fixedPorts, layerWith } from "@ownmcp/fixture-site";
import { Effect, Schema } from "effect";
import type { Enrolled } from "../../../apps/engine/src/accounts.ts";
import type { Instrument } from "../../../apps/engine/src/lease.ts";
import {
  callAction,
  chromeEnrolment,
  enrolled,
  enrolledOpen,
  errorClassOf,
  fixtureRecipes,
  grantOver,
  mcpAt,
  openIntegration,
  openRecipeProbedAt,
  platformAt,
  runDaemon,
  seedAccounts,
  sourceWith,
  testEndpoint,
  unexplainedPages,
  watching,
  type Watched,
} from "../../../apps/engine/test/platform-engine.ts";
import { Refused } from "../errors.ts";
import { holdersOf, processTable } from "../processes.ts";
import { accountLayout } from "../profile.ts";
import type { Generation } from "../supervisor.ts";

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

const temporary = (prefix: string) => mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", prefix));

const operations = ["session", "conversation", "compose", "transport"] as const;

type Site = FixtureSite["Service"];

type Engine = {
  readonly site: Site;
  readonly root: string;
  readonly client: Awaited<ReturnType<typeof mcpAt>>;
  readonly signedIn: ReturnType<typeof chromeEnrolment>["signedIn"];
};

const counts = (site: Site) => Effect.runPromise(Effect.all((["origin", "transport"] as const).flatMap((server) => operations.map((operation) => site.requestsAt(server, operation)))));

const leaders = async (root: string, account: string) => {
  const { profile, record } = accountLayout(root, account);
  const rows = (await Effect.runPromise(processTable())).filter((row) => row.args?.includes(`--user-data-dir=${profile}`) === true);
  const roots = rows.filter((row) => !rows.some((other) => other.pid === row.parent));
  const recorded: { readonly pid: number } = JSON.parse(readFileSync(record, "utf8"));
  return { count: roots.length, recorded: roots.map((row) => row.pid).includes(recorded.pid), pipe: roots.every((row) => row.args?.includes("--remote-debugging-pipe") === true) };
};

const holding = async (root: string, accounts: ReadonlyArray<string>) => {
  const rows = await Effect.runPromise(processTable());
  return accounts.flatMap((account) => holdersOf(process.platform, rows, accountLayout(root, account).profile).holders.map((row) => row.pid));
};

const composed = <A>(accounts: ReadonlyArray<string>, use: (engine: Engine) => Promise<A>) => composedWith(accounts.map((account) => enrolled(account)), use);

const composedWith = <A>(enrolments: ReadonlyArray<Enrolled>, use: (engine: Engine) => Promise<A>, instrument?: Instrument, recipes = fixtureRecipes) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const root = temporary("ownmcp-fixture-");
          const directory = temporary("ownmcp-fixture-endpoint-");
          try {
            const accounts = enrolments.map(({ account }) => account);
            await seedAccounts(root, accounts);
            const chrome = chromeEnrolment(root, sourceWith(enrolments), instrument, recipes);
            const target = testEndpoint(directory);
            const daemon = runDaemon(platformAt(root).place, target, undefined, chrome.enrolment);
            await daemon.announced;
            const used = await (async () => {
              await grantOver(target, everyAccount, enrolments.flatMap(({ account, integration }) => (integration === "site" ? [account] : [])));
              const client = await mcpAt(target, "default");
              try {
                return await use({ site, root, client, signedIn: chrome.signedIn });
              } finally {
                client.close();
              }
            })().then(
              (observed) => ({ observed }),
              (error: unknown) => ({ error }),
            );
            await daemon.stop();
            if ("error" in used) throw used.error;
            return { observed: used.observed, stops: daemon.logs.filter((line) => line.startsWith("chrome of account")).toSorted(), left: await holding(root, accounts) };
          } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(directory, { recursive: true, force: true });
          }
        });
      }),
    ).pipe(Effect.provide(layerWith({ ports: fixedPorts }))),
  );

const structured = (reply: Awaited<ReturnType<Engine["client"]["called"]>>) => reply.result?.["structuredContent"] ?? { error: errorClassOf(reply) };

describe("one Chrome per account through the engine composition", () => {
  test("B1: the accounts a and b each start one Chrome on the pipe, sign each binding in, answer one request with their own subject at the origin, and log one stop line with their step", async () => {
    const { observed, stops, left } = await composed(["a", "b"], async ({ site, root, client, signedIn }) => {
      const seen = [];
      for (const account of ["a", "b"]) {
        const before = await counts(site);
        const answer = structured(await client.called("whoami", { account }));
        const after = await counts(site);
        const signIns = signedIn().filter(({ subject }) => subject === account);
        const signInsAt = (origin: string) => signIns.filter((signIn) => signIn.origin === origin).length;
        seen.push({
          account,
          answer,
          chromes: await leaders(root, account),
          signIns: signIns.map(({ origin, status }) => [origin, status]),
          requests: [(after[0] ?? 0) - (before[0] ?? 0) - signInsAt(site.origin), (after[4] ?? 0) - (before[4] ?? 0) - signInsAt(site.transportOrigin)],
        });
      }
      return seen;
    });
    expect({ observed, stops, left }).toEqual({
      observed: ["a", "b"].map((account) => ({
        account,
        answer: { id: account },
        chromes: { count: 1, recorded: true, pipe: true },
        signIns: [
          ["http://127.0.0.1:8787", 200],
          ["http://127.0.0.1:8788", 200],
        ],
        requests: [1, 0],
      })),
      stops: [expect.stringMatching(/^chrome of account a stopped at step [123]$/), expect.stringMatching(/^chrome of account b stopped at step [123]$/)],
      left: [],
    });
  }, 120_000);

  test("B2: whoami on a sends one session request to the origin and none to the transport origin", async () => {
    const { observed } = await composed(["a"], async ({ site, client }) => {
      await client.called("whoami", { account: "a" });
      const before = await counts(site);
      const answer = structured(await client.called("whoami", { account: "a" }));
      const after = await counts(site);
      return { answer, requests: after.map((count, index) => count - (before[index] ?? 0)) };
    });
    expect(observed).toEqual({ answer: { id: "a" }, requests: [1, 0, 0, 0, 0, 0, 0, 0] });
  }, 120_000);

  test("B3: send_transport on a proves the session at the transport origin before each of its four steps and sends nothing to the origin", async () => {
    const { observed } = await composed(["a"], async ({ site, client }) => {
      await client.called("whoami", { account: "a" });
      const before = await counts(site);
      const answer = structured(await client.called("send_transport", { account: "a", conversation: "c-1", text: "hello", intentId: "i-1" }));
      const after = await counts(site);
      return { answer, requests: after.map((count, index) => count - (before[index] ?? 0)) };
    });
    expect(observed).toEqual({ answer: { id: expect.stringMatching(/^c-1-m\d+$/) }, requests: [0, 0, 0, 0, 4, 1, 1, 1] });
  }, 120_000);
});

const stationList = [
  { id: "s-1", name: "Central" },
  { id: "s-2", name: "Harbour" },
];

const openCounts = (site: Site) => Effect.runPromise(Effect.all((["page", "status", "stations", "session"] as const).map((operation) => Effect.map(site.count(operation), ({ requests }) => requests))));

const browserDirectories = (root: string) => (existsSync(path.join(root, "browser")) ? readdirSync(path.join(root, "browser")).toSorted() : []);

const hexOf = (account: string) => Buffer.from(account, "utf8").toString("hex");

const pagesIn = (generations: ReadonlyArray<Watched>) => generations.flatMap(({ created }) => created.filter(({ type }) => type === "page"));

const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.Unknown }) });

const Attached = Schema.Struct({ sessionId: Schema.String });

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String })) });

const samplerScript = `ObjC.import("CoreGraphics");
ObjC.import("Foundation");
function run(argv) {
  const files = $.NSFileManager.defaultManager;
  const seen = {};
  const deadline = Date.now() + Number(argv[1]);
  let samples = 0;
  while (!files.fileExistsAtPath(argv[0]) && Date.now() < deadline) {
    const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, $.kCGNullWindowID));
    for (let index = 0; index < list.count; index++) {
      const window = list.objectAtIndex(index);
      const bounds = window.objectForKey("kCGWindowBounds");
      if (window.objectForKey("kCGWindowLayer").intValue !== 0 || bounds.objectForKey("Width").doubleValue < 50 || bounds.objectForKey("Height").doubleValue < 50) continue;
      const pid = String(window.objectForKey("kCGWindowOwnerPID").intValue);
      seen[pid] = (seen[pid] || 0) + 1;
    }
    samples++;
  }
  return JSON.stringify({ samples, seen });
}`;

const onScreen = async <A>(use: (windowsOf: (pid: number) => Promise<number>) => Promise<A>) => {
  if (process.platform !== "darwin") return use(async () => 0);
  const directory = temporary("ownmcp-windows-");
  const stop = path.join(directory, "stop");
  const sampler = Bun.spawn(["osascript", "-l", "JavaScript", "-e", samplerScript, stop, "60000"], { stdout: "pipe", stderr: "pipe" });
  try {
    return await use(async (pid) => {
      writeFileSync(stop, "");
      const [text] = await Promise.all([new Response(sampler.stdout).text(), sampler.exited]);
      const { samples, seen }: { readonly samples: number; readonly seen: Readonly<Record<string, number>> } = JSON.parse(text);
      if (samples === 0) throw new Error("The window sampler took no sample.");
      return seen[String(pid)] ?? 0;
    });
  } finally {
    sampler.kill();
    await sampler.exited;
    rmSync(directory, { recursive: true, force: true });
  }
};

const onMacOS = test.skipIf(process.platform !== "darwin");

describe("an anonymous account through the engine composition", () => {
  onMacOS("B6, D6: list_stations on open-1 returns the public stations from one Chrome on the pipe after one status and one stations request with no sign-in, and whoami on a still answers a", async () => {
    const watch = watching();
    const { observed, stops, left } = await composedWith(
      [enrolled("a"), enrolledOpen("open-1")],
      async ({ site, root, client, signedIn }) => {
        const answer = structured(await client.called("list_stations", { account: "open-1" }));
        const signIns = signedIn();
        const requests = await openCounts(site);
        return { answer, signIns, requests, chromes: await leaders(root, "open-1"), whoami: structured(await client.called("whoami", { account: "a" })) };
      },
      watch.instrument,
    );
    const generations = watch.watched();
    expect({ observed, stops, left, generations: generations.map(({ account }) => account).toSorted(), anonymousPages: pagesIn(generations.filter(({ account }) => account === "open-1")), unexplained: unexplainedPages(generations) }).toEqual({
      observed: { answer: { viewer: "public", stations: stationList }, signIns: [], requests: [1, 1, 1, 0], chromes: { count: 1, recorded: true, pipe: true }, whoami: { id: "a" } },
      stops: [expect.stringMatching(/^chrome of account a stopped at step [123]$/), expect.stringMatching(/^chrome of account open-1 stopped at step [123]$/)],
      left: [],
      generations: ["a", "open-1"],
      anonymousPages: [],
      unexplained: [],
    });
  }, 120_000);

  onMacOS("D1, lease: the anonymous account's Chrome sends its own consent cookie, so a probe at /open/consent fails with UpstreamChanged and no stations request without the cookie and reads public after one stations request with it", async () => {
    const consented = new Map([...fixtureRecipes, [openIntegration, openRecipeProbedAt("/open/consent")]]);
    const read = async (prepare: (chrome: Generation) => Effect.Effect<void>) => {
      const watch = watching();
      const { observed } = await composedWith(
        [enrolledOpen("open-1")],
        async ({ site, client }) => ({ answer: structured(await client.called("list_stations", { account: "open-1" })), requests: await openCounts(site) }),
        (account, chrome) => Effect.tap(watch.instrument(account, chrome), prepare),
        consented,
      );
      const generations = watch.watched();
      return { ...observed, record: pagesIn(generations), unexplained: unexplainedPages(generations) };
    };
    const without = await read(() => Effect.void);
    const consent = await read((chrome) => Effect.asVoid(Effect.orDie(chrome.call("Storage.setCookies", { cookies: [{ name: "consent", value: "yes", url: "http://127.0.0.1:8787/" }] }))));
    expect({ without, consent }).toEqual({
      without: { answer: { error: "UpstreamChanged" }, requests: [1, 1, 0, 0], record: [], unexplained: [] },
      consent: { answer: { viewer: "public", stations: stationList }, requests: [1, 1, 1, 0], record: [], unexplained: [] },
    });
  }, 120_000);

  onMacOS("D2: with a signed in in its own profile, list_stations on open-1 returns the public stations and each account has its own profile directory", async () => {
    const { observed } = await composedWith([enrolled("a"), enrolledOpen("open-1")], async ({ root, client }) => ({
      whoami: structured(await client.called("whoami", { account: "a" })),
      answer: structured(await client.called("list_stations", { account: "open-1" })),
      directories: browserDirectories(root),
    }));
    expect(observed).toEqual({ whoami: { id: "a" }, answer: { viewer: "public", stations: stationList }, directories: [hexOf("a"), hexOf("open-1")].toSorted() });
  }, 120_000);

  test("D7: on macOS open-1 reads from a hidden target with focus and a viewport, and no page target or on-screen window exists from the Chrome start; on Linux and Windows list_stations on open-1 ends with SessionUnavailable before any Chrome start or request", async () => {
    const watch = watching();
    if (process.platform !== "darwin") {
      const { observed, stops } = await composedWith(
        [enrolledOpen("open-1")],
        async ({ site, root, client }) => ({ answer: errorClassOf(await client.called("list_stations", { account: "open-1" })), requests: await openCounts(site), directories: browserDirectories(root) }),
        watch.instrument,
      );
      expect({ observed, stops, generations: watch.watched().length }).toEqual({ observed: { answer: "SessionUnavailable", requests: [0, 0, 0, 0], directories: [] }, stops: [], generations: 0 });
      return;
    }
    const { observed } = await composedWith(
      [enrolledOpen("open-1")],
      async ({ client }) =>
        onScreen(async (windowsOf) => {
          const answer = structured(await client.called("list_stations", { account: "open-1" }));
          const [generation] = watch.watched();
          if (generation === undefined) throw new Error("The lease started no Chrome for open-1.");
          const recordAtBind = generation.created.map(({ type }) => type);
          const call = (method: string, params: object, sessionId?: string) => Effect.runPromise(generation.chrome.call(method, params, sessionId));
          const targets = Schema.decodeUnknownSync(Targets)(await call("Target.getTargets", { filter: [{}] })).targetInfos;
          const bound = targets.find(({ type, url }) => type !== "tab" && url.startsWith("http://127.0.0.1:8787/"));
          if (bound === undefined) throw new Error(`No target holds the origin: ${JSON.stringify(targets)}.`);
          const window = await call("Browser.getWindowForTarget", { targetId: bound.targetId }).then(
            () => "found",
            (failure: unknown) => (failure instanceof Refused ? failure.detail : String(failure)),
          );
          const { sessionId } = Schema.decodeUnknownSync(Attached)(await call("Target.attachToTarget", { targetId: bound.targetId, flatten: true }));
          const evaluated = async (expression: string) => Schema.decodeUnknownSync(Evaluated)(await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
          const document = await evaluated(`({ visibility: document.visibilityState, focus: document.hasFocus(), sized: [innerWidth, innerHeight, outerWidth, outerHeight].every((size) => size > 0) })`);
          const frame = await evaluated(`new Promise((resolve) => { requestAnimationFrame(() => resolve(true)); setTimeout(() => resolve(false), 1500); })`);
          return { answer, recordAtBind: recordAtBind.filter((type) => type === "page"), pages: targets.filter(({ type }) => type === "page").length, bound: bound.type, recorded: generation.created.some(({ targetId }) => targetId === bound.targetId), window, document, frame, windows: await windowsOf(generation.pid) };
        }),
      watch.instrument,
    );
    expect({ observed, record: pagesIn(watch.watched()) }).toEqual({
      observed: {
        answer: { viewer: "public", stations: stationList },
        recordAtBind: [],
        pages: 0,
        bound: "other",
        recorded: true,
        window: "Browser window not found",
        document: { visibility: "visible", focus: true, sized: true },
        frame: true,
        windows: 0,
      },
      record: [],
    });
  }, 120_000);

  onMacOS("D8: a hidden target that Chrome refuses for the whole deadline ends list_stations with SessionUnavailable and no request, and no page target exists at any time", async () => {
    const watch = watching((_, chrome) => (method, params, sessionId, within) =>
      method === "Target.createTarget" && params !== undefined && Reflect.get(params, "hidden") === true
        ? Effect.fail(new Refused({ method, detail: "Hidden target can be created only when remote debugging is enabled" }))
        : chrome.call(method, params, sessionId, within),
    );
    const { observed } = await composedWith(
      [enrolledOpen("open-1")],
      async ({ site, client }) => ({ answer: errorClassOf(await client.called("list_stations", { account: "open-1" })), requests: await openCounts(site) }),
      watch.instrument,
    );
    const generations = watch.watched();
    expect({ observed, generations: generations.length, record: pagesIn(generations), final: generations.map(({ final }) => final?.filter((type) => type === "page")) }).toEqual({
      observed: { answer: "SessionUnavailable", requests: [0, 0, 0, 0] },
      generations: 1,
      record: [],
      final: [[]],
    });
  }, 120_000);
});

test.skipIf(process.env["PROBE_CASE"] === undefined)("P8 probe: a reads both origins from hidden targets before and after an engine restart", async () => {
  const root = temporary("p8-probe-");
  const directory = temporary("p8-probe-endpoint-");
  const rows: Array<Record<string, unknown>> = [];
  try {
    await seedAccounts(root, ["a"]);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const site = yield* FixtureSite;
          yield* Effect.promise(async () => {
            for (const round of [1, 2]) {
              process.env["PROBE_ROUND"] = String(round);
              const target = testEndpoint(directory);
              const watch = watching();
              const daemon = runDaemon(platformAt(root).place, target, undefined, chromeEnrolment(root, sourceWith([enrolled("a")]), watch.instrument).enrolment);
              await daemon.announced;
              const row: Record<string, unknown> = { probe: process.env["PROBE_CASE"], round };
              try {
                if (round === 1) await grantOver(target, everyAccount, ["a"]);
                const client = await mcpAt(target, "default");
                try {
                  await onScreen(async (windowsOf) => {
                    row["answer"] = structured(await client.called("whoami", { account: "a" }));
                    const [generation] = watch.watched();
                    if (generation === undefined) return;
                    row["pid"] = generation.pid;
                    const call = (method: string, params: object, sessionId?: string) => Effect.runPromise(generation.chrome.call(method, params, sessionId));
                    row["args"] = (await Effect.runPromise(processTable())).find(({ pid }) => pid === generation.pid)?.args?.filter((argument) => argument.startsWith("--enable"));
                    const { product } = Schema.decodeUnknownSync(Schema.Struct({ product: Schema.String }))(await call("Browser.getVersion", {}));
                    row["version"] = product;
                    row["tabs"] = await Promise.all(
                      generation.made.map(async (targetId) => {
                        const { sessionId } = Schema.decodeUnknownSync(Attached)(await call("Target.attachToTarget", { targetId, flatten: true }));
                        const expression = `(async () => [location.origin, document.visibilityState, document.hasFocus(), innerWidth, innerHeight, outerWidth, outerHeight, await new Promise((resolve) => { requestAnimationFrame(() => resolve(true)); setTimeout(() => resolve(false), 1500); })])()`;
                        return Schema.decodeUnknownSync(Evaluated)(await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
                      }),
                    );
                    row["windows"] = await windowsOf(generation.pid);
                    row["unexplained"] = unexplainedPages(watch.watched()).length;
                    row["requests"] = await counts(site);
                  });
                } finally {
                  client.close();
                }
              } finally {
                await daemon.stop();
                const [generation] = watch.watched();
                if (generation !== undefined) row["stopped"] = await Effect.runPromise(generation.chrome.stopped);
                rows.push(row);
                console.info(`P8-LEASE ${JSON.stringify(row)}`);
              }
            }
          });
        }),
      ).pipe(Effect.provide(layerWith({ ports: fixedPorts }))),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
  expect(rows).toHaveLength(2);
}, 300_000);
