import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Get } from "../../scripts/github.ts";
import { sha256 } from "../tuf/metadata.ts";
import { admitNew, admitOffer, type Inputs, prepare } from "./admit.ts";
import { commit, writeFiles } from "./feed.fixture.ts";
import { mark, markedBody } from "./mark.ts";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const yes = "https://t.me/c/1/2";
const first = { run: "4712", attempt: 1 };
const feedAt = (version: string, seconds: number) => ({ version, releases: { text: "", signed: { _type: "targets", version: seconds, expires: "2029-01-01T00:00:00Z" } } });
const firstStart = { path: ".github/workflows/publish.yml", event: "workflow_dispatch", head_branch: "main", head_sha: commit, status: "completed", conclusion: "success" };
type World = { readonly main?: string | undefined; readonly run?: object; readonly released?: readonly string[]; readonly drafts?: readonly string[]; readonly bodies?: Readonly<Record<string, string>> };

const github =
  ({ main = commit, run = firstStart, released = ["0.1.0"], drafts = [], bodies = {} }: World = {}): Get =>
  (url) => {
    const release = (draft: boolean) => (version: string, index: number) => ({ id: index + 1, tag_name: `v${version}`, draft, body: bodies[version] ?? `Notes of ${version}` });
    const answers: Readonly<Record<string, unknown>> = {
      "repos/ownmcp/ownmcp/git/ref/heads/main": { object: { sha: main } },
      "repos/ownmcp/ownmcp/actions/runs/4711": run,
      "repos/ownmcp/ownmcp/actions/runs/4712": { created_at: "2027-01-10T00:00:00Z", run_started_at: "2027-01-10T02:00:00Z" },
      "repos/ownmcp/ownmcp/releases?per_page=100": [...released.map(release(false)), ...drafts.map(release(true)), { id: 99, tag_name: "nightly", draft: false }],
    };
    if (!(url in answers)) throw new Error(`The test has no answer for ${url}.`);
    return Promise.resolve({ body: answers[url], next: undefined });
  };

const warning = (version: string, offered: string) => `> [!WARNING]\n> Do not install OwnMCP ${version}. Install [OwnMCP ${offered}](https://github.com/ownmcp/ownmcp/releases/tag/v${offered}).\n\n`;
const refusalOf = (work: Promise<unknown>) => work.then(() => "", (error: Error) => error.message);

const candidateOf = async (version: string) => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-admit-"));
  folders.push(folder);
  const [files, notes] = [path.join(folder, "files"), path.join(folder, "notes.md")];
  const { expected } = await writeFiles(files, version);
  await writeFile(notes, "The notes.\n");
  return { files, notes, expected };
};

describe("the second start for a new version", () => {
  const admit = async ({ world, inputs, actor = "agent", offered = "0.1.0", at = commit, change }: { readonly world?: World; readonly inputs?: Partial<Inputs>; readonly actor?: string; readonly offered?: string; readonly at?: string; readonly change?: (files: string) => Promise<void> } = {}) => {
    const { files, notes, expected } = await candidateOf("0.1.1");
    await change?.(files);
    const accepted = await admitNew({ ...first, get: github(world), commit: at, actor, feed: feedAt(offered, 1) }, { run: "4711", version: "0.1.1", text: sha256("The notes.\n"), yes, ...inputs }, files, notes);
    return { accepted, expected };
  };

  test("passes the files of a green first start of the newest commit", async () => {
    const { accepted, expected } = await admit();
    expect([accepted.digest, accepted.manifest.version]).toEqual([expected, "0.1.1"]);
  });

  test("passes again after a killed release left its draft", async () => {
    expect((await admit({ world: { drafts: ["0.1.1"] } })).accepted.manifest.version).toBe("0.1.1");
  });

  test.each<[string, Parameters<typeof admit>[0], string]>([
    ["a start by a workflow", { actor: "github-actions[bot]" }, "This start came from a workflow."],
    ["a commit that main has left behind", { world: { main: "d".repeat(40) } }, "Start publish.yml again on main."],
    ["a missing yes", { inputs: { yes: "" } }, "The input yes has to be the link"],
    ["a run of another commit", { world: { run: { ...firstStart, head_sha: "d".repeat(40) } } }, "The run 4711 has the head_sha ddd"],
    ["a run that no person or agent started", { world: { run: { ...firstStart, event: "push" } } }, "The run 4711 has the event push"],
    ["packages of another commit than the run", { at: "d".repeat(40), world: { main: "d".repeat(40), run: { ...firstStart, head_sha: "d".repeat(40) } } }, `The packages come from ${commit}, and this run has ddd`],
    ["a red run", { world: { run: { ...firstStart, conclusion: "failure" } } }, "The run 4711 has the conclusion failure"],
    ["a run of another workflow", { world: { run: { ...firstStart, path: ".github/workflows/release.yml" } } }, "The run 4711 has the path"],
    ["a run of a branch", { world: { run: { ...firstStart, head_branch: "trial" } } }, "The run 4711 has the head_branch trial"],
    ["another text than the read one", { inputs: { text: "0".repeat(64) } }, "and the input text names 000"],
    ["another version than the built one", { inputs: { version: "0.1.2" } }, "The packages have the version 0.1.1, and the input names 0.1.2."],
    ["a released version", { world: { released: ["0.1.0", "0.1.1"] } }, "0.1.1 is already released. Start publish.yml with offer: 0.1.1."],
    ["a version below a released one", { world: { released: ["0.1.0", "0.2.0"] } }, "0.1.1 is not higher than 0.2.0"],
    ["a version below the offered one", { offered: "0.1.10" }, "0.1.1 is not higher than 0.1.10"],
    ["a changed package", { change: (files) => writeFile(path.join(files, "OwnMCP.app.tar.gz"), "changed") }, "OwnMCP.app.tar.gz is not the file that the manifest names."],
    ["a file that the manifest leaves out", { change: (files) => writeFile(path.join(files, "extra.exe"), "extra") }, "The manifest does not name extra.exe."],
  ])("refuses %s", async (_, input, expected) => {
    expect(await refusalOf(admit(input))).toContain(expected);
  });
});

