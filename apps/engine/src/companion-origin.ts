import { ExtensionOrigin } from "@ownmcp.dev/protocol/interface";
import { Schema } from "effect";

declare const OWNMCP_COMPANION: string | undefined;

export const registrationFile = "dev.ownmcp.companion.json";

export const productionOrigin: string | undefined = undefined;

const decoded = Schema.decodeUnknownSync(ExtensionOrigin);

export const originNamed = (named: string | undefined) => (named === undefined || named === "" ? productionOrigin : decoded(named));

const markerStart = "ownmcp-companion:";

const noExtension = "none";

export const companionMarker = (origin: string | undefined) => `${markerStart}${origin ?? noExtension}`;

export const parseCompanionMarker = (marker: string) => {
  if (!marker.startsWith(markerStart)) throw new Error(`The embedded browser extension ${JSON.stringify(marker)} is malformed.`);
  const named = marker.slice(markerStart.length);
  return named === noExtension ? undefined : decoded(named);
};

export const companionOrigin = typeof OWNMCP_COMPANION === "string" ? parseCompanionMarker(OWNMCP_COMPANION) : productionOrigin;

export const earlierCompanionOrigins: readonly string[] = [];
