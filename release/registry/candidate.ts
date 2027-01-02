import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Result, Schema, SemVer } from "effect";
import { oneLine } from "../../apps/engine/src/terminal.ts";
import { checkRecipe } from "../../packages/core/recipe-check.ts";
import { logoFile } from "../../packages/format/brand.ts";
import { decodedFile, type ReplayCase, validateCases } from "../../packages/format/cases.ts";
import { diffRecipes, type Level } from "../../packages/format/diff.ts";
import { type FileRefusal, readmeFile, readmeSizeLimit, recipeFile, sizeRefusal } from "../../packages/format/directory.ts";
import { type CompiledRecipe, RecipeDocument, validateRecipe } from "../../packages/format/document.ts";
import { compareVersions, nameCheck, Publisher, RecipeVersion, Registry, type RegistryEntry, registryFile, type SignInChange, signInCheck, signInDigest, validateRegistry, Withdrawal, withdrawnBy } from "../../packages/format/registry.ts";
import { releaseOf } from "../../packages/format/release.ts";
import { sameJson } from "../../packages/format/request.ts";
import { sha256 } from "../tuf/metadata.ts";
import { isBridgeId } from "./bridge-ids.ts";
import { bytesOf, everyVersion, optional, placesOf, type RecipeFiles, sourceFile, type State, stateIn } from "./bytes.ts";
import { licencesAgainst, licencesIn } from "./licences.ts";
import { type Root, rootsIn } from "./site.ts";

const Told = Schema.String.check(Schema.isPattern(/\S/u));
export const PlainText = Schema.String.check(Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N} .,:;'()/-]{0,299}$/u));

const RepositoryId = Schema.Int.check(Schema.isGreaterThan(0));

export const SourceEntry = Schema.Struct({
  id: RecipeDocument.fields.id,
  version: RecipeVersion,
  publisher: Publisher.fields.id,
  source: Schema.Struct({ repositoryId: RepositoryId, repository: Schema.String.check(Schema.isPattern(/^ownmcp-integrations\/[A-Za-z0-9._-]+$/u)), commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u)) }),
  sameId: Schema.Array(Schema.Struct({ digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)), read: Told })),
  accountsWait: Schema.optionalKey(PlainText),
  movedFrom: Schema.optionalKey(Schema.Array(Schema.Struct({ repositoryId: RepositoryId, reason: PlainText }))),
});
export type SourceEntry = typeof SourceEntry.Type;

const Retirement = Schema.Struct({ id: RecipeDocument.fields.id, reason: Schema.NonEmptyString, successor: Schema.optionalKey(RecipeDocument.fields.id) });
type Retirement = typeof Retirement.Type;
const Source = Schema.Struct({ publishers: Schema.optionalKey(Schema.Array(Publisher)), recipes: Schema.Array(SourceEntry), withdrawn: Schema.Array(Withdrawal), retired: Schema.optionalKey(Schema.Array(Retirement)) }).annotate({ identifier: "RegistrySource" });
export type RegistrySource = typeof Source.Type;
export const decodeSource = decodedFile("source", Source);

export type Refused = { readonly reason: string; readonly id: string; readonly detail: string };
export type Against = "reviewed" | "served";
export type Candidate = { readonly bytes: Uint8Array; readonly summary: string; readonly before: ReadonlyMap<string, RecipeFiles> };

type Checked = { readonly source: SourceEntry; readonly recipe: CompiledRecipe; readonly cases: ReadonlyArray<ReplayCase>; readonly files: RecipeFiles };
type Shown = Omit<Checked, "source"> & { readonly entry: RegistryEntry };
type Reviewed = Shown & Pick<Checked, "source">;
type Read = { readonly publishers: ReadonlyArray<Publisher>; readonly retired: ReadonlyArray<Retirement>; readonly bytes: Uint8Array; readonly entries: ReadonlyArray<Reviewed>; readonly withdrawn: Registry["withdrawn"] };
type Baseline = { readonly entries: ReadonlyArray<Shown>; readonly withdrawn: ReadonlyArray<Withdrawal> };

const refusal = (reason: string, id: string, detail: string): Refused => ({ reason, id, detail });

const encode = (text: string) => new TextEncoder().encode(text);

type Check = (files: RecipeFiles) => Result.Result<CompiledRecipe, ReadonlyArray<Pick<FileRefusal, "file" | "pointer" | "reason">>>;

