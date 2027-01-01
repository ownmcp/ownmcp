import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import type { EntityCursor } from "@ownmcp.dev/mirror/changelog";
import { Option, Schema } from "effect";
import type { Accepted } from "../policy.ts";

export type Surface = "mcp" | "cli";

export type Reader = { readonly surface: Surface; readonly principal: Principal | { readonly entry: "owner" }; readonly integration: string; readonly account: string };

export type Rights = { readonly installation: string; readonly grant: number; readonly kinds: ReadonlyArray<string>; readonly accepted: ReadonlyArray<Accepted> };

export type Place = { readonly generation: number; readonly sequence: number };

export type Opened = Place & { readonly current: boolean };

const forms = { position: 1, continuation: 2 } as const;

const wordBytes = 6;
const digestBytes = 16;
const bodyBytes = 1 + 2 * wordBytes + digestBytes;

const After = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));

const decodeAfter = Schema.decodeUnknownOption(After);

const digestOf = (value: ReadonlyArray<unknown>) => createHash("sha256").update(JSON.stringify(value)).digest();

const principalText = ({ principal }: Reader) => {
  switch (principal.entry) {
    case "owner":
    case "desktop":
      return [principal.entry];
    case "stdio":
      return [principal.entry, principal.profile];
    case "tailscale":
      return [principal.entry, principal.issuer, principal.clientId];
  }
};

export const makePositions = (secret: Uint8Array, reader: Reader, rights: Rights) => {
  const reading = digestOf([reader.surface, principalText(reader), reader.integration, reader.account]);
  const accepted = rights.accepted.map(({ digest, entity }) => JSON.stringify([digest, entity])).toSorted();
  const allowed = createHmac("sha256", secret).update(digestOf([rights.installation, rights.grant, rights.kinds.toSorted(), accepted])).digest().subarray(0, digestBytes);
  const signatureOf = (body: Uint8Array) => createHmac("sha256", secret).update(reading).update(body).digest().subarray(0, digestBytes);

  const sealed = (form: keyof typeof forms, { generation, sequence }: Place, after: Uint8Array = new Uint8Array()) => {
    const body = Buffer.concat([Buffer.alloc(bodyBytes), after]);
    body.writeUInt8(forms[form], 0);
    body.writeUIntBE(sequence, 1, wordBytes);
    body.writeUIntBE(generation, 1 + wordBytes, wordBytes);
    body.set(allowed, 1 + 2 * wordBytes);
    return Buffer.concat([body, signatureOf(body)]).toString("base64url");
  };

  const opened = (form: keyof typeof forms, text: string) => {
    const bytes = Buffer.from(text, "base64url");
    if (bytes.length < bodyBytes + digestBytes || bytes.toString("base64url") !== text) return undefined;
    const body = bytes.subarray(0, -digestBytes);
    if (body.readUInt8(0) !== forms[form] || !timingSafeEqual(bytes.subarray(-digestBytes), signatureOf(body))) return undefined;
    const place: Opened = { sequence: body.readUIntBE(1, wordBytes), generation: body.readUIntBE(1 + wordBytes, wordBytes), current: timingSafeEqual(body.subarray(1 + 2 * wordBytes, bodyBytes), allowed) };
    return { place, after: body.subarray(bodyBytes) };
  };

  return {
    position: (place: Place) => sealed("position", place),
    continuation: (place: Place, { id, kind }: EntityCursor) => sealed("continuation", place, Buffer.from(JSON.stringify([id, kind]))),
    openPosition: (text: string): Opened | undefined => opened("position", text)?.place,
    openContinuation: (text: string): (Opened & { readonly after: EntityCursor }) | undefined => {
      const found = opened("continuation", text);
      if (found === undefined) return undefined;
      return Option.getOrUndefined(Option.map(decodeAfter(found.after.toString()), ([id, kind]) => ({ ...found.place, after: { id, kind } })));
    },
  };
};

export type Positions = ReturnType<typeof makePositions>;
