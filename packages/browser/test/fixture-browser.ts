import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { FixtureSite, fixedPorts, layerWith } from "@ownmcp/fixture-site";
import { Effect, Ref } from "effect";
import type { Enrolled } from "../../../apps/engine/src/accounts.ts";
import { callAction, chromeEnrolment, enrolled, errorClassOf, mcpAt, platformAt, runDaemon, seedAccounts, testEndpoint } from "../../../apps/engine/test/platform-engine.ts";
import { holdersOf, processTable } from "../processes.ts";
import { accountLayout } from "../profile.ts";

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

const composed = <A>(accounts: ReadonlyArray<string>, use: (engine: Engine) => Promise<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        return yield* Effect.promise(async () => {
          const root = temporary("ownmcp-fixture-");
          const directory = temporary("ownmcp-fixture-endpoint-");
          try {
            await seedAccounts(root);
            const chrome = chromeEnrolment(root, Ref.makeUnsafe<ReadonlyArray<Enrolled>>(accounts.map((account) => enrolled(account))));
            const target = testEndpoint(directory);
            const daemon = runDaemon(platformAt(root).place, target, undefined, chrome.enrolment);
            await daemon.announced;
            const used = await (async () => {
              await callAction(target, "client grant", everyAccount);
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
