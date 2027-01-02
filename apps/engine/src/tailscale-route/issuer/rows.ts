import { createHash } from "node:crypto";
import { Grant, type Registration } from "@ownmcp.dev/contracts/grant";
import { StoreRefused } from "@ownmcp.dev/mirror/store";
import { Duration, Effect, Option, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import type { GrantGeneration } from "../../grant-generation.ts";
import { freshGrant, tailscale } from "../../profiles.ts";
import type { Bearer } from "../registries.ts";

export const accessLifetime = Duration.toMillis("1 hour");

export const refreshLifetime = Duration.toMillis("30 days");

export const repeatWindow = Duration.toMillis("60 seconds");

export const protectedPending = Duration.toMillis("10 minutes");

export const maxPending = 32;

export type OwnerBinding = { readonly device: string; readonly node: string; readonly user: string; readonly login: string; readonly issuer: string; readonly resource: string };

export type Rights = { readonly grant: Grant; readonly desktopControl: boolean; readonly recording: boolean };

export type Registered = {
  readonly registration: Registration;
  readonly name: string;
  readonly redirects: ReadonlyArray<string>;
  readonly generation: number;
  readonly fenced: boolean;
  readonly registeredAt: number;
  readonly usedAt: number | undefined;
  readonly answeredAt: number | undefined;
  readonly family: string | undefined;
  readonly signedInAt: number | undefined;
  readonly endsAt: number | undefined;
  readonly rights: Rights | undefined;
  readonly grantGeneration: GrantGeneration | undefined;
};

export type Memory = { readonly registered: ReadonlyMap<string, Registered>; readonly bearers: ReadonlyMap<string, Bearer> };

export type NewRegistration = { readonly clientId: string; readonly name: string; readonly redirects: ReadonlyArray<string> };

export type Registering = { readonly _tag: "Registered"; readonly registration: Registration } | { readonly _tag: "Full"; readonly freeAt: number } | { readonly _tag: "Unbound" };

export type Secrets = { readonly access: string; readonly refresh: string };

export type Exchange = Secrets & { readonly registration: Registration; readonly generation: number; readonly family: string | undefined; readonly code: string; readonly bindings: string; readonly codeUntil: number };

export type Refresh = { readonly registration: Registration; readonly refresh: string; readonly next: Secrets };

export type Issued = { readonly bearer: Bearer; readonly refreshUntil: number };

export type Started = ({ readonly _tag: "Started" } & Issued) | { readonly _tag: "Redeemed" } | { readonly _tag: "Ended" };

export type Rotated = ({ readonly _tag: "Rotated" } & Issued) | { readonly _tag: "Repeated" } | { readonly _tag: "Reused" } | { readonly _tag: "Ended" } | { readonly _tag: "Expired" } | { readonly _tag: "Unknown" };

export type Revoked = "token" | "family" | "nothing" | "foreign";

export type Receipt = { readonly registration: Registration; readonly family: string; readonly bindings: string; readonly expiresAt: number };

export type Switches = { readonly desktopControl?: false; readonly recording?: boolean };

type RegistrationRow = {
  readonly client: string;
  readonly issuer: string;
  readonly name: string;
  readonly redirects: string;
  readonly generation: number;
  readonly fenced: number;
  readonly registered_at: number;
  readonly used_at: number | null;
  readonly answered_at: number | null;
  readonly family: string | null;
  readonly signed_in_at: number | null;
  readonly ends_at: number | null;
  readonly value: string | null;
  readonly desktop_control: number | null;
  readonly recording: number | null;
  readonly grant_generation: GrantGeneration | null;
};

type TokenRow = { readonly digest: string; readonly client: string; readonly generation: number; readonly kind: "access" | "refresh"; readonly expires_at: number; readonly spent_at: number | null };

export const nothingHeld: Memory = { registered: new Map(), bearers: new Map() };

export const digestOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

const Redirects = Schema.fromJsonString(Schema.Array(Schema.String));

const StoredGrant = Schema.fromJsonString(Schema.toCodecJson(Grant));

const encodeGrant = Schema.encodeSync(StoredGrant);

const decodeGrant = Schema.decodeUnknownEffect(StoredGrant);

const decodeRedirects = Schema.decodeUnknownEffect(Redirects);

const encodeRedirects = Schema.encodeSync(Redirects);

const decoded = <A, E>(read: Effect.Effect<A, E>) => Effect.mapError(read, () => new StoreRefused({ reason: "Damaged", detail: "a row of the registrations does not read" }));

export const isSame = (one: Registration, other: Registration) => one.issuer === other.issuer && one.clientId === other.clientId;

const heldRows = (sql: SqlClient.SqlClient) => sql<RegistrationRow>`
  SELECT registration.*, registration_grant.value, registration_grant.desktop_control, registration_grant.recording, registration_grant.grant_generation,
    (SELECT MAX(token.expires_at) FROM token WHERE token.client = registration.client AND token.generation = registration.generation AND token.kind = 'refresh' AND token.spent_at IS NULL) AS ends_at
  FROM registration LEFT JOIN registration_grant USING (client) ORDER BY registration.registered_at, registration.client`;

const registeredOf = (row: RegistrationRow) =>
  Effect.gen(function* () {
    const held: Registered = {
      registration: { issuer: row.issuer, clientId: row.client },
      name: row.name,
      redirects: yield* decoded(decodeRedirects(row.redirects)),
      generation: row.generation,
      fenced: row.fenced === 1,
      registeredAt: row.registered_at,
      usedAt: row.used_at ?? undefined,
      answeredAt: row.answered_at ?? undefined,
      family: row.family ?? undefined,
      signedInAt: row.signed_in_at ?? undefined,
      endsAt: row.family === null ? undefined : (row.ends_at ?? undefined),
      rights: row.value === null ? undefined : { grant: yield* decoded(decodeGrant(row.value)), desktopControl: row.desktop_control === 1, recording: row.recording === 1 },
      grantGeneration: row.grant_generation ?? undefined,
    };
    return held;
  });

export const readMemory = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const rows = yield* Effect.forEach(yield* heldRows(sql), registeredOf);
    const registered = new Map(rows.map((held) => [held.registration.clientId, held]));
    const bearers = new Map<string, Bearer>();
    for (const { digest, client, generation, expires_at } of yield* sql<TokenRow>`SELECT * FROM token WHERE kind = 'access'`) {
      const held = registered.get(client);
      if (held?.family === undefined || held.fenced || held.generation !== generation) continue;
      bearers.set(digest, { registration: held.registration, family: held.family, generation, token: digest, expiresAt: expires_at });
    }
    return { registered, bearers } satisfies Memory;
  });