const readable: Check = ({ recipe }) => Result.mapError(validateRecipe(recipe), (refusals) => refusals.map(({ pointer, reason }) => ({ file: recipeFile, pointer, reason })));

const checkEntry = (source: SourceEntry, files: RecipeFiles | undefined, check: Check): Result.Result<Checked, ReadonlyArray<Refused>> => {
  const { id } = source;
  if (isBridgeId(id)) return Result.fail([refusal("IdReserved", id, "the id belongs to a bridge of the desktop app")]);
  if (files === undefined) return Result.fail([refusal("FilesMissing", id, `recipes/${id} has no ${recipeFile} or no ${logoFile}`)]);
  const recipe = check(files);
  if (Result.isFailure(recipe)) return Result.fail(recipe.failure.map(({ file, pointer, reason }) => refusal(file === logoFile ? "LogoInvalid" : "RecipeInvalid", id, `${pointer} ${reason}`.trim())));
  const cases = files.cases === undefined ? undefined : validateCases(files.cases, recipe.success);
  const tooLong = sizeRefusal(readmeFile, BigInt(files.readme?.byteLength ?? 0), readmeSizeLimit);
  const refused = [
    ...(tooLong === undefined ? [] : [refusal("ReadmeInvalid", id, tooLong.reason)]),
    ...(check !== readable && cases !== undefined && Result.isFailure(cases) ? cases.failure.map(({ pointer, reason }) => refusal("CasesInvalid", id, `${pointer} ${reason}`)) : []),
    ...(recipe.success.document.id === id ? [] : [refusal("IdMismatch", id, `the recipe has the id ${recipe.success.document.id}`)]),
  ];
  if (refused.length > 0) return Result.fail(refused);
  return Result.succeed({ source, recipe: recipe.success, cases: cases === undefined || Result.isFailure(cases) ? [] : cases.success.cases, files });
};

const readState = (state: State, check: Check): Result.Result<Read, ReadonlyArray<Refused>> => {
  const decoded = decodeSource(state.source);
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure.map(({ pointer, reason }) => refusal("SourceInvalid", sourceFile, `${pointer} ${reason}`)));
  const { publishers = [], retired = [] } = decoded.success;
  const retiredIds = new Set(retired.map(({ id }) => id));
  const checked = decoded.success.recipes.map((entry) => (retiredIds.has(entry.id) ? Result.fail([refusal("IdRetired", entry.id, "the id is retired for good")]) : checkEntry(entry, state.recipes.get(entry.id), check)));
  const refused = [
    ...publishers.filter(({ id }, index) => publishers.findIndex((other) => other.id === id) !== index).map(({ id }) => refusal("PublisherRepeated", id, "two publishers have this id")),
    ...decoded.success.recipes.filter(({ publisher }) => !publishers.some(({ id }) => id === publisher)).map(({ id, publisher }) => refusal("PublisherUnknown", id, `publishers has no row for ${publisher}`)),
    ...retired.filter(({ id }, index) => retired.findIndex((other) => other.id === id) !== index).map(({ id }) => refusal("RetirementRepeated", id, "two rows in retired have this id")),
    ...checked.flatMap((entry) => (Result.isFailure(entry) ? entry.failure : [])),
  ];
  if (refused.length > 0) return Result.fail(refused);
  const bytes = bytesOf(state);
  const registry = validateRegistry(bytes);
  if (Result.isFailure(registry)) return Result.fail(registry.failure.map(({ pointer, reason }) => refusal("RegistryInvalid", registryFile, `${pointer} ${reason}`)));
  const { recipes, withdrawn } = registry.success;
  const entries = recipes.flatMap((entry, index) => {
    const held = checked[index];
    return held === undefined || Result.isFailure(held) ? [] : [{ ...held.success, entry }];
  });
  return Result.succeed({ publishers, retired, bytes, entries, withdrawn });
};

const baselineOf = ({ recipes, withdrawn }: Registry): Baseline => ({
  withdrawn,
  entries: recipes.flatMap((entry): ReadonlyArray<Shown> => {
    const files = { recipe: encode(entry.recipe), logo: encode(entry.logo) };
    const recipe = checkRecipe(files);
    return Result.isFailure(recipe) || recipe.success.document.id !== entry.id ? [] : [{ entry, recipe: recipe.success, cases: [], files }];
  }),
});

