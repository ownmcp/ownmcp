import { afterEach, expect, test } from "bun:test";
import { closeRoutes, issuer } from "./harness.ts";
import { assistantOf } from "./sdk-client.ts";
import { owner, signInAt } from "./sign-in.ts";

afterEach(closeRoutes);

const read = { tools: 3, structuredContent: { tool: "quick" } };

const countOf = (paths: ReadonlyArray<string>, path: string) => paths.filter((one) => one === path).length;

test("the MCP client finds the issuer, registers, signs in without a page, calls a tool and renews an expired token", async () => {
  const wire = await signInAt();
  const assistant = assistantOf(() => wire.standIn.port);
  expect([await assistant.signIn(), assistant.pages, await assistant.reads()]).toEqual([true, [302], read]);
  wire.later(60 * 60_000);
  const before = countOf(assistant.paths, "/oauth/token");
  expect([await assistant.reads(), countOf(assistant.paths, "/oauth/token") - before, countOf(assistant.paths, "/oauth/register")]).toEqual([read, 1, 1]);
});

test("a client that reads the documents before each renewal renews after a foreign login used up their limit", async () => {
  const wire = await signInAt();
  const assistant = assistantOf(() => wire.standIn.port);
  await assistant.signIn();
  wire.later(60 * 60_000);
  wire.as("secret-other@example.com");
  const documents = ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"];
  const foreign = await wire.inRow(Array(121).keys(), async (index) => (await wire.answered(documents[index % 2] ?? "")).status);
  wire.as(owner.login);
  assistant.paths.length = 0;
  const outcome = await assistant.reads().catch((error: unknown) => String(error));
  expect({ foreign, outcome, asked: [...documents, "/oauth/token", "/oauth/authorize"].map((path) => countOf(assistant.paths, path)) }).toEqual({ foreign: [...Array(120).fill(200), 429], outcome: read, asked: [1, 1, 1, 0] });
});

test("a client that the owner removed ends at the page and registers no new id by itself", async () => {
  const wire = await signInAt();
  const assistant = assistantOf(() => wire.standIn.port);
  await assistant.signIn();
  const id = assistant.client() ?? "";
  await wire.run(wire.issuer.remove({ issuer, clientId: id }));
  const outcome = await assistant.reads().then(() => "read", () => "refused");
  expect({ outcome, pages: assistant.pages, id: assistant.client(), registered: countOf(assistant.paths, "/oauth/register") }).toEqual({ outcome: "refused", pages: [302, 400], id, registered: 1 });
});