const heldIn = (sql: SqlClient.SqlClient, { issuer, clientId }: Registration) =>
  Effect.map(sql<Pick<RegistrationRow, "generation" | "fenced" | "family">>`SELECT generation, fenced, family FROM registration WHERE client = ${clientId} AND issuer = ${issuer}`, ([row]) => row);

const tokenIn = (sql: SqlClient.SqlClient, secret: string) => Effect.map(sql<TokenRow>`SELECT * FROM token WHERE digest = ${digestOf(secret)}`, ([row]) => row);

const advancing = (sql: SqlClient.SqlClient) => sql`UPDATE grant_counter SET value = value + 1`;

const closing = (sql: SqlClient.SqlClient, clientId: string) =>
  Effect.gen(function* () {
    yield* sql`UPDATE registration SET generation = generation + 1, family = NULL, signed_in_at = NULL WHERE client = ${clientId}`;
    yield* advancing(sql);
    yield* sql`UPDATE registration_grant SET desktop_control = 0, recording = 0, grant_generation = (SELECT value FROM grant_counter) WHERE client = ${clientId}`;
    yield* sql`DELETE FROM token WHERE client = ${clientId} AND kind = 'access'`;
  });

const issued = (sql: SqlClient.SqlClient, registration: Registration, family: string, generation: number, { access, refresh }: Secrets, now: number) =>
  Effect.gen(function* () {
    const { clientId } = registration;
    const [token, expiresAt, refreshUntil] = [digestOf(access), now + accessLifetime, now + refreshLifetime];
    yield* sql`DELETE FROM token WHERE expires_at <= ${now} AND (kind = 'access' OR generation <> (SELECT registration.generation FROM registration WHERE registration.client = token.client))`;
    yield* sql`INSERT INTO token (digest, client, generation, kind, expires_at) VALUES (${token}, ${clientId}, ${generation}, 'access', ${expiresAt})`;
    yield* sql`INSERT INTO token (digest, client, generation, kind, expires_at) VALUES (${digestOf(refresh)}, ${clientId}, ${generation}, 'refresh', ${refreshUntil})`;
    return { bearer: { registration, family, generation, token, expiresAt }, refreshUntil } satisfies Issued;
  });