const originChanges = (before: CompiledRecipe, after: CompiledRecipe): ReadonlyArray<SignInChange> => {
  const [left, right] = [[...before.origins.keys()], [...after.origins.keys()]];
  return [
    ...right.filter((origin) => !left.includes(origin)).map((origin): SignInChange => ({ _tag: "OriginAdded", origin })),
    ...left.filter((origin) => !right.includes(origin)).map((origin): SignInChange => ({ _tag: "OriginRemoved", origin })),
  ];
};

const signInChanges = (before: CompiledRecipe, after: CompiledRecipe, { sameId }: RegistryEntry) =>
  [before, after].every(({ document }) => document.auth.kind === "anonymous") ? originChanges(before, after) : signInCheck(after, sameId, { origins: [...before.origins.keys()], digests: [signInDigest(before)] });

const steps: Readonly<Record<Level | "none", number>> = { none: 0, patch: 1, minor: 2, major: 3 };

const stepOf = (from: RecipeVersion, to: RecipeVersion) => {
  const [before, after] = [SemVer.parseUnsafe(from), SemVer.parseUnsafe(to)];
  return after.major !== before.major ? steps.major : after.minor !== before.minor ? steps.minor : after.patch !== before.patch ? steps.patch : steps.none;
};

const isNewRequest = ({ _tag }: SignInChange) => _tag === "SignInRequestChanged";

const levelOf = (before: Shown, after: Shown) => diffRecipes(before.recipe, after.recipe, before.cases).level;

const publisherChange = (before: RegistryEntry, { id, version, publisher }: RegistryEntry): ReadonlyArray<Refused> =>
  before.publisher.id === publisher.id ? [] : [refusal("PublisherChanged", id, `${before.version} is by ${before.publisher.id}, and ${version} by ${publisher.id}`)];

const brokenRules = (before: Shown, after: Reviewed): ReadonlyArray<Refused> => {
  const { id, version } = after.entry;
  const level = levelOf(before, after);
  const signIn = signInChanges(before.recipe, after.recipe, after.entry).filter((change) => !isNewRequest(change) || after.source.accountsWait === undefined);
  return [
    ...publisherChange(before.entry, after.entry),
    ...(steps[level] > stepOf(before.entry.version, version) ? [refusal("StepTooSmall", id, `the change from ${before.entry.version} to ${version} is ${level}`)] : []),
    ...[...nameCheck(before.recipe, after.recipe), ...signIn].map(({ _tag, ...detail }) => refusal(_tag, id, JSON.stringify(detail))),
  ];
};

type Place = Pick<SourceEntry["source"], "repository" | "repositoryId">;

const placeOf = ({ repository, repositoryId }: Place) => `${repository} (${repositoryId})`;

const numbersOf = ({ movedFrom = [], source }: SourceEntry) => [...movedFrom.map(({ repositoryId }) => repositoryId), source.repositoryId];

const sourceMoved = (from: Place, before: RegistryEntry, { source: { source }, entry }: Reviewed) => refusal("SourceMoved", entry.id, `${before.version} comes from ${placeOf(from)}, and ${entry.version} from ${placeOf(source)}`);

const moveRefusals = (before: Reviewed, after: Reviewed): ReadonlyArray<Refused> => {
  const held = before.source.movedFrom ?? [];
  if (!sameJson(held, (after.source.movedFrom ?? []).slice(0, held.length))) return [refusal("MoveGone", after.entry.id, `movedFrom does not start with the moves of the reviewed ${before.entry.version}`)];
  return numbersOf(after.source)[held.length] === before.source.source.repositoryId ? [] : [sourceMoved(before.source.source, before.entry, after)];
};

const againstReviewed = (before: Reviewed, after: Reviewed): ReadonlyArray<Refused> => {
  const { id, version } = after.entry;
  const moves = moveRefusals(before, after);
  if (moves.length > 0) return moves;
  const { accountsWait } = after.source;
  const order = compareVersions(version, before.entry.version);
  if (order < 0) return [refusal("VersionLower", id, `${version} is lower than the reviewed ${before.entry.version}`)];
  if (order === 0) return sameJson(before.entry, after.entry) ? [] : [refusal("ContentChanged", id, `the content of ${version} is not the reviewed one`)];
  const repeated = accountsWait !== undefined && accountsWait === before.source.accountsWait && signInChanges(before.recipe, after.recipe, after.entry).some(isNewRequest);
  return [...brokenRules(before, after), ...(repeated ? [refusal("AccountsWaitRepeated", id, `the sign-in request changed again, and accountsWait still holds the reason of ${before.entry.version}`)] : [])];
};

