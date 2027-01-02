import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { type CaptureList, type CaptureListing, CaptureListing as Listing, type OwnerRecording } from "@ownmcp.dev/contracts/recording";
import { Effect, Result, Schema } from "effect";
import { engine } from "$lib/shell.ts";
import { listDevice, listProfiles } from "./activity-reads.ts";
import { places } from "./catalog.ts";
import { rereadingAside } from "./pages/reads.ts";
import { Recorded, recordedOf } from "./recordings.ts";

const longestPage = 100;

const listPage = (asked: CaptureList) => Effect.scoped(Effect.flatMap(engine, (client) => client["capture list"]({ ...asked, limit: longestPage })));

const listAll = (account: string) =>
  Effect.gen(function* () {
    const recordings: Array<OwnerRecording> = [];
    let unread: CaptureListing["unread"] = [];
    let cursor: string | null = null;
    do {
      const page: CaptureListing = yield* listPage({ account, ...(cursor === null ? {} : { cursor }) });
      recordings.push(...page.recordings);
      ({ cursor, unread } = page);
    } while (cursor !== null);
    return { recordings, unread };
  });

export const RecordingsRead = Schema.Struct({ recordings: Schema.Array(Recorded), unread: Schema.NullOr(Listing.fields.unread.value.fields.cause) });

export type RecordingsRead = typeof RecordingsRead.Type;

const readRecordings = (account: string): Effect.Effect<RecordingsRead, CatalogError> =>
  Effect.gen(function* () {
    const { recordings, unread } = yield* listAll(account);
    const [profiles, device] = recordings.length === 0 ? [] : yield* Effect.all([Effect.result(listProfiles), Effect.result(listDevice)], { concurrency: "unbounded" });
    const assistants = { profiles: profiles === undefined ? [] : Result.getOrElse(profiles, () => []), registrations: device === undefined || Result.isFailure(device) ? [] : device.success.registrations };
    return { recordings: recordings.map((recording) => recordedOf(recording, assistants)), unread: unread[0]?.cause ?? null };
  });

export const rereadRecordings = (account: string) => rereadingAside(readRecordings(account), places.recordings);

export const deleteRecording = (recording: string) => Effect.scoped(Effect.flatMap(engine, (client) => client["capture delete"]({ recording })));