export const bind = (sql: SqlClient.SqlClient, { device, node, user, login, issuer, resource }: OwnerBinding) =>
  Effect.gen(function* () {
    const same = yield* sql`SELECT id FROM owner_binding WHERE device = ${device} AND node = ${node} AND user = ${user} AND login = ${login} AND issuer = ${issuer} AND resource = ${resource}`;
    if (same.length > 0) return false;
    for (const { client } of yield* sql<{ readonly client: string }>`SELECT client FROM registration WHERE fenced = 0`) yield* closing(sql, client);
    yield* sql`UPDATE registration SET fenced = 1`;
    yield* sql`INSERT OR REPLACE INTO owner_binding (id, device, node, user, login, issuer, resource) VALUES (1, ${device}, ${node}, ${user}, ${login}, ${issuer}, ${resource})`;
    return true;
  });

export const register = (sql: SqlClient.SqlClient, { clientId, name, redirects }: NewRegistration, now: number) =>
  Effect.gen(function* () {
    const [bound] = yield* sql<{ readonly issuer: string }>`SELECT issuer FROM owner_binding`;
    if (bound === undefined) return { _tag: "Unbound" } satisfies Registering;
    const pending = yield* sql<Pick<RegistrationRow, "client" | "registered_at">>`
      SELECT client, registered_at FROM registration WHERE client NOT IN (SELECT client FROM registration_grant) ORDER BY rowid`;
    const [oldest] = pending;
    if (oldest !== undefined && pending.length >= maxPending) {
      const freeAt = oldest.registered_at + protectedPending;
      if (Math.abs(now - oldest.registered_at) < protectedPending) return { _tag: "Full", freeAt } satisfies Registering;
      yield* sql`DELETE FROM registration WHERE client = ${oldest.client}`;
    }
    yield* sql`INSERT INTO registration (client, issuer, name, redirects, generation, fenced, registered_at) VALUES (${clientId}, ${bound.issuer}, ${name}, ${encodeRedirects(redirects)}, 1, 0, ${now})`;
    return { _tag: "Registered", registration: { issuer: bound.issuer, clientId } } satisfies Registering;
  });

export const start = (sql: SqlClient.SqlClient, { registration, generation, family: bound, code, bindings, codeUntil, ...secrets }: Exchange, now: number) =>
  Effect.gen(function* () {
    yield* sql`DELETE FROM receipt WHERE expires_at <= ${now}`;
    if ((yield* sql`SELECT code FROM receipt WHERE code = ${digestOf(code)}`).length > 0) return { _tag: "Redeemed" } satisfies Started;
    const held = yield* heldIn(sql, registration);
    if (held === undefined || held.fenced === 1 || held.generation !== generation || (held.family ?? undefined) !== bound || codeUntil <= now) return { _tag: "Ended" } satisfies Started;
    const { clientId } = registration;
    if (held.family !== null) yield* closing(sql, clientId);
    const family = crypto.randomUUID();
    yield* sql`UPDATE registration SET family = ${family}, signed_in_at = ${now} WHERE client = ${clientId}`;
    if ((yield* sql`SELECT client FROM registration_grant WHERE client = ${clientId}`).length === 0) yield* advancing(sql);
    yield* sql`INSERT INTO registration_grant (client, value, desktop_control, recording, grant_generation) VALUES (${clientId}, ${encodeGrant(freshGrant(tailscale(registration)))}, 0, 0, (SELECT value FROM grant_counter))
      ON CONFLICT (client) DO UPDATE SET desktop_control = 0, recording = 0`;
    yield* sql`INSERT INTO receipt (code, client, family, bindings, expires_at) VALUES (${digestOf(code)}, ${clientId}, ${family}, ${bindings}, ${codeUntil})`;
    return { _tag: "Started", ...(yield* issued(sql, registration, family, held.family === null ? generation : generation + 1, secrets, now)) } satisfies Started;
  });