const againstServed = (served: RegistryEntry, shown: Shown | undefined, after: Reviewed, withdrawn: ReadonlyArray<Withdrawal>): ReadonlyArray<Refused> => {
  if (served.source !== undefined && !numbersOf(after.source).includes(served.source.repositoryId)) return [sourceMoved(served.source, served, after)];
  if (withdrawnBy({ withdrawn }, served) !== undefined) return publisherChange(served, after.entry);
  const { id, version } = after.entry;
  const order = compareVersions(version, served.version);
  if (order < 0) return [refusal("ServedVersionHigher", id, `${version} is lower than the served ${served.version}, which this release does not withdraw`)];
  if (order === 0) return sameJson(served, after.entry) ? [] : [refusal("ServedContentDiffers", id, `the host serves other content as ${served.version}, which this release does not withdraw`)];
  return shown === undefined ? [] : brokenRules(shown, after);
};

const covers = (withdrawn: ReadonlyArray<Withdrawal>, { id, from, through }: Withdrawal) =>
  withdrawn.some((withdrawal) => withdrawal.id === id && compareVersions(withdrawal.from, from) <= 0 && compareVersions(through, withdrawal.through) <= 0);

const isForGood = ({ from, through }: Pick<Withdrawal, "from" | "through">) => from === everyVersion.from && through === everyVersion.through;

const spanOf = ({ id, from, through }: Withdrawal) => (isForGood({ from, through }) ? `${id}, every version` : `${id} ${from} through ${through}`);

const quoted = (text: string) => `\`${oneLine(text, 1_000).replaceAll("`", "'")}\``;

const successorsIn = (withdrawn: Registry["withdrawn"]) => new Map(withdrawn.flatMap(({ id, successor }) => (successor === undefined ? [] : [[id, successor] as const])));

type Comparison = { readonly current: Read; readonly reviewed: Read | undefined; readonly served: Registry | undefined; readonly shown: Baseline; readonly baseline: Baseline; readonly against: Against };

