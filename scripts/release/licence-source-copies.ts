import { run } from "./licence-parts.ts";

export const switchedOffUntilTheOwnerSaysYes: boolean = true;

export const libraries = {
  webkit: { copy: "https://github.com/ownmcp/WebKit", name: "JavaScriptCore, WTF and bmalloc" },
  tinycc: { copy: "https://github.com/ownmcp/tinycc", name: "TinyCC" },
  commit: { copy: "https://github.com/ownmcp/bun", name: "Bun" },
} as const;

export const tagOf = (bun: string) => `bun-v${bun}`;

export type Pins = { readonly bun: string; readonly commit: string; readonly webkit: string; readonly tinycc: string };

export const sourceCopies = (pins: Pins) =>
  [
    "You find the source of these libraries, and of Bun, in copies that OwnMCP keeps:",
    ...Object.values(libraries).map(({ copy, name }) => `- ${name}: ${copy}/tree/${tagOf(pins.bun)}`),
    "",
    "You may change OwnMCP for your own use. You may reverse engineer it to debug these changes.",
  ].join("\n");

export type CommitOf = (repository: string, tag: string) => Promise<string | undefined>;

export const remoteCommit: CommitOf = async (repository, tag) => {
  const refs = (await run(["git", "ls-remote", repository, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], import.meta.dir)).trim().split("\n").filter((line) => line !== "");
  return (refs.find((line) => line.endsWith("^{}")) ?? refs[0])?.split("\t")[0];
};

export const copyProblems = async (pins: Pins, commitOf: CommitOf = remoteCommit): Promise<readonly string[]> => {
  const tag = tagOf(pins.bun);
  const found = await Promise.all((["webkit", "tinycc", "commit"] as const).map(async (key) => ({ ...libraries[key], wanted: pins[key], actual: await commitOf(libraries[key].copy, tag) })));
  return found.flatMap(({ copy, wanted, actual }) => (actual === wanted ? [] : [`The tag ${tag} of ${copy} is ${actual ?? "missing"}, and Bun ${pins.bun} is built from ${wanted}.`]));
};
