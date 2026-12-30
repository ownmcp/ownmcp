import { type Entry, Grant, type Level } from "@ownmcp.dev/contracts/grant";
import { Schema } from "effect";
import type { Account, Action } from "./draft.ts";

const integration = "linkedin";

const account = (id: string): Account => ({ kind: "account", account: id, integration });

export const alex = account("alex-morgan");
export const consulting = account("alex-morgan-consulting");
export const sam = account("sam-lee");
export const accounts = [alex, consulting, sam];

const labels: Readonly<Record<string, string>> = { "alex-morgan": "Alex Morgan", "alex-morgan-consulting": "Alex Consulting", "sam-lee": "Sam Lee" };

export const label = (held: Account) => labels[held.account] ?? held.account;

const action = (name: string, effect: Action["effect"], group?: string): Action => ({ name, effect, integration, label: name, group });

export const send = action("send_message", "write", "Messages");
export const inbox = action("read_inbox", "read", "Messages");
export const people = action("search_people", "read", "People");
export const apply = action("apply_job", "write", "Jobs");
export const actions = [send, inbox, people, apply];

export const entry = (held: Account, level: Level, exceptions: ReadonlyArray<string> = []): Entry => ({ kind: "account", account: held.account, integration, level, exceptions });

export const grantOf = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownSync(Grant)({ principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [], ...fields });
