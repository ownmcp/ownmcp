import type { Journal } from "./attempt.ts";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import type { Authority, Scope } from "./grant.ts";

type Holds<T extends true> = T;
type Refused<T> = [T] extends [Parameters<Journal["find"]>[0]] ? false : true;
type Accepted<T> = [T] extends [Parameters<Journal["find"]>[0]] ? true : false;

type Plain = { readonly principal: Principal; readonly account: string; readonly integration: string; readonly tool: string };

export type AWriteAuthorityOpensAJournalLookup = Holds<Accepted<Authority<"write">>>;
export type APlainScopeOpensNoJournalLookup = Holds<Refused<Plain>>;
export type AReadAuthorityOpensNoJournalLookup = Holds<Refused<Authority<"read">>>;

type Resolves<T> = [T] extends [Parameters<Journal["resolve"]>[0]] ? true : false;
type Unresolved<T> = [T] extends [Parameters<Journal["resolve"]>[0]] ? false : true;

export type AScopeOfAPrincipalOpensAnAttemptIdLookup = Holds<Resolves<Scope>>;
export type APlainStringOpensNoAttemptIdLookup = Holds<Unresolved<string>>;
