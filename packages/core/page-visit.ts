import type { Page, PageRead } from "@ownmcp.dev/format/page";
import type { SessionReply, SessionRequest } from "./executor.ts";

export type PageVisit = Pick<SessionRequest, "account" | "operation" | "url" | "unpaused" | "heard"> & {
  readonly page: Page;
  readonly limit?: number;
  readonly pager?: { readonly within: string; readonly number: number };
};

export type PageVisited = { readonly kind: "read"; readonly page: PageRead } | { readonly kind: "absent" } | { readonly kind: "changed" } | { readonly kind: "reply"; readonly reply: SessionReply };
