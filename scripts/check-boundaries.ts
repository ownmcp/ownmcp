import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Extractor, ExtractorConfig, ExtractorLogLevel, ExtractorMessageCategory } from "@microsoft/api-extractor";
import ts from "typescript";
import { fragmentRoot } from "./changelog.ts";

const stockLicences = [
  { id: "Apache-2.0", sha256: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30" },
  { id: "Elastic-2.0", sha256: "6448026f2e06ab3da9ed8ddda686694bba37179e88db92dea6d4aab516c957ea" },
] as const;

type SpdxId = (typeof stockLicences)[number]["id"];

const authorFacing = new Set([
  "packages/format",
  "packages/contracts",
  "packages/protocol",
  "packages/bridge-sdk",
  "packages/app-format",
  "packages/views",
  "fixtures",
  "skills",
]);
const executingPackages = new Set(["packages/core", "packages/actions", "packages/front", "packages/mirror", "packages/browser"]);
const packageRoots = new Set(["apps", "packages"]);
const dependencyFields = ["dependencies", "peerDependencies", "optionalDependencies"];
const moduleModules = new Set(["node:module", "module"]);
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const testFile = /\.test\.(?:[cm]?[jt]s|[jt]sx)$/;
const sdkScope = "@modelcontextprotocol/";
const developmentTracer = "effect/devtools";
const developmentSources = new Set(["apps/engine/src/development.ts", "apps/engine/src/development-allowlist.ts"]);
const builtinNames = new Set(["builtinModules", "isBuiltin"]);
const unreadLoads: readonly { readonly file: string; readonly reason: string }[] = [];
const listingRow = /^\| `([^`]+)\/` \| (\S+) \|$/;
const defaultCompilerOptions: ts.CompilerOptions = { module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler };

type Violation =
  | { readonly kind: "licence-missing"; readonly unit: string }
  | { readonly kind: "licence-unknown"; readonly unit: string }
  | { readonly kind: "spdx-missing"; readonly unit: string }
  | { readonly kind: "spdx-mismatch"; readonly unit: string; readonly declared: string; readonly licence: SpdxId }
  | { readonly kind: "listing-mismatch"; readonly unit: string; readonly listed: string | undefined; readonly licence: SpdxId | undefined }
  | { readonly kind: "listing-duplicate"; readonly unit: string }
  | { readonly kind: "executing-import"; readonly file: string; readonly specifier: string; readonly target: string }
  | { readonly kind: "opaque-loader"; readonly file: string; readonly line: number }
  | { readonly kind: "sdk-import"; readonly file: string; readonly specifier: string }
  | { readonly kind: "devtools-import"; readonly file: string; readonly specifier: string }
  | { readonly kind: "install-failed"; readonly unit: string; readonly output: string }
  | { readonly kind: "packed-entry"; readonly unit: string; readonly specifier: string }
  | { readonly kind: "packed-private"; readonly unit: string; readonly specifier: string }
  | { readonly kind: "declaration-failed"; readonly unit: string; readonly specifier: string; readonly output: string }
  | { readonly kind: "declaration-changed"; readonly unit: string; readonly specifier: string; readonly removed: readonly string[]; readonly added: readonly string[] }
  | { readonly kind: "declaration-unrecorded"; readonly unit: string; readonly specifier: string }
  | { readonly kind: "declaration-stale"; readonly unit: string | undefined; readonly specifier: string };

type Manifest = {
  readonly name: string | undefined;
  readonly license: string | undefined;
  readonly dependencies: readonly string[];
  readonly importTargets: readonly string[];
};

type Reports = { readonly directory: string; readonly write: boolean };

type Options = { readonly registry?: string; readonly timeoutMs?: number };

type Consumed = { readonly violations: Violation[]; readonly packed: Packed };

type Packed = { readonly unit: string; readonly name: string; readonly consumer: string; readonly installed: string; readonly entries: ReadonlyMap<string, string> };

const isExecuting = (unit: string) => unit.startsWith("apps/") || executingPackages.has(unit);

const isPackageUnit = (unit: string) => unit.includes("/");

const owningPackage = (directory: string): { readonly root: string; readonly name: string | undefined } | undefined => {
  const manifest = path.join(directory, "package.json");
  if (existsSync(manifest)) return { root: directory, name: parseManifest(readFileSync(manifest, "utf8")).name };
  const parent = path.dirname(directory);
  return parent === directory ? undefined : owningPackage(parent);
};

const resolvedFile = (specifier: string, from: string) => {
  try {
    return realpathSync(Bun.resolveSync(specifier, path.dirname(from)));
  } catch {
    return undefined;
  }
};

const loadsDevelopmentTracer = (specifier: string, from: string) => {
  const target = resolvedFile(specifier, from);
  const owner = target === undefined ? undefined : owningPackage(path.dirname(target));
  return target !== undefined && owner?.name === "effect" && path.relative(owner.root, target).split(path.sep).includes("devtools");
};

const isTestFile = (file: string) => testFile.test(file) || file.split("/").slice(0, -1).includes("test");

const unitOf = (repositoryPath: string): string | undefined => {
  const [top, name] = repositoryPath.split("/");
  if (top === undefined || top === "." || top === ".." || top === fragmentRoot) return undefined;
  if (!packageRoots.has(top)) return top;
  return name === undefined ? undefined : `${top}/${name}`;
};

const packageName = (specifier: string) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

const digestOf = (text: string) => createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");

const licenceOf = (text: string): SpdxId | undefined => stockLicences.find((licence) => licence.sha256 === digestOf(text))?.id;

const readIfPresent = async (file: string) => {
  const handle = Bun.file(file);
  return (await handle.exists()) ? handle.text() : undefined;
};

const leavesOf = (value: unknown): string[] =>
  typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(leavesOf) : [];

const parseManifest = (text: string): Manifest => {
  const json: unknown = JSON.parse(text);
  const fields = new Map<string, unknown>(typeof json === "object" && json !== null ? Object.entries(json) : []);
  const stringField = (key: string) => {
    const value = fields.get(key);
    return typeof value === "string" ? value : undefined;
  };
  const keysOf = (key: string) => {
    const value = fields.get(key);
    return typeof value === "object" && value !== null ? Object.keys(value) : [];
  };
  return {
    name: stringField("name"),
    license: stringField("license"),
    dependencies: dependencyFields.flatMap(keysOf),
    importTargets: leavesOf(fields.get("imports")),
  };
};

const listingRows = (text: string) =>
  text.split("\n").flatMap((line) => {
    const [, directory, licence] = listingRow.exec(line.trimEnd()) ?? [];
    return directory !== undefined && licence !== undefined ? [[directory, licence] as const] : [];
  });

const takesLiteral = (call: ts.CallExpression, count: number) =>
  call.arguments.length <= count && call.arguments[0] !== undefined && ts.isStringLiteralLike(call.arguments[0]);

const hasName = (name: ts.Node | undefined, text: string) =>
  name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === text;

const unwrapped = (node: ts.Node): ts.Node =>
  ts.isComputedPropertyName(node) ||
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isNonNullExpression(node)
    ? unwrapped(node.expression)
    : node;

const hasKey = (key: ts.Node | undefined, text: string) => key !== undefined && hasName(unwrapped(key), text);

const bindsTypeOnly = (node: ts.Node) =>
  (ts.isImportClause(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) &&
  node.isTypeOnly;

const inType = (node: ts.Node): boolean =>
  !ts.isSourceFile(node) &&
  ((ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    bindsTypeOnly(node) ||
    inType(node.parent));

const allTypeOnly = (elements: readonly { readonly isTypeOnly: boolean }[]) => elements.length > 0 && elements.every((element) => element.isTypeOnly);

const importIsTypeOnly = (clause: ts.ImportClause | undefined) =>
  clause !== undefined &&
  (clause.isTypeOnly ||
    (clause.name === undefined && clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings) && allTypeOnly(clause.namedBindings.elements)));

const exportIsTypeOnly = (node: ts.ExportDeclaration) =>
  node.isTypeOnly || (node.exportClause !== undefined && ts.isNamedExports(node.exportClause) && allTypeOnly(node.exportClause.elements));

const isLoaderCall = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || hasName(node.expression, "require"));

const isLiteralLoad = (node: ts.Node): node is ts.CallExpression =>
  isLoaderCall(node) && takesLiteral(node, node.expression.kind === ts.SyntaxKind.ImportKeyword ? 2 : 1);

const literalTarget = (node: ts.Node) => {
  const target =
    ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
        ? node.moduleReference.expression
        : isLiteralLoad(node)
          ? node.arguments[0]
          : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
            ? node.argument.literal
            : undefined;
  return target !== undefined && ts.isStringLiteralLike(target) ? target.text : undefined;
};

const isTypeOnlyLoad = (node: ts.Node) =>
  (ts.isImportDeclaration(node) && importIsTypeOnly(node.importClause)) ||
  (ts.isExportDeclaration(node) && exportIsTypeOnly(node)) ||
  (ts.isImportEqualsDeclaration(node) && node.isTypeOnly);

const loadsModuleModule = (node: ts.Node) => {
  const target = literalTarget(node);
  return target !== undefined && moduleModules.has(target) && !isTypeOnlyLoad(node);
};

const importsBuiltinNamesOnly = (node: ts.Node) =>
  ts.isImportDeclaration(node) &&
  node.importClause !== undefined &&
  node.importClause.name === undefined &&
  node.importClause.namedBindings !== undefined &&
  ts.isNamedImports(node.importClause.namedBindings) &&
  node.importClause.namedBindings.elements.every((element) => builtinNames.has((element.propertyName ?? element.name).text));

const namesRequire = (node: ts.Node) => {
  if (!ts.isIdentifier(node)) {
    return (ts.isElementAccessExpression(node) && hasKey(node.argumentExpression, "require")) || (ts.isBindingElement(node) && hasKey(node.propertyName, "require"));
  }
  if (node.text !== "require") return false;
  const parent = node.parent;
  const definesProperty = (ts.isPropertyAssignment(parent) || ts.isClassElement(parent)) && parent.name === node;
  const literalCallee = isLiteralLoad(parent) && parent.expression === node;
  return !definesProperty && !literalCallee;
};

const acquiresCreateRequire = (node: ts.Node) =>
  (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && hasKey(node.propertyName ?? node.name, "createRequire")) ||
  (ts.isPropertyAccessExpression(node) && hasName(node.name, "createRequire")) ||
  (ts.isElementAccessExpression(node) && hasKey(node.argumentExpression, "createRequire"));

const scanLoads = (file: string, source: string) => {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const nodes: ts.Node[] = [];
  const collect = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, collect);
  };
  collect(tree);
  const opaque = nodes.filter(
    (node) =>
      !inType(node) &&
      ((isLoaderCall(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && !isLiteralLoad(node)) ||
        namesRequire(node) ||
        loadsModuleModule(node) ||
        acquiresCreateRequire(node)),
  );
  const lines = (found: readonly ts.Node[]) => [...new Set(found.map((node) => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1))];
  return {
    specifiers: nodes.flatMap((node) => literalTarget(node) ?? []),
    opaqueLines: lines(opaque),
    unreadLines: lines(opaque.filter((node) => !importsBuiltinNamesOnly(node))),
  };
};

const run = async (cwd: string, command: readonly string[], timeoutMs: number) => {
  const signal = AbortSignal.timeout(timeoutMs);
  const child = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe", signal });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  if (signal.aborted) return { ok: false, stdout, output: `${command.join(" ")} ran longer than ${timeoutMs} ms and was killed` };
  return { ok: exitCode === 0, stdout, output: `${stdout}${stderr}`.trim() };
};

const listFiles = async (root: string, timeoutMs: number) => {
  const listing = await run(root, ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], timeoutMs);
  if (!listing.ok) throw new Error(`git ls-files failed in ${root}: ${listing.output}`);
  return listing.stdout.split("\0").filter((file) => file !== "" && existsSync(path.join(root, file)));
};

const exportKeys = (exports: unknown): string[] => {
  if (exports === undefined || typeof exports === "string" || Array.isArray(exports)) return ["."];
  if (typeof exports !== "object" || exports === null) return [];
  const subpaths = Object.keys(exports).filter((key) => key.startsWith("."));
  return subpaths.length > 0 ? subpaths : ["."];
};

const specifierOf = (name: string, subpath: string) => (subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`);