const summaryOf = ({ current, reviewed, served, shown, baseline, against }: Comparison) => {
  const before = new Map(baseline.entries.map((held) => [held.entry.id, held]));
  const versionIn = (entries: ReadonlyArray<Pick<RegistryEntry, "id" | "version">> | undefined, id: string) => entries?.find((entry) => entry.id === id)?.version ?? "none";
  const changeOf = (after: Reviewed) => {
    const held = before.get(after.entry.id);
    if (held === undefined) return "new";
    const level = levelOf(held, after);
    return level === "none" && !sameJson(held.entry, after.entry) ? "other content" : level;
  };
  const rows = current.entries.map((after) => {
    const { entry, source } = after;
    const last = versionIn(
      reviewed?.entries.map((held) => held.entry),
      entry.id,
    );
    return `| ${entry.id} | ${last} | ${versionIn(served?.recipes, entry.id)} | ${entry.version} | ${changeOf(after)} | ${source.source.repository}@${source.source.commit} |`;
  });
  const waiting = baseline.entries.flatMap(({ entry, recipe }) => {
    const after = current.entries.find((held) => held.entry.id === entry.id);
    if (after === undefined || recipe.document.auth.kind === "anonymous") return [];
    const kept = new Set([signInDigest(after.recipe), ...after.entry.sameId]);
    const reason = after.source.accountsWait === undefined ? "" : ` Reason: ${after.source.accountsWait}`;
    return [...new Set([signInDigest(recipe), ...entry.sameId])].filter((digest) => !kept.has(digest)).map((digest) => `- ${entry.id} ${after.entry.version} does not list the sign-in request ${digest}. Accounts that were proven under it alone wait.${reason}`);
  });
  const withdrawn = current.withdrawn.filter((withdrawal) => !covers(baseline.withdrawn, withdrawal)).map((withdrawal) => `- ${spanOf(withdrawal)}. Reason: ${quoted(withdrawal.reason)}`);
  const reworded = current.withdrawn
    .filter((withdrawal) => covers(baseline.withdrawn, withdrawal) && !baseline.withdrawn.some((held) => sameJson(held, withdrawal)))
    .map((withdrawal) => `- ${spanOf(withdrawal)}. Reason: ${quoted(withdrawal.reason)}`);
  const kept = current.entries.flatMap(({ entry, source }) => {
    const held = before.get(entry.id)?.entry.sameId ?? [];
    return source.sameId.filter(({ digest }) => !held.includes(digest)).map(({ digest, read }) => `- ${entry.id} ${entry.version} keeps the accounts of the sign-in request ${digest}. Declared read: ${quoted(read)}`);
  });
  const uncompared = (served?.recipes ?? [])
    .filter((entry) => current.entries.some((after) => after.entry.id === entry.id) && !shown.entries.some((held) => held.entry.id === entry.id))
    .map(({ id, version }) => `- The app does not load the served ${id} ${version}. Its rules were not compared with this release.`);
  const off = current.entries.filter(({ entry }) => withdrawnBy(current, entry) !== undefined).map(({ entry }) => `- ${entry.id} ${entry.version} is withdrawn by this release. Its integration stays off until a next version.`);
  const known = new Set(current.entries.map(({ entry }) => entry.id));
  const foreign = [
    ...(served?.recipes ?? []).filter((entry) => !known.has(entry.id) && withdrawnBy(current, entry) === undefined).map(({ id, version }) => `- The recipe ${id} ${version} is unknown here. A device keeps it until a release withdraws it.`),
    ...(served?.withdrawn ?? []).filter((withdrawal) => !covers(current.withdrawn, withdrawal)).map((withdrawal) => `- The withdrawal ${spanOf(withdrawal)} is absent here and ends with this release.`),
  ];
  const merged = reviewed ?? current;
  const earlier =
    against === "served"
      ? { publishers: served?.recipes.map(({ publisher }) => publisher.id) ?? [], withdrawn: served?.withdrawn ?? [], sources: new Map(served?.recipes.map(({ id, source }) => [id, source])) }
      : { publishers: merged.publishers.map(({ id }) => id), withdrawn: merged.withdrawn, sources: new Map(merged.entries.map(({ entry, source }) => [entry.id, source.source])) };
  const moved = current.entries.flatMap(({ entry: { id, version }, source: held }) => {
    const { source, movedFrom = [] } = held;
    const left = earlier.sources.get(id);
    const places = new Map([reviewed?.entries.find(({ entry }) => entry.id === id)?.source.source, left, source].flatMap((place) => (place === undefined ? [] : [[place.repositoryId, placeOf(place)] as const])));
    const named = (number: number) => places.get(number) ?? `the repository ${number}`;
    const numbers = numbersOf(held);
    const first = left === undefined ? 0 : numbers.indexOf(left.repositoryId);
    const moves = movedFrom.slice(first).map(({ repositoryId, reason }, index) => `- ${id} ${version} moved from ${named(repositoryId)} to ${named(numbers[first + index + 1] ?? source.repositoryId)}. Reason: ${reason}`);
    return left?.repositoryId === source.repositoryId && left.repository !== source.repository ? [...moves, `- ${id} ${version} moved from ${placeOf(left)} to ${placeOf(source)}. The repository has another name.`] : moves;
  });
  const publishers = current.publishers.filter(({ id }) => !earlier.publishers.includes(id)).map(({ id, name }) => `- ${id}, ${quoted(name)}`);
  const [lastSuccessors, successors] = [successorsIn(earlier.withdrawn), successorsIn(current.withdrawn)];
  const succeeded = [...new Set([...successors.keys(), ...lastSuccessors.keys()])].flatMap((id) => {
    const [last, next] = [lastSuccessors.get(id), successors.get(id)];
    if (last === next) return [];
    if (next === undefined) return [`- ${id} ended, and ${last} no longer goes on for it. No other integration is named.`];
    return [`- ${id} ended, and ${next} goes on${last === undefined ? "" : ` in place of ${last}`}. Each person signs in again there.`];
  });
  const part = (title: string, lines: ReadonlyArray<string>) => (lines.length === 0 ? [] : ["", `### ${title}`, "", ...lines]);
  return [
    `## ${registryFile}`,
    "",
    `SHA-256 \`${sha256(current.bytes)}\`, ${current.bytes.byteLength} bytes`,
    "",
    `| Recipe | Reviewed before | Served | This release | Change against the ${against} recipe${against === "served" ? ", without its cases" : ""} | Declared source |`,
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    ...part(against === "served" ? "Publishers without a served recipe" : "New publishers", publishers),
    ...part("Moves to another repository", moved),
    ...part("Successors", succeeded),
    ...part("Accounts that wait", waiting),
    ...part("Sign-in requests that count as the same", kept),
    ...part("New withdrawals", withdrawn),
    ...part("Changed withdrawals", reworded),
    ...part("Integrations that are switched off", off),
    ...part("Not compared", uncompared),
    ...part("Only on the host", foreign),
    "",
  ].join("\n");
};

