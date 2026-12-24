import { readFile, writeFile } from "node:fs/promises";
import { sha256 } from "../tuf/metadata.ts";
import { reviewedRoots, unreviewedRoot } from "./root.ts";
import { checkOrder, type Document, fileReader, hashIn, isReadable, isWhole, readBy, type Reader, type Root, rootsIn, type Served, sizeLimit, targetName, Unreachable, versionAt, webReader } from "./site.ts";

export type Place = { readonly tree: string; readonly address: string; readonly roots: string; readonly firstRoot: string };

type State = Served & { readonly root: Document };

const isOlder = (held: State, open: State) => {
  if (held.root.signed.version < open.root.signed.version) return true;
  if (!isReadable(open, held.root)) return false;
  const [snapshots, timestamps] = [held.snapshot.signed.version - open.snapshot.signed.version, held.timestamp.signed.version - open.timestamp.signed.version];
  return snapshots < 0 || (snapshots === 0 && timestamps < 0);
};

const stateOf = async (read: Reader, reviewed: readonly Root[]) => {
  try {
    const state = await readBy(read, reviewed);
    if (state === undefined) return "none";
    const hash = hashIn(state.targets);
    const recipes = await read(`targets/${hash}.${targetName}`, sizeLimit);
    if (recipes === undefined || sha256(recipes) !== hash) throw new Error(`${targetName} is not the signed one.`);
    return { ...state, recipes };
  } catch (error) {
    if (error instanceof Unreachable) throw error;
    console.error(`No reviewed root vouches for this state: ${JSON.stringify(String(error)).slice(0, 500)}`);
    return "unreadable";
  }
};

const newestOf = (held: Awaited<ReturnType<typeof stateOf>>, open: Awaited<ReturnType<typeof stateOf>>) => {
  if (typeof held !== "string" && (typeof open === "string" || !isOlder(held, open))) return held;
  if (typeof open !== "string") return open;
  return held === "unreadable" ? held : open;
};

export const currentState = async ({ tree, address, roots, firstRoot }: Place) => {
  const reviewed = await reviewedRoots(roots, firstRoot);
  const [branch, host] = [fileReader(tree), webReader(address)];
  for (const [name, read] of [["branch served", branch], ["host", host]] as const) {
    const version = await unreviewedRoot(read, reviewed);
    if (version !== undefined) throw new Error(`The ${name} holds a valid root ${version} that ${roots} does not hold. When this run is older than that root, start publish.yml again on main. Otherwise put the file back, since a device keeps the root.`);
  }
  const [held, open, whole] = await Promise.all([stateOf(branch, reviewed), stateOf(host, reviewed), isWhole(tree, reviewed)]);
  return { reviewed, held, open, whole, newest: newestOf(held, open) };
};

type Current = Awaited<ReturnType<typeof currentState>>;

const checkClock = ({ reviewed, held, open }: Current, now: number) => {
  const root = reviewed.at(-1);
  for (const state of [held, open]) if (typeof state !== "string" && root !== undefined && isReadable(state, root)) checkOrder(state, versionAt(now));
};

const refusalOf = (use: "renew" | "deploy", { held, open, whole }: Current) => {
  if (!whole || typeof held === "string") return "The served tree is not one that a release signed.";
  if (typeof open !== "string") return isOlder(held, open) ? "The served tree is older than the state at the public address." : undefined;
  return use === "renew" ? "The public address serves no state that a reviewed root signed. A release repairs it." : undefined;
};

const isNews = ({ reviewed, held, whole }: Current, recipes: Uint8Array) => !whole || typeof held === "string" || hashIn(held.targets) !== sha256(recipes) || held.root.signed.version !== reviewed.length;

const acceptance = async (tree: string, address: string, roots: string, now: number) => {
  const reviewed = await rootsIn(roots);
  const [open, held] = await Promise.all([webReader(address), fileReader(tree)].map((read) => readBy(read, reviewed).catch(() => undefined)));
  const state = open ?? held;
  const absent = "The public address serves nothing that a reviewed root signed, so a new device gets no recipe now.";
  if (state === undefined) return `${absent} The branch served holds no signed state either. Start publish.yml by hand.`;
  const end = Math.min(...[state.root, state.snapshot, state.targets, state.timestamp].map(({ signed }) => Date.parse(signed.expires)));
  const [days, date] = [(end - now) / 86_400_000, new Date(end).toISOString()];
  const left = days > 0 ? `Devices accept the last signed state for ${days.toFixed(1)} more days, until ${date}.` : `Devices refuse the registry since ${date}.`;
  return open === undefined ? `${absent} ${left}` : left;
};

if (import.meta.main) {
  const usage = `Usage: bun release/registry/state.ts newest <place> [<output file for its recipes.json>]
       bun release/registry/state.ts news <place> <recipes.json>
       bun release/registry/state.ts check-renew <place>
       bun release/registry/state.ts check-deploy <place>
       bun release/registry/state.ts left <place>
<place>: <served tree> <address that ends with /> <reviewed roots> <first root inside the app>`;
  const [command, tree, address, roots, firstRoot, file] = process.argv.slice(2);
  if (tree === undefined || address === undefined || roots === undefined || firstRoot === undefined) {
    console.error(usage);
    process.exit(2);
  }
  const place = { tree, address, roots, firstRoot };
  if (command === "newest") {
    const current = await currentState(place);
    checkClock(current, Date.now());
    const { newest } = current;
    if (file !== undefined) await writeFile(file, typeof newest !== "string" ? newest.recipes : newest === "none" ? "" : newest);
    console.log(`base=${typeof newest === "string" ? newest : sha256(newest.targets.text)}`);
  } else if (command === "news" && file !== undefined) {
    const [current, recipes] = await Promise.all([currentState(place), readFile(file)]);
    console.log(`news=${isNews(current, recipes)}`);
  } else if (command === "check-renew" || command === "check-deploy") {
    const current = await currentState(place);
    if (command === "check-renew") checkClock(current, Date.now());
    const refusal = refusalOf(command === "check-renew" ? "renew" : "deploy", current);
    if (refusal !== undefined) console.error(`::error::${refusal}`);
    process.exitCode = refusal === undefined ? 0 : 1;
  } else if (command === "left") console.log(await acceptance(tree, address, roots, Date.now()));
  else {
    console.error(usage);
    process.exitCode = 2;
  }
}