describe("a feed that was signed after the run started", () => {
  const started = Date.parse("2027-01-10T00:00:00Z") / 1000;
  const admit = async (of: "new" | "offer", { attempt, signed = started + 60, main }: { readonly attempt: number; readonly signed?: number; readonly main?: string }) => {
    const { files, notes } = await candidateOf(of === "new" ? "0.1.1" : "0.1.0");
    const get = github({ main, released: of === "new" ? ["0.1.0"] : ["0.1.0", "0.1.1", "0.1.2"] });
    const start = { ...first, get, commit, actor: "agent", feed: feedAt(of === "new" ? "0.1.0" : "0.1.2", signed), attempt };
    return refusalOf(of === "new" ? admitNew(start, { run: "4711", version: "0.1.1", text: sha256("The notes.\n"), yes }, files, notes) : admitOffer(start, "0.1.0", "", files));
  };
  const offered = (version: string) => `The branch served offers ${version} since this run started. To publish that again, start publish.yml with offer: ${version}.`;
  const stopped = `${offered("0.1.0")} Otherwise repeat the second start. If 0.1.1 was stopped, ask for a new yes first.`;
  const replaced = `${offered("0.1.2")} Only if 0.1.0 shall replace it, start publish.yml with offer: 0.1.0.`;

  test("stops a new version in each attempt, also one that waited for a stop", async () => {
    expect([await admit("new", { attempt: 1 }), await admit("new", { attempt: 2 })]).toEqual([stopped, stopped]);
  });

  test("stops the rerun of an offer, and lets a stop through that waited for a release", async () => {
    expect([await admit("offer", { attempt: 2 }), await admit("offer", { attempt: 1 })]).toEqual([replaced, ""]);
  });

  test("comes first in the message when main has moved too", async () => {
    const main = "d".repeat(40);
    expect([await admit("offer", { attempt: 2, main }), await admit("new", { attempt: 2, main })]).toEqual([replaced, stopped]);
    expect(await admit("offer", { attempt: 2, main, signed: started - 60 })).toBe(`main is at ${main}, and this run has ${commit}. Start publish.yml again on main with offer: 0.1.0.`);
  });

  test("stops nothing when it is older than the run", async () => {
    expect([await admit("new", { attempt: 2, signed: started - 60 }), await admit("offer", { attempt: 2, signed: started - 60 })]).toEqual(["", ""]);
  });
});

