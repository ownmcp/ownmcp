import { Client, type OAuthClientInformationMixed, type OAuthClientProvider, type OAuthTokens, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { host, issuer, onEnd, within } from "./harness.ts";
import { callback, resource } from "./sign-in.ts";

export const assistantOf = (port: () => number, tool: { readonly name: string; readonly arguments: Record<string, unknown> } = { name: "quick", arguments: {} }) => {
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
    return fetch(`http://127.0.0.1:${port()}${pathname}${search}`, { ...init, redirect: "manual", keepalive: false, headers: { ...Object.fromEntries(new Headers(init.headers)), host } });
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
  const connecting = async (onTools: () => void = () => undefined) => {
    const transport = new StreamableHTTPClientTransport(new URL(resource), { authProvider: provider, fetch: reached });
    const peer = new Client({ name: "fixture-client", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } }, listChanged: { tools: { onChanged: onTools } } });
    onEnd(() => peer.close());
    await peer.connect(transport);
    return { transport, peer };
  };
  const reads = async () => {
    const { peer } = await connecting();
    const { tools } = await peer.listTools();
    const { structuredContent } = await peer.callTool(tool);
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
  return { paths, pages, connecting: (onTools?: () => void) => within(connecting(onTools)), reads: () => within(reads()), signIn: () => within(signIn()), client: () => client?.client_id };
};