const resolvedInside = (specifier: string, consumer: string, installed: string) => {
  try {
    const target = realpathSync(Bun.resolveSync(specifier, consumer));
    return target.startsWith(`${installed}${path.sep}`) ? target : undefined;
  } catch {
    return undefined;
  }
};

const consumerViolations = async (unit: string, name: string, consumer: string): Promise<Consumed> => {
  const installed = realpathSync(path.join(consumer, "node_modules", name));
  const published: unknown = await Bun.file(path.join(installed, "package.json")).json();
  const exports = typeof published === "object" && published !== null ? new Map(Object.entries(published)).get("exports") : undefined;
  const entries = exportKeys(exports).filter((key) => !key.includes("*"));
  const violations: Violation[] = [];
  const resolved = new Map<string, string>();
  for (const entry of entries) {
    const specifier = specifierOf(name, entry);
    const target = resolvedInside(specifier, consumer, installed);
    if (target === undefined) violations.push({ kind: "packed-entry", unit, specifier });
    else resolved.set(entry, target);
  }
  const targets = new Set(resolved.values());
  const packedFiles = (await readdir(installed, { recursive: true })).map((file) => file.split(path.sep).join("/"));
  for (const file of packedFiles.filter((entry) => sourceFile.test(entry) && !entry.split("/").includes("node_modules")).sort()) {
    if (targets.has(path.join(installed, file))) continue;
    const specifier = specifierOf(name, `./${file}`);
    if (resolvedInside(specifier, consumer, installed) !== undefined) violations.push({ kind: "packed-private", unit, specifier });
  }
  return { violations, packed: { unit, name, consumer, installed, entries: resolved } };
};

