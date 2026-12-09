import { readFile } from "node:fs/promises";
import { Schema } from "effect";

export type Choice =
  | { readonly state: "selected"; readonly target: string; readonly candidate: string; readonly run: number; readonly sha256: string }
  | { readonly state: "held"; readonly block: "BLOCKED-MAC-CARRIER" };

export const selection = {
  linux: {
    state: "selected",
    target: "linux-x64",
    candidate: "31680612f13f692bfc681968418a58db51e7128d",
    run: 48429441538,
    sha256: "636cd2b50b2ff5cea472c46550211120c5ae54f466b021c71eb9ad6c6cfcc2e5",
  },
  win32: {
    state: "selected",
    target: "win32-x64",
    candidate: "dc9fc6dc41c3f979dabd6f46fa8da49b9316df2d",
    run: 48186544126,
    sha256: "c79dcdea3a5c3cd10b28949d3b3fe0ea65360504387ccb9dffeef435c26c9f6f",
  },
  darwin: { state: "held", block: "BLOCKED-MAC-CARRIER" },
} as const satisfies Readonly<Record<string, Choice>>;

const choices: ReadonlyMap<string, Choice> = new Map(Object.entries(selection));

export const choiceOf = (platform: string) => choices.get(platform);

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
    candidate: "2e0259480b40beb5b067da906ca021704e2be634",
    run: 48278743865,
    librarySha256: "af3970dd1c822a4350bc49fda96bee224d62275a90df6a9d3a9a1fb0a181c593",
    dataSha256: "208a8392975e81a351fd9e3759f7a2c7a5659c97ef258c7a7435e2d9c31a61ce",
  },
} as const satisfies Readonly<Record<string, UnicodeChoice>>;

const unicodeChoices: ReadonlyMap<string, UnicodeChoice> = new Map(Object.entries(unicodeSelection));

export const unicodeChoiceOf = (platform: string) => unicodeChoices.get(platform);

const Recorded = Schema.Struct({ target: Schema.String, sha256: Schema.String });

const UnicodeRecorded = Schema.Struct({ target: Schema.String, sha256: Schema.String, data: Schema.String });

export const checked = (record: typeof Recorded.Type) => {
  const [platform = ""] = record.target.split("-");
  const choice = choiceOf(platform);
  if (choice === undefined) return { passed: false, detail: `${record.target} has no selection` };
  if (choice.state === "held") return { passed: true, detail: `${record.target} is held under ${choice.block}` };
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
