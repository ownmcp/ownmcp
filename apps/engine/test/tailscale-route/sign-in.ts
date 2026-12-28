import { createHash } from "node:crypto";
import { Effect, Exit, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import { openSignIn } from "../../src/tailscale-route/issuer/api.ts";
import { type Owner, RouteOwner } from "../../src/tailscale-route/issuer/binding.ts";
import { IssuerStore } from "../../src/tailscale-route/issuer/issuer.ts";
import { scratch } from "../harness.ts";
import type { FixtureOptions } from "../platform-engine.ts";
import { host, issuer, onEnd, openRoute, post, prefix, rpc, within } from "./harness.ts";
import { alone, issuerAt, moving } from "./issuer.ts";
import { openStandIn } from "../../src/probe-stand-in.ts";

export const resource = `${issuer}/mcp`;

export const owner: Owner = { device: "secret-device", node: "secret-node", user: "secret-user", login: "secret-login@example.com", issuer };

export const callback = "http://127.0.0.1:41234/callback";

export const verifier = "secret-verifier-0123456789-0123456789-0123456789";

export const challengeOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

export const metadata = { client_name: "secret-name", redirect_uris: ["http://127.0.0.1/callback"], token_endpoint_auth_method: "none" };

export type Fields = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

const parametersOf = (fields: Fields) => {
  const parameters = new URLSearchParams();
  for (const [name, value = []] of Object.entries(fields)) for (const one of [value].flat()) parameters.append(name, one);
  return parameters;
};

export const signInOver = (port: () => number, name = host) => {
  const resource = `https://${name}/mcp`;
  let reusing = 0;
  const reused = async <A>(requests: () => Promise<A>) => {
    reusing += 1;
    try {
      return await requests();
    } finally {
      reusing -= 1;
    }
  };
  const inRow = <A, B>(items: Iterable<A>, ask: (item: A) => Promise<B>) =>
    reused(async () => {
      const answers: B[] = [];
      for (const item of items) answers.push(await ask(item));
      return answers;
    });
  const send = (path: string, init: RequestInit = {}) => within(fetch(`http://127.0.0.1:${port()}${path}`, { redirect: "manual", keepalive: reusing > 0, ...init, headers: { host: name, ...Object.fromEntries(new Headers(init.headers)) } }));
  const answered = async (path: string, init?: RequestInit) => {
    const response = await send(path, init);
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: response.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(text) : undefined };
  };
  const posted = (path: string, fields: Fields) => answered(path, { method: "POST", body: parametersOf(fields) });
  const registering = (fields: object = {}) => answered("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...metadata, ...fields }) });
  const register = async (fields?: object): Promise<string> => {
    const { status, body } = await registering(fields);
    if (status !== 201) throw new Error(`The registration answered ${status}.`);
    return body.client_id;
  };
  const authorizing = async (clientId: string, fields: Fields = {}) => {
    const asked = { response_type: "code", client_id: clientId, redirect_uri: callback, code_challenge: challengeOf(verifier), code_challenge_method: "S256", resource, ...fields };
    const { status, headers, text } = await answered(`/oauth/authorize?${parametersOf(asked)}`);
    const location = headers.get("location");
    return { status, headers, text, location, returned: location === null ? undefined : Object.fromEntries(new URL(location).searchParams) };
  };
  const authorize = async (clientId: string, fields?: Fields) => {
    const code = (await authorizing(clientId, fields)).returned?.["code"];
    if (code === undefined) throw new Error("The authorization gave no code.");
    return code;
  };
  const exchange = (clientId: string, code: string, fields: Fields = {}) => posted("/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: callback, resource, ...fields });
  const refresh = (clientId: string, token: string, fields: Fields = {}) => posted("/oauth/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: token, resource, ...fields });
  const revoke = (clientId: string, token: string, fields: Fields = {}) => posted("/oauth/revoke", { client_id: clientId, token, ...fields });
  const signedIn = (clientId?: string) =>
    reused(async () => {
      const id = clientId ?? (await register());
      const { body } = await exchange(id, await authorize(id));
      return { id, access: String(body.access_token), refresh: String(body.refresh_token) };
    });
  const list = async (access: string) => (await rpc(post({ port: port() }, "tools/list", {}, { path: "/mcp", token: access }))).status;
  return { inRow, answered, posted, registering, register, authorizing, authorize, exchange, refresh, revoke, signedIn, list };
};

export type SignInOptions = {
  readonly root?: string;
  readonly time?: ReturnType<typeof moving>;
  readonly fixture?: FixtureOptions;
  readonly built?: typeof alone;
  readonly owner?: Owner;
  readonly verified?: Effect.Effect<void>;
  readonly random?: SecureRandom.SecureRandom["Service"];
};

export type Wire = Awaited<ReturnType<typeof signInAt>>;

export const signInAt = async ({ root = scratch("sign-in"), time = moving(), fixture = {}, built = alone, owner: bound = owner, verified = Effect.void, random }: SignInOptions = {}) => {
  const store = await issuerAt(root, fixture, time, built);
  const scope = Scope.makeUnsafe();
  onEnd(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const opened = openSignIn.pipe(Scope.provide(scope), Effect.provideService(IssuerStore, store.issuer), Effect.provideService(RouteOwner, bound));
  const signIn = await store.run(random === undefined ? Effect.provide(opened, SecureRandom.layerWebCrypto) : Effect.provideService(opened, SecureRandom.SecureRandom, random));
  const route = await openRoute({ ...signIn.access, verify: (request) => Effect.tap(signIn.access.verify(request), () => verified), routes: signIn.routes, clock: time.clock });
  let logins: ReadonlyArray<string> = [bound.login];
  const standIn = await openStandIn({ port: route.port, prefix, login: () => logins });
  onEnd(standIn.close);
  const as = (...next: ReadonlyArray<string>) => void (logins = next);
  return { ...store, root, route, standIn, ...signInOver(() => standIn.port), as };
};

export const refusalOf = ({ status, body }: { readonly status: number; readonly body?: { readonly error?: string } | undefined }) => [status, body?.error];