describe("an offer of a released version", () => {
  const offer = async (version: string, offered: string | undefined, link = "", world: World = { released: ["0.1.0", "0.1.1"] }) => {
    const { files } = await candidateOf(version);
    return refusalOf(admitOffer({ ...first, get: github(world), commit, actor: "agent", feed: offered === undefined ? undefined : feedAt(offered, 1) }, version, link, files));
  };

  test("needs no yes for the version before or for the offered one", async () => {
    expect([await offer("0.1.0", "0.1.1"), await offer("0.1.1", "0.1.1")]).toEqual(["", ""]);
  });

  test("needs a yes for a stopped version and for one that no app was offered yet", async () => {
    expect([await offer("0.1.1", "0.1.0"), await offer("0.1.1", undefined)].map((said) => said.slice(0, 41))).toEqual(["The input yes has to be the link to the an", "The input yes has to be the link to the an"].map((said) => said.slice(0, 41)));
    expect(await offer("0.1.1", "0.1.0", yes)).toBe("");
  });

  test.each([
    ["as mark wrote it", warning("0.1.1", "0.1.0")],
    ["after an edit in the browser", `Read this first.\r\n\r\n${warning("0.1.1", "0.1.0").replaceAll("\n", "\r\n")}`],
  ])("needs a yes for a stopped version below the offered one, with its warning %s", async (_, text) => {
    const world = { released: ["0.1.0", "0.1.1", "0.1.2"], bodies: { "0.1.1": `${text}Notes` } };
    expect(await offer("0.1.1", "0.1.2", "", world)).toContain("The input yes has to be the link");
    expect([await offer("0.1.1", "0.1.2", yes, world), await offer("0.1.0", "0.1.2", "", world)]).toEqual(["", ""]);
  });

  test("refuses a version that is not released, and files of another version", async () => {
    expect(await offer("0.1.2", "0.1.1", yes)).toBe("0.1.2 is not released.");
    const { files } = await candidateOf("0.1.1");
    expect(await refusalOf(admitOffer({ ...first, get: github({ released: ["0.1.0"] }), commit, actor: "agent", feed: feedAt("0.1.1", 1) }, "0.1.0", "", files))).toBe("The packages have the version 0.1.1, and the input names 0.1.0.");
  });
});

const stores = { mirror: ["0001_mirror", "0002_search"] };

test("the first start stops for a version that is released or below a released one", async () => {
  expect(await refusalOf(prepare(github(), "0.1.1", stores, () => Promise.resolve(stores)))).toBe("");
  expect(await refusalOf(prepare(github(), "0.1.0", stores, () => Promise.resolve(stores)))).toBe("0.1.0 is not higher than 0.1.0, which is released.");
});

test("a first start refuses a version that misses a migration of a released version, also of a stopped one", async () => {
  const released = github({ released: ["0.1.1", "0.1.0"], bodies: { "0.1.1": `${warning("0.1.1", "0.1.0")}Notes` } });
  const refusal = await refusalOf(prepare(released, "0.1.2", stores, (version) => Promise.resolve(version === "0.1.1" ? { mirror: [...stores.mirror, "0003_expiry"] } : stores)));
  expect(refusal).toBe("0.1.2 cannot open the data of a released version. The store mirror of 0.1.1 has the migration 0003_expiry at place 3, and this commit has none there.");
});

test("a stop moves Latest and warns once about each higher version, and a later offer takes back only its own warning and leaves a rerun of the stop without effect", async () => {
  const bodies = new Map([[1, "One"], [2, "Two"], [3, "Three"]]);
  const versions = ["0.1.0", "0.1.1", "0.1.2"];
  let latest: string | undefined;
  const get: Get = () => Promise.resolve({ body: versions.map((version, index) => ({ id: index + 1, tag_name: `v${version}`, draft: false, body: bodies.get(index + 1) })), next: undefined });
  const patch = (url: string, change: unknown) => {
    const id = Number(url.split("/").at(-1));
    const { body, make_latest } = change as { body?: string; make_latest?: string };
    if (body !== undefined) bodies.set(id, body);
    if (make_latest === "true") latest = versions[id - 1];
    return Promise.resolve(undefined);
  };
  await mark({ get, patch }, "0.1.0", "0.1.0");
  await mark({ get, patch }, "0.1.0", "0.1.0");
  expect([latest, ...bodies.values()]).toEqual(["0.1.0", "One", `${warning("0.1.1", "0.1.0")}Two`, `${warning("0.1.2", "0.1.0")}Three`]);
  await mark({ get, patch }, "0.1.2", "0.1.2");
  const repaired = ["0.1.2", "One", `${warning("0.1.1", "0.1.0")}Two`, "Three"];
  expect([latest, ...bodies.values()]).toEqual(repaired);
  for (const served of ["0.1.2", undefined]) expect(await refusalOf(mark({ get, patch }, "0.1.0", served))).toContain("and this run offered 0.1.0");
  expect([latest, ...bodies.values()]).toEqual(repaired);
});

test("a later offer takes back a warning that a person edited in the browser", () => {
  const edited = `Read this first.\r\n\r\n${warning("0.1.1", "0.1.0").replaceAll("\n", "\r\n")}One`;
  expect(markedBody(edited, "0.1.1", "0.1.1")).toBe("Read this first.\r\n\r\nOne");
  expect(markedBody(edited, "0.1.1", "0.1.0").match(/Do not install/gu)).toHaveLength(1);
});
