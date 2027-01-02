import type { CaptureDelete, CaptureDeletion } from "@ownmcp.dev/contracts/capture";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { type CaptureList, type CaptureListing, ElementName, type OwnerRecording, type RecordingEnd, type RecordingOwner } from "@ownmcp.dev/contracts/recording";
import { writerOf } from "@ownmcp.dev/core/attempt";
import { grantDenied } from "@ownmcp.dev/core/grant";
import type { OwnerSummary, RecordingSummary } from "@ownmcp.dev/mirror/capture";
import type { CaptureOwner, CaptureSelection } from "@ownmcp.dev/mirror/fence";
import { DateTime, Effect, Option, Schema } from "effect";
import { AccountData } from "./account-data.ts";
import { refusedCapture } from "./platform.ts";
import { Principal } from "./profiles.ts";

const oneOwner: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Name an account, a site or a recording, one of them per call." }], paths: ["/site"] };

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

const wrongRecording = (text: string): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/recording"] });

const unknownRecording = wrongRecording("This device has no recording with this id. Nothing was deleted.");

const runningRecording = wrongRecording("This recording is still running. Delete it once it has ended.");

const namesMany = ({ account, site, recording }: CaptureDelete) => [account, site, recording].filter((name) => name !== undefined).length > 1;

const removeOne = (recording: string) =>
  Effect.gen(function* () {
    const { recordingsIn, removeRecording } = yield* AccountData;
    const held = yield* recordingsIn(() => true);
    const found = held.find(({ rows }) => rows.some(({ id }) => id === recording));
    if (found === undefined) return yield* Effect.fail(held.reduce<CatalogError>((error, { refused }) => (refused === undefined ? error : refusedCapture(refused)), unknownRecording));
    const removal = yield* removeRecording(found.owner, recording);
    if (removal === "deleted") return undefined;
    return typeof removal === "object" ? removal.held : yield* Effect.fail(removal === "running" ? runningRecording : unknownRecording);
  });

export const deleteCaptures = (request: CaptureDelete) =>
  Effect.gen(function* () {
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    if (namesMany(request)) return yield* Effect.fail(oneOwner);
    const { captureOwners, eraseCaptures } = yield* AccountData;
    const owner = ownerOf(request);
    const isAsked = owner !== undefined || request.recording !== undefined;
    const cause = owner !== undefined ? yield* eraseCaptures(owner) : request.recording !== undefined ? yield* removeOne(request.recording) : undefined;
    const owners = shownOwners(yield* captureOwners);
    return { deletion: !isAsked ? null : cause === undefined ? { result: "erased" } : { result: "held", cause }, owners } satisfies CaptureDeletion;
  });

const pageLength = 20;

const longestName = 80;

const Cursor = Schema.fromJsonString(Schema.Struct({ open: Schema.Boolean, opened: Schema.Int, id: Schema.String }));

type Place = typeof Cursor.Type;

const wrongCursor: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "This cursor is not from this list. Read the list from its start." }], paths: ["/cursor"] };

const placeOf = ({ state, opened, id }: RecordingSummary): Place => ({ open: state === "open", opened, id });

const inOrder = (one: Place, other: Place) => Number(other.open) - Number(one.open) || other.opened - one.opened || (one.id < other.id ? -1 : Number(one.id > other.id));

const cursorOf = (place: Place) => Buffer.from(Schema.encodeSync(Cursor)(place)).toString("base64url");

const placeIn = (cursor: string) => Effect.mapError(Schema.decodeUnknownEffect(Cursor)(Buffer.from(cursor, "base64url").toString("utf8")), () => wrongCursor);

const isOwner = (asked: CaptureSelection | undefined) => (owner: CaptureOwner) => asked === undefined || (asked._tag === "Account" ? owner._tag === "Account" && owner.account === asked.account : owner._tag === "Site" && owner.site === asked.site);

const named = (owner: CaptureOwner): RecordingOwner => (owner._tag === "Account" ? { account: owner.account } : { site: owner.site });

const nameIn = (target: string | undefined) => {
  const letters = [...(target ?? "").replaceAll(/[\p{Cc}\p{Bidi_Control}]+/gu, " ").trim()];
  return Schema.decodeUnknownOption(ElementName)(letters.length > longestName ? `${letters.slice(0, longestName - 1).join("")}…` : letters.join(""));
};

const endOf = ({ state, opened, ended = opened, cause, reason }: RecordingSummary): RecordingEnd => {
  const at = { ended: DateTime.makeUnsafe(ended) };
  switch (state) {
    case "open":
      return { state };
    case "done":
      return { state, ...at };
    case "notDone":
      return { state, ...at, ...(reason === undefined ? {} : { reason }) };
    case "interrupted":
      return { state, ...at, cause: cause ?? "stopped" };
  }
};

const shown = (owner: CaptureOwner, row: RecordingSummary): OwnerRecording => ({
  id: row.id,
  owner: named(owner),
  website: row.website,
  assistant: writerOf(row.profile),
  tasks: row.tasks,
  began: DateTime.makeUnsafe(row.opened),
  end: endOf(row),
  ...(row.last === undefined ? {} : { last: { at: DateTime.makeUnsafe(row.last.at), action: row.last.action, ...Option.match(nameIn(row.last.target), { onNone: () => ({}), onSome: (name) => ({ name }) }) } }),
  lines: row.entries,
  bytes: row.bytes,
});

export const listCaptures = (request: CaptureList) =>
  Effect.gen(function* () {
    const { recording, limit = pageLength, cursor } = request;
    if ((yield* Principal)._tag !== "Owner") return yield* Effect.fail(grantDenied);
    if (namesMany(request)) return yield* Effect.fail(oneOwner);
    const after = cursor === undefined ? undefined : yield* placeIn(cursor);
    const { recordingsIn } = yield* AccountData;
    const held = yield* recordingsIn(isOwner(ownerOf(request)));
    const left = held
      .flatMap(({ owner, rows }) => rows.map((row) => ({ owner, row, place: placeOf(row) })))
      .filter(({ row, place }) => (recording === undefined || row.id === recording) && (after === undefined || inOrder(after, place) < 0))
      .toSorted((one, other) => inOrder(one.place, other.place));
    const page = left.slice(0, limit);
    const last = page.at(-1);
    return {
      recordings: page.map(({ owner, row }) => shown(owner, row)),
      cursor: last === undefined || left.length === page.length ? null : cursorOf(last.place),
      unread: held.flatMap(({ owner, refused }) => (refused === undefined ? [] : [{ owner: named(owner), cause: refused === "locked" ? ("locked" as const) : ("unreadable" as const) }])),
    } satisfies CaptureListing;
  });
