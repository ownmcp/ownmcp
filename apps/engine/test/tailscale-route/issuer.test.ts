import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { unavailable } from "@ownmcp.dev/mirror/credential";
import { Deferred, Effect, Exit } from "effect";
import { SecureRandom } from "effect/crypto";
import { registrationsFile, registrationsMarker } from "../../src/mirror-layout.ts";
import { scratch } from "../harness.ts";
import { fileCredentials } from "../mirror-start.ts";
import { closeRoutes, host, issuer, post, prefix, raw, until, within } from "./harness.ts";
import { alone } from "./issuer.ts";
import { callback, metadata, owner, refusalOf, resource, signInAt, type Wire } from "./sign-in.ts";

afterEach(closeRoutes);

const minute = 60_000;

const challenge = `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp", scope="mcp"`;

const pageOf = ({ status, location, headers, text }: Awaited<ReturnType<Wire["authorizing"]>>) => ({ status, location, type: headers.get("content-type"), store: headers.get("cache-control"), text });

const page = (status: number, reason: string) => ({ status, location: null, type: "text/html; charset=utf-8", store: "no-store", text: expect.stringContaining(reason) });

const reasons = {
  foreign: "The Tailscale login of this request is not the login of the owner.",
  absent: "This request carries no Tailscale login.",
  client: "This device has no registration of this assistant.",
  callback: "The assistant did not register the return address of this request.",
};

