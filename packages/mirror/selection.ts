import { readFile } from "node:fs/promises";
import { Schema } from "effect";

export type Choice =
  | { readonly state: "selected"; readonly target: string; readonly candidate: string; readonly run: number; readonly sha256: string }
  | { readonly state: "held"; readonly block: "BLOCKED-MAC-CARRIER" };

export const selection = {
  linux: {
    state: "selected",
    target: "linux-x64",
    candidate: "dc9fc6dc41c3f979dabd6f46fa8da49b9316df2d",
    run: 48186544126,
    sha256: "f3b57f1517005ad84a93ec38ce9fa181893181c109e5107733be38fc30a3ec7d",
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

const Recorded = Schema.Struct({ target: Schema.String, sha256: Schema.String });

export const checked = (record: typeof Recorded.Type) => {
  const [platform = ""] = record.target.split("-");
  const choice = choiceOf(platform);
  if (choice === undefined) return { passed: false, detail: `${record.target} has no selection` };
  if (choice.state === "held") return { passed: true, detail: `${record.target} is held under ${choice.block}` };
  const passed = record.target === choice.target && record.sha256 === choice.sha256;
  return { passed, detail: `${record.target} builds ${record.sha256}, and the selection names ${choice.target} ${choice.sha256} from run ${choice.run} at ${choice.candidate}` };
};

if (import.meta.main) {
  const [command, file] = Bun.argv.slice(2);
  if (command !== "check" || file === undefined) {
    console.error("usage: bun packages/mirror/selection.ts check <build-record.json>");
    process.exit(2);
  }
  const { passed, detail } = checked(Schema.decodeUnknownSync(Recorded)(JSON.parse(await readFile(file, "utf8"))));
  (passed ? console.log : console.error)(detail);
  process.exit(passed ? 0 : 1);
}
