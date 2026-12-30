import { ExtensionOrigin } from "@ownmcp.dev/protocol/interface";
import { Schema } from "effect";

declare const OWNMCP_COMPANION_ORIGIN: string | undefined;

const productionOrigin: string | undefined = undefined;

const decoded = Schema.decodeUnknownSync(ExtensionOrigin);

export const originNamed = (named: string | undefined) => (named === undefined || named === "" ? productionOrigin : decoded(named));

export const companionOrigin = originNamed(typeof OWNMCP_COMPANION_ORIGIN === "string" ? OWNMCP_COMPANION_ORIGIN : undefined);

export const earlierCompanionOrigins: readonly string[] = [];
