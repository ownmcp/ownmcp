import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { FixtureSite, fixedPorts, layerWith } from "@ownmcp/fixture-site";
import { Effect } from "effect";
import type { Enrolled } from "../../../apps/engine/src/accounts.ts";
import type { Instrument } from "../../../apps/engine/src/lease.ts";
import {
  callAction,
  chromeEnrolment,
  documentsIn,
  drawn,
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
} from "../../../apps/engine/test/platform-engine.ts";
import { Refused } from "../errors.ts";
import { holdersOf, processTable } from "../processes.ts";
import { accountLayout } from "../profile.ts";
import type { Generation } from "../supervisor.ts";
import { onScreen } from "./on-screen.ts";
import { withoutDesktops } from "./without-desktops.ts";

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
  const recorded: { readonly pid?: number } = existsSync(record) ? JSON.parse(readFileSync(record, "utf8")) : {};
  return { count: roots.length, recorded: roots.some((row) => row.pid === recorded.pid), pipe: roots.every((row) => row.args?.includes("--remote-debugging-pipe") === true) };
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

const onMacOS = test.skipIf(process.platform !== "darwin");

const onWindows = test.skipIf(process.platform !== "win32");

const exceptOnLinux = test.skipIf(process.platform === "linux");

describe("an anonymous account through the engine composition", () => {
  exceptOnLinux("B6, D6: list_stations on open-1 returns the public stations from one Chrome on the pipe after one status and one stations request with no sign-in, and whoami on a still answers a", async () => {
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
    expect({ observed, stops, left, generations: generations.map(({ account }) => account).toSorted(), unexplained: unexplainedPages(generations) }).toEqual({
      observed: { answer: { viewer: "public", stations: stationList }, signIns: [], requests: [1, 1, 1, 0], chromes: { count: 1, recorded: true, pipe: true }, whoami: { id: "a" } },
      stops: [expect.stringMatching(/^chrome of account a stopped at step [123]$/), expect.stringMatching(/^chrome of account open-1 stopped at step [123]$/)],
      left: [],
      generations: ["a", "open-1"],
      unexplained: [],
    });
  }, 120_000);

  exceptOnLinux("D1, lease: the anonymous account's Chrome sends its own consent cookie, so a probe at /open/consent fails with UpstreamChanged and no stations request without the cookie and reads public after one stations request with it", async () => {
    const consented = new Map([...fixtureRecipes, [openIntegration, openRecipeProbedAt("/open/consent")]]);
    const read = async (prepare: (chrome: Generation) => Effect.Effect<void>) => {
      const watch = watching();
      const { observed } = await composedWith(
        [enrolledOpen("open-1")],
        async ({ site, client }) => ({ answer: structured(await client.called("list_stations", { account: "open-1" })), requests: await openCounts(site) }),
        (account, chrome) => Effect.tap(watch.instrument(account, chrome), prepare),
        consented,
      );
      return { ...observed, unexplained: unexplainedPages(watch.watched()) };
    };
    const without = await read(() => Effect.void);
    const consent = await read((chrome) => Effect.asVoid(Effect.orDie(chrome.call("Storage.setCookies", { cookies: [{ name: "consent", value: "yes", url: "http://127.0.0.1:8787/" }] }))));
    expect({ without, consent }).toEqual({
      without: { answer: { error: "UpstreamChanged" }, requests: [1, 1, 0, 0], unexplained: [] },
      consent: { answer: { viewer: "public", stations: stationList }, requests: [1, 1, 1, 0], unexplained: [] },
    });
  }, 120_000);

  exceptOnLinux("D2: with a signed in in its own profile, list_stations on open-1 returns the public stations and each account has its own profile directory", async () => {
    const { observed } = await composedWith([enrolled("a"), enrolledOpen("open-1")], async ({ root, client }) => ({
      whoami: structured(await client.called("whoami", { account: "a" })),
      answer: structured(await client.called("list_stations", { account: "open-1" })),
      directories: browserDirectories(root),
    }));
    expect(observed).toEqual({ whoami: { id: "a" }, answer: { viewer: "public", stations: stationList }, directories: [hexOf("a"), hexOf("open-1")].toSorted() });
  }, 120_000);

  test.skipIf(process.platform !== "linux")("D7: on Linux list_stations on open-1 ends with SessionUnavailable before any Chrome start or request", async () => {
    const watch = watching();
    const { observed, stops } = await composedWith(
      [enrolledOpen("open-1")],
      async ({ site, root, client }) => ({ answer: errorClassOf(await client.called("list_stations", { account: "open-1" })), requests: await openCounts(site), directories: browserDirectories(root) }),
      watch.instrument,
    );
    expect({ observed, stops, generations: watch.watched().length }).toEqual({ observed: { answer: "SessionUnavailable", requests: [0, 0, 0, 0], directories: [] }, stops: [], generations: 0 });
  }, 120_000);

  exceptOnLinux("D7: on macOS and Windows open-1 and a each read with no window on the screen of the user from the Chrome start, and every document they read from is visible, focused and sized and draws a frame", async () => {
    const watch = watching();
    const { observed } = await composedWith(
      [enrolledOpen("open-1"), enrolled("a")],
      async ({ client }) => {
        const reads = [];
        for (const [account, tool] of [
          ["open-1", "list_stations"],
          ["a", "whoami"],
        ] as const)
          reads.push(
            await onScreen(async (windowsOf) => {
              const answer = structured(await client.called(tool, { account }));
              const generation = watch.watched().find((watched) => watched.account === account);
              if (generation === undefined) throw new Error(`The lease started no Chrome for ${account}.`);
              return { answer, documents: await documentsIn(generation), windows: await windowsOf(generation.pid) };
            }),
          );
        return reads;
      },
      watch.instrument,
    );
    expect({ observed, unexplained: unexplainedPages(watch.watched()) }).toEqual({
      observed: [
        { answer: { viewer: "public", stations: stationList }, documents: [drawn("http://127.0.0.1:8787")], windows: 0 },
        { answer: { id: "a" }, documents: [drawn("http://127.0.0.1:8787"), drawn("http://127.0.0.1:8788")], windows: 0 },
      ],
      unexplained: [],
    });
  }, 120_000);

  onMacOS("D8: on macOS a hidden target that Chrome refuses for the whole deadline ends list_stations with SessionUnavailable and no request, and no on-screen window exists at any time", async () => {
    const watch = watching((_, chrome) => (method, params, sessionId, within) =>
      method === "Target.createTarget" && params !== undefined && Reflect.get(params, "hidden") === true
        ? Effect.fail(new Refused({ method, detail: "Hidden target can be created only when remote debugging is enabled" }))
        : chrome.call(method, params, sessionId, within),
    );
    const { observed } = await composedWith(
      [enrolledOpen("open-1")],
      async ({ site, client }) =>
        onScreen(async (windowsOf) => {
          const answer = errorClassOf(await client.called("list_stations", { account: "open-1" }));
          const [generation] = watch.watched();
          if (generation === undefined) throw new Error("The lease started no Chrome for open-1.");
          return { answer, requests: await openCounts(site), windows: await windowsOf(generation.pid) };
        }),
      watch.instrument,
    );
    const generations = watch.watched();
    expect({ observed, generations: generations.length, unexplained: unexplainedPages(generations) }).toEqual({
      observed: { answer: "SessionUnavailable", requests: [0, 0, 0, 0], windows: 0 },
      generations: 1,
      unexplained: [],
    });
  }, 120_000);

  onWindows("D8: on Windows a second desktop that the system refuses ends list_stations with SessionUnavailable, no request, no Chrome process and no window on the screen of the user", async () => {
    const watch = watching();
    const { observed } = await composedWith(
      [enrolledOpen("open-1")],
      async ({ site, root, client }) =>
        onScreen(async (windowsOf) => {
          const answer = await withoutDesktops(async () => errorClassOf(await client.called("list_stations", { account: "open-1" })));
          return { answer, requests: await openCounts(site), chromes: await holding(root, ["open-1"]), windows: await windowsOf(process.pid) };
        }),
      watch.instrument,
    );
    expect({ observed, generations: watch.watched().length }).toEqual({ observed: { answer: "SessionUnavailable", requests: [0, 0, 0, 0], chromes: [], windows: 0 }, generations: 0 });
  }, 120_000);
});
