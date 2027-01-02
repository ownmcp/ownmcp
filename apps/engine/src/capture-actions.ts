import type { CaptureDelete, CaptureDeletion } from "@ownmcp.dev/contracts/capture";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { grantDenied } from "@ownmcp.dev/core/grant";
import type { OwnerSummary } from "@ownmcp.dev/mirror/capture";
import type { CaptureSelection } from "@ownmcp.dev/mirror/fence";
import { Effect, Option } from "effect";
import { AccountData } from "./account-data.ts";
import { Authoring } from "./authoring.ts";
import { Principal } from "./profiles.ts";

const oneOwner: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Name an account or a site, one of them per call." }], paths: ["/site"] };

const siteOf = (named: string) => URL.parse(/^\s*[a-z][a-z0-9+.-]*:\/\//iu.test(named) ? named.trim() : `https://${named.trim()}`)?.host ?? named;

const ownerOf = ({ account, site }: CaptureDelete): CaptureSelection | undefined => {
  if (account !== undefined) return { _tag: "Account", account };
  return site === undefined ? undefined : { _tag: "Site", site: siteOf(site) };
};

const shownOwners = (held: ReadonlyArray<OwnerSummary>): CaptureDeletion["owners"] => {
  const sites = Map.groupBy(held.filter(({ owner }) => owner._tag === "Site"), ({ owner }) => (owner._tag === "Site" ? owner.site : ""));
  return [
    ...held.flatMap(({ owner, bytes, opens }) => (owner._tag === "Account" ? [{ account: owner.account, bytes, opens }] : [])),
    ...[...sites].map(([site, stores]) => ({ site, bytes: stores.reduce((total, { bytes }) => total + bytes, 0), opens: stores.every(({ opens }) => opens) })),
  ];
};

export const deleteCaptures = (request: CaptureDelete) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    if (request.account !== undefined && request.site !== undefined) return yield* Effect.fail(oneOwner);
    const { captureOwners, eraseCaptures } = yield* AccountData;
    const owner = ownerOf(request);
    const authoring = yield* Effect.serviceOption(Authoring);
    const cause = owner === undefined ? undefined : yield* Option.match(authoring, { onNone: () => eraseCaptures(owner), onSome: ({ deleting }) => deleting(owner, eraseCaptures(owner)) });
    const owners = shownOwners(yield* captureOwners);
    return { deletion: owner === undefined ? null : cause === undefined ? { result: "erased" } : { result: "held", cause }, owners } satisfies CaptureDeletion;
  });
