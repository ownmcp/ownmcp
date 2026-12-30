import type { CaptureDelete, CaptureDeletion } from "@ownmcp.dev/contracts/capture";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { grantDenied } from "@ownmcp.dev/core/grant";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { Effect } from "effect";
import { AccountData } from "./account-data.ts";
import { Principal } from "./profiles.ts";

const oneOwner: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Name an account or a site, one of them per call." }], paths: ["/site"] };

const siteOf = (named: string) => URL.parse(/^\s*[a-z][a-z0-9+.-]*:\/\//iu.test(named) ? named.trim() : `https://${named.trim()}`)?.host ?? named;

const ownerOf = ({ account, site }: CaptureDelete): CaptureOwner | undefined => {
  if (account !== undefined) return { _tag: "Account", account };
  return site === undefined ? undefined : { _tag: "Site", site: siteOf(site) };
};

export const deleteCaptures = (request: CaptureDelete) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    if (request.account !== undefined && request.site !== undefined) return yield* Effect.fail(oneOwner);
    const { captureOwners, eraseCaptures } = yield* AccountData;
    const owner = ownerOf(request);
    const cause = owner === undefined ? undefined : yield* eraseCaptures(owner);
    const owners = (yield* captureOwners).map(({ owner: held, bytes, opens }) => (held._tag === "Account" ? { account: held.account, bytes, opens } : { site: held.site, bytes, opens }));
    return { deletion: owner === undefined ? null : cause === undefined ? { result: "erased" } : { result: "held", cause }, owners } satisfies CaptureDeletion;
  });
