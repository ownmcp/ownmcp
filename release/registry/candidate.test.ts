import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Result } from "effect";
import { RecipeVersion, type Registry, signInDigest, validateRegistry, withdrawnBy } from "../../packages/format/registry.ts";
import { releaseOf } from "../../packages/format/release.ts";
import { validateRecipe } from "../../packages/format/document.ts";
import { everyVersion, type State } from "./bytes.ts";
import { candidateOf } from "./candidate.ts";
import { ringOf, rootOf, writeRoots } from "./keys.fixture.ts";
import { noticeOf, writeLicences } from "./licences.fixture.ts";

type Node = { [name: string]: unknown };
type Edit = (document: Node) => void;

const root = path.join(import.meta.dir, "..", "..");
const fixture = path.join(root, "fixtures", "site", "recipe");
const [recipeText, logo, cases] = await Promise.all(["recipe.json", "icon.svg", "cases.json"].map((name) => readFile(path.join(fixture, name), "utf8")));
const encode = (text: string | undefined) => new TextEncoder().encode(text);
const id = "fixture-site";
const at = (node: Node, ...keys: ReadonlyArray<string>) => keys.reduce<Node>((current, key) => current[key] as Node, node);

const recipeWith = (...edits: ReadonlyArray<Edit>) => {
  const document = JSON.parse(recipeText ?? "") as Node;
  for (const edit of edits) edit(document);
  return JSON.stringify(document);
};
const casesWithout = (tool: string) => {
  const document = JSON.parse(cases ?? "") as { readonly cases: ReadonlyArray<Node> };
  return JSON.stringify({ ...document, cases: document.cases.filter((replayCase) => replayCase["tool"] !== tool) });
};
const digestOf = (recipe: string) => signInDigest(Result.getOrThrow(validateRecipe(encode(recipe))));

const source = { repository: "ownmcp-integrations/fixture", repositoryId: 7, commit: "a".repeat(40) };
const publishers = [{ id: "ownmcp", name: "OwnMCP" }];
type Entry = { readonly source?: typeof source; readonly version?: string; readonly publisher?: string; readonly sameId?: ReadonlyArray<Node>; readonly accountsWait?: string; readonly movedFrom?: ReadonlyArray<Node> };
const stateOf = (recipe: string, { version = "1.0.3", ...entry }: Entry = {}, withdrawn: ReadonlyArray<Node> = [], logoText = logo, casesText = cases): State => ({
  source: encode(JSON.stringify({ publishers, recipes: [{ id, version, publisher: "ownmcp", source, sameId: [], ...entry }], withdrawn })),
  recipes: new Map([[id, { recipe: encode(recipe), logo: encode(logoText), cases: encode(casesText) }]]),
});
const reviewed = stateOf(recipeWith());
const withReadme = (state: State, readme: Uint8Array): State => ({ ...state, recipes: new Map([...state.recipes].map(([held, files]) => [held, { ...files, readme }])) });
const missing = (): never => {
  throw new Error("The registry has no entry.");
};
const reasonsOf = (...input: Parameters<typeof candidateOf>): ReadonlyArray<string> => Result.match(candidateOf(...input), { onSuccess: () => [], onFailure: (refused) => refused.map(({ reason }) => reason) });
const summaryOf = (...input: Parameters<typeof candidateOf>) => Result.getOrThrow(candidateOf(...input)).summary;
const servedAs = (state: State, previous?: State): Registry => Result.getOrThrow(validateRegistry(Result.getOrThrow(candidateOf(state, previous, undefined)).bytes));

const described = recipeWith((document) => void (at(document, "tools", "whoami").description = "Returns the account."));
const closed: Edit = (document) => void (at(document, "operations", "listConversations", "input").required = ["limit"]);
const otherRequest = recipeWith((document) => void (at(document, "operations", "session").path = "/session/me"));
const withdrawal = (from: string, through = from) => ({ id, from, through, reason: "Synthetic." });

