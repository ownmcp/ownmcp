import { readFile } from "node:fs/promises";
import { Schema } from "effect";

export interface Choice {
  readonly target: string;
  readonly candidate: string;
  readonly run: number;
  readonly sha256: string;
}

export const selection = {
  linux: {
    target: "linux-x64",
    candidate: "31680612f13f692bfc681968418a58db51e7128d",
    run: 48429441538,
    sha256: "636cd2b50b2ff5cea472c46550211120c5ae54f466b021c71eb9ad6c6cfcc2e5",
  },
  win32: {
    target: "win32-x64",
    candidate: "8244461fd16a6a7522b6008519d7f15c6e5ba4df",
    run: 49762080562,
    sha256: "dc24a072bd1bb6f6c6f463479bf646e4b9d14986f062e5e10cd381f066b4a9da",
  },
  darwin: {
    target: "darwin-arm64",
    candidate: "277e54d805bfff59de8e63d60f7df0ecc52cb7eb",
    run: 52823232556,
    sha256: "6648923e963bd7a45ec37ff5becfbb4cb3b48de890a9c6bbef02460a4c9129ae",
  },
} as const satisfies Readonly<Record<string, Choice>>;

const choices: ReadonlyMap<string, Choice> = new Map(Object.entries(selection));

export interface UnicodeChoice {
  readonly target: string;
  readonly candidate: string;
  readonly run: number;
  readonly librarySha256: string;
  readonly dataSha256: string;
}

export const unicodeSelection = {
  linux: {
    target: "linux-x64",
    candidate: "31680612f13f692bfc681968418a58db51e7128d",
    run: 48429441538,
    librarySha256: "b6163b188bc1edef1c63bbb455d48690e97934f9c45e1fcce808b4aa30ace3a8",
    dataSha256: "208a8392975e81a351fd9e3759f7a2c7a5659c97ef258c7a7435e2d9c31a61ce",
  },
  win32: {
    target: "win32-x64",
    candidate: "2e0259480b40beb5b067da906ca021704e2be634",
    run: 48278743865,
    librarySha256: "197412a77e3679d27fd3b53e13d0e72f8919bb8c4effc280da395aca3d5c0288",
    dataSha256: "208a8392975e81a351fd9e3759f7a2c7a5659c97ef258c7a7435e2d9c31a61ce",
  },
  darwin: {
    target: "darwin-arm64",
    candidate: "277e54d805bfff59de8e63d60f7df0ecc52cb7eb",
    run: 52823232556,
    librarySha256: "9466781771038508429156df773a40697f6168ea2e59c0b016edde743539354c",
    dataSha256: "208a8392975e81a351fd9e3759f7a2c7a5659c97ef258c7a7435e2d9c31a61ce",
  },
} as const satisfies Readonly<Record<string, UnicodeChoice>>;

const unicodeChoices: ReadonlyMap<string, UnicodeChoice> = new Map(Object.entries(unicodeSelection));

export const unicodeChoiceOf = (platform: string) => unicodeChoices.get(platform);

const Recorded = Schema.Struct({ target: Schema.String, sha256: Schema.String });

const UnicodeRecorded = Schema.Struct({ target: Schema.String, sha256: Schema.String, data: Schema.String });

export const checked = (record: typeof Recorded.Type) => {
  const [platform = ""] = record.target.split("-");
  const choice = choices.get(platform);
  if (choice === undefined) return { passed: false, detail: `${record.target} has no selection` };
  const passed = record.target === choice.target && record.sha256 === choice.sha256;
  return { passed, detail: `${record.target} builds ${record.sha256}, and the selection names ${choice.target} ${choice.sha256} from run ${choice.run} at ${choice.candidate}` };
};

export const checkedUnicode = (record: typeof UnicodeRecorded.Type) => {
  const [platform = ""] = record.target.split("-");
  const choice = unicodeChoiceOf(platform);
  if (choice === undefined) return { passed: false, detail: `${record.target} has no ICU selection` };
  const passed = record.target === choice.target && record.sha256 === choice.librarySha256 && record.data === choice.dataSha256;
  return { passed, detail: `${record.target} builds ICU ${record.sha256} with data ${record.data}, and the selection names ${choice.target} ${choice.librarySha256} with data ${choice.dataSha256} from run ${choice.run} at ${choice.candidate}` };
};

if (import.meta.main) {
  const [command, file] = Bun.argv.slice(2);
  if ((command !== "check" && command !== "check-unicode") || file === undefined) {
    console.error("usage: bun packages/mirror/selection.ts check <build-record.json> | check-unicode <icu-build-record.json>");
    process.exit(2);
  }
  const record: unknown = JSON.parse(await readFile(file, "utf8"));
  const { passed, detail } = command === "check" ? checked(Schema.decodeUnknownSync(Recorded)(record)) : checkedUnicode(Schema.decodeUnknownSync(UnicodeRecorded)(record));
  (passed ? console.log : console.error)(detail);
  process.exit(passed ? 0 : 1);
}
