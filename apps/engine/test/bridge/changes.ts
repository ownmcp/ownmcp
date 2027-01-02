import { BridgeEvent, Change } from "@ownmcp.dev/bridge-sdk/connect";
import { Alias } from "@ownmcp.dev/bridge-sdk/identity";
import { Message } from "@ownmcp.dev/bridge-sdk/message";
import { Schema } from "effect";
import type { Account } from "../../src/bridge/intake-rows.ts";

export const operation = { name: "list_rooms", effect: "read", input: {}, output: {}, entities: ["room"] } as const;

export const account: Account = { platform: "invented", id: "account-1", capabilities: { messageIds: "account", operations: [operation] } };

export const at = (time: string) => `2026-12-01T${time}:00.000Z`;

export const address = (id: string) => ({ platform: account.platform, account: account.id, id });

export const decodeChange = Schema.decodeUnknownSync(Change, { onExcessProperty: "error" });

export const decodeMessage = Schema.decodeUnknownSync(Message, { onExcessProperty: "error" });

const decodeAlias = Schema.decodeUnknownSync(Alias);

export const decodeEvent = Schema.decodeUnknownSync(BridgeEvent, { onExcessProperty: "error" });

export interface Happened {
  readonly at?: string;
  readonly occurrence?: string;
}

const happened = ({ at: time, occurrence }: Happened) => ({ ...(time === undefined ? {} : { timestamp: at(time) }), ...(occurrence === undefined ? {} : { occurrence }) });

type File = string | { readonly id: string; readonly locator: string };

const files = (list: ReadonlyArray<File>) => list.map((file) => (typeof file === "string" ? { id: file } : file));

const authorId = (by: string | null | undefined) => (by === undefined || by === null ? {} : { authorId: by });

export interface Said {
  readonly chat?: string;
  readonly by?: string | null;
  readonly sent?: string;
  readonly files?: ReadonlyArray<File>;
}

export const text = (id: string, words: string, { chat = "garden", by = "ada", sent = "10:00", files: names = [] }: Said = {}) =>
  decodeMessage({ id, thread: address(chat), timestamp: at(sent), contentState: "normal", author: { id: by, isSelf: false }, text: words, mentions: [], attachments: files(names) });

export const hidden = (id: string, contentState: "expiring" | "view_once" | "withheld", { chat = "garden", by, sent = "10:00" }: Said = {}) => decodeMessage({ id, thread: address(chat), timestamp: at(sent), contentState, ...authorId(by) });

export const created = (message: Message, { occurrence }: Happened = {}): Change => ({ ...decodeChange({ _tag: "MessageCreated", message: Schema.encodeSync(Message)(message), ...happened({ ...(occurrence === undefined ? {} : { occurrence }) }) }) });

export const said = (id: string, words: string, options: Said & Happened = {}) => created(text(id, words, options), options);

export const concealed = (id: string, state: "expiring" | "view_once" | "withheld", options: Said & Happened = {}) => created(hidden(id, state, options), options);

export const edited = (messageId: string, words: string, { chat = "garden", by, files: names, ...when }: Said & Happened = {}) =>
  decodeChange({ _tag: "MessageEdited", thread: address(chat), messageId, ...authorId(by), ...happened(when), content: { text: words, mentions: [], ...(names === undefined ? {} : { attachments: files(names) }) } });

export const deleted = (messageId: string, { chat = "garden", by, isChatNamed = true, ...when }: Said & Happened & { readonly isChatNamed?: boolean } = {}) =>
  decodeChange({ _tag: "MessageDeleted", messageId, ...(isChatNamed ? { thread: address(chat) } : {}), ...authorId(by), ...happened(when) });

export const reacted = (messageId: string, userId: string | null, emoji: string, { chat = "garden", ...when }: Said & Happened = {}) => decodeChange({ _tag: "ReactionAdded", thread: address(chat), messageId, userId, emoji, ...happened(when) });

export const unreacted = (messageId: string, userId: string | null, emoji?: string, { chat = "garden", ...when }: Said & Happened = {}) =>
  decodeChange({ _tag: "ReactionRemoved", thread: address(chat), messageId, userId, ...(emoji === undefined ? {} : { emoji }), ...happened(when) });

export const chat = (id: string, name: string, when: Happened = {}) => decodeChange({ _tag: "ThreadUpdated", info: { thread: address(id), kind: "channel", name }, ...happened(when) });

export const person = (id: string, name: string, when: Happened = {}) => decodeChange({ _tag: "PersonUpdated", person: { id, name, isSelf: false }, ...happened(when) });

export const row = (key: string, name: string, { files: names, ...when }: Pick<Said, "files"> & Happened = {}) =>
  decodeChange({ _tag: "RowObserved", entity: "room", key, row: { name }, ...(names === undefined ? {} : { attachments: files(names) }), ...happened(when) });

export const rowGone = (key: string, when: Happened = {}) => decodeChange({ _tag: "RowRemoved", entity: "room", key, ...happened(when) });

export const emptied = (_tag: "ThreadCleared" | "ThreadDeleted", id: string, { last, ...rest }: Happened & { readonly last?: string; readonly keepsStarred?: true } = {}) =>
  decodeChange({ _tag, thread: address(id), ...happened(rest), ...(last === undefined ? {} : { lastMessageAt: at(last) }), ...(rest.keepsStarred === undefined ? {} : { keepsStarred: true }) });

export const alias = (kind: Alias["kind"], from: string, to: string) => decodeAlias({ kind, from, to, evidence: "event" });