describe("discovery", () => {
  test("gives the document of the resource and the one of the issuer without a login, and neither at the root path of the resource", async () => {
    const { answered, as } = await signInAt();
    as();
    const [protectedResource, server, root] = [await answered("/.well-known/oauth-protected-resource/mcp"), await answered("/.well-known/oauth-authorization-server"), await answered("/.well-known/oauth-protected-resource")];
    expect([protectedResource.status, server.status, root.status]).toEqual([200, 200, 404]);
    expect(protectedResource.body).toEqual({ resource, authorization_servers: [issuer], scopes_supported: ["mcp"], bearer_methods_supported: ["header"] });
    expect(server.body).toEqual({
      issuer,
      registration_endpoint: `${issuer}/oauth/register`,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      scopes_supported: ["mcp"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe("a request to /mcp", () => {
  const seen = async (response: Promise<Response>) => {
    const answer = await response;
    return { status: answer.status, challenge: answer.headers.get("www-authenticate"), text: await answer.text() };
  };

  test("needs the owner's login first, then a bearer in the header, and names the metadata of the resource", async () => {
    const { standIn, signedIn, revoke, later, as, route } = await signInAt();
    const { id, access } = await signedIn();
    const revoked = await signedIn();
    await revoke(revoked.id, revoked.access);
    const asking = (headers: Readonly<Record<string, string>>, path = "/mcp") => seen(post(standIn, "tools/list", {}, { path, token: access, headers }));
    const missing = { status: 401, challenge, text: "" };
    const invalid = { status: 401, challenge: `${challenge}, error="invalid_token"`, text: "" };
    const forbidden = { status: 403, challenge: null, text: "" };
    expect({
      without: await asking({ authorization: "" }),
      basic: await asking({ authorization: "Basic YTpi" }),
      query: await asking({ authorization: "" }, `/mcp?access_token=${access}`),
      forwarded: await asking({ authorization: "", "x-forwarded-host": "wrong.example" }),
      unknown: await asking({ authorization: "Bearer secret-unknown" }),
      revoked: await asking({ authorization: `Bearer ${revoked.access}` }),
      origin: await asking({ authorization: "", origin: "https://wrong.example" }),
    }).toEqual({ without: missing, basic: missing, query: missing, forwarded: missing, unknown: invalid, revoked: invalid, origin: forbidden });
    for (const logins of [[], ["secret-other@example.com"], [owner.login, owner.login], [owner.login, "secret-other@example.com"], [""]]) {
      as(...logins);
      for (const authorization of ["", "Bearer secret-unknown", `Bearer ${access}`]) expect({ logins, ...(await asking({ authorization })) }).toEqual({ logins, ...forbidden });
    }
    as(owner.login);
    expect(route.sides.B.builds).toBe(0);
    expect((await asking({})).status).toBe(200);
    later(60 * minute);
    expect(await asking({})).toEqual(invalid);
    expect(id).not.toBe(revoked.id);
  });

  test("whose token is revoked before its body is whole gets the same challenge as one with a revoked token", async () => {
    const { standIn, signedIn, revoke, route } = await signInAt();
    const { id, access } = await signedIn();
    const held = await raw(standIn, "tools/call", { name: "quick", arguments: {} }, { path: "/mcp", token: access }, 1);
    await until(() => route.sides.B.builds > 0);
    await revoke(id, access);
    held.finish();
    expect([await held.status(), held.state.text.includes(`${challenge}, error="invalid_token"`), route.sides.B.calls]).toEqual([401, true, []]);
  });

  test("without the owner's login causes no look at a locked keyring, and with it answers 503", async () => {
    let looks = 0;
    const { standIn, as } = await signInAt({ fixture: { unavailable: ({ purpose }) => purpose === "issuer" && ++looks > 0, cause: "ItemLocked" } });
    const before = looks;
    as("secret-other@example.com");
    const foreign = (await seen(post(standIn, "tools/list", {}, { path: "/mcp", token: "secret-token" }))).status;
    const during = looks;
    as(owner.login);
    const own = (await seen(post(standIn, "tools/list", {}, { path: "/mcp", token: "secret-token" }))).status;
    expect({ foreign, looked: during - before, own }).toEqual({ foreign: 403, looked: 0, own: 503 });
  });
});

test("each path without the private prefix answers 404, also with the owner's login", async () => {
  const { route, register, standIn } = await signInAt();
  const id = await register();
  const direct = async (port: number, path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", keepalive: false, headers: { host, "tailscale-user-login": owner.login } })).status;
  const paths = ["/oauth/register", `/oauth/authorize?client_id=${id}`, "/oauth/token", "/oauth/revoke", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"];
  for (const path of paths) expect([path, await direct(route.port, path)]).toEqual([path, 404]);
  expect(await direct(route.port, `/${prefix}/.well-known/oauth-authorization-server`)).toBe(200);
  expect(await direct(standIn.port, "/.well-known/oauth-authorization-server")).toBe(200);
});

describe("registration", () => {
  test("gives an id of its own to each of two equal requests and says what it accepted", async () => {
    const { registering, clock } = await signInAt();
    const [first, second] = [await registering({ token_endpoint_auth_method: undefined, client_uri: "https://example.com", grant_types: ["authorization_code"] }), await registering()];
    expect([first.status, first.headers.get("cache-control"), first.body]).toEqual([
      201,
      "no-store",
      {
        client_id: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{21}$/),
        client_id_issued_at: Math.floor(clock.currentTimeMillisUnsafe() / 1000),
        client_name: metadata.client_name,
        redirect_uris: metadata.redirect_uris,
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
        scope: "mcp",
      },
    ]);
    expect(second.body.client_id).not.toBe(first.body.client_id);
  });

  test("draws an id again that starts with a sign or that another registration holds", async () => {
    const draws = [Buffer.alloc(16, 0xf8), Buffer.alloc(16, 0xff), Buffer.alloc(16, 1), Buffer.alloc(16, 1), Buffer.alloc(16, 2)];
    const { register } = await signInAt({ random: SecureRandom.make(() => draws.shift() ?? Buffer.alloc(16, 3)) });
    expect([Buffer.alloc(16, 0xf8), Buffer.alloc(16, 0xff)].map((bytes) => bytes.toString("base64url")[0])).toEqual(["-", "_"]);
    expect([await register(), await register()]).toEqual([1, 2].map((byte) => Buffer.alloc(16, byte).toString("base64url")));
  });

  test("takes a loopback redirect alone", async () => {
    const { registering, inRow } = await signInAt();
    const refused = ["https://127.0.0.1/callback", "https://example.com/callback", "http://192.168.1.7/callback", "http://127.0.0.1/callback#part", "http://user@127.0.0.1/callback", "http://localhost.example.com/callback", "http://127.0.0.1:80@example.com/", "http://LOCALHOST/callback", "http://127.0.0.2/callback", "http://127.0.0.1\\@example.com/", "http://127.0.0.1:99999/callback", "app://callback", ""];
    await inRow(refused, async (redirect) => expect([redirect, ...refusalOf(await registering({ redirect_uris: [redirect] }))]).toEqual([redirect, 400, "invalid_redirect_uri"]));
    expect(refusalOf(await registering({ redirect_uris: [] }))).toEqual([400, "invalid_redirect_uri"]);
    for (const redirect of ["http://127.0.0.1/callback", "http://[::1]:8080/callback?from=ownmcp", "http://localhost"]) expect([redirect, (await registering({ redirect_uris: [redirect] })).status]).toEqual([redirect, 201]);
  });

  test("counts its bounds in bytes after the decoding of the request", async () => {
    const { registering, answered } = await signInAt();
    const redirectOf = (bytes: number) => "http://127.0.0.1/".padEnd(bytes, "a");
    const escaped = JSON.stringify({ ...metadata, redirect_uris: [redirectOf(2048)] }).replace("http://127.0.0.1/a", `http://127.0.0.1/${"\\"}u0061`);
    const spelled = await answered("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: escaped });
    expect({ escaped: escaped.length - JSON.stringify({ ...metadata, redirect_uris: [redirectOf(2048)] }).length, spelled: spelled.status }).toEqual({ escaped: 5, spelled: 201 });
    const eight = Array.from({ length: 8 }, (_, index) => `http://127.0.0.1/${index}`);
    for (const fields of [{ client_name: "é".repeat(128) }, { redirect_uris: eight }, { redirect_uris: [redirectOf(2048)] }]) expect((await registering(fields)).status).toBe(201);
    for (const fields of [{ client_name: `${"é".repeat(128)}a` }, { redirect_uris: [...eight, "http://127.0.0.1/8"] }, { redirect_uris: [redirectOf(2049)] }]) expect(refusalOf(await registering(fields))).toEqual([400, "invalid_client_metadata"]);
  });

  test("refuses other metadata and a name that a terminal or a line could misread, and keeps the joiner of an emoji", async () => {
    const { registering, inRow } = await signInAt();
    const characters = [0x00, 0x1b, 0x0a, 0x85, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069, 0x200e, 0x200f, 0x061c, 0xd83d].map((point) => String.fromCodePoint(point));
    await inRow(characters, async (character) => expect([character, ...refusalOf(await registering({ client_name: `Name${character}` }))]).toEqual([character, 400, "invalid_client_metadata"]));
    for (const fields of [{ token_endpoint_auth_method: "client_secret_basic" }, { response_types: ["token"] }, { grant_types: ["implicit"] }, { client_name: 7 }]) expect(refusalOf(await registering(fields))).toEqual([400, "invalid_client_metadata"]);
    const family = [0x1f468, 0x200d, 0x1f469].map((point) => String.fromCodePoint(point)).join("");
    const named = [];
    for (const client_name of [family, undefined, " ", "\u200b", "\u3164"]) named.push((await registering({ client_name })).body.client_name);
    expect(named).toEqual([family, "An assistant", "An assistant", "An assistant", "An assistant"]);
  });

  test("answers another method, another content type and a body that is too large without a look at the store", async () => {
    let looks = 0;
    const { answered, registering } = await signInAt({ fixture: { unavailable: ({ purpose }) => purpose === "issuer" && ++looks > 0, cause: "ItemLocked" } });
    const before = looks;
    const sent = (path: string, method: string, type: string, body?: string) => answered(path, { method, headers: { "content-type": type }, ...(body === undefined ? {} : { body }) });
    const form = "application/x-www-form-urlencoded";
    const streamed = new ReadableStream({ start: (controller) => (controller.enqueue(new Uint8Array(100_000)), controller.enqueue(new Uint8Array(100_000)), controller.close()) });
    expect([
      [(await sent("/oauth/register", "GET", "")).status, (await sent("/oauth/token", "PUT", form, "a=b")).status, (await sent("/oauth/authorize", "POST", form, "a=b")).status],
      refusalOf(await sent("/oauth/register", "POST", "text/plain", JSON.stringify(metadata))),
      refusalOf(await sent("/oauth/token", "POST", "application/json", "{}")),
      refusalOf(await sent("/oauth/register", "POST", "application/json", " ".repeat(131_073))),
      refusalOf(await answered("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: streamed })),
    ]).toEqual([[405, 405, 405], [415, "invalid_request"], [415, "invalid_request"], [413, "invalid_request"], [413, "invalid_request"]]);
    const during = looks - before;
    expect([during, (await registering()).status, looks > before]).toEqual([0, 503, true]);
  });

  test("opens a store that a locked keyring kept from the first start, and leaves a lost one closed without a new file", async () => {
    let isLocked = true;
    const first = await signInAt({ fixture: { unavailable: ({ purpose }) => purpose === "issuer" && isLocked, cause: "ItemLocked" } });
    const locked = await first.registering();
    isLocked = false;
    const { id } = await first.signedIn();
    expect([refusalOf(locked), id.length]).toEqual([[503, "temporarily_unavailable"], 22]);
    await first.stop();
    fs.rmSync(registrationsFile(first.root));
    const lost = await signInAt({ root: first.root });
    lost.as("secret-other@example.com");
    const foreign = refusalOf(await lost.registering());
    lost.as(owner.login);
    expect({ foreign, own: refusalOf(await lost.registering()), files: [registrationsFile, registrationsMarker].map((file) => fs.existsSync(file(first.root))) }).toEqual({ foreign: [403, "access_denied"], own: [503, "temporarily_unavailable"], files: [false, true] });
  });
});

test("ten registrations at once look at a locked keyring once, and the next one after the unlock is taken", async () => {
  const root = scratch("sign-in");
  const base = fileCredentials(root);
  const released = Deferred.makeUnsafe<void>();
  let isLocked = true;
  let looks = 0;
  let arrived = 0;
  let look: Effect.Effect<void> = Effect.void;
  const lookup: typeof base.lookup = (ref) => (ref.purpose === "issuer" && isLocked ? Effect.suspend(() => ((looks += 1), Effect.as(look, unavailable("ItemLocked")))) : base.lookup(ref));
  const { registering } = await signInAt({
    root,
    fixture: { credentials: { ...base, lookup } },
    built: (place) => Effect.map(alone(place), (store) => ({ ...store, provisioned: Effect.suspend(() => ((arrived += 1), store.provisioned)) })),
  });
  look = Deferred.await(released);
  [looks, arrived] = [0, 0];
  const waiting = Array.from({ length: 10 }, () => registering());
  await until(() => arrived === 10);
  Deferred.doneUnsafe(released, Exit.void);
  const statuses = (await within(Promise.all(waiting))).map(({ status }) => status);
  isLocked = false;
  expect({ statuses, looks, next: (await registering()).status }).toEqual({ statuses: Array(10).fill(503), looks: 1, next: 201 });
});

test.each(["https://wrong.example", "null"])("a page of someone else with the origin %s gets 403 for each POST with the owner's login, and changes nothing", async (origin) => {
  const { answered, signedIn, list, refresh: renewing, run, issuer: store } = await signInAt();
  const { id, access, refresh } = await signedIn();
  const sent = async (path: string, type: string, body: string) => [path, (await answered(path, { method: "POST", headers: { origin, "content-type": type }, body })).status];
  const form = "application/x-www-form-urlencoded";
  expect([
    await sent("/oauth/register", "application/json", JSON.stringify(metadata)),
    await sent("/oauth/token", form, String(new URLSearchParams({ grant_type: "refresh_token", client_id: id, refresh_token: refresh, resource }))),
    await sent("/oauth/revoke", form, String(new URLSearchParams({ client_id: id, token: refresh }))),
  ]).toEqual([["/oauth/register", 403], ["/oauth/token", 403], ["/oauth/revoke", 403]]);
  const registered = (await run(store.registered)).map(({ registration }) => registration.clientId);
  expect({ registered, reads: await list(access), renewed: (await renewing(id, refresh)).status }).toEqual({ registered: [id], reads: 200, renewed: 200 });
});

describe("registrations without a sign-in", () => {
  const filled = (wire: Wire, count: number, apart = 0) =>
    wire.inRow(Array(count).keys(), async () => {
      const id = await wire.register();
      wire.later(apart);
      return id;
    });
  const kept = async ({ run, issuer: store }: Wire) => (await run(store.registered)).map(({ registration }) => registration.clientId);

  test("stay usable: a sign-in eleven minutes later works with the same id", async () => {
    const wire = await signInAt();
    const id = await wire.register();
    wire.later(11 * minute);
    const { access } = await wire.signedIn(id);
    expect(await wire.list(access)).toBe(200);
  });

  test("are at most 32: a new one takes the place of the oldest alone, though others are older than ten minutes too", async () => {
    const wire = await signInAt();
    const ids = await filled(wire, 32, 5000);
    wire.later(11 * minute);
    const { status, body } = await wire.registering();
    expect({ status, kept: await kept(wire) }).toEqual({ status: 201, kept: [...ids.slice(1), body.client_id] });
  });

  test("keep their place for ten minutes, also across a restart: the next one gets 429 and the time until the oldest gives way", async () => {
    const wire = await signInAt();
    const ids = await filled(wire, 32);
    wire.later(9 * minute + 500);
    const refused = await wire.registering();
    await wire.stop();
    const next = await signInAt({ root: wire.root, time: wire });
    const again = await next.registering();
    expect([refused, again].map((answer) => [...refusalOf(answer), answer.headers.get("retry-after"), answer.headers.get("cache-control")])).toEqual(Array(2).fill([429, "temporarily_unavailable", "60", "no-store"]));
    expect((await kept(next)).sort()).toEqual(ids.sort());
    wire.later(minute - 500);
    expect((await next.registering()).status).toBe(201);
  });

  test("keep their place for ten minutes after a clock that was an hour behind is corrected", async () => {
    const wire = await signInAt();
    wire.later(60 * minute);
    await filled(wire, 31);
    wire.later(-60 * minute);
    const fresh = await wire.register();
    wire.later(60 * minute + 1000);
    const refusal = refusalOf(await wire.registering());
    expect({ refusal, isHeld: (await kept(wire)).includes(fresh) }).toEqual({ refusal: [429, "temporarily_unavailable"], isHeld: true });
  });

  test("give way after a clock that was a day ahead is corrected, the first of them alone", async () => {
    const wire = await signInAt();
    wire.later(24 * 60 * minute);
    const ids = await filled(wire, 32);
    wire.later(-24 * 60 * minute);
    const { status, body } = await wire.registering();
    expect({ status, kept: (await kept(wire)).sort() }).toEqual({ status: 201, kept: [...ids.slice(1), body.client_id].sort() });
  });

  test("keep their place after a clock that was five minutes ahead is corrected", async () => {
    const wire = await signInAt();
    const ids = await filled(wire, 32);
    wire.later(-5 * minute);
    const refused = await wire.registering();
    expect({ refusal: [...refusalOf(refused), refused.headers.get("retry-after")], kept: (await kept(wire)).sort() }).toEqual({ refusal: [429, "temporarily_unavailable", "900"], kept: ids.sort() });
  });

  test("never take the place of one that signed in, also after its family ended", async () => {
    const wire = await signInAt();
    const [living, ended] = [await wire.signedIn(), await wire.signedIn()];
    await wire.revoke(ended.id, ended.refresh);
    const [oldest] = await filled(wire, 32, 2000);
    wire.later(11 * minute);
    await wire.register();
    const held = await kept(wire);
    expect([living.id, ended.id, oldest].map((id) => id !== undefined && held.includes(id))).toEqual([true, true, false]);
  });

  test("200 registrations within a minute: 32 get 201 and the others 429, while an admitted client reads on", async () => {
    const wire = await signInAt();
    const { access } = await wire.signedIn();
    wire.later(minute);
    const statuses = await wire.inRow(Array(200).keys(), async () => {
      const { status, headers } = await wire.registering();
      if (status === 429) expect(headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
      return status;
    });
    expect([201, 429].map((status) => statuses.filter((one) => one === status).length)).toEqual([32, 168]);
    expect(await wire.list(access)).toBe(200);
  });
});

describe("the limit of 120 requests a minute", () => {
  test("holds for both open documents together, names the seconds left, and stops no request of the owner", async () => {
    const wire = await signInAt();
    const { id, refresh } = await wire.signedIn();
    const documents = ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"] as const;
    const asking = (index = 0) => wire.answered(documents[index % 2] ?? documents[0]);
    const statuses = (count: number) => wire.inRow(Array(count).keys(), async (index) => (await asking(index)).status);
    expect(await statuses(121)).toEqual(Array(121).fill(200));
    wire.as("secret-other@example.com");
    expect(await statuses(120)).toEqual(Array(120).fill(200));
    wire.later(20_500);
    const { status, headers } = await asking();
    expect([status, headers.get("retry-after"), headers.get("cache-control")]).toEqual([429, "40", "no-store"]);
    wire.as(owner.login);
    expect([(await asking()).status, (await wire.refresh(id, refresh)).status]).toEqual([200, 200]);
    wire.as();
    wire.later(39_500);
    expect((await asking()).status).toBe(200);
  });

  test("stops an authorization alone once 120 of them arrived, and no refresh", async () => {
    const wire = await signInAt();
    const { id, refresh } = await wire.signedIn();
    wire.later(minute);
    const statuses = await wire.inRow(Array(121).keys(), async () => (await wire.authorizing(id)).status);
    expect({ statuses, renewed: (await wire.refresh(id, refresh)).status }).toEqual({ statuses: [...Array(120).fill(302), 429], renewed: 200 });
  });

  test("counts no GET on /oauth/token: 121 of them leave the owner's refresh", async () => {
    const wire = await signInAt();
    const { id, refresh } = await wire.signedIn();
    const statuses = await wire.inRow(Array(121).keys(), async () => (await wire.answered("/oauth/token")).status);
    expect({ statuses, renewed: (await wire.refresh(id, refresh)).status }).toEqual({ statuses: Array(121).fill(405), renewed: 200 });
  });

  test("holds for registration, token and revocation together, and leaves the authorization", async () => {
    const wire = await signInAt();
    const { id } = await wire.signedIn();
    wire.later(minute);
    const asking = [() => wire.registering({ redirect_uris: [] }), () => wire.refresh(id, "secret-unknown"), () => wire.revoke(id, "secret-unknown")];
    const statuses = await wire.inRow(Array(40).keys(), async () => {
      const answers: number[] = [];
      for (const ask of asking) answers.push((await ask()).status);
      return answers;
    });
    expect(statuses).toEqual(Array(40).fill([400, 400, 200]));
    for (const ask of asking) {
      const refused = await ask();
      expect([...refusalOf(refused), refused.headers.get("retry-after")]).toEqual([429, "temporarily_unavailable", "60"]);
    }
    expect((await wire.authorizing(id)).status).toBe(302);
  });

  test("counts no request without the owner's login: 200 of them to /oauth/token leave the owner's refresh", async () => {
    const wire = await signInAt();
    const { id, refresh } = await wire.signedIn();
    wire.as("secret-other@example.com");
    expect(await wire.inRow(Array(200).keys(), async () => (await wire.refresh(id, refresh)).status)).toEqual(Array(200).fill(403));
    expect((await wire.answered("/oauth/token")).status).toBe(403);
    wire.as(owner.login);
    expect((await wire.refresh(id, refresh)).status).toBe(200);
  });
});

describe("authorization", () => {
  test("ends at a page that names the reason without the owner's login, and signs in an owner whose login the proxy encodes", async () => {
    const { register, authorizing, as } = await signInAt();
    const id = await register();
    for (const [logins, reason] of [[["secret-other@example.com"], reasons.foreign], [[owner.login, owner.login], reasons.foreign], [[], reasons.absent]] as const) {
      as(...logins);
      expect({ logins, ...pageOf(await authorizing(id)) }).toEqual({ logins, ...page(403, reason) });
    }
    await closeRoutes();
    const login = "jörg_müller@example.com";
    const other = await signInAt({ owner: { ...owner, login } });
    const next = await (other.as("=?utf-8?q?j=C3=B6rg=5Fm?= =?utf-8?q?=C3=BCller@example.com?="), other.register());
    expect((await other.authorizing(next)).returned).toEqual({ code: expect.any(String), iss: issuer });
    other.as("=?utf-8?q?j=C3=A4rg=5Fm=C3=BCller@example.com?=");
    expect((await other.authorizing(next)).status).toBe(403);
  });

  test("ends at a page for an unknown client and for a callback that differs in more than its port, and the page holds no text of the request", async () => {
    const { register, authorizing, inRow } = await signInAt();
    const id = await register({ redirect_uris: ["http://127.0.0.1/callback?from=a"] });
    const redirects = ["http://127.0.0.1/callback?from=b", "http://127.0.0.1/callbacks?from=a", "http://127.0.0.1/callback?from=ab", "http://127.0.0.1/callback", "http://localhost/callback?from=a", "https://127.0.0.1/callback?from=a", "http://127.0.0.1:80@example.com/callback?from=a", "http://example.com/<script>", undefined];
    await inRow(redirects, async (redirect_uri) => expect({ redirect_uri, ...pageOf(await authorizing(id, { redirect_uri })) }).toEqual({ redirect_uri, ...page(400, reasons.callback) }));
    const unknown = await authorizing("<script>secret-client</script>", { state: "<script>" });
    expect(pageOf(unknown)).toEqual(page(400, reasons.client));
    expect([unknown.text.includes("script"), unknown.text.includes("Remove OwnMCP in the assistant and add it again."), unknown.headers.get("content-security-policy")]).toEqual([false, true, "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox"]);
    expect([unknown.headers.get("referrer-policy"), unknown.headers.get("x-content-type-options")]).toEqual(["no-referrer", "nosniff"]);
    expect((await authorizing(id, { redirect_uri: "http://127.0.0.1:50123/callback?from=a" })).location).toStartWith("http://127.0.0.1:50123/callback?from=a&code=");
  });

  test.each(["http://127.0.0.1", "http://[::1]", "http://localhost"])("returns to a callback on %s with the exact issuer, and with the state only when there is one", async (origin) => {
    const { register, authorizing, inRow } = await signInAt();
    const id = await register({ redirect_uris: [`${origin}/callback`] });
    const cases = [
      [{ code_challenge_method: undefined }, { error: "invalid_request" }],
      [{ code_challenge_method: "plain" }, { error: "invalid_request" }],
      [{ code_challenge: undefined }, { error: "invalid_request" }],
      [{ code_challenge: "short" }, { error: "invalid_request" }],
      [{ response_type: "token" }, { error: "unsupported_response_type" }],
      [{ scope: "secret-scope" }, { error: "invalid_scope" }],
      [{ scope: ["mcp", "mcp"] }, { error: "invalid_request" }],
      [{ resource: undefined }, { error: "invalid_target" }],
      [{ resource: `${resource}/` }, { error: "invalid_target" }],
      [{ resource: [resource, resource] }, { error: "invalid_target" }],
      [{ scope: undefined }, { code: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }],
      [{ scope: "mcp secret-scope" }, { code: expect.any(String) }],
      [{ scope: "mcp", resource: `HTTPS://${host.toUpperCase()}/mcp` }, { code: expect.any(String) }],
    ] as const;
    for (const state of [undefined, "a b&c=é/+"]) {
      await inRow(cases, async ([fields, outcome]) => {
        const { status, headers, location, returned, text } = await authorizing(id, { redirect_uri: `${origin}:50123/callback`, ...fields, state });
        expect({ fields, status, referrer: headers.get("referrer-policy"), at: location?.split("?")[0], returned, text }).toEqual({ fields, status: 302, referrer: "no-referrer", at: `${origin}:50123/callback`, returned: { ...outcome, iss: issuer, ...(state === undefined ? {} : { state }) }, text: "" });
      });
    }
  });

  test("ends at a page while the registrations cannot be opened", async () => {
    const { authorizing } = await signInAt({ fixture: { unavailable: ({ purpose }) => purpose === "issuer", cause: "ItemLocked" } });
    const stopped = await authorizing("secret-client");
    expect(pageOf(stopped)).toEqual(page(503, "OwnMCP cannot open its registrations right now."));
    expect(stopped.text).toContain('Unlock the device that runs OwnMCP and start the sign-in again. If this page comes back, run "ownmcp storage check" on that device.');
  });
});

test("an issuer with and without its default port is one place: the other spelling closes no registration", async () => {
  const first = await signInAt({ owner: { ...owner, issuer: `${issuer}:443` } });
  const { id, access, refresh } = await first.signedIn();
  const document = (await first.answered("/.well-known/oauth-authorization-server")).body.issuer;
  await first.stop();
  const next = await signInAt({ root: first.root, time: first });
  expect({ document, reads: await next.list(access), renewed: (await next.refresh(id, refresh)).status, issuers: (await next.run(next.issuer.registered)).map(({ registration }) => registration.issuer) }).toEqual({ document: issuer, reads: 200, renewed: 200, issuers: [issuer] });
});

test("no log line names the prefix, the host, a client, its name, a login, a code, a verifier or a token", async () => {
  let isLost = false;
  const wire = await signInAt({ fixture: { commit: () => (isLost ? "before" : undefined) } });
  const { id, access, refresh } = await wire.signedIn();
  await wire.list(access);
  await wire.authorizing(id, { redirect_uri: `${callback}x` });
  isLost = true;
  expect([(await wire.registering()).status, (await wire.refresh(id, refresh)).status]).toEqual([503, 503]);
  isLost = false;
  await wire.refresh(id, refresh);
  await wire.revoke(id, refresh);
  await wire.run(Effect.logWarning("The log is read."));
  const lines = [...wire.logs, ...wire.route.logs];
  expect({ named: lines.filter((line) => [/secret-/, new RegExp(id), new RegExp(access), new RegExp(refresh)].some((name) => name.test(line))), read: lines.length > 0 }).toEqual({ named: [], read: true });
});