const reportName = (entry: string) => (entry === "." ? "index" : entry.replace(/^\.\//u, ""));

const reportSuffix = ".api.md";

const emitDeclarations = (sources: string, targets: readonly string[], outDir: string, base: ts.CompilerOptions) => {
  const program = ts.createProgram(targets, {
    ...base,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    rewriteRelativeImportExtensions: true,
    outDir,
    rootDir: sources,
    plugins: [],
  });
  const { diagnostics } = program.emit();
  const errors = [...ts.getPreEmitDiagnostics(program), ...diagnostics].filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
  return ts.formatDiagnostics(errors, { getCanonicalFileName: (file) => file, getCurrentDirectory: () => sources, getNewLine: () => "\n" }).trim();
};

const reportOf = (declarations: string, entryFile: string, manifest: string, folder: string, name: string, types: { readonly root: string; readonly names: readonly string[] }) => {
  const config = ExtractorConfig.prepare({
    configObject: {
      projectFolder: declarations,
      mainEntryPointFilePath: entryFile,
      compiler: {
        overrideTsconfig: {
          compilerOptions: { target: "esnext", lib: ["esnext"], module: "preserve", moduleResolution: "bundler", strict: true, skipLibCheck: true, allowImportingTsExtensions: true, noEmit: true, typeRoots: [types.root], types: [...types.names] },
        },
      },
      apiReport: { enabled: true, reportFolder: folder, reportTempFolder: path.join(folder, "temp"), reportFileName: name },
      docModel: { enabled: false },
      dtsRollup: { enabled: false },
      tsdocMetadata: { enabled: false },
      messages: {
        extractorMessageReporting: { "ae-missing-release-tag": { logLevel: ExtractorLogLevel.None, addToApiReportFile: false } },
        tsdocMessageReporting: { default: { logLevel: ExtractorLogLevel.None } },
      },
    },
    configObjectFullPath: undefined,
    packageJsonFullPath: manifest,
  });
  const messages: string[] = [];
  const result = Extractor.invoke(config, {
    localBuild: true,
    messageCallback: (message) => {
      const reported = message.logLevel === ExtractorLogLevel.Error || message.logLevel === ExtractorLogLevel.Warning;
      if (reported && message.category !== ExtractorMessageCategory.Console) messages.push(message.formatMessageWithLocation(declarations));
      message.handled = true;
    },
  });
  const report = path.join(folder, `${name}${reportSuffix}`);
  return result.errorCount === 0 && messages.length === 0 && existsSync(report) ? { report: readFileSync(report, "utf8").replaceAll("\r\n", "\n") } : { failure: messages.join("\n") };
};

const lineChanges = (baseline: string, report: string) => {
  const before = baseline.split("\n");
  const after = report.split("\n");
  return { removed: before.filter((line) => !after.includes(line)), added: after.filter((line) => !before.includes(line)) };
};

const recordedEntries = async (directory: string) => {
  if (!existsSync(directory)) return [];
  const files = (await readdir(directory, { recursive: true })).map((file) => file.split(path.sep).join("/"));
  return files.filter((file) => file.endsWith(reportSuffix)).map((file) => file.slice(0, -reportSuffix.length));
};

const declarationViolations = async ({ unit, name, consumer, installed, entries }: Packed, reports: Reports, base: ts.CompilerOptions, typeRoot: string): Promise<Violation[]> => {
  const sources = path.join(consumer, "sdk");
  const declarations = path.join(consumer, "declarations");
  await cp(installed, sources, { recursive: true, filter: (file) => !path.relative(installed, file).split(path.sep).includes("node_modules") });
  const inSources = (target: string) => path.join(sources, path.relative(installed, target));
  const emitted = emitDeclarations(sources, [...entries.values()].map(inSources), declarations, base);
  const recorded = path.join(reports.directory, name);
  const violations: Violation[] = [];
  for (const [entry, target] of entries) {
    const specifier = specifierOf(name, entry);
    const entryFile = path.join(declarations, path.relative(installed, target).replace(/\.([cm]?)tsx?$/u, ".d.$1ts"));
    if (emitted !== "" || !existsSync(entryFile)) {
      violations.push({ kind: "declaration-failed", unit, specifier, output: emitted === "" ? `TypeScript emitted no declaration for ${target}` : emitted });
      continue;
    }
    const outcome = reportOf(declarations, entryFile, path.join(sources, "package.json"), path.join(consumer, "reports", reportName(entry)), reportName(entry).replaceAll("/", "-"), {
      root: typeRoot,
      names: base.types ?? [],
    });
    if (!("report" in outcome)) {
      violations.push({ kind: "declaration-failed", unit, specifier, output: outcome.failure });
      continue;
    }
    const baselineFile = path.join(recorded, `${reportName(entry)}${reportSuffix}`);
    if (reports.write) {
      await Bun.write(baselineFile, outcome.report);
      continue;
    }
    const baseline = await readIfPresent(baselineFile);
    if (baseline === undefined) violations.push({ kind: "declaration-unrecorded", unit, specifier });
    else if (baseline.replaceAll("\r\n", "\n") !== outcome.report) violations.push({ kind: "declaration-changed", unit, specifier, ...lineChanges(baseline.replaceAll("\r\n", "\n"), outcome.report) });
  }
  const exported = new Set([...entries.keys()].map(reportName));
  for (const entry of await recordedEntries(recorded)) {
    if (exported.has(entry)) continue;
    if (reports.write) await rm(path.join(recorded, `${entry}${reportSuffix}`));
    else violations.push({ kind: "declaration-stale", unit, specifier: specifierOf(name, `./${entry}`) });
  }
  return violations;
};

const compilerOptionsFor = (root: string) => {
  const compilerOptions = new Map<string, ts.CompilerOptions>();
  return (directory: string) => {
    const config = ts.findConfigFile(directory, ts.sys.fileExists);
    if (config === undefined || path.relative(root, config).startsWith("..")) return defaultCompilerOptions;
    const cached = compilerOptions.get(config);
    if (cached !== undefined) return cached;
    const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
    const resolved = parsed?.options ?? defaultCompilerOptions;
    compilerOptions.set(config, resolved);
    return resolved;
  };
};

const installPacked = async (root: string, packages: ReadonlyMap<string, string>, registry: string | undefined, timeoutMs: number, visit: (consumed: Consumed) => Promise<Violation[]>) => {
  const work = await mkdtemp(path.join(tmpdir(), "check-boundaries-"));
  try {
    const failures: Violation[] = [];
    const packed: { readonly unit: string; readonly name: string; readonly tarball: string }[] = [];
    for (const [unit, name] of packages) {
      const pack = await run(path.join(root, unit), [process.execPath, "pm", "pack", "--quiet", "--ignore-scripts", "--destination", work], timeoutMs);
      if (pack.ok) packed.push({ unit, name, tarball: path.basename(pack.stdout.trim()) });
      else failures.push({ kind: "install-failed", unit, output: pack.output });
    }
    const overrides = Object.fromEntries(packed.map(({ name, tarball }) => [name, `file:../${tarball}`]));
    const registryFlag = registry === undefined ? [] : ["--registry", registry];
    for (const { unit, name, tarball } of packed) {
      const consumer = path.join(work, path.basename(tarball, ".tgz"));
      await mkdir(consumer);
      await Bun.write(
        path.join(consumer, "package.json"),
        JSON.stringify({ name: "consumer", private: true, dependencies: { [name]: `file:../${tarball}` }, overrides }),
      );
      const install = await run(consumer, [process.execPath, "install", "--ignore-scripts", ...registryFlag], timeoutMs);
      if (!install.ok) {
        failures.push({ kind: "install-failed", unit, output: install.output });
        continue;
      }
      failures.push(...(await visit(await consumerViolations(unit, name, consumer))));
    }
    return failures;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

export const checkBoundaries = async (repository: string, options: Options = {}): Promise<Violation[]> => {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const root = realpathSync(repository);
  const files = await listFiles(root, timeoutMs);
  const units = [...new Set(files.flatMap((file) => unitOf(path.posix.dirname(file)) ?? []))].sort();
  const manifestFiles = files.filter((file) => {
    const unit = unitOf(path.posix.dirname(file));
    return path.posix.basename(file) === "package.json" && unit !== undefined && (authorFacing.has(unit) || file === `${unit}/package.json`);
  });
  const manifests = new Map<string, Manifest>();
  for (const file of manifestFiles) manifests.set(file, parseManifest(await Bun.file(path.join(root, file)).text()));
  const packageManifest = (unit: string) => manifests.get(`${unit}/package.json`);
  const violations: Violation[] = [];

  const licences = new Map<string, SpdxId>();
  for (const unit of units) {
    const text = await readIfPresent(path.join(root, unit, "LICENSE"));
    const licence = text === undefined ? undefined : licenceOf(text);
    if (text === undefined) violations.push({ kind: "licence-missing", unit });
    else if (licence === undefined) violations.push({ kind: "licence-unknown", unit });
    else licences.set(unit, licence);
    if (!isPackageUnit(unit)) continue;
    const declared = packageManifest(unit)?.license;
    if (declared === undefined) violations.push({ kind: "spdx-missing", unit });
    else if (licence !== undefined && declared !== licence) violations.push({ kind: "spdx-mismatch", unit, declared, licence });
  }

  const rows = listingRows((await readIfPresent(path.join(root, "LICENSE.md"))) ?? "");
  const listing = new Map(rows);
  for (const unit of listing.keys()) {
    if (rows.filter(([directory]) => directory === unit).length > 1) violations.push({ kind: "listing-duplicate", unit });
  }
  for (const [unit, licence] of licences) {
    const listed = listing.get(unit);
    if (listed !== licence) violations.push({ kind: "listing-mismatch", unit, listed, licence });
  }
  for (const [unit, listed] of listing) {
    if (!units.includes(unit)) violations.push({ kind: "listing-mismatch", unit, listed, licence: undefined });
  }

  const unitsByName = new Map(
    units.flatMap((unit) => {
      const name = packageManifest(unit)?.name;
      return isPackageUnit(unit) && name !== undefined ? [[name, unit] as const] : [];
    }),
  );
  const crossing = new Set<string>();
  const flag = (unit: string, file: string, specifier: string, target: string | undefined) => {
    if (target === undefined || !isExecuting(target)) return;
    crossing.add(unit);
    violations.push({ kind: "executing-import", file, specifier, target });
  };
  const targetOfPath = (file: string, relative: string) => unitOf(path.posix.join(path.posix.dirname(file), relative));
  const optionsFor = compilerOptionsFor(root);

  for (const file of files) {
    const unit = unitOf(path.posix.dirname(file));
    if (unit === undefined || !authorFacing.has(unit) || !sourceFile.test(file)) continue;
    const absolute = path.join(root, file);
    const source = await Bun.file(absolute).text();
    const { specifiers, opaqueLines } = scanLoads(file, source);
    for (const line of opaqueLines) {
      crossing.add(unit);
      violations.push({ kind: "opaque-loader", file, line });
    }
    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) {
        flag(unit, file, specifier, targetOfPath(file, specifier));
        continue;
      }
      const resolved = ts.resolveModuleName(specifier, absolute, optionsFor(path.dirname(absolute)), ts.sys).resolvedModule?.resolvedFileName;
      if (resolved !== undefined) flag(unit, file, specifier, unitOf(path.relative(root, resolved).split(path.sep).join("/")));
      else if (!specifier.startsWith("#")) flag(unit, file, specifier, unitsByName.get(packageName(specifier)));
    }
  }
  const readsEveryLoad = (file: string) => {
    const unit = unitOf(path.posix.dirname(file));
    const authored = unit !== undefined && authorFacing.has(unit);
    return (file.startsWith("apps/") || file.startsWith("packages/")) && !authored && !unreadLoads.some((entry) => entry.file === file);
  };
  for (const file of files.filter((entry) => sourceFile.test(entry))) {
    const absolute = path.join(root, file);
    const { specifiers, unreadLines } = scanLoads(file, await Bun.file(absolute).text());
    for (const specifier of specifiers) {
      if (specifier.startsWith(sdkScope) && !isTestFile(file)) violations.push({ kind: "sdk-import", file, specifier });
      if (!developmentSources.has(file) && loadsDevelopmentTracer(specifier, absolute)) violations.push({ kind: "devtools-import", file, specifier });
    }
    if (readsEveryLoad(file)) for (const line of unreadLines) violations.push({ kind: "opaque-loader", file, line });
  }
  for (const [file, manifest] of manifests) {
    const unit = unitOf(path.posix.dirname(file));
    if (unit === undefined || !authorFacing.has(unit)) continue;
    for (const dependency of manifest.dependencies) flag(unit, file, dependency, unitsByName.get(dependency));
    for (const target of manifest.importTargets) {
      flag(unit, file, target, target.startsWith(".") ? targetOfPath(file, target) : unitsByName.get(packageName(target)));
    }
  }

  const installable = new Map(
    units.flatMap((unit) => {
      const name = packageManifest(unit)?.name;
      return isPackageUnit(unit) && authorFacing.has(unit) && name !== undefined && !crossing.has(unit) ? [[unit, name] as const] : [];
    }),
  );
  violations.push(...(await installPacked(root, installable, options.registry, timeoutMs, async ({ violations: consumed }) => consumed)));

  return violations;
};

export const checkDeclarations = async (repository: string, options: Options & { readonly reports: Reports }): Promise<Violation[]> => {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const root = realpathSync(repository);
  const authored = new Map<string, string>();
  for (const unit of new Set((await listFiles(root, timeoutMs)).flatMap((file) => unitOf(path.posix.dirname(file)) ?? []))) {
    if (!isPackageUnit(unit) || !authorFacing.has(unit)) continue;
    const text = await readIfPresent(path.join(root, unit, "package.json"));
    const name = text === undefined ? undefined : parseManifest(text).name;
    if (name !== undefined) authored.set(unit, name);
  }
  const optionsFor = compilerOptionsFor(root);
  const typeRoot = path.join(root, "node_modules");
  const violations = await installPacked(root, authored, options.registry, timeoutMs, async ({ violations, packed }) =>
    violations.length > 0 ? violations : declarationViolations(packed, options.reports, optionsFor(path.join(root, packed.unit)), typeRoot),
  );
  const owned = [...authored.values()].map((name) => `${name}/`);
  for (const entry of await recordedEntries(options.reports.directory)) {
    if (owned.some((prefix) => entry.startsWith(prefix))) continue;
    if (options.reports.write) await rm(path.join(options.reports.directory, `${entry}${reportSuffix}`));
    else violations.push({ kind: "declaration-stale", unit: undefined, specifier: entry });
  }
  return violations;
};

export const writeFlag = "--write-api-reports";

export const describeViolation = (violation: Violation): string => {
  switch (violation.kind) {
    case "licence-missing":
      return `${violation.unit}: no LICENSE file`;
    case "licence-unknown":
      return `${violation.unit}: LICENSE is not the stock text of ${stockLicences.map((licence) => licence.id).join(" or ")}`;
    case "spdx-missing":
      return `${violation.unit}: package.json names no SPDX id in "license"`;
    case "spdx-mismatch":
      return `${violation.unit}: package.json names ${violation.declared}, LICENSE holds ${violation.licence}`;
    case "listing-mismatch":
      return `LICENSE.md lists ${violation.unit}/ as ${violation.listed ?? "nothing"}, its LICENSE holds ${violation.licence ?? "nothing"}`;
    case "listing-duplicate":
      return `LICENSE.md lists ${violation.unit}/ more than once`;
    case "executing-import":
      return `${violation.file}: "${violation.specifier}" reaches ${violation.target}, a directory that executes`;
    case "opaque-loader":
      return `${violation.file}:${violation.line}: the check cannot read this module load. Load code through import with a literal path, name no binding or property access require, and do not load node:module.`;
    case "sdk-import":
      return `${violation.file}: "${violation.specifier}" imports the MCP SDK outside a test file. The product serves MCP through effect/ai, and the SDK's client is a test peer.`;
    case "devtools-import":
      return `${violation.file}: "${violation.specifier}" loads a module of ${developmentTracer}. Only ${[...developmentSources].join(" and ")} load it, so no release or browser bundle holds it.`;
    case "install-failed":
      return `${violation.unit}: the packed package fails to install in an empty project\n${violation.output}`;
    case "packed-entry":
      return `${violation.unit}: an empty project that installs the packed package cannot import ${violation.specifier}, an entry of its exports`;
    case "packed-private":
      return `${violation.unit}: an empty project that installs the packed package can import ${violation.specifier}, a file outside its exports`;
    case "declaration-failed":
      return `${violation.unit}: API Extractor cannot report the declarations of ${violation.specifier}\n${violation.output}`;
    case "declaration-changed":
      return [
        `${violation.unit}: the declaration report of ${violation.specifier} differs from its baseline. Run bun run check:api ${writeFlag} to accept the change.`,
        ...violation.removed.map((line) => `- ${line}`),
        ...violation.added.map((line) => `+ ${line}`),
      ].join("\n");
    case "declaration-unrecorded":
      return `${violation.unit}: ${violation.specifier} has no baseline declaration report. Run bun run check:api ${writeFlag} to record it.`;
    case "declaration-stale":
      return violation.unit === undefined
        ? `a baseline declaration report names ${violation.specifier}, an entry of no author-facing package`
        : `${violation.unit}: a baseline declaration report names ${violation.specifier}, an entry the packed package does not export`;
  }
};

if (import.meta.main) {
  const violations = await checkBoundaries(process.cwd());
  for (const violation of violations) console.error(describeViolation(violation));
  process.exitCode = violations.length === 0 ? 0 : 1;
}
