import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { signIn, startSite } from "./harness.ts";
import recorded from "./recipe/cases.json";
import recipeDocument from "./recipe/recipe.json";
import { csrfHeader } from "./site.ts";

const directory = fileURLToPath(new URL("./recipe", import.meta.url));
const main = fileURLToPath(new URL("../../apps/engine/src/main.ts", import.meta.url));
const origins = [...new Set(Object.values(recipeDocument.operations).map((operation) => operation.origin))];
const [recipeOrigin = ""] = origins;
const recipePort = Number(new URL(recipeOrigin).port);

type RecordedCase = (typeof recorded.cases)[number];

const recipe = async (...args: ReadonlyArray<string>) => {
  const child = Bun.spawn([process.execPath, main, "cli", "recipe", ...args, "--json"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await Promise.all([child.stdout.text(), child.exited]);
  const json: unknown = JSON.parse(stdout);
  return { exitCode, json };
};

const signedOut = (replayCase: RecordedCase) => "error" in replayCase.expect && replayCase.expect.error === "SignedOut";

const tokenOf = (value: unknown) => (typeof value === "object" && value !== null && "token" in value && typeof value.token === "string" ? value.token : undefined);

const swapped = (text: string, pairs: ReadonlyArray<readonly [string, string]>) => pairs.reduce((current, [from, to]) => current.replaceAll(from, to), text);

const replayedLive = async (replayCase: RecordedCase) => {
  const fixture = await startSite(recipePort);
  try {
    const session = signedOut(replayCase) ? undefined : await signIn(fixture.site.origin, "a");
    const tokens = new Map<string, string>();
    const replies: Array<{ readonly status: number; readonly json: unknown }> = [];
    for (const { request, reply } of replayCase.exchanges) {
      const recordedCsrf = "headers" in request ? request.headers[csrfHeader] : undefined;
      const headers = { ...(session === undefined ? {} : { cookie: session.cookie }), ...(recordedCsrf === undefined ? {} : { [csrfHeader]: session?.csrf ?? recordedCsrf }) };
      const body = "body" in request ? swapped(JSON.stringify(request.body.value), [...tokens]) : undefined;
      const response = await fetch(request.url, { method: request.method, headers, ...(body === undefined ? {} : { body }) });
      const live = await response.text();
      const [recordedToken, liveToken] = [tokenOf(reply.json), tokenOf(live === "" ? null : JSON.parse(live))];
      if (recordedToken !== undefined && liveToken !== undefined) tokens.set(recordedToken, liveToken);
      const text = swapped(live, [...tokens].map(([recorded, issued]) => [issued, recorded] as const));
      const json: unknown = text === "" ? null : JSON.parse(text);
      replies.push({ status: response.status, json });
    }
    return replies;
  } finally {
    await fixture.close();
  }
};

describe("the fixture recipe", () => {
  test("passes recipe validate with its logo and cases, and recipe diff against itself finds nothing", async () => {
    const [validated, diffed] = await Promise.all([recipe("validate", directory), recipe("diff", directory, directory)]);
    expect({ validated, diffed }).toEqual({
      validated: { exitCode: 0, json: { recipe: "fixture-site", tools: 7, cases: 10 } },
      diffed: { exitCode: 0, json: { level: "none", changes: [], notes: [], structure: [] } },
    });
  });

  test("names one origin in every operation, and the fixture site serves on it", async () => {
    const fixture = await startSite(recipePort);
    try {
      expect({ origins: origins.length, site: fixture.site.origin }).toEqual({ origins: 1, site: recipeOrigin });
    } finally {
      await fixture.close();
    }
  });

  test("passes every replay case through recipe test", async () => {
    expect(await recipe("test", directory)).toEqual({
      exitCode: 0,
      json: {
        passed: recorded.cases.length,
        failed: 0,
        cases: recorded.cases.map(({ tool, id, exchanges }) => ({ tool, id, passed: true, attempts: exchanges.length, claims: exchanges.length, failures: [] })),
      },
    });
  });

  test("records the replies that the live fixture site gives to the same requests", async () => {
    const observed: Array<{ readonly case: string; readonly replies: ReadonlyArray<{ readonly status: number; readonly json: unknown }> }> = [];
    for (const replayCase of recorded.cases) observed.push({ case: `${replayCase.tool}/${replayCase.id}`, replies: await replayedLive(replayCase) });
    expect(observed).toEqual(recorded.cases.map(({ tool, id, exchanges }) => ({ case: `${tool}/${id}`, replies: exchanges.map(({ reply }) => ({ status: reply.status, json: reply.json })) })));
  });
});
