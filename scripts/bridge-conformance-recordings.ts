import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Effect, Schema } from "effect";
import { Digest } from "effect/crypto";
import type { BridgeCase, Candidate } from "../fixtures/chat/case.ts";
import { lackingIn, type Opened, openedRecording } from "../fixtures/chat/recording.ts";
import type { Claims } from "../packages/format/claims.ts";

export const recordingsFile = "recordings.json";

export const longestReview = 180;

const dayLength = 86_400_000;

const isDay = (text: string) => /^\d{4}-\d{2}-\d{2}$/u.test(text) && !Number.isNaN(Date.parse(text));

const Listed = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  day: Schema.String.check(Schema.makeFilter(isDay, { expected: "a day, such as 2027-02-01" })),
  library: Schema.Struct({ name: Schema.NonEmptyString, version: Schema.NonEmptyString }),
});

export type Listed = typeof Listed.Type;

const RecordingsFile = Schema.Struct({ format: Schema.Literal("ownmcp.recordings"), version: Schema.Literal(1), recordings: Schema.NonEmptyArray(Listed) })
  .check(Schema.makeFilter(({ recordings }) => new Set(recordings.map(({ name }) => name)).size === recordings.length, { expected: "each recording once" }))
  .annotate({ identifier: "RecordingsFile" });

const decodeListing = Schema.decodeUnknownSync(RecordingsFile, { onExcessProperty: "error" });

export const readListing = (folder: string): ReadonlyArray<Listed> => {
  const file = path.join(folder, recordingsFile);
  return existsSync(file) ? decodeListing(JSON.parse(readFileSync(file, "utf8"))).recordings : [];
};

export interface HeldRecording extends Opened {
  readonly sha256: string;
}

export interface HeldRecordings {
  readonly files: ReadonlyMap<string, HeldRecording>;
  readonly problems: ReadonlyArray<string>;
}

const sha256Of = (bytes: Uint8Array) => Effect.provide(Effect.flatMap(Digest.Digest, (digest) => digest.digestHex(Digest.sha256, bytes)), Digest.layerWebCrypto);

interface Listing {
  readonly platform: string;
  readonly cases: { readonly cases: ReadonlyArray<BridgeCase> };
  readonly recordings: ReadonlyArray<Listed>;
}

export const readRecordings = ({ folder, rules }: NonNullable<Candidate["recordings"]>, suites: ReadonlyArray<Listing>): Effect.Effect<HeldRecordings> =>
  Effect.gen(function* () {
    const found = existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [entry.name] : [""])) : [];
    const listed = suites.flatMap(({ platform, cases: { cases }, recordings }) => recordings.map(({ name, library }) => ({ name, platform, library, cases: new Set(cases.map(({ id }) => id)) })));
    const held = listed.filter(({ name }) => found.includes(`${name}.json`));
    const files = yield* Effect.forEach(held, ({ name, ...known }) =>
      Effect.gen(function* () {
        const bytes = new Uint8Array(readFileSync(path.join(folder, `${name}.json`)));
        return [name, { ...openedRecording(new TextDecoder().decode(bytes), { rules, ...known }), sha256: yield* sha256Of(bytes) }] as const;
      }),
    );
    const unnamed = found.length - held.length;
    return {
      files: new Map(files),
      problems: [...files.flatMap(([name, { problems }]) => problems.map((problem) => `recording ${name}: ${problem}`)), ...(unnamed === 0 ? [] : [`entries in the folder of the recordings that ${recordingsFile} does not name: ${unnamed}`])],
    };
  });

export type Observation = Claims["entries"][number];

export const isObservation = ({ source }: Observation) => source.class === "observation";

const reviewProblems = ({ assertions }: Observation, { day }: Listed, now: number): ReadonlyArray<string> => {
  const from = Date.parse(day);
  return [
    ...(from <= now ? [] : [`its recording is of ${day}, which is still to come`]),
    ...(assertions.every(({ reviewBy }) => Date.parse(reviewBy) <= from + longestReview * dayLength) ? [] : [`its review is due more than ${longestReview} days after its recording of ${day}`]),
  ];
};

const fileProblems = ({ name, sha256 }: Listed, held: HeldRecording | undefined, bridgeCase: BridgeCase | undefined): ReadonlyArray<string> => {
  if (held === undefined) return [`the repository of the bridge has no recording ${name}`];
  if (held.sha256 !== sha256) return [`the recording ${name} has the SHA-256 ${held.sha256}`];
  if (held.problems.length > 0 || held.recording === undefined) return [`the recording ${name} fails its own check`];
  const rows = bridgeCase !== undefined && Object.hasOwn(held.recording.cases, bridgeCase.id) ? held.recording.cases[bridgeCase.id] : undefined;
  return bridgeCase === undefined || rows === undefined ? [`the recording ${name} lacks the case`] : lackingIn(rows, bridgeCase);
};

export const observationProblems = (
  entry: Observation,
  { listing, cases, held, now }: { readonly listing: ReadonlyArray<Listed>; readonly cases: ReadonlyArray<BridgeCase>; readonly held: HeldRecordings | undefined; readonly now: number },
): ReadonlyArray<string> => {
  const listed = listing.find(({ name }) => name === entry.source.reference);
  if (listed === undefined) return [`an observation names a recording of ${recordingsFile}, and ${entry.source.reference} is none`];
  const bridgeCase = cases.find(({ id }) => id === entry.case);
  return [...reviewProblems(entry, listed, now), ...(held === undefined ? [] : fileProblems(listed, held.files.get(listed.name), bridgeCase))];
};

export const uncounted = (entry: Observation, listing: ReadonlyArray<Listed>, { platforms, recordings, bridge: { capabilities } }: Candidate): ReadonlyArray<string> => {
  const listed = listing.find(({ name }) => name === entry.source.reference);
  const { library } = capabilities;
  if (platforms === "all" || listed === undefined) return [];
  if (recordings === undefined) return ["the bridge names no recordings of its own"];
  const isSame = library === undefined || (listed.library.name === library.name && listed.library.version === library.version);
  return isSame ? [] : [`the recording is of ${listed.library.name} ${listed.library.version}, and the bridge uses ${library.name} ${library.version}`];
};