describe("a release against the last reviewed state", () => {
  test("holds the text of the reviewed files", () => {
    const { bytes, summary } = Result.getOrThrow(candidateOf(reviewed, undefined, undefined));
    const [entry] = Result.getOrThrow(validateRegistry(bytes)).recipes;
    expect({ recipe: entry?.recipe === recipeWith(), logo: entry?.logo === logo, name: entry?.name, hash: summary.includes(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")) }).toEqual({ recipe: true, logo: true, name: "Fixture site", hash: true });
  });

  test("signs the publisher, the source, the README and the hash of every file, in the order of their names", () => {
    const readme = encode("# Fixture\n");
    const files = { recipe: recipeWith(), logo, readme: "# Fixture\n", cases };
    const [entry] = servedAs(withReadme(reviewed, readme)).recipes;
    const listed = ([["README.md", files.readme], ["cases.json", files.cases], ["icon.svg", files.logo], ["recipe.json", files.recipe]] as const).map(([name, text]) => ({ path: name, length: encode(text).byteLength, sha256: new Bun.CryptoHasher("sha256").update(encode(text)).digest("hex") }));
    expect({ publisher: entry?.publisher, source: entry?.source, readme: entry?.readme, files: entry?.files }).toEqual({ publisher: publishers[0], source, readme: files.readme, files: listed });
    expect(Result.getOrThrow(releaseOf(entry ?? missing(), encode(cases))).readme).toBe(files.readme);
  });

  test("takes a README of 64,000 bytes, and refuses a longer one and one that is no UTF-8", () => {
    const reasonsWith = (readme: Uint8Array) => reasonsOf(withReadme(reviewed, readme), undefined, undefined);
    expect([encode("a".repeat(64_000)), encode("a".repeat(64_001)), Uint8Array.of(0xff)].map(reasonsWith)).toEqual([[], ["ReadmeInvalid"], ["ReleaseInvalid"]]);
  });

  test("needs a new version for another README", () => {
    const before = withReadme(reviewed, encode("One.\n"));
    const next = (version: string) => reasonsOf(withReadme(stateOf(recipeWith(), { version }), encode("Two.\n")), before, undefined);
    expect({ same: next("1.0.3"), patch: next("1.0.4") }).toEqual({ same: ["ContentChanged"], patch: [] });
  });

  const movedLines = (state: State) => summaryOf(state, reviewed, undefined).split("\n").filter((line) => line.includes(" moved from "));

  test("knows a repository by its number, takes another name of it, and refuses another repository under the old name", () => {
    const from = (place: Partial<typeof source>) => stateOf(described, { version: "1.0.4", source: { ...source, ...place } });
    const renamed = from({ repository: "ownmcp-integrations/renamed" });
    expect({ renamed: reasonsOf(renamed, reviewed, undefined), recreated: reasonsOf(from({ repositoryId: 8 }), reviewed, undefined), foreign: reasonsOf(from({ repository: "another-owner/fixture" }), undefined, undefined) }).toEqual({ renamed: [], recreated: ["SourceMoved"], foreign: ["SourceInvalid"] });
    expect(movedLines(renamed)).toEqual([`- ${id} 1.0.4 moved from ownmcp-integrations/fixture (7) to ownmcp-integrations/renamed (7). The repository has another name.`]);
  });

  test("takes a recipe from another repository only with the number that it leaves, and shows the reason", () => {
    const from = (repositoryId: number) => stateOf(described, { version: "1.0.4", source: { ...source, repository: "ownmcp-integrations/other", repositoryId: 8 }, movedFrom: [{ repositoryId, reason: "One repository for both." }] });
    expect({ left: reasonsOf(from(7), reviewed, undefined), wrong: reasonsOf(from(9), reviewed, undefined) }).toEqual({ left: [], wrong: ["SourceMoved"] });
    expect(movedLines(from(7))).toEqual([`- ${id} 1.0.4 moved from ownmcp-integrations/fixture (7) to ownmcp-integrations/other (8). Reason: One repository for both.`]);
  });

  const publishedBy = (state: State, rows: ReadonlyArray<Node>): State => ({ ...state, source: encode(JSON.stringify({ ...(JSON.parse(new TextDecoder().decode(state.source)) as Node), publishers: rows })) });
  const another = { id: "another", name: "Another" };

  test("keeps an id with its publisher, also when the recipe moves, and against the host alone", () => {
    const rows = [...publishers, another];
    const given = (more: Entry) => publishedBy(stateOf(described, { version: "1.0.4", publisher: "another", ...more }), rows);
    const moved = given({ source: { ...source, repositoryId: 8 }, movedFrom: [{ repositoryId: 7, reason: "Synthetic." }] });
    expect({ given: reasonsOf(given({}), reviewed, undefined), moved: reasonsOf(moved, reviewed, undefined), served: reasonsOf(given({}), undefined, servedAs(reviewed)), withdrawn: reasonsOf(publishedBy(stateOf(described, { version: "1.0.4", publisher: "another" }, [withdrawal("1.0.3")]), rows), undefined, servedAs(reviewed)) }).toEqual({ given: ["PublisherChanged"], moved: ["PublisherChanged"], served: ["PublisherChanged"], withdrawn: ["PublisherChanged"] });
  });

  test("keeps every publisher with its name, and takes a further one that the summary shows", () => {
    const further = publishedBy(reviewed, [...publishers, another]);
    expect({ renamed: reasonsOf(publishedBy(reviewed, [{ id: "ownmcp", name: "Another" }]), reviewed, undefined), gone: reasonsOf(reviewed, further, undefined), unknown: reasonsOf(publishedBy(reviewed, [another]), undefined, undefined), twice: reasonsOf(publishedBy(reviewed, [...publishers, { ...another, id: "ownmcp" }]), undefined, undefined), further: reasonsOf(further, reviewed, undefined) }).toEqual({
      renamed: ["PublisherGone", "ContentChanged"],
      gone: ["PublisherGone"],
      unknown: ["PublisherUnknown"],
      twice: ["PublisherRepeated"],
      further: [],
    });
    expect(summaryOf(further, reviewed, undefined)).toContain("### New publishers\n\n- another, `Another`\n");
  });

  const ending = (ids: ReadonlyArray<string>, retired: ReadonlyArray<Node>, withdrawn: ReadonlyArray<Node> = []): State => ({
    source: encode(JSON.stringify({ publishers, recipes: ids.map((held) => ({ id: held, version: "1.0.0", publisher: "ownmcp", source, sameId: [] })), withdrawn, retired })),
    recipes: new Map(ids.map((held) => [held, { recipe: encode(JSON.stringify({ ...(JSON.parse(recipeWith()) as Node), id: held })), logo: encode(logo) }])),
  });
  const retiredRow = (held: string, successor?: string) => ({ id: held, reason: "The site closed.", ...(successor === undefined ? {} : { successor }) });
  const whole = (held: string) => ({ id: held, ...everyVersion, reason: "The site closed." });

  test("names a successor of a retired id, which is a current id of the registry, and signs it", () => {
    const named = (successor: string, ids: ReadonlyArray<string> = ["next-site"], withdrawn: ReadonlyArray<Node> = []) => ending(ids, [retiredRow(id, successor)], withdrawn);
    expect({ next: reasonsOf(named("next-site"), reviewed, undefined), absent: reasonsOf(named("next-site", []), reviewed, undefined), itself: reasonsOf(named(id), reviewed, undefined), withdrawn: reasonsOf(named("next-site", ["next-site"], [whole("next-site")]), reviewed, undefined) }).toEqual({
      next: [],
      absent: ["SuccessorUnknown"],
      itself: ["SuccessorUnknown"],
      withdrawn: ["SuccessorUnknown"],
    });
    expect(servedAs(named("next-site")).withdrawn).toMatchObject([{ ...whole(id), successor: "next-site" }]);
  });

  test("names the next successor in the older row when a successor ends", () => {
    const before = ending(["next-site", "last-site"], [retiredRow(id, "next-site")]);
    const after = (successor: string) => reasonsOf(ending(["last-site"], [retiredRow(id, successor), retiredRow("next-site", "last-site")]), before, undefined);
    expect({ kept: after("next-site"), renewed: after("last-site") }).toEqual({ kept: ["SuccessorUnknown"], renewed: [] });
  });

  test("keeps the successor of a retired id while it goes on, and names every change of it", () => {
    const before = ending(["next-site", "last-site"], [retiredRow(id, "next-site")]);
    const changed = ending(["next-site", "last-site"], [retiredRow(id, "last-site")]);
    const withdrawn = ending(["next-site", "last-site"], [retiredRow(id)], [whole("next-site")]);
    const retired = ending(["last-site"], [retiredRow(id), retiredRow("next-site")]);
    expect({
      removed: reasonsOf(ending(["next-site", "last-site"], [retiredRow(id)]), before, undefined),
      changed: reasonsOf(changed, before, undefined),
      withdrawn: reasonsOf(withdrawn, before, undefined),
      retired: reasonsOf(retired, before, undefined),
      twice: reasonsOf(ending(["next-site", "last-site"], [retiredRow(id, "next-site"), retiredRow(id, "last-site")]), before, undefined),
    }).toEqual({ removed: ["SuccessorGone"], changed: [], withdrawn: [], retired: [], twice: ["RetirementRepeated"] });
    const told = (after: State) => (["reviewed", "served"] as const).map((against) => summaryOf(after, against === "reviewed" ? before : after, servedAs(before), against).match(/### Successors\n\n(.*)\n/u)?.[1]);
    const [next, none] = [`- ${id} ended, and last-site goes on in place of next-site. Each person signs in again there.`, `- ${id} ended, and next-site no longer goes on for it. No other integration is named.`];
    expect({ changed: told(changed), withdrawn: told(withdrawn), retired: told(retired), same: told(before) }).toEqual({ changed: [next, next], withdrawn: [none, none], retired: [none, none], same: [undefined, undefined] });
  });

  test("keeps the entry of an id whose every version is withdrawn, so that its publisher and its repository stay", () => {
    const off = (entry: Entry = {}) => publishedBy(stateOf(recipeWith(), entry, [whole(id)]), [...publishers, another]);
    const gone = ending([], [], [whole(id)]);
    const foreign = { ...source, repository: "ownmcp-integrations/other", repositoryId: 66 };
    expect({
      kept: reasonsOf(off(), reviewed, servedAs(reviewed)),
      left: reasonsOf(gone, reviewed, undefined),
      publisher: reasonsOf(off({ version: "1.0.4", publisher: "another" }), off(), undefined),
      repository: reasonsOf(off({ version: "1.0.4", source: foreign }), off(), undefined),
      served: reasonsOf(off({ version: "1.0.4", source: foreign }), undefined, servedAs(off())),
    }).toEqual({ kept: [], left: ["RecipeMissing"], publisher: ["PublisherChanged"], repository: ["SourceMoved"], served: ["SourceMoved"] });
  });

  test("keeps a retired id retired, also when a withdrawal of every version takes its place", () => {
    const retired = ending([], [retiredRow(id)]);
    expect({ kept: reasonsOf(retired, retired, undefined), swapped: reasonsOf(ending([], [], [whole(id)]), retired, undefined), back: reasonsOf(stateOf(recipeWith(), { version: "1.0.0" }, [whole(id)]), retired, undefined) }).toEqual({ kept: [], swapped: ["RetirementMissing"], back: ["RetirementMissing"] });
  });

  const elsewhere = (repositoryId: number) => ({ ...source, repository: `ownmcp-integrations/place-${repositoryId}`, repositoryId });
  const moves = (...numbers: ReadonlyArray<number>) => numbers.map((repositoryId) => ({ repositoryId, reason: `Left ${repositoryId}.` }));

  test("keeps every move of a recipe, and refuses a release without the move from the served repository", () => {
    const first = stateOf(described, { version: "1.0.4", source: elsewhere(8), movedFrom: moves(7) });
    const next = (movedFrom: ReadonlyArray<Node>, place = 8) => stateOf(recipeWith(), { version: "1.0.5", source: elsewhere(place), movedFrom });
    expect({
      kept: reasonsOf(next(moves(7)), first, servedAs(reviewed)),
      again: reasonsOf(next(moves(7, 8), 9), first, servedAs(reviewed)),
      dropped: reasonsOf(next([]), first, undefined),
      reworded: reasonsOf(next([{ repositoryId: 7, reason: "Another." }]), first, undefined),
      replaced: reasonsOf(next(moves(8), 9), first, undefined),
      unnamed: reasonsOf(next([]), undefined, servedAs(reviewed)),
      withdrawn: reasonsOf(stateOf(recipeWith(), { version: "1.0.5", source: elsewhere(8) }, [withdrawal("1.0.3")]), undefined, servedAs(reviewed)),
    }).toEqual({ kept: [], again: [], dropped: ["MoveGone"], reworded: ["MoveGone"], replaced: ["MoveGone"], unnamed: ["SourceMoved"], withdrawn: ["SourceMoved"] });
  });

  test("names another name of a repository also after a move back to it", () => {
    const back = (version: string, repository: string) => stateOf(version === "1.0.3" ? recipeWith() : described, { version, source: { ...source, repository }, movedFrom: moves(7, 8) });
    const before = back("1.0.3", "ownmcp-integrations/fixture");
    const lines = (["reviewed", "served"] as const).map((against) =>
      summaryOf(back("1.0.4", "ownmcp-integrations/renamed"), before, servedAs(before), against)
        .split("\n")
        .filter((line) => line.endsWith("The repository has another name.")),
    );
    const named = `- ${id} 1.0.4 moved from ownmcp-integrations/fixture (7) to ownmcp-integrations/renamed (7). The repository has another name.`;
    expect({ lines, same: summaryOf(before, before, servedAs(before), "served").includes("another name") }).toEqual({ lines: [[named], [named]], same: false });
  });

  test("shows the person who signs each new publisher, move and successor since the served release, whatever was merged after it", () => {
    const oldId = "old-site";
    const withOld = (state: State, entries: ReadonlyArray<Node>, retired: ReadonlyArray<Node>, rows: ReadonlyArray<Node>): State => {
      const document = JSON.parse(new TextDecoder().decode(state.source)) as { readonly recipes: ReadonlyArray<Node> };
      const files = { recipe: encode(JSON.stringify({ ...(JSON.parse(recipeWith()) as Node), id: oldId })), logo: encode(logo) };
      return { source: encode(JSON.stringify({ ...document, publishers: rows, recipes: [...document.recipes, ...entries], retired })), recipes: new Map([...state.recipes, [oldId, files]]) };
    };
    const start = withOld(reviewed, [{ id: oldId, version: "1.0.0", publisher: "ownmcp", source, sameId: [] }], [], publishers);
    const rows = [...publishers, another];
    const moved = withOld(stateOf(described, { version: "1.0.4", source: elsewhere(8), movedFrom: moves(7) }), [], [retiredRow(oldId, id)], rows);
    const twice = withOld(stateOf(recipeWith(), { version: "1.0.5", source: elsewhere(9), movedFrom: moves(7, 8) }), [], [retiredRow(oldId, id)], rows);
    const served = servedAs(start);
    const sections = (after: State, before: State | undefined, host: Registry | undefined, against: "reviewed" | "served") =>
      summaryOf(after, before, host, against)
        .split(/\n(?=### )/u)
        .filter((part) => /^### (?:New publishers|Publishers without|Moves|Successors)/u.test(part))
        .map((part) => part.split("\n").filter((line) => line !== ""));
    const publisher = ["### Publishers without a served recipe", "- another, `Another`"];
    const successor = ["### Successors", `- ${oldId} ended, and ${id} goes on. Each person signs in again there.`];
    const firstMove = `- ${id} 1.0.4 moved from ownmcp-integrations/fixture (7) to ownmcp-integrations/place-8 (8). Reason: Left 7.`;
    expect({ merged: [...reasonsOf(moved, start, served), ...reasonsOf(twice, moved, served)], unchanged: sections(moved, moved, served, "served"), twice: sections(twice, twice, served, "served"), check: sections(moved, moved, served, "reviewed"), after: sections(moved, moved, servedAs(moved), "served") }).toEqual({
      merged: [],
      unchanged: [publisher, ["### Moves to another repository", firstMove], successor],
      twice: [
        publisher,
        ["### Moves to another repository", `- ${id} 1.0.5 moved from ownmcp-integrations/fixture (7) to the repository 8. Reason: Left 7.`, `- ${id} 1.0.5 moved from the repository 8 to ownmcp-integrations/place-9 (9). Reason: Left 8.`],
        successor,
      ],
      check: [],
      after: [publisher],
    });
  });

  test("starts a new recipe at 1.0.0, unless the host serves it already", () => {
    const empty: State = { source: encode(JSON.stringify({ publishers, recipes: [], withdrawn: [] })), recipes: new Map() };
    expect({ later: reasonsOf(reviewed, empty, undefined), first: reasonsOf(stateOf(recipeWith(), { version: "1.0.0" }), empty, undefined), served: reasonsOf(reviewed, empty, servedAs(stateOf(recipeWith(), { version: "1.0.2" }))) }).toEqual({ later: ["FirstVersion"], first: [], served: [] });
  });

  test("retires an id for good: the recipe leaves, every version is withdrawn, and neither the id nor the retirement changes back", () => {
    const retiredWith = (recipes: ReadonlyArray<Node>): State => ({ ...reviewed, source: encode(JSON.stringify({ publishers, recipes, withdrawn: [], retired: [{ id, reason: "The site closed." }] })) });
    const entry = (version: string) => ({ id, version, publisher: "ownmcp", source, sameId: [] });
    const retired = retiredWith([]);
    const { bytes, summary } = Result.getOrThrow(candidateOf(retired, reviewed, servedAs(reviewed)));
    const { recipes, withdrawn } = Result.getOrThrow(validateRegistry(bytes));
    expect({ recipes, covered: ["0.0.0", "1.0.3", "999.0.0"].map((version) => withdrawnBy({ withdrawn }, { id, version: RecipeVersion.make(version) })?.reason) }).toEqual({ recipes: [], covered: Array.from({ length: 3 }, () => "The site closed.") });
    expect(summary.split("\n").filter((line) => line.startsWith("- "))).toEqual([`- ${id}, every version. Reason: \`The site closed.\``]);
    expect({ kept: reasonsOf(retired, retired, undefined), listed: reasonsOf(retiredWith([entry("1.0.4")]), reviewed, undefined), back: reasonsOf(stateOf(described, { version: "2.0.0" }), retired, servedAs(retired)), gone: reasonsOf({ source: encode(JSON.stringify({ publishers, recipes: [], withdrawn: [] })), recipes: new Map() }, retired, undefined) }).toEqual({
      kept: [],
      listed: ["IdRetired"],
      back: ["FirstVersion", "RetirementMissing", "WithdrawalMissing"],
      gone: ["RetirementMissing", "WithdrawalMissing"],
    });
  });

  test("refuses changed content at the same version, a lower version, a step below the level of the change and a recipe that is gone", () => {
    const major = recipeWith(closed);
    const minor = recipeWith((document) => void (at(document, "tools")["extra"] = structuredClone(at(document, "tools", "whoami"))));
    expect({
      same: reasonsOf(reviewed, reviewed, undefined),
      recipe: reasonsOf(stateOf(described), reviewed, undefined),
      logo: reasonsOf(stateOf(recipeWith(), {}, [], logo?.replace("<path", "<path ")), reviewed, undefined),
      sameId: reasonsOf(stateOf(recipeWith(), { sameId: [{ digest: "b".repeat(64), read: "run 1" }] }), reviewed, undefined),
      lower: reasonsOf(stateOf(described, { version: "1.0.2" }), reviewed, undefined),
      patch: reasonsOf(stateOf(described, { version: "1.0.4" }), reviewed, undefined),
      minorAsPatch: reasonsOf(stateOf(minor, { version: "1.0.4" }), reviewed, undefined),
      minor: reasonsOf(stateOf(minor, { version: "1.1.0" }), reviewed, undefined),
      majorAsMinor: reasonsOf(stateOf(major, { version: "1.1.0" }), reviewed, undefined),
      major: reasonsOf(stateOf(major, { version: "2.0.0" }), reviewed, undefined),
      gone: reasonsOf({ source: encode(JSON.stringify({ publishers, recipes: [], withdrawn: [] })), recipes: new Map() }, reviewed, undefined),
    }).toEqual({ same: [], recipe: ["ContentChanged"], logo: ["ContentChanged"], sameId: ["ContentChanged"], lower: ["VersionLower"], patch: [], minorAsPatch: ["StepTooSmall"], minor: [], majorAsMinor: ["StepTooSmall"], major: [], gone: ["RecipeMissing"] });
  });

  test("refuses a withdrawal that is gone or covers less, and accepts a wider one", () => {
    const before = stateOf(recipeWith(), {}, [withdrawal("1.0.0", "1.0.2")]);
    const after = (...withdrawn: ReadonlyArray<Node>) => reasonsOf(stateOf(described, { version: "1.0.4" }, withdrawn), before, undefined);
    expect({ gone: after(), later: after(withdrawal("1.0.1", "1.0.2")), shorter: after(withdrawal("1.0.0", "1.0.1")), kept: after(withdrawal("1.0.0", "1.0.2")), wider: after(withdrawal("1.0.0", "1.0.3")) }).toEqual({ gone: ["WithdrawalMissing"], later: ["WithdrawalMissing"], shorter: ["WithdrawalMissing"], kept: [], wider: [] });
  });

  test("refuses each reason of the name check and another set of origins by name", () => {
    const next = (...edits: ReadonlyArray<Edit>) => reasonsOf(stateOf(recipeWith(...edits), { version: "2.0.0", accountsWait: "The request is new." }), reviewed, undefined);
    const moved = JSON.stringify(JSON.parse(recipeWith())).replaceAll("http://127.0.0.1:8788", "http://127.0.0.1:8789");
    expect({
      tool: reasonsOf(stateOf(recipeWith((document) => void delete at(document, "tools")["whoami"]), { version: "2.0.0" }, [], logo, casesWithout("whoami")), reviewed, undefined),
      field: next((document) => void (at(document, "tools", "post_message").aliases = { thread: "conversation" })),
      window: next((document) => void (at(document, "limits", "classes", "message").window = "utcDay")),
      origins: reasonsOf(stateOf(moved, { version: "2.0.0", accountsWait: "The request is new." }), reviewed, undefined),
    }).toEqual({ tool: ["ToolMissing"], field: ["WriteFieldChanged"], window: ["ClassWindowChanged"], origins: ["OriginAdded", "OriginRemoved"] });
  });

  test("refuses another origin of an anonymous recipe by name", async () => {
    const open = await readFile(path.join(root, "fixtures", "site", "open", "recipe.json"), "utf8");
    const openState = (recipe: string, version: string): State => ({
      source: encode(JSON.stringify({ publishers, recipes: [{ id: "site-open", version, publisher: "ownmcp", source, sameId: [] }], withdrawn: [] })),
      recipes: new Map([["site-open", { recipe: encode(recipe), logo: encode(logo) }]]),
    });
    expect(reasonsOf(openState(open.replaceAll("http://127.0.0.1:8787", "http://127.0.0.1:8789"), "2.0.0"), openState(open, "1.0.0"), undefined)).toEqual(["OriginAdded", "OriginRemoved"]);
  });

  test("accepts another sign-in request with the earlier digest and its live read, or when the entry says that accounts wait", () => {
    const next = (entry: Entry) => reasonsOf(stateOf(otherRequest, { version: "2.0.0", ...entry }), reviewed, undefined);
    const digest = digestOf(recipeWith());
    expect({
      unlisted: next({}),
      other: next({ sameId: [{ digest: "b".repeat(64), read: "run 1" }] }),
      withoutRead: next({ sameId: [{ digest }] }),
      emptyRead: next({ sameId: [{ digest, read: " " }] }),
      emptyReason: next({ accountsWait: " " }),
      hidingReason: next({ accountsWait: "New form <!--" }),
      listed: next({ sameId: [{ digest, read: "run 1" }] }),
      waiting: next({ accountsWait: "The site names people in a new form." }),
    }).toEqual({ unlisted: ["SignInRequestChanged"], other: ["SignInRequestChanged"], withoutRead: ["SourceInvalid"], emptyRead: ["SourceInvalid"], emptyReason: ["SourceInvalid"], hidingReason: ["SourceInvalid"], listed: [], waiting: [] });
  });

  test("names every sign-in request of the served recipe whose accounts wait, also when an unreleased merge stands between, and none after a way back", () => {
    const requests = ["/a", "/b", "/c"].map((place) => recipeWith((document) => void (at(document, "operations", "session").path = place)));
    const [a = "", b = "", c = ""] = requests;
    const listing = (recipe: string) => ({ sameId: [{ digest: digestOf(recipe), read: "run 1" }] });
    const served = servedAs(stateOf(a));
    const waiting = (after: State, before: State) => requests.map((recipe) => summaryOf(after, before, served, "served").includes(`does not list the sign-in request ${digestOf(recipe)}.`));
    expect({
      skipped: waiting(stateOf(c, { version: "3.0.0", ...listing(b), accountsWait: "The first form is gone." }), stateOf(b, { version: "2.0.0", ...listing(a) })),
      waited: waiting(stateOf(b, { version: "2.0.1", accountsWait: "The form is new." }), stateOf(b, { version: "2.0.0", accountsWait: "The form is new." })),
      listed: waiting(stateOf(b, { version: "2.0.0", ...listing(a) }), stateOf(a)),
      back: waiting(stateOf(a, { version: "3.0.0", ...listing(b) }), stateOf(b, { version: "2.0.0", ...listing(a) })),
    }).toEqual({ skipped: [true, false, false], waited: [true, false, false], listed: [false, false, false], back: [false, false, false] });
  });

  test("refuses the old reason for accounts that wait when the sign-in request changed again, and keeps it for the same request", () => {
    const third = recipeWith((document) => void (at(document, "operations", "session").path = "/session/third"));
    const before = stateOf(otherRequest, { version: "2.0.0", accountsWait: "The form is new." });
    const next = (recipe: string, accountsWait: string) => reasonsOf(stateOf(recipe, { version: "3.0.0", accountsWait }), before, undefined);
    expect({ repeated: next(third, "The form is new."), told: next(third, "The form changed again."), same: next(otherRequest, "The form is new.") }).toEqual({ repeated: ["AccountsWaitRepeated"], told: [], same: [] });
  });

  test("shows the reason of a new and of a changed withdrawal and the read behind a digest as text that hides nothing", () => {
    const hiding = "`<!-- a\n## Forged";
    const told = (reason: string) => [{ ...withdrawal("1.0.0"), reason }];
    const digest = "b".repeat(64);
    const summary = (after: State, before: State) => summaryOf(after, before, undefined).split("\n");
    const shown = "`'<!-- a\\u000a## Forged`";
    const first = summary(stateOf(described, { version: "1.0.4", sameId: [{ digest, read: hiding }] }, told(hiding)), reviewed);
    const second = summary(stateOf(described, { version: "1.0.4" }, told(hiding)), stateOf(recipeWith(), {}, told("Synthetic.")));
    const third = summary(stateOf(described, { version: "1.0.4" }, told("Synthetic.")), stateOf(recipeWith(), {}, told("Synthetic.")));
    const line = `- ${id} 1.0.0 through 1.0.0. Reason: ${shown}`;
    expect({ added: first.indexOf(line) - first.indexOf("### New withdrawals"), read: first.includes(`- ${id} 1.0.4 keeps the accounts of the sign-in request ${digest}. Declared read: ${shown}`), changed: second.indexOf(line) - second.indexOf("### Changed withdrawals"), same: third.some((text) => text.endsWith("withdrawals")) }).toEqual({ added: 2, read: true, changed: 2, same: false });
  });

  test("names a digest that leaves the list in the summary", () => {
    const [kept, dropped] = ["b".repeat(64), "c".repeat(64)].map((digest) => ({ digest, read: "run 1" }));
    const before = stateOf(recipeWith(), { sameId: [kept, dropped].filter((entry) => entry !== undefined) });
    const summary = summaryOf(stateOf(described, { version: "1.0.4", sameId: [kept].filter((entry) => entry !== undefined) }), before, undefined);
    expect({ dropped: summary.includes("c".repeat(64)), kept: summary.includes("b".repeat(64)) }).toEqual({ dropped: true, kept: false });
  });

  test("accepts a recipe that ends with the withdrawal of its own version, and says that it is off", () => {
    const ended = stateOf(recipeWith(), {}, [withdrawal("1.0.0", "1.0.3")]);
    expect(summaryOf(ended, reviewed, servedAs(reviewed))).toContain(`- ${id} 1.0.3 is withdrawn by this release.`);
  });

  test("compares the summary with the served recipe, its digests and its withdrawals", () => {
    const digest = "b".repeat(64);
    const served = servedAs(stateOf(recipeWith(), { sameId: [{ digest, read: "run 1" }] }));
    const merged = stateOf(described, { version: "1.0.4" }, [withdrawal("1.0.1")]);
    const [release, check] = [summaryOf(merged, merged, served, "served"), summaryOf(merged, merged, served, "reviewed")];
    const seen = (text: string) => ({ change: text.includes("| 1.0.4 | patch |"), digest: text.includes(digest), withdrawal: text.includes(`- ${id} 1.0.1 through 1.0.1`) });
    expect({ release: seen(release), check: seen(check) }).toEqual({ release: { change: true, digest: true, withdrawal: true }, check: { change: false, digest: false, withdrawal: false } });
  });

  test("refuses a recipe that the app does not load, and passes the release that repairs it", () => {
    const broken = recipeWith((document) => void delete at(document, "operations", "transportWrite")["condition"]);
    const brokenServed: Registry = { ...servedAs(reviewed), recipes: servedAs(reviewed).recipes.map((entry) => ({ ...entry, recipe: broken })) };
    const repaired = stateOf(recipeWith(), { version: "2.0.0" });
    expect({ broken: reasonsOf(stateOf(broken, { version: "2.0.0" }), reviewed, undefined), logo: reasonsOf(stateOf(recipeWith(), {}, [], "<svg/>"), undefined, undefined).includes("LogoInvalid"), repaired: reasonsOf(repaired, stateOf(broken), brokenServed) }).toEqual({ broken: ["RecipeInvalid"], logo: true, repaired: [] });
    const summary = summaryOf(repaired, stateOf(broken), brokenServed, "served");
    expect({ row: summary.includes("| 2.0.0 | new |"), named: summary.includes(`- The app does not load the served ${id} 1.0.3.`) }).toEqual({ row: true, named: true });
  });

  test("names a recipe as new when the served one is unreadable", () => {
    const served: Registry = { ...servedAs(reviewed), recipes: servedAs(reviewed).recipes.map((entry) => ({ ...entry, recipe: "{}" })) };
    expect(summaryOf(stateOf(described, { version: "1.0.4" }), reviewed, served, "served")).toContain("| 1.0.4 | new |");
  });

  test("refuses a recipe with the id of a bridge and accepts a withdrawal of that id", () => {
    const recipe = recipeWith((document) => void (document.id = "whatsapp"));
    const state: State = { source: encode(JSON.stringify({ publishers, recipes: [{ id: "whatsapp", version: "1.0.0", publisher: "ownmcp", source, sameId: [] }], withdrawn: [] })), recipes: new Map([["whatsapp", { recipe: encode(recipe), logo: encode(logo) }]]) };
    expect(reasonsOf(state, undefined, undefined)).toEqual(["IdReserved"]);
    expect(reasonsOf(stateOf(recipeWith(), {}, [{ ...withdrawal("1.0.0"), id: "whatsapp" }]), undefined, undefined)).toEqual([]);
  });

  test("refuses an entry whose id is not the one in its recipe", () => {
    expect(reasonsOf(stateOf(recipeWith((document) => void (document.id = "another-site"))), undefined, undefined)).toEqual(["IdMismatch"]);
  });
});

describe("a release against the served file", () => {
  const newer = stateOf(described, { version: "1.0.4" });

  test("keeps the rules for the served recipe when the last reviewed state broke them, until the release withdraws the served version", () => {
    const moved = recipeWith((document) => {
      delete at(document, "tools")["whoami"];
      at(document, "operations", "session").path = "/session/me";
    }).replaceAll("http://127.0.0.1:8788", "http://127.0.0.1:8789");
    const merged = (version: string, withdrawn: ReadonlyArray<Node> = []) => stateOf(moved, { version }, withdrawn, logo, casesWithout("whoami"));
    const [served, before] = [servedAs(reviewed), merged("1.0.4")];
    expect({ later: reasonsOf(merged("1.0.5"), before, served).toSorted(), same: reasonsOf(before, before, served).toSorted(), withdrawn: reasonsOf(merged("1.0.5", [withdrawal("1.0.3")]), before, served) }).toEqual({
      later: ["OriginAdded", "OriginRemoved", "SignInRequestChanged", "StepTooSmall", "ToolMissing"],
      same: ["OriginAdded", "OriginRemoved", "SignInRequestChanged", "StepTooSmall", "ToolMissing"],
      withdrawn: [],
    });
  });

  test("names a refusal once when the served recipe is the last reviewed one", () => {
    expect(reasonsOf(stateOf(otherRequest, { version: "2.0.0" }), reviewed, servedAs(reviewed))).toEqual(["SignInRequestChanged"]);
  });

  test("passes a lower version only when it withdraws the served one", () => {
    const served = servedAs(stateOf(recipeWith(), { version: "1.0.9" }));
    expect({ kept: reasonsOf(newer, reviewed, served), withdrawn: reasonsOf(stateOf(described, { version: "1.0.4" }, [withdrawal("1.0.9")]), reviewed, served) }).toEqual({ kept: ["ServedVersionHigher"], withdrawn: [] });
  });

  test("refuses other content under a served version until the release withdraws it and goes on with the next version", () => {
    const served = servedAs(stateOf(recipeWith(closed), { version: "1.0.4" }));
    expect({ same: reasonsOf(newer, reviewed, served), next: reasonsOf(stateOf(described, { version: "1.0.5" }, [withdrawal("1.0.4")]), newer, served) }).toEqual({ same: ["ServedContentDiffers"], next: [] });
  });

  test("replaces a foreign 999.0.0 with an extra tool, another origin, another sign-in request and a withdrawal of every real version", () => {
    const foreign = recipeWith(
      (document) => void (at(document, "tools")["extra"] = structuredClone(at(document, "tools", "whoami"))),
      (document) => void (at(document, "operations", "session").path = "/session/foreign"),
    ).replaceAll("http://127.0.0.1:8788", "http://127.0.0.1:8789");
    const served = servedAs(stateOf(foreign, { version: "999.0.0", sameId: [{ digest: "d".repeat(64), read: "none" }] }, [withdrawal("1.0.0", "998.0.0")]));
    const repaired = Result.getOrThrow(candidateOf(stateOf(described, { version: "1.0.4" }, [withdrawal("999.0.0")]), reviewed, served));
    const { recipes, withdrawn } = Result.getOrThrow(validateRegistry(repaired.bytes));
    expect({ recipes: recipes.map(({ version, sameId }) => ({ version: String(version), sameId })), withdrawn: withdrawn.map(({ from, through }) => [String(from), String(through)]), named: repaired.summary.includes("1.0.0 through 998.0.0") }).toEqual({
      recipes: [{ version: "1.0.4", sameId: [] }],
      withdrawn: [["999.0.0", "999.0.0"]],
      named: true,
    });
  });
});

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const run = async (...command: ReadonlyArray<string>) => {
  const child = Bun.spawn([process.execPath, ...command], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, exitCode };
};

const repository = async (folder: string, recipe: string, version: string) => {
  const directory = path.join(folder, "recipes", id);
  await mkdir(directory, { recursive: true });
  await cp(fixture, directory, { recursive: true });
  await writeFile(path.join(directory, "recipe.json"), recipe);
  await writeFile(path.join(folder, "registry.json"), JSON.stringify({ publishers, recipes: [{ id, version, publisher: "ownmcp", source, sameId: [] }], withdrawn: [] }));
  await writeLicences(folder, id);
  return folder;
};

test("the command writes the file and its hash, and names each refusal", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-candidate-"));
  folders.push(folder);
  const [before, after, wrong] = await Promise.all([repository(path.join(folder, "before"), recipeWith(), "1.0.3"), repository(path.join(folder, "after"), described, "1.0.4"), repository(path.join(folder, "wrong"), described, "1.0.3")]);
  const [none, output] = [path.join(folder, "none.json"), path.join(folder, "out")];
  await writeFile(none, "");
  const [passed, refused] = await Promise.all([run("release/registry/candidate.ts", after, before, none, "reviewed", output), run("release/registry/candidate.ts", wrong, before, none, "reviewed", path.join(folder, "refused"))]);
  const bytes = await readFile(path.join(output, "recipes.json"));
  expect({ passed, refused: { exitCode: refused.exitCode, named: refused.stderr.startsWith(`ContentChanged ${id}: `) } }).toEqual({
    passed: { exitCode: 0, stderr: "", stdout: `sha256=${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}\n` },
    refused: { exitCode: 1, named: true },
  });
});

test("the command shows each root, accepts a later one and refuses a reviewed root that is gone or has other bytes", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-candidate-"));
  folders.push(folder);
  const ring = ringOf();
  const now = Date.parse("2027-01-10T00:00:00Z");
  const first = rootOf(1, ring, now);
  const second = rootOf(2, ring, now);
  await writeFile(path.join(folder, "none.json"), "");
  const attempt = async (name: string, before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
    const [previous, next] = await Promise.all([repository(path.join(folder, name, "before"), recipeWith(), "1.0.3"), repository(path.join(folder, name, "after"), described, "1.0.4")]);
    await Promise.all([writeRoots(path.join(previous, "roots"), before), writeRoots(path.join(next, "roots"), after)]);
    const output = path.join(folder, name, "out");
    const { exitCode, stderr } = await run("release/registry/candidate.ts", next, previous, path.join(folder, "none.json"), "reviewed", output);
    return { exitCode, stderr, summary: await readFile(path.join(output, "summary.md"), "utf8").catch(() => "") };
  };
  const [later, other, gone] = await Promise.all([attempt("later", [first], [first, second]), attempt("other", [first], [rootOf(1, ring, now + 86_400_000)]), attempt("gone", [first, second], [first])]);
  const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  expect({ exitCode: later.exitCode, lines: later.summary.split("\n").filter((line) => line.includes("root.json")) }).toEqual({
    exitCode: 0,
    lines: [first, second].map((text, index) => `- ${index + 1}.root.json, SHA-256 \`${hashOf(text)}\`, expires \`2029-01-10T00:00:00Z\``),
  });
  expect([other, gone].map(({ exitCode, stderr }) => ({ exitCode, stderr }))).toEqual([1, 2].map((version) => ({ exitCode: 1, stderr: `RootChanged ${version}.root.json: the reviewed root is gone or has other bytes\n` })));
});

test("the command names a recipe licence with another text, and a logo whose licence is absent or unknown", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-candidate-"));
  folders.push(folder);
  const none = path.join(folder, "none.json");
  await writeFile(none, "");
  const attempt = async (name: string, change: (registry: string) => Promise<unknown>) => {
    const registry = await repository(path.join(folder, name), recipeWith(), "1.0.3");
    await change(registry);
    const { exitCode, stderr } = await run("release/registry/candidate.ts", registry, registry, none, "reviewed", path.join(folder, name, "out"));
    return { exitCode, reasons: stderr.trimEnd().split("\n").map((line) => line.split(" ", 2).join(" ")) };
  };
  const licence = (registry: string) => path.join(registry, "recipes", "LICENSE");
  const notice = (registry: string) => path.join(registry, "NOTICE.md");
  const results = await Promise.all([
    attempt("absent", (registry) => rm(licence(registry))),
    attempt("clause", async (registry) => writeFile(licence(registry), `${await readFile(licence(registry), "utf8")}\nNobody hosts this recipe.\n`)),
    attempt("unnamed", (registry) => rm(notice(registry))),
    attempt("another", (registry) => writeFile(notice(registry), noticeOf("another-site"))),
    attempt("unknown", (registry) => writeFile(notice(registry), noticeOf(id, "GPL-3.0-only"))),
  ]);
  expect(results.map(({ exitCode, reasons }) => [exitCode, ...reasons])).toEqual([
    [1, "LicenceInvalid recipes/LICENSE:"],
    [1, "LicenceInvalid recipes/LICENSE:"],
    [1, `LogoLicenceMissing ${id}:`],
    [1, `LogoLicenceMissing ${id}:`],
    [1, `LogoLicenceMissing ${id}:`],
  ]);
});

test("the command stops without the served file, and without a reviewed state beside a served one", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-candidate-"));
  folders.push(folder);
  const after = await repository(path.join(folder, "after"), described, "1.0.4");
  const [served, empty] = [path.join(folder, "served.json"), path.join(folder, "empty")];
  await mkdir(empty);
  await writeFile(served, Result.getOrThrow(candidateOf(reviewed, undefined, undefined)).bytes);
  const attempt = async (previous: string, file: string) => (await run("release/registry/candidate.ts", after, previous, file, "reviewed", path.join(folder, "out"))).stderr;
  const same = await run("release/registry/candidate.ts", await repository(path.join(folder, "same"), recipeWith(), "1.0.3"), empty, served, "served", path.join(folder, "again"));
  expect({ exitCode: same.exitCode, stderr: same.stderr }).toEqual({ exitCode: 0, stderr: "" });
  const [none, broken] = [path.join(folder, "none.json"), path.join(folder, "broken.json")];
  await Promise.all([writeFile(none, ""), writeFile(broken, "{")]);
  const [absent, unreviewed, misnamed, unreadable, first] = await Promise.all([attempt(after, path.join(folder, "absent.json")), attempt(empty, served), attempt(path.join(folder, "misnamed"), none), attempt(after, broken), attempt(empty, broken)]);
  expect({ absent: absent.includes("absent.json is absent."), unreviewed: unreviewed.includes("has no registry.json to compare with."), misnamed: misnamed.includes("ENOENT"), unreadable: unreadable.includes("unreadable"), first: first.trimEnd().split("\n").map((text) => text.startsWith("The served file is unreadable")) }).toEqual({ absent: true, unreviewed: true, misnamed: true, unreadable: true, first: [true] });
  expect(await readFile(path.join(folder, "out", "summary.md"), "utf8")).toEndWith("No reviewed root vouches for the state on the host. The release was not compared with it. Find the reason before you start a release.\n");
});

test("the command prints each refusal on one short line, whatever name the recipe holds", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-candidate-"));
  folders.push(folder);
  const named = recipeWith((document) => Object.assign(at(document, "operations"), { "a\n::error::forged": {}, ["b".repeat(100_000)]: {} }));
  const wrong = await repository(path.join(folder, "wrong"), named, "1.0.4");
  await writeFile(path.join(folder, "none.json"), "");
  const { stderr, exitCode } = await run("release/registry/candidate.ts", wrong, wrong, path.join(folder, "none.json"), "reviewed", path.join(folder, "out"));
  const lines = stderr.trimEnd().split("\n");
  expect({ exitCode, foreign: lines.filter((line) => !/^(?:RecipeInvalid|ReviewedUnreadable) /u.test(line)), long: lines.filter((line) => line.length > 530), escaped: lines.some((line) => line.includes("a\\u000a::error::forged")) }).toEqual({ exitCode: 1, foreign: [], long: [], escaped: true });
});

test("recipe diff shows two fields of a write that change places among the requests, with the old and the new field", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-candidate-"));
  folders.push(folder);
  const swapped = recipeWith((document) => {
    const slots = at(document, "operations", "transportWrite", "request", "slots");
    [slots["conversation"], slots["text"]] = [slots["text"], slots["conversation"]];
  });
  const [before, after] = await Promise.all([repository(path.join(folder, "before"), recipeWith(), "1.0.3"), repository(path.join(folder, "after"), swapped, "1.0.4")]);
  const { stdout } = await run("apps/engine/src/main.ts", "cli", "recipe", "diff", path.join(before, "recipes", id), path.join(after, "recipes", id));
  const lines = stdout.split("\n");
  const requests = lines.slice(lines.indexOf("requests and sign-in") + 1);
  expect(requests.slice(0, requests.findIndex((line) => !line.startsWith(" ")))).toEqual([
    "  /operations/transportWrite/request/slots/conversation/field",
    '    - "conversation"',
    '    + "text"',
    "  /operations/transportWrite/request/slots/text/field",
    '    - "text"',
    '    + "conversation"',
  ]);
});
