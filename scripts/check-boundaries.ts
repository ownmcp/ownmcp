import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { CompilerState, Extractor, ExtractorConfig, ExtractorLogLevel, ExtractorMessageCategory } from "@microsoft/api-extractor";
import ts from "typescript";
import { fragmentRoot } from "./changelog.ts";
import { buildPackage, errorsOf, formErrors, sharedSources } from "./package-form.ts";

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
  "fixtures",
  "skills",
]);
const executingPackages = new Set(["packages/core", "packages/actions", "packages/front", "packages/mirror", "packages/browser", "packages/views"]);
const packageRoots = new Set(["apps", "packages"]);
const dependencyFields = ["dependencies", "peerDependencies", "optionalDependencies"];
const moduleModules = new Set(["node:module", "module"]);
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const testFile = /\.test\.(?:[cm]?[jt]s|[jt]sx)$/;
const sdkScope = "@modelcontextprotocol/";
const developmentTracer = "effect/devtools";
const developmentSources = new Set(["apps/engine/src/development.ts", "apps/engine/src/development-allowlist.ts"]);
const builtinNames = new Set(["builtinModules", "isBuiltin"]);
const unreadLoads: readonly { readonly file: string; readonly reason: string }[] = [
  { file: "apps/engine/src/bridge/resolution.ts", reason: "It keeps each require of a bridge library inside the checked tree." },
  { file: "apps/engine/test/bridge/worker-entry.ts", reason: "It loads the library of a test from the tree that the test wrote." },
];
const listingRow = /^\| `([^`]+)\/` \| (\S+) \|$/;
const defaultCompilerOptions: ts.CompilerOptions = { module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler };

type Violation =
  | { readonly kind: "licence-missing"; readonly unit: string }
  | { readonly kind: "licence-unknown"; readonly unit: string }
  | { readonly kind: "spdx-missing"; readonly unit: string }
  | { readonly kind: "spdx-mismatch"; readonly unit: string; readonly declared: string; readonly licence: SpdxId }
  | { readonly kind: "test-script-missing"; readonly unit: string }
  | { readonly kind: "listing-mismatch"; readonly unit: string; readonly listed: string | undefined; readonly licence: SpdxId | undefined }
  | { readonly kind: "listing-duplicate"; readonly unit: string }
  | { readonly kind: "executing-import"; readonly file: string; readonly specifier: string; readonly target: string }
  | { readonly kind: "opaque-loader"; readonly file: string; readonly line: number }
  | { readonly kind: "sdk-import"; readonly file: string; readonly specifier: string }
  | { readonly kind: "devtools-import"; readonly file: string; readonly specifier: string }
  | { readonly kind: "install-failed"; readonly unit: string; readonly output: string }
  | { readonly kind: "packed-entry"; readonly unit: string; readonly specifier: string }
  | { readonly kind: "packed-private"; readonly unit: string; readonly specifier: string }
  | { readonly kind: "packed-form"; readonly unit: string; readonly output: string }
  | { readonly kind: "packed-types"; readonly setting: string; readonly output: string }
  | { readonly kind: "packed-load"; readonly unit: string; readonly runtime: string; readonly output: string }
  | { readonly kind: "packed-copies"; readonly name: string; readonly copies: readonly string[] }
  | { readonly kind: "packed-dependent"; readonly unit: string; readonly specifier: string; readonly output: string }
  | { readonly kind: "declaration-failed"; readonly unit: string; readonly specifier: string; readonly output: string }
  | { readonly kind: "declaration-changed"; readonly unit: string; readonly specifier: string; readonly removed: readonly string[]; readonly added: readonly string[] }
  | { readonly kind: "declaration-unrecorded"; readonly unit: string; readonly specifier: string }
  | { readonly kind: "declaration-stale"; readonly unit: string | undefined; readonly specifier: string }
  | { readonly kind: "layer-missing"; readonly unit: string }
  | { readonly kind: "layer-unknown"; readonly unit: string }
  | { readonly kind: "lock-unlisted"; readonly unit: string; readonly chain: readonly string[] }
  | { readonly kind: "lock-unresolved"; readonly unit: string; readonly chain: readonly string[] }
  | { readonly kind: "lock-patched"; readonly source: "bun.lock" | "package.json"; readonly id: string }
  | { readonly kind: "lock-unpatched"; readonly id: string; readonly pinned: string }
  | { readonly kind: "lock-pin"; readonly unit: string; readonly name: string; readonly listed: string; readonly locked: string | undefined }
  | { readonly kind: "import-undeclared"; readonly unit: string; readonly specifier: string }
  | { readonly kind: "import-unlisted"; readonly file: string; readonly specifier: string }
  | { readonly kind: "import-type-package"; readonly file: string; readonly specifier: string }
  | { readonly kind: "import-test"; readonly file: string; readonly specifier: string }
  | { readonly kind: "build-shipped"; readonly file: string; readonly specifier: string }
  | { readonly kind: "manifest-unread"; readonly file: string; readonly field: string }
  | { readonly kind: "import-unread"; readonly file: string; readonly specifier: string };

type Version = `${number}.${number}.${number}` | `${number}.${number}.${number}-${string}`;

export type Layer = {
  readonly imports: Readonly<Record<string, Version | "workspace">>;
  readonly builtins: readonly string[];
  readonly fileBuiltins?: Readonly<Record<string, readonly string[]>>;
  readonly transitive: Readonly<Record<string, Version>>;
  readonly types: Readonly<Record<string, Version>>;
  readonly build: Readonly<Record<string, { readonly pin: Version; readonly files: readonly string[] }>>;
};

export type Patch = { readonly file: string; readonly sha256: string };

export type Line = { readonly clients: readonly string[]; readonly layers: Readonly<Record<string, Layer>>; readonly patches: Readonly<Record<string, Patch>> };

const effect = (...subpaths: readonly string[]) => Object.fromEntries(subpaths.map((subpath) => [subpath === "" ? "effect" : `effect/${subpath}`, "4.2.0" as const]));

const workspace = (...names: readonly string[]) => Object.fromEntries(names.map((name) => [`@ownmcp.dev/${name}`, "workspace" as const]));

const none = { builtins: [], transitive: {}, types: {}, build: {} } as const;

export const line: Line = {
  clients: ["apps/desktop"],
  patches: { "effect@4.2.0": { file: "patches/effect@4.2.0.patch", sha256: "50c457e9616bdef10b3af8fa89d6d9281f5abdf80249a00daf9fb7444cd640a1" } },
  layers: {
    "apps/engine": {
      imports: {
        ...workspace("actions", "browser", "contracts", "core", "format", "front", "icu", "mirror", "protocol", "views"),
        ...effect("", "ai", "cli", "crypto", "devtools", "http", "net", "persistence", "process", "reactivity", "rpc", "socket", "sql"),
        "@effect/platform-bun/BunHttpServer": "4.2.0",
        "@effect/platform-bun/BunServices": "4.2.0",
        "clockworktz/tzdb": "1.0.2",
      },
      builtins: ["bun:ffi", "node:crypto", "node:fs", "node:fs/promises", "node:module", "node:net", "node:os", "node:path"],
      fileBuiltins: { "bun:sqlite": ["apps/engine/src/account-registry.ts", "apps/engine/src/clients/journal.ts"], "node:zlib": ["apps/engine/src/bridge/fingerprint.ts"] },
      transitive: { "@effect/platform-node-shared": "4.2.0", ws: "8.23.1" },
      types: { "@types/ws": "8.18.2", "@types/node": "26.6.11", "undici-types": "8.9.0" },
      build: {},
    },
    "apps/extension": {
      ...none,
      imports: { ...workspace("protocol"), ...effect("") },
      builtins: ["node:fs/promises", "node:path"],
      types: { "@types/chrome": "0.3.10", "@types/har-format": "1.2.16" },
    },
    "packages/actions": { ...none, imports: { ...workspace("contracts"), ...effect("", "cli", "rpc", "socket") } },
    "packages/bridge-sdk": { ...none, imports: effect("", "chat") },
    "packages/browser": {
      ...none,
      imports: { ...workspace("contracts", "core"), ...effect("", "process") },
      builtins: ["bun:ffi", "node:child_process", "node:fs", "node:os", "node:path"],
      fileBuiltins: { "node:crypto": ["packages/browser/authoring/marks.ts"] },
    },
    "packages/contracts": { ...none, imports: effect("") },
    "packages/core": {
      ...none,
      imports: { ...workspace("contracts", "format"), ...effect("", "crypto", "sql"), canonicalize: "5.1.0", clockworktz: "1.0.2", "clockworktz/tzdb": "1.0.2" },
    },
    "packages/format": { ...none, imports: { ...workspace("contracts"), ...effect("", "crypto") }, fileBuiltins: { "node:crypto": ["packages/format/registry.ts"] } },
    "packages/front": { ...none, imports: { ...workspace("contracts", "core"), ...effect("", "ai", "http") } },
    "packages/icu": { ...none, imports: {}, builtins: ["bun:ffi", "node:crypto", "node:fs", "node:fs/promises", "node:os", "node:path", "node:zlib"] },
    "packages/mirror": {
      ...none,
      imports: { ...workspace("contracts", "core", "icu", "sqlcipher"), ...effect("", "reactivity", "sql") },
      builtins: ["bun:ffi", "node:crypto", "node:fs", "node:fs/promises", "node:os", "node:path"],
    },
    "packages/protocol": { ...none, imports: { ...workspace("contracts"), ...effect("") } },
    "packages/sqlcipher": { ...none, imports: {}, builtins: ["node:crypto", "node:fs/promises", "node:os", "node:path"] },
    "packages/views": {
      ...none,
      imports: { ...workspace("format"), ...effect("") },
      builtins: ["node:crypto", "node:path"],
      build: { typescript: { pin: "6.0.3", files: ["packages/views/generate-style-keys.ts"] } },
    },
  },
};

type Manifest = {
  readonly name: string | undefined;
  readonly license: string | undefined;
  readonly dependencies: readonly string[];
  readonly importTargets: readonly string[];
  readonly workspaces: readonly string[];
  readonly testScript: string | undefined;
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

const entriesOf = (value: unknown) => new Map<string, unknown>(typeof value === "object" && value !== null ? Object.entries(value) : []);

const leavesOf = (value: unknown): string[] =>
  typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(leavesOf) : [];

const parseManifest = (text: string): Manifest => {
  const json: unknown = JSON.parse(text);
  const fields = entriesOf(json);
  const stringField = (key: string, from = fields) => {
    const value = from.get(key);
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
    workspaces: leavesOf(fields.get("workspaces")),
    testScript: stringField("test", entriesOf(fields.get("scripts"))),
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

const erased = (node: ts.Node) =>
  (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) ||
  (ts.isExportDeclaration(node) && node.isTypeOnly) ||
  (ts.isImportEqualsDeclaration(node) && node.isTypeOnly) ||
  inType(node);

const attributeType = (attributes: ts.ImportAttributes | undefined) => {
  if (attributes === undefined) return undefined;
  const [only, ...rest] = attributes.elements;
  return only !== undefined && rest.length === 0 && hasName(only.name, "type") && ts.isStringLiteralLike(only.value) ? only.value.text : "unknown";
};

const soleProperty = (node: ts.Node | undefined, name: string) => {
  if (node === undefined || !ts.isObjectLiteralExpression(node)) return undefined;
  const [only, ...rest] = node.properties;
  return only !== undefined && rest.length === 0 && ts.isPropertyAssignment(only) && !ts.isComputedPropertyName(only.name) && hasName(only.name, name) ? only.initializer : undefined;
};

const loaderOf = (node: ts.Node) => {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return attributeType(node.attributes);
  if (!isLoaderCall(node) || node.arguments[1] === undefined) return undefined;
  const type = soleProperty(soleProperty(node.arguments[1], "with"), "type");
  return type !== undefined && ts.isStringLiteralLike(type) ? type.text : "unknown";
};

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
  const loads = nodes.flatMap((node) => {
    const specifier = literalTarget(node);
    return specifier === undefined ? [] : [{ specifier, typeOnly: erased(node), loader: loaderOf(node) }];
  });
  return {
    loads,
    specifiers: loads.map((load) => load.specifier),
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

const declaresForOthers = (file: ts.SourceFile) =>
  !file.fileName.endsWith(".json") &&
  (!ts.isExternalModule(file) || file.statements.some((statement) => ts.isModuleDeclaration(statement) && (ts.isStringLiteral(statement.name) || statement.name.text === "global")));

const consumerOptions = { target: ts.ScriptTarget.ESNext, strict: true, noEmit: true, skipLibCheck: false, types: [] } satisfies ts.CompilerOptions;

const consumerSettings: Readonly<Record<string, ts.CompilerOptions>> = {
  nodenext: { ...consumerOptions, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext },
  bundler: { ...consumerOptions, module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler },
};

const typedConsumer = (consumer: string, main: string, options: ts.CompilerOptions) => {
  const host = sharedSources()(options);
  const program = ts.createProgram([main], options, host);
  const resolutions = ts.createModuleResolutionCache(consumer, (file) => file, options);
  const links = new Map<string, readonly string[]>();
  const linksOf = (file: string) => {
    const known = links.get(file);
    if (known !== undefined) return known;
    const found = (program.getSourceFile(file)?.statements ?? []).flatMap((statement) => {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
      if (statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier)) return [];
      return ts.resolveModuleName(statement.moduleSpecifier.text, file, options, host, resolutions).resolvedModule?.resolvedFileName ?? [];
    });
    links.set(file, found);
    return found;
  };
  const reachedFrom = (target: string) => {
    const reached = new Set([target]);
    for (const file of reached) for (const linked of linksOf(file)) reached.add(linked);
    return reached;
  };
  return {
    errors: () => errorsOf(ts.getPreEmitDiagnostics(program), consumer),
    errorsAlone: (ambientRoot: string) => {
      const ambient = new Set(ts.createProgram([ambientRoot], options, host).getSourceFiles().map((file) => file.fileName));
      const shared = program.getSourceFiles().filter((file) => !ambient.has(file.fileName) && declaresForOthers(file));
      return (target: string) => {
        const reached = reachedFrom(target);
        return shared.every((file) => reached.has(file.fileName)) ? "" : errorsOf(ts.getPreEmitDiagnostics(ts.createProgram([target], options, host)), consumer);
      };
    },
  };
};

const reportOf = (declarations: string, entryFile: string, manifest: string, folder: string, name: string, types: { readonly root: string; readonly names: readonly string[] }, analysed: (config: ExtractorConfig) => CompilerState) => {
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
    compilerState: analysed(config),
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

const declarationOf = (file: string) => file.replace(/\.js$/u, ".d.ts");

const importsOf = (specifiers: readonly string[]) =>
  [...specifiers.map((specifier, index) => `import * as entry${index} from ${JSON.stringify(specifier)};`), `export const entries = [${specifiers.map((_, index) => `entry${index}`).join(", ")}];`, ""].join("\n");

const usedViolations = async ({ unit, name, consumer, installed, entries }: Packed, timeoutMs: number): Promise<Violation[]> => {
  const violations: Violation[] = (await formErrors(installed)).map((output) => ({ kind: "packed-form", unit, output }));
  const main = path.join(consumer, "main.mjs");
  await Bun.write(main, importsOf([...entries.keys()].map((entry) => specifierOf(name, entry))));
  for (const [runtime, command] of Object.entries({ Node: "node", Bun: process.execPath })) {
    const load = await run(consumer, [command, main], timeoutMs);
    if (!load.ok) violations.push({ kind: "packed-load", unit, runtime, output: load.output });
  }
  return violations;
};

const declarationViolations = async ({ unit, name, consumer, installed, entries }: Packed, reports: Reports, base: ts.CompilerOptions, typeRoot: string): Promise<Violation[]> => {
  const sources = path.join(consumer, "sdk");
  await cp(installed, sources, { recursive: true, filter: (file) => !path.relative(installed, file).split(path.sep).includes("node_modules") });
  const recorded = path.join(reports.directory, name);
  let state: CompilerState | undefined;
  const analysed = (config: ExtractorConfig) => (state ??= CompilerState.create(config));
  const violations: Violation[] = [];
  for (const [entry, target] of entries) {
    const specifier = specifierOf(name, entry);
    const entryFile = path.join(sources, path.relative(installed, declarationOf(target)));
    const folder = path.join(consumer, "reports", reportName(entry));
    const outcome = reportOf(path.join(sources, "dist"), entryFile, path.join(sources, "package.json"), folder, reportName(entry).replaceAll("/", "-"), { root: typeRoot, names: base.types ?? [] }, analysed);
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

export const compilerOptionsFor = (root: string) => {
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

const lockedVersions = async (root: string): Promise<ReadonlyMap<string, string>> => {
  const { packages } = parseLock((await readIfPresent(path.join(root, "bun.lock"))) ?? "{}");
  return new Map([...packages].flatMap(([key, { id }]) => (id.startsWith(`${key}@`) && /^\d/u.test(splitId(id).version) ? [[key, splitId(id).version] as const] : [])));
};

type Member = { readonly unit: string; readonly name: string; readonly tarball: string };

type Installation = {
  readonly visit: (consumed: Consumed) => Promise<Violation[]>;
  readonly together?: (consumer: string, members: readonly Member[]) => Promise<Violation[]>;
  readonly directoryOf?: (unit: string) => string;
};

const copiesOf = async (consumer: string, name: string) => {
  const manifest = `node_modules/${name}/package.json`;
  const from = await realpath(consumer);
  const found = (await readdir(consumer, { recursive: true })).filter((file) => file.split(path.sep).join("/").endsWith(manifest));
  return [...new Set(await Promise.all(found.map((file) => realpath(path.join(consumer, file)))))].map((file) => path.relative(from, file).split(path.sep).join("/")).sort();
};

const installPacked = async (root: string, packages: ReadonlyMap<string, string>, registry: string | undefined, timeoutMs: number, { visit, together, directoryOf = (unit) => path.join(root, unit) }: Installation) => {
  const work = await mkdtemp(path.join(tmpdir(), "check-boundaries-"));
  try {
    const failures: Violation[] = [];
    const packed: Member[] = [];
    for (const [unit, name] of packages) {
      const pack = await run(directoryOf(unit), [process.execPath, "pm", "pack", "--quiet", "--ignore-scripts", "--destination", work], timeoutMs);
      if (pack.ok) packed.push({ unit, name, tarball: path.basename(pack.stdout.trim()) });
      else failures.push({ kind: "install-failed", unit, output: pack.output });
    }
    const overrides = Object.fromEntries(packed.map(({ name, tarball }) => [name, `file:../${tarball}`]));
    const locked = await lockedVersions(root);
    const registryFlag = registry === undefined ? [] : ["--registry", registry];
    const install = async (folder: string, members: readonly Member[]) => {
      const consumer = path.join(work, folder);
      await mkdir(consumer);
      const manifests = await Promise.all(members.map(({ unit }) => Bun.file(path.join(directoryOf(unit), "package.json")).text()));
      const needed = manifests.flatMap((text) => parseManifest(text).dependencies).flatMap((name) => {
        const version = locked.get(name);
        return version === undefined ? [] : [[name, version] as const];
      });
      const dependencies = { ...Object.fromEntries(needed), ...Object.fromEntries(members.map(({ name }) => [name, overrides[name]])) };
      await Bun.write(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module", dependencies, overrides }));
      const installed = await run(consumer, [process.execPath, "install", "--ignore-scripts", ...registryFlag], timeoutMs);
      if (!installed.ok) failures.push(...members.map(({ unit }): Violation => ({ kind: "install-failed", unit, output: installed.output })));
      return installed.ok ? consumer : undefined;
    };
    for (const member of packed) {
      const consumer = await install(path.basename(member.tarball, ".tgz"), [member]);
      if (consumer !== undefined) failures.push(...(await visit(await consumerViolations(member.unit, member.name, consumer))));
    }
    if (together !== undefined && failures.length === 0) {
      const consumer = await install("together", packed);
      if (consumer !== undefined) failures.push(...(await together(consumer, packed)));
    }
    return failures;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

export const checkBoundaries = async (repository: string, options: Options = {}): Promise<Violation[]> => {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const root = realpathSync(repository);
  const patchFiles = new Set(Object.values(line.patches).map((patch) => patch.file));
  const files = (await listFiles(root, timeoutMs)).filter((file) => !patchFiles.has(file));
  const units = [...new Set(files.flatMap((file) => unitOf(path.posix.dirname(file)) ?? []))].sort();
  const workspaceGlobs = parseManifest(await Bun.file(path.join(root, "package.json")).text()).workspaces.map((pattern) => new Bun.Glob(path.posix.join(pattern, "package.json")));
  const isWorkspace = (file: string) => workspaceGlobs.some((glob) => glob.match(file));
  const manifestFiles = files.filter((file) => {
    const unit = unitOf(path.posix.dirname(file));
    return path.posix.basename(file) === "package.json" && unit !== undefined && (authorFacing.has(unit) || file === `${unit}/package.json` || isWorkspace(file));
  });
  const manifests = new Map<string, Manifest>();
  for (const file of manifestFiles) manifests.set(file, parseManifest(await Bun.file(path.join(root, file)).text()));
  const packageManifest = (unit: string) => manifests.get(`${unit}/package.json`);
  const violations: Violation[] = [];

  for (const [file, { testScript }] of manifests) {
    if (isWorkspace(file) && !testScript) violations.push({ kind: "test-script-missing", unit: path.posix.dirname(file) });
  }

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
  violations.push(...(await installPacked(root, installable, options.registry, timeoutMs, { visit: async ({ violations: consumed }) => consumed })));

  return violations;
};

export const authoredPackages = async (root: string, timeoutMs = 120_000): Promise<ReadonlyMap<string, string>> => {
  const authored = new Map<string, string>();
  for (const unit of new Set((await listFiles(root, timeoutMs)).flatMap((file) => unitOf(path.posix.dirname(file)) ?? []))) {
    if (!isPackageUnit(unit) || !authorFacing.has(unit)) continue;
    const text = await readIfPresent(path.join(root, unit, "package.json"));
    const name = text === undefined ? undefined : parseManifest(text).name;
    if (name !== undefined) authored.set(unit, name);
  }
  return authored;
};

const togetherViolations = async (consumer: string, members: readonly Member[]): Promise<Violation[]> => {
  const packages = await Promise.all(members.map(async ({ unit, name }) => ({ unit, name, fields: entriesOf(await Bun.file(path.join(consumer, "node_modules", name, "package.json")).json()) })));
  const entries = packages.flatMap(({ unit, name, fields }) => exportKeys(fields.get("exports")).map((entry) => ({ unit, specifier: specifierOf(name, entry) })));
  const shared = new Set(packages.flatMap(({ name, fields }) => [name, ...["dependencies", "peerDependencies"].flatMap((field) => [...entriesOf(fields.get(field)).keys()])]));
  const counted = await Promise.all([...shared].map(async (name) => ({ name, copies: await copiesOf(consumer, name) })));
  const violations = counted.flatMap(({ name, copies }): Violation[] => (copies.length === 1 ? [] : [{ kind: "packed-copies", name, copies }]));
  const [main, ambientRoot] = [path.join(consumer, "main.ts"), path.join(consumer, "ambient.ts")];
  await Promise.all([Bun.write(main, importsOf(entries.map(({ specifier }) => specifier))), Bun.write(ambientRoot, "export {};\n")]);
  for (const [setting, options] of Object.entries(consumerSettings)) {
    const typed = typedConsumer(consumer, main, options);
    const output = typed.errors();
    if (output !== "") violations.push({ kind: "packed-types", setting, output });
    if (output !== "" || setting !== "bundler") continue;
    const errorsAlone = typed.errorsAlone(ambientRoot);
    for (const { unit, specifier } of entries) {
      const target = resolvedFile(specifier, main);
      const alone = target === undefined ? "" : errorsAlone(declarationOf(target));
      if (alone !== "") violations.push({ kind: "packed-dependent", unit, specifier, output: alone });
    }
  }
  return violations;
};

export const checkDeclarations = async (repository: string, options: Options & { readonly reports: Reports }): Promise<Violation[]> => {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const root = realpathSync(repository);
  const authored = await authoredPackages(root, timeoutMs);
  const optionsFor = compilerOptionsFor(root);
  const typeRoot = path.join(root, "node_modules");
  const violations: Violation[] = [];
  const hostOf = sharedSources();
  const work = await mkdtemp(path.join(tmpdir(), "check-declarations-"));
  try {
    const stageOf = (unit: string) => path.join(work, path.basename(unit));
    for (const [unit, name] of authored) {
      const output = await buildPackage(path.join(root, unit), stageOf(unit), optionsFor(path.join(root, unit)), hostOf);
      if (output !== "") violations.push({ kind: "declaration-failed", unit, specifier: name, output });
    }
    if (violations.length > 0) return violations;
    violations.push(
      ...(await installPacked(root, authored, options.registry, timeoutMs, {
        directoryOf: stageOf,
        visit: async ({ violations: consumed, packed }) =>
          consumed.length > 0
            ? consumed
            : [...(await usedViolations(packed, timeoutMs)), ...(await declarationViolations(packed, options.reports, optionsFor(path.join(root, packed.unit)), typeRoot))],
        together: togetherViolations,
      })),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  const owned = [...authored.values()].map((name) => `${name}/`);
  for (const entry of await recordedEntries(options.reports.directory)) {
    if (owned.some((prefix) => entry.startsWith(prefix))) continue;
    if (options.reports.write) await rm(path.join(options.reports.directory, `${entry}${reportSuffix}`));
    else violations.push({ kind: "declaration-stale", unit: undefined, specifier: entry });
  }
  return violations;
};

type Edge = { readonly range: string; readonly optional: boolean };

type LockEntry = { readonly id: string; readonly edges: ReadonlyMap<string, Edge> };

type Lock = { readonly workspaces: ReadonlyMap<string, LockEntry>; readonly packages: ReadonlyMap<string, LockEntry>; readonly patched: ReadonlyMap<string, unknown> };

const runtimeFields = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

const edgesOf = (meta: unknown) => {
  const fields = entriesOf(meta);
  const optionalPeers = new Set(leavesOf(fields.get("optionalPeers")));
  return new Map(
    runtimeFields.flatMap((field) =>
      [...entriesOf(fields.get(field))].flatMap(([name, range]) =>
        typeof range === "string" ? [[name, { range, optional: field === "peerDependencies" && optionalPeers.has(name) }] as const] : [],
      ),
    ),
  );
};

const parseLock = (text: string): Lock => {
  const lock = entriesOf(Bun.JSONC.parse(text));
  const workspaces = [...entriesOf(lock.get("workspaces"))].map(([directory, value]) => {
    const name = entriesOf(value).get("name");
    return [directory, { id: typeof name === "string" ? name : directory, edges: edgesOf(value) }] as const;
  });
  const packages = [...entriesOf(lock.get("packages"))].flatMap(([key, value]) => {
    if (!Array.isArray(value)) return [];
    const [id, , meta]: unknown[] = value;
    return typeof id === "string" ? [[key, { id, edges: edgesOf(meta) }] as const] : [];
  });
  return { workspaces: new Map(workspaces), packages: new Map(packages), patched: entriesOf(lock.get("patchedDependencies")) };
};

const splitId = (id: string) => {
  const at = id.indexOf("@", 1);
  return { name: id.slice(0, at), version: id.slice(at + 1) };
};

const keySegments = (key: string) =>
  key.split("/").reduce<string[]>((segments, part) => {
    const last = segments.at(-1);
    return last?.startsWith("@") === true && !last.includes("/") ? [...segments.slice(0, -1), `${last}/${part}`] : [...segments, part];
  }, []);

const resolveKey = (packages: Lock["packages"], from: string, name: string) => {
  const segments = keySegments(from);
  for (let depth = segments.length; depth >= 0; depth -= 1) {
    const key = [...segments.slice(0, depth), name].join("/");
    if (packages.has(key)) return key;
  }
  return undefined;
};

const isBuiltin = (specifier: string) => specifier === "bun" || specifier.startsWith("bun:") || specifier.startsWith("node:") || builtinModules.includes(specifier);

const separators = /[\\/]/u;

const installedPackage = (file: string) => {
  const segments = file.split(separators);
  const at = segments.lastIndexOf("node_modules");
  const [scope, name] = segments.slice(at + 1);
  if (at < 0 || scope === undefined) return undefined;
  return scope.startsWith("@") ? `${scope}/${name ?? ""}` : scope;
};

const entryFields = ["imports", "browser", "main", "module", "bin"] as const;

const unreadEntries = (text: string) => {
  const manifest = entriesOf(JSON.parse(text));
  const exports = manifest.get("exports");
  const targets = typeof exports === "string" ? [exports] : [...entriesOf(exports).values()];
  const keys = typeof exports === "string" || exports === undefined ? [] : [...entriesOf(exports).keys()];
  const plain =
    !Array.isArray(exports) &&
    keys.every((key) => key.startsWith(".") && !key.includes("*")) &&
    targets.every((target) => typeof target === "string" && !target.includes("*"));
  return {
    exported: plain ? targets.flatMap((target) => (typeof target === "string" ? [target] : [])) : [],
    unread: [...entryFields.filter((field) => manifest.has(field)), ...(plain ? [] : ["exports"])],
  };
};

const jsxFile = /\.(?:jsx|tsx|js)$/u;

const jsxRuntimes = (specifier: string) => {
  const [base, runtime] = [specifier.replace(/\/jsx(?:-dev)?-runtime$/u, ""), specifier.match(/\/jsx(?:-dev)?-runtime$/u)];
  return runtime === null ? [specifier] : [`${base}/jsx-runtime`, `${base}/jsx-dev-runtime`];
};

const hasJsx = (file: string, text: string) => {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.JSX);
  const visit = (node: ts.Node): boolean => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node) || ts.forEachChild(node, visit) === true;
  return visit(tree);
};

const compiledLoads = async (absolute: string) => {
  const build = await Bun.build({ entrypoints: [absolute], target: "bun", external: ["*"], metafile: true, throw: false });
  const input = Object.entries(build.success ? (build.metafile?.inputs ?? {}) : {}).find(([key]) => realpathSync(path.resolve(key)) === absolute)?.[1];
  return input?.imports.every((load) => load.external === true) === true ? input.imports.flatMap((load) => jsxRuntimes(load.path)) : undefined;
};

export const checkNamedDependencies = async (repository: string, { clients, layers, patches }: Line, options: Options = {}): Promise<Violation[]> => {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const root = realpathSync(repository);
  const files = await listFiles(root, timeoutMs);
  const lock = parseLock(await Bun.file(path.join(root, "bun.lock")).text());
  const packageUnits = [...new Set(files.flatMap((file) => unitOf(path.posix.dirname(file)) ?? []))].filter(
    (unit) => isPackageUnit(unit) && files.includes(`${unit}/package.json`),
  );
  const below = packageUnits.filter((unit) => !clients.includes(unit));
  const violations: Violation[] = [];
  for (const unit of below) if (layers[unit] === undefined) violations.push({ kind: "layer-missing", unit });
  for (const unit of Object.keys(layers)) if (!below.includes(unit)) violations.push({ kind: "layer-unknown", unit });

  const inventory = new Set(files);
  const declared = entriesOf(entriesOf(JSON.parse(await Bun.file(path.join(root, "package.json")).text())).get("patchedDependencies"));
  for (const [source, patched] of [["bun.lock", lock.patched], ["package.json", declared]] as const) {
    for (const [id, file] of patched) {
      const patch = patches[id];
      const reviewed = patch !== undefined && file === patch.file && inventory.has(patch.file) && digestOf(readFileSync(path.join(root, patch.file), "utf8")) === patch.sha256;
      if (!reviewed) violations.push({ kind: "lock-patched", source, id });
    }
  }
  const pinnedByName = new Map(Object.keys(patches).map((id) => [splitId(id).name, id]));
  for (const id of new Set([...lock.packages.values()].map((entry) => entry.id))) {
    const pinned = pinnedByName.get(splitId(id).name);
    if (pinned !== undefined && pinned !== id) violations.push({ kind: "lock-unpatched", id, pinned });
  }
  const readable = (file: string) => inventory.has(file) && (sourceFile.test(file) || file.endsWith(".json"));
  const nameOf = (unit: string) => lock.workspaces.get(unit)?.id;
  const belowNames = new Set(below.flatMap((unit) => nameOf(unit) ?? []));
  const optionsFor = compilerOptionsFor(root);
  const loaded = new Set<string>();
  const shipped = new Set<string>();
  const buildLoads: { readonly file: string; readonly specifier: string; readonly listed: boolean }[] = [];

  for (const [unit, layer] of Object.entries(layers)) {
    if (!below.includes(unit)) continue;
    const listedWorkspace = (name: string) => layer.imports[name] === "workspace" && belowNames.has(name);

    const own = lock.workspaces.get(unit);
    if (own === undefined) violations.push({ kind: "lock-unresolved", unit, chain: [unit] });
    else {
      const listedPin = (name: string) => Object.entries(layer.imports).find(([specifier, pin]) => pin !== "workspace" && packageName(specifier) === name)?.[1];
      const locked = (name: string) => {
        const key = resolveKey(lock.packages, own.id, name);
        const entry = key === undefined ? undefined : lock.packages.get(key);
        const locked = entry === undefined ? undefined : splitId(entry.id);
        return locked?.name === name ? locked.version : undefined;
      };

      for (const [specifier, pin] of Object.entries(layer.imports)) {
        const name = packageName(specifier);
        if (!own.edges.has(name)) violations.push({ kind: "import-undeclared", unit, specifier });
        else if (pin !== "workspace" && locked(name) !== pin) violations.push({ kind: "lock-pin", unit, name: specifier, listed: pin, locked: locked(name) });
      }
      for (const [name, { pin }] of Object.entries(layer.build)) {
        if (locked(name) !== pin) violations.push({ kind: "lock-pin", unit, name, listed: pin, locked: locked(name) });
      }

      const seen = new Set<string>();
      const walk = (from: string, edges: ReadonlyMap<string, Edge>, chain: readonly string[]): void => {
        for (const [dependency, { range, optional }] of edges) {
          const key = resolveKey(lock.packages, from, dependency);
          const entry = key === undefined ? undefined : lock.packages.get(key);
          if (range.startsWith("workspace:") || entry?.id.startsWith(`${dependency}@workspace:`) === true) {
            if (!listedWorkspace(dependency)) violations.push({ kind: "lock-unlisted", unit, chain: [...chain, dependency] });
            continue;
          }
          if (key === undefined || entry === undefined) {
            if (!optional) violations.push({ kind: "lock-unresolved", unit, chain: [...chain, dependency] });
            continue;
          }
          if (seen.has(key)) continue;
          seen.add(key);
          const { name, version } = splitId(entry.id);
          const listed = listedPin(name) ?? layer.transitive[name] ?? layer.types[name];
          if (listed === undefined) {
            violations.push({ kind: "lock-unlisted", unit, chain: [...chain, entry.id] });
            continue;
          }
          if (listed !== version) violations.push({ kind: "lock-pin", unit, name, listed, locked: version });
          walk(key, entry.edges, [...chain, entry.id]);
        }
      };
      walk(own.id, own.edges, []);
    }

    const checkLoad = (file: string, specifier: string, typeOnly: boolean, loader?: string) => {
      if (loader !== undefined && loader !== "json") {
        violations.push({ kind: "import-unread", file, specifier });
        return;
      }
      const absolute = path.join(root, file);
      const typed = typeOnly ? ts.resolveModuleName(specifier, absolute, optionsFor(path.dirname(absolute)), ts.sys).resolvedModule : undefined;
      const declared = typed?.packageId;
      if (declared !== undefined && layer.types[declared.name] !== undefined && layer.types[declared.name] === declared.version) return;
      if (isBuiltin(specifier)) {
        if (!layer.builtins.includes(specifier) && layer.fileBuiltins?.[specifier]?.includes(file) !== true) violations.push({ kind: "import-unlisted", file, specifier });
        return;
      }
      const resolved = typeOnly ? typed?.resolvedFileName : resolvedFile(specifier, absolute);
      const owner = resolved === undefined ? undefined : installedPackage(resolved);
      if (resolved !== undefined && owner === undefined) {
        const target = path.relative(root, resolved).split(separators).join("/");
        const targetUnit = unitOf(target);
        const targetName = targetUnit === undefined ? undefined : nameOf(targetUnit);
        if (targetUnit !== unit && (targetName === undefined || !listedWorkspace(targetName))) violations.push({ kind: "import-unlisted", file, specifier });
        else if (isTestFile(target)) violations.push({ kind: "import-test", file, specifier });
        else if (!readable(target)) violations.push({ kind: "import-unread", file, specifier });
        if (!typeOnly) loaded.add(target);
        return;
      }
      const name = packageName(specifier);
      if ((resolved === undefined && specifier.startsWith(".")) || (owner !== undefined && owner !== name)) {
        violations.push({ kind: "import-unlisted", file, specifier });
      } else if (layer.types[name] !== undefined) {
        const version = typed?.packageId?.version;
        if (!typeOnly) violations.push({ kind: "import-type-package", file, specifier });
        else if (resolved !== undefined && version !== layer.types[name]) violations.push({ kind: "lock-pin", unit, name: specifier, listed: layer.types[name], locked: version });
      } else if (layer.build[name] !== undefined) {
        buildLoads.push({ file, specifier, listed: layer.build[name].files.includes(file) });
      } else if ((layer.imports[specifier] ?? "workspace") === "workspace") {
        violations.push({ kind: "import-unlisted", file, specifier });
      }
    };

    for (const file of files.filter((entry) => unitOf(path.posix.dirname(entry)) === unit && path.posix.basename(entry) === "package.json")) {
      const { exported, unread } = unreadEntries(await Bun.file(path.join(root, file)).text());
      for (const field of unread) violations.push({ kind: "manifest-unread", file, field });
      for (const target of exported) {
        const resolved = resolvedFile(target.startsWith(".") ? target : `./${target}`, path.join(root, file));
        const entry = resolved === undefined ? path.posix.join(path.posix.dirname(file), target) : path.relative(root, resolved).split(separators).join("/");
        shipped.add(entry);
        if (isTestFile(entry)) violations.push({ kind: "import-test", file, specifier: target });
        else if (!readable(entry)) violations.push({ kind: "import-unread", file, specifier: target });
      }
    }
    for (const file of files.filter((entry) => unitOf(path.posix.dirname(entry)) === unit && sourceFile.test(entry) && !isTestFile(entry))) {
      const text = await Bun.file(path.join(root, file)).text();
      const { loads } = scanLoads(file, text);
      for (const { specifier, typeOnly, loader } of loads) checkLoad(file, specifier, typeOnly, loader);
      if (!jsxFile.test(file) || !hasJsx(file, text) || loads.some((load) => load.loader !== undefined && load.loader !== "json")) continue;
      const compiled = await compiledLoads(path.join(root, file));
      if (compiled === undefined) violations.push({ kind: "import-unread", file, specifier: file });
      const explicit = new Set(loads.flatMap((load) => (load.typeOnly ? [] : [load.specifier])));
      for (const specifier of new Set(compiled ?? [])) if (!explicit.has(specifier)) checkLoad(file, specifier, false);
    }
  }
  for (const { file, specifier, listed } of buildLoads) {
    if (!listed || loaded.has(file) || shipped.has(file)) violations.push({ kind: "build-shipped", file, specifier });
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
    case "test-script-missing":
      return `${violation.unit}: package.json has no "test" script, so bun run test <file> in this folder runs the system command test and no test file. Add "test": "bun test --timeout 60000" to its scripts.`;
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
    case "packed-form":
      return `${violation.unit}: ${violation.output}`;
    case "packed-types":
      return `tsc fails in an empty project that installs the packed packages, with module resolution ${violation.setting}\n${violation.output}`;
    case "packed-load":
      return `${violation.unit}: ${violation.runtime} cannot load every entry of the packed package\n${violation.output}`;
    case "packed-copies":
      return `a project with all packages holds ${violation.copies.length} copies of ${violation.name} in place of one: ${violation.copies.join(", ")}`;
    case "packed-dependent":
      return `${violation.unit}: ${violation.specifier} needs types that only another entry of the package brings\n${violation.output}`;
    case "packed-private":
      return `${violation.unit}: an empty project that installs the packed package can import ${violation.specifier}, a file outside its exports`;
    case "declaration-failed":
      return `${violation.unit}: API Extractor cannot report the declarations of ${violation.specifier}\n${violation.output}`;
    case "declaration-changed":
      return [
        `${violation.unit}: the declaration report of ${violation.specifier} differs from its baseline. Run bun scripts/check-boundaries-api.ts ${writeFlag} to accept the change.`,
        ...violation.removed.map((line) => `- ${line}`),
        ...violation.added.map((line) => `+ ${line}`),
      ].join("\n");
    case "declaration-unrecorded":
      return `${violation.unit}: ${violation.specifier} has no baseline declaration report. Run bun scripts/check-boundaries-api.ts ${writeFlag} to record it.`;
    case "declaration-stale":
      return violation.unit === undefined
        ? `a baseline declaration report names ${violation.specifier}, an entry of no author-facing package`
        : `${violation.unit}: a baseline declaration report names ${violation.specifier}, an entry the packed package does not export`;
    case "layer-missing":
      return `${violation.unit}: a package below the API line has no dependency lists. Add its layer to line in scripts/check-boundaries.ts.`;
    case "layer-unknown":
      return `${violation.unit}: line in scripts/check-boundaries.ts lists a layer that is no package below the API line`;
    case "lock-unlisted":
      return `${violation.unit}: its bun.lock closure reaches ${violation.chain.join(" > ")}, which no list of the layer names`;
    case "lock-unresolved":
      return `${violation.unit}: bun.lock resolves no package for ${violation.chain.join(" > ")}`;
    case "lock-patched":
      return `${violation.source} patches ${violation.id}, and line.patches in scripts/check-boundaries.ts pins no patch with this package, file and SHA-256`;
    case "lock-unpatched":
      return `bun.lock resolves ${violation.id}, and line.patches in scripts/check-boundaries.ts pins the reviewed patch of this package to ${violation.pinned}`;
    case "lock-pin":
      return `${violation.unit}: the layer pins ${violation.name} at ${violation.listed}, bun.lock resolves ${violation.locked ?? "nothing"}`;
    case "import-undeclared":
      return `${violation.unit}: the layer lists ${violation.specifier}, which is no runtime dependency of its manifest`;
    case "import-unlisted":
      return `${violation.file}: "${violation.specifier}" is a dependency that no list of the layer names`;
    case "import-type-package":
      return `${violation.file}: "${violation.specifier}" names a type-only package in a load that is not type-only`;
    case "import-test":
      return `${violation.file}: "${violation.specifier}" loads a test file, whose dependencies no list names`;
    case "import-unread":
      return `${violation.file}: "${violation.specifier}" loads code that the dependency check does not read. Below the API line a load reaches a source file or a JSON file, with no import attribute other than type json.`;
    case "manifest-unread":
      return `${violation.file}: the dependency check does not read "${violation.field}" in this form. Below the API line a manifest names its entries only in exports, as plain paths without conditions or patterns.`;
    case "build-shipped":
      return `${violation.file}: "${violation.specifier}" loads a build tool outside the build files of its layer, or in a file that a package exports or another file loads`;
  }
};

if (import.meta.main) {
  const violations = [...(await checkBoundaries(process.cwd())), ...(await checkNamedDependencies(process.cwd(), line))];
  for (const violation of violations) console.error(describeViolation(violation));
  process.exitCode = violations.length === 0 ? 0 : 1;
}