export const receiptOf = (sql: SqlClient.SqlClient, code: string, now: number) =>
  Effect.map(
    sql<{ readonly issuer: string; readonly client: string; readonly family: string; readonly bindings: string; readonly expires_at: number }>`
      SELECT registration.issuer, receipt.* FROM receipt JOIN registration USING (client) WHERE receipt.code = ${digestOf(code)} AND receipt.expires_at > ${now}`,
    ([row]) => Option.map(Option.fromUndefinedOr(row), ({ issuer, client, family, bindings, expires_at }): Receipt => ({ registration: { issuer, clientId: client }, family, bindings, expiresAt: expires_at })),
  );

export const rotate = (sql: SqlClient.SqlClient, { registration, refresh, next }: Refresh, now: number) =>
  Effect.gen(function* () {
    const { clientId } = registration;
    const token = yield* tokenIn(sql, refresh);
    const held = yield* heldIn(sql, registration);
    if (held === undefined || token?.kind !== "refresh" || token.client !== clientId) return { _tag: "Unknown" } satisfies Rotated;
    if (held.family === null || token.generation !== held.generation) return { _tag: "Ended" } satisfies Rotated;
    if (token.spent_at !== null) {
      if (now - token.spent_at < repeatWindow) return { _tag: "Repeated" } satisfies Rotated;
      yield* closing(sql, clientId);
      return { _tag: "Reused" } satisfies Rotated;
    }
    if (token.expires_at <= now) return { _tag: "Expired" } satisfies Rotated;
    yield* sql`UPDATE token SET spent_at = ${now} WHERE digest = ${token.digest}`;
    return { _tag: "Rotated", ...(yield* issued(sql, registration, held.family, held.generation, next, now)) } satisfies Rotated;
  });

export const revoke = (sql: SqlClient.SqlClient, registration: Registration, secret: string) =>
  Effect.gen(function* () {
    const token = yield* tokenIn(sql, secret);
    if (token === undefined) return "nothing" satisfies Revoked;
    const held = yield* heldIn(sql, registration);
    if (held === undefined || token.client !== registration.clientId) return "foreign" satisfies Revoked;
    if (token.generation !== held.generation) return "nothing" satisfies Revoked;
    if (token.kind === "refresh") {
      yield* closing(sql, registration.clientId);
      return "family" satisfies Revoked;
    }
    yield* sql`DELETE FROM token WHERE digest = ${token.digest}`;
    return "token" satisfies Revoked;
  });

export const close = (sql: SqlClient.SqlClient, registration: Registration, family: string | undefined) =>
  Effect.gen(function* () {
    const held = yield* heldIn(sql, registration);
    if (held === undefined || held.family === null || (family !== undefined && held.family !== family)) return false;
    yield* closing(sql, registration.clientId);
    return true;
  });

export const remove = (sql: SqlClient.SqlClient, { clientId }: Registration) =>
  Effect.gen(function* () {
    yield* advancing(sql);
    yield* sql`DELETE FROM receipt WHERE client = ${clientId}`;
    yield* sql`DELETE FROM token WHERE client = ${clientId}`;
    yield* sql`DELETE FROM registration_grant WHERE client = ${clientId}`;
    yield* sql`DELETE FROM registration WHERE client = ${clientId}`;
  });

export const regrant = (sql: SqlClient.SqlClient, { clientId }: Registration, grant: Grant) =>
  Effect.gen(function* () {
    yield* advancing(sql);
    yield* sql`UPDATE registration_grant SET value = ${encodeGrant(grant)}, grant_generation = (SELECT value FROM grant_counter) WHERE client = ${clientId}`;
  });

export const reduced = (sql: SqlClient.SqlClient, { clientId }: Registration, grant: Grant) => sql`UPDATE registration_grant SET value = ${encodeGrant(grant)} WHERE client = ${clientId}`;

export const turn = (sql: SqlClient.SqlClient, { clientId }: Registration, { desktopControl, recording }: Switches) =>
  Effect.gen(function* () {
    if (desktopControl !== undefined) yield* sql`UPDATE registration_grant SET desktop_control = 0 WHERE client = ${clientId}`;
    if (recording !== undefined) yield* sql`UPDATE registration_grant SET recording = ${recording ? 1 : 0} WHERE client = ${clientId}`;
  });

export const note = (sql: SqlClient.SqlClient, { clientId }: Registration, event: "used" | "answered", now: number) =>
  event === "used" ? sql`UPDATE registration SET used_at = ${now} WHERE client = ${clientId}` : sql`UPDATE registration SET answered_at = ${now} WHERE client = ${clientId}`;