const firstVersion = "1.0.0";

const nothing: Baseline = { entries: [], withdrawn: [] };

export const rootsAgainst = (roots: readonly Root[], reviewed: readonly Root[]): ReadonlyArray<Refused> =>
  reviewed.filter(({ name, text }) => !roots.some((root) => root.name === name && root.text === text)).map(({ name }) => refusal("RootChanged", name, "the reviewed root is gone or has other bytes"));

const rootSummary = (roots: readonly Root[]) => ["", "### Roots", "", ...roots.map(({ name, text, signed }) => `- ${name}, SHA-256 \`${sha256(text)}\`, expires ${quoted(signed.expires)}`), ""].join("\n");

export const candidateOf = (state: State, previous: State | undefined, served: Registry | undefined, against: Against = "reviewed"): Result.Result<Candidate, ReadonlyArray<Refused>> => {
  const read = readState(state, checkRecipe);
  const earlier = previous === undefined ? undefined : readState(previous, readable);
  const unreadable = [...(Result.isFailure(read) ? read.failure : []), ...(earlier !== undefined && Result.isFailure(earlier) ? earlier.failure.map(({ reason, id, detail }) => refusal("ReviewedUnreadable", id, `${reason} ${detail}`)) : [])];
  if (Result.isFailure(read) || unreadable.length > 0) return Result.fail(unreadable);
  const current = read.success;
  const reviewed = earlier === undefined ? undefined : Result.getOrUndefined(earlier);
  const { withdrawn } = current;
  const shown = served === undefined ? nothing : baselineOf(served);
  const isRetired = (id: string) => current.retired.some((retirement) => retirement.id === id);
  const successorOf = (id: string) => current.entries.find(({ entry }) => entry.id === id);
  const isEnded = (id: string) => withdrawn.some((withdrawal) => withdrawal.id === id && isForGood(withdrawal));
  const going = new Set(current.entries.map(({ entry }) => entry.id).filter((id) => !isEnded(id)));
  const refused = [
    ...(reviewed?.publishers ?? []).filter((held) => !current.publishers.some((publisher) => sameJson(held, publisher))).map(({ id, name }) => refusal("PublisherGone", id, `the reviewed publisher ${name} has no row, or its row has another name`)),
    ...current.retired.flatMap(({ id, successor }) => (successor === undefined || going.has(successor) ? [] : [refusal("SuccessorUnknown", id, `${successor} is no current id of this registry, or every version of it is withdrawn`)])),
    ...current.entries.flatMap(({ entry, files }) => Result.match(releaseOf(entry, files.cases), { onSuccess: () => [], onFailure: (reasons) => reasons.map((reason) => refusal("ReleaseInvalid", entry.id, reason)) })),
    ...(reviewed?.entries ?? []).flatMap((before) => {
      const after = successorOf(before.entry.id);
      if (after !== undefined) return againstReviewed(before, after);
      return isRetired(before.entry.id) ? [] : [refusal("RecipeMissing", before.entry.id, `the reviewed ${before.entry.version} has no entry, and retired has no row for the id`)];
    }),
    ...(reviewed === undefined ? [] : current.entries)
      .filter(({ entry }) => entry.version !== firstVersion && ![...(reviewed?.entries ?? []).map((held) => held.entry), ...(served?.recipes ?? [])].some(({ id }) => id === entry.id))
      .map(({ entry }) => refusal("FirstVersion", entry.id, `a new recipe starts at ${firstVersion}, and this one at ${entry.version}`)),
    ...(reviewed?.retired ?? []).filter(({ id }) => !isRetired(id)).map(({ id }) => refusal("RetirementMissing", id, "the reviewed row in retired is gone")),
    ...(reviewed?.retired ?? []).flatMap(({ id, successor }) =>
      successor !== undefined && going.has(successor) && current.retired.some((row) => row.id === id && row.successor === undefined) ? [refusal("SuccessorGone", id, `the reviewed row names ${successor}, which goes on`)] : [],
    ),
    ...(reviewed?.withdrawn ?? []).filter((withdrawal) => !covers(withdrawn, withdrawal)).map((withdrawal) => refusal("WithdrawalMissing", withdrawal.id, `the withdrawal ${spanOf(withdrawal)} is gone`)),
    ...(served?.recipes ?? []).flatMap((entry) => {
      const after = successorOf(entry.id);
      return after === undefined
        ? []
        : againstServed(
            entry,
            shown.entries.find((held) => held.entry.id === entry.id),
            after,
            withdrawn,
          );
    }),
  ];
  if (refused.length > 0) return Result.fail([...new Map(refused.map((entry) => [JSON.stringify(entry), entry])).values()]);
  const baseline = against === "reviewed" ? (reviewed ?? nothing) : shown;
  return Result.succeed({ bytes: current.bytes, summary: summaryOf({ current, reviewed, served, shown, baseline, against }), before: new Map(baseline.entries.map(({ entry, files }) => [entry.id, files])) });
};

