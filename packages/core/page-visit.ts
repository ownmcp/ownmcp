import type { NotReadReason, Page, PageRead } from "@ownmcp.dev/format/page";
import { visitBounds } from "@ownmcp.dev/format/visits";
import type { SessionReply, SessionRequest } from "./executor.ts";

export type { NotReadReason };

export const startOf = (begun: number) => begun + visitBounds.lastStartMs;

export const endOf = (begun: number) => begun + visitBounds.endMs;

export type PageVisit = Pick<SessionRequest, "account" | "operation" | "url" | "unpaused" | "heard"> & {
  readonly page: Page;
  readonly limit?: number;
  readonly notAfter?: number;
  readonly pager?: { readonly within: string; readonly number: number };
};

export type PageVisited = { readonly kind: "read"; readonly page: PageRead } | { readonly kind: "absent" } | { readonly kind: "changed" } | { readonly kind: "reply"; readonly reply: SessionReply };
