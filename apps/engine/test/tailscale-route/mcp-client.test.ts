import { afterEach, expect, test } from "bun:test";
import { Client, type OAuthClientInformationMixed, type OAuthClientProvider, type OAuthTokens, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { closeRoutes, host, issuer, onEnd, within } from "./harness.ts";
import { callback, owner, resource, signInAt, type Wire } from "./sign-in.ts";

afterEach(closeRoutes);

const assistantOf = (wire: Wire) => {
  const paths: string[] = [];
  const pages: number[] = [];
  let client: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = "";
  let returned: URLSearchParams | undefined;
  const reached = async (input: string | URL, init: RequestInit = {}) => {
    const { origin, pathname, search } = new URL(input);
    if (origin !== issuer) throw new Error(`The client asked ${origin}.`);
    paths.push(pathname);
    return fetch(`http://127.0.0.1:${wire.standIn.port}${pathname}${search}`, { ...init, redirect: "manual", keepalive: false, headers: { ...Object.fromEntries(new Headers(init.headers)), host } });
  };
  const provider: OAuthClientProvider = {
    redirectUrl: callback,
    clientMetadata: { client_name: "secret-name", redirect_uris: [callback], token_endpoint_auth_method: "none" },
    state: () => "secret-state",
    clientInformation: () => client,
    saveClientInformation: (next) => void (client = next),
    tokens: () => tokens,
    saveTokens: (next) => void (tokens = next),
    saveCodeVerifier: (next) => void (verifier = next),
    codeVerifier: () => verifier,
    invalidateCredentials: (kind) => {
      if (kind === "client" || kind === "all") client = undefined;
      if (kind === "tokens" || kind === "all") tokens = undefined;
    },
    redirectToAuthorization: async (address) => {
      const answer = await reached(address);
      pages.push(answer.status);
      const location = answer.headers.get("location");
      returned = location === null ? undefined : new URL(location).searchParams;
    },
  };
  const connecting = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(resource), { authProvider: provider, fetch: reached });
    const peer = new Client({ name: "fixture-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    onEnd(() => peer.close());
    await peer.connect(transport);
    return { transport, peer };
  };
  const reads = async () => {
    const { peer } = await connecting();
    const { tools } = await peer.listTools();
    const { structuredContent } = await peer.callTool({ name: "quick", arguments: {} });
    return { tools: tools.length, structuredContent };
  };
  const signIn = async () => {
    const transport = new StreamableHTTPClientTransport(new URL(resource), { authProvider: provider, fetch: reached });
    const peer = new Client({ name: "fixture-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await peer.connect(transport).then(() => peer.listTools()).catch(() => undefined);
    if (returned === undefined) return false;
    await transport.finishAuth(returned);
    return true;
  };
  return { paths, pages, reads: () => within(reads()), signIn: () => within(signIn()), client: () => client?.client_id };
};

const read = { tools: 3, structuredContent: { tool: "quick" } };

const countOf = (paths: ReadonlyArray<string>, path: string) => paths.filter((one) => one === path).length;

test("the MCP client finds the issuer, registers, signs in without a page, calls a tool and renews an expired token", async () => {
  const wire = await signInAt();
  const assistant = assistantOf(wire);
  expect([await assistant.signIn(), assistant.pages, await assistant.reads()]).toEqual([true, [302], read]);
  wire.later(60 * 60_000);
  const before = countOf(assistant.paths, "/oauth/token");
  expect([await assistant.reads(), countOf(assistant.paths, "/oauth/token") - before, countOf(assistant.paths, "/oauth/register")]).toEqual([read, 1, 1]);
});

test("a client that reads the documents before each renewal renews after a foreign login used up their limit", async () => {
  const wire = await signInAt();
  const assistant = assistantOf(wire);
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
  const assistant = assistantOf(wire);
  await assistant.signIn();
  const id = assistant.client() ?? "";
  await wire.run(wire.issuer.remove({ issuer, clientId: id }));
  const outcome = await assistant.reads().then(() => "read", () => "refused");
  expect({ outcome, pages: assistant.pages, id: assistant.client(), registered: countOf(assistant.paths, "/oauth/register") }).toEqual({ outcome: "refused", pages: [302, 400], id, registered: 1 });
});
