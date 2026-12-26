import { $ } from "bun";

const macosPackage: readonly RegExp[] = [
  /^\.github\/workflows\/(release|update-drill)\.yml$/u,
  /^scripts\/(release\/|(rust-toolchain|package-inputs|tested-trees)\.ts$)/u,
  /^release\//u,
  /^apps\/desktop\/(src-tauri\/|crates\/|Cargo\.|rust-toolchain|package\.json$)/u,
  /^apps\/engine\/(build\.ts$|launcher\/|package\.json$|src\/version\.ts$|test\/(installed|harness|guides\.ts$|cross-open-controls\.mjs$))/u,
  /^docs\/guides\//u,
  /^packages\/(sqlcipher\/|icu\/|mirror\/((credential-darwin|selection)\.ts|test\/(keychain\.ts|search-corpus\.json))$)/u,
  /^(bun\.lock|bunfig\.toml|package\.json)$/u,
  /^patches\//u,
  /(^|\/)\.cargo\//u,
];

const pathCount: Readonly<Record<string, number>> = { A: 1, D: 1, M: 1, T: 1, R: 2, C: 2 };

export const changedPaths = (nameStatus: string): readonly string[] | undefined => {
  const fields = nameStatus.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const paths: string[] = [];
  for (let index = 0; index < fields.length; ) {
    const count = pathCount[fields[index]?.[0] ?? ""];
    const names = fields.slice(index + 1, index + 1 + (count ?? 0));
    if (count === undefined || names.length !== count || names.some((name) => name === "" || /\p{Cc}/u.test(name))) return undefined;
    paths.push(...names);
    index += 1 + count;
  }
  return paths.length ? paths : undefined;
};

export const macosPackageChanged = (nameStatus: string): boolean => {
  const paths = changedPaths(nameStatus);
  return paths === undefined || paths.some((path) => macosPackage.some((pattern) => pattern.test(path)));
};

const parents = async (commit: string): Promise<readonly string[]> =>
  (await $`git cat-file -p ${commit}`.text())
    .split("\n\n", 1)[0]!
    .split("\n")
    .flatMap((line) => (line.startsWith("parent ") ? [line.slice("parent ".length)] : []));

if (import.meta.main) {
  const [merge, head] = Bun.argv.slice(2);
  if (!merge || !head) throw new Error("Usage: bun scripts/package-inputs.ts <merge commit> <head>");
  const checkedOut = (await $`git rev-parse HEAD`.text()).trim();
  const listed = await parents(merge);
  const [base, topic] = listed;
  if (checkedOut !== merge || listed.length !== 2 || base === undefined || topic !== head) {
    throw new Error(`The checkout is ${checkedOut} with the parents '${listed.join(" ")}', and the event names the merge ${merge} with the head ${head}.`);
  }
  const nameStatus = await $`git diff --name-status -z -M ${base} ${merge}`.text();
  console.log(`macos=${macosPackageChanged(nameStatus)}`);
}