const rootsOf = async (directory: string): Promise<readonly Root[]> => {
  const roots = path.join(directory, "roots");
  return (await stat(roots).catch(() => undefined)) === undefined ? [] : rootsIn(roots);
};

const print = (text: string) => console.error(oneLine(text, 500));

const isAgainst = (text: string | undefined): text is Against => text === "reviewed" || text === "served";

if (import.meta.main) {
  const [directory, previousDirectory, servedFile, against, output] = process.argv.slice(2);
  if (directory === undefined || previousDirectory === undefined || servedFile === undefined || !isAgainst(against) || output === undefined) {
    console.error(`Usage: bun release/registry/candidate.ts <registry repository> <the same repository at its last reviewed commit> <served ${registryFile}, empty for none> <reviewed | served, the recipes that the summary compares with> <output directory>`);
    process.exit(2);
  }
  if (!(await stat(previousDirectory)).isDirectory()) throw new Error(`${previousDirectory} is no directory.`);
  const [state, previous, servedBytes, roots, reviewedRoots, licences] = await Promise.all([stateIn(directory), stateIn(previousDirectory), optional(servedFile), rootsOf(directory), rootsOf(previousDirectory), licencesIn(directory)]);
  if (state === undefined) throw new Error(`${directory} has no ${sourceFile}.`);
  if (servedBytes === undefined) throw new Error(`${servedFile} is absent.`);
  const served = servedBytes.byteLength === 0 ? undefined : validateRegistry(servedBytes);
  if (previous === undefined && served !== undefined && Result.isSuccess(served) && sha256(servedBytes) !== sha256(bytesOf(state))) throw new Error(`The host serves a registry, and ${previousDirectory} has no ${sourceFile} to compare with.`);
  if (served !== undefined && Result.isFailure(served)) print(`The served file is unreadable, for a device too: ${served.failure.map(({ pointer, reason }) => `${pointer} ${reason}`).join("; ")}`);
  const candidate = candidateOf(state, previous, served === undefined ? undefined : Result.getOrUndefined(served), against);
  const refused = [...rootsAgainst(roots, reviewedRoots), ...licencesAgainst(licences, state.recipes.keys()), ...(Result.isFailure(candidate) ? candidate.failure : [])];
  if (Result.isFailure(candidate) || refused.length > 0) {
    for (const { reason, id, detail } of refused) print(`${reason} ${id}: ${detail}`);
    process.exit(1);
  }
  const { bytes, summary, before } = candidate.success;
  await mkdir(output, { recursive: true });
  const unreadable = served !== undefined && Result.isFailure(served) ? "\nNo reviewed root vouches for the state on the host. The release was not compared with it. Find the reason before you start a release.\n" : "";
  await Promise.all([writeFile(path.join(output, registryFile), bytes), writeFile(path.join(output, "summary.md"), `${summary}${rootSummary(roots)}${unreadable}`)]);
  for (const [id, files] of before) {
    const folder = path.join(output, "before", id);
    await mkdir(folder, { recursive: true });
    await Promise.all(placesOf(folder, files).map(({ place, bytes }) => (bytes === undefined ? undefined : writeFile(place, bytes))));
  }
  console.log(`sha256=${sha256(bytes)}`);
}
