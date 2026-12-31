import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

const readFields = async (file: string): Promise<Fields> => {
  const value: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isFields(value)) throw new Error(`${file} holds no JSON object`);
  return value;
};

export const errorsOf = (diagnostics: readonly ts.Diagnostic[], directory: string) =>
  ts
    .formatDiagnostics(
      diagnostics.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error),
      { getCanonicalFileName: (file) => file, getCurrentDirectory: () => directory, getNewLine: () => "\n" },
    )
    .trim();

export const sharedSources = () => {
  const parsed = new Map<string, ts.SourceFile | undefined>();
  return (options: ts.CompilerOptions) => {
    const host = ts.createCompilerHost(options);
    const parse = host.getSourceFile;
    host.getSourceFile = (file, ...rest) => {
      if (!parsed.has(file)) parsed.set(file, parse(file, ...rest));
      return parsed.get(file);
    };
    return host;
  };
};

const document = /^(?:LICENSE|NOTICE(?:\.md|\.txt)?|README\.md)$/u;
const publishedFile = /^(?:package\.json|LICENSE|NOTICE(?:\.md|\.txt)?|README\.md|dist\/.+\.(?:js|d\.ts)(?:\.map)?|dist\/.+\.schema\.json|src\/.+\.ts)$/u;
const unpublished = /(?:^|\/)(?:test|tests|fixtures|node_modules|\.[^/]*)(?:\/|$)|\.(?:test|spec)\.|(?:^|\/)\.env/u;

const installMark = ".bun-tag";

const slashed = (file: string) => file.split(path.sep).join("/");

const entryFiles = (exports: unknown): readonly (readonly [string, string])[] => {
  const listed = typeof exports === "string" ? { ".": exports } : exports;
  if (!isFields(listed)) throw new Error("package.json needs exports that name one TypeScript file for each entry");
  return Object.entries(listed).map(([entry, file]) => {
    if (typeof file !== "string" || !/^\.\/.+(?<!\.d)\.ts$/u.test(file)) throw new Error(`the entry ${entry} names ${JSON.stringify(file)} in place of one TypeScript file`);
    return [entry, file.slice(2)];
  });
};

const isOwnAddress = (node: ts.Node): node is ts.NewExpression =>
  ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" && node.arguments?.[1]?.getText() === "import.meta.url";

const parsed = async (file: string) => ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.ESNext, true);

const waits = (node: ts.Node) =>
  ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier !== undefined) || (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing);

const waitsAtTop = (node: ts.Node): boolean => !ts.isFunctionLike(node) && (waits(node) || ts.forEachChild(node, waitsAtTop) === true);

const usesBun = (node: ts.Node): boolean => (ts.isIdentifier(node) && node.text === "Bun") || ts.forEachChild(node, usesBun) === true;

const filesBeside = async (file: string) => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const address = isOwnAddress(node) ? node.arguments?.[0] : undefined;
    if (address !== undefined && ts.isStringLiteralLike(address)) found.push(path.join(path.dirname(file), address.text));
    ts.forEachChild(node, visit);
  };
  visit(await parsed(file));
  return found;
};

const publishedRanges = async (root: string, dependencies: unknown) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(isFields(dependencies) ? dependencies : {}).map(async ([name, range]) => {
        if (typeof range !== "string" || !range.startsWith("workspace:")) return [name, range] as const;
        return [name, (await readFields(path.join(root, "node_modules", name, "package.json")))["version"]] as const;
      }),
    ),
  );

export const buildPackage = async (root: string, stage: string, base: ts.CompilerOptions, hostOf: (options: ts.CompilerOptions) => ts.CompilerHost): Promise<string> => {
  const { private: _private, scripts: _scripts, devDependencies: _devDependencies, exports, dependencies, ...published } = await readFields(path.join(root, "package.json"));
  const entries = entryFiles(exports);
  const dist = path.join(stage, "dist");
  const options: ts.CompilerOptions = {
    ...base,
    noEmit: false,
    declaration: true,
    declarationMap: true,
    sourceMap: true,
    allowImportingTsExtensions: false,
    rewriteRelativeImportExtensions: true,
    rootDir: root,
    outDir: dist,
    plugins: [],
  };
  const program = ts.createProgram(
    entries.map(([, file]) => path.join(root, file)),
    options,
    hostOf(options),
  );
  const errors = ts.getPreEmitDiagnostics(program);
  const written: (readonly [string, string])[] = [];
  const sources = new Set<string>();
  const { diagnostics } = program.emit(undefined, (file, text, _mark, _onError, from) => {
    const source = from?.[0];
    if (source === undefined) throw new Error(`TypeScript names no source of ${file}`);
    const inside = path.relative(root, source.fileName);
    sources.add(inside);
    const original = slashed(path.relative(path.dirname(file), path.join(stage, "src", inside)));
    written.push([file, file.endsWith(".map") ? JSON.stringify({ ...JSON.parse(text), sources: [original] }) : text]);
  });
  const failure = errorsOf([...errors, ...diagnostics], root);
  if (failure !== "") return failure;
  for (const [file, text] of written) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  for (const inside of sources) {
    const file = path.join(root, inside);
    await cp(file, path.join(stage, "src", inside));
    for (const beside of await filesBeside(file)) await cp(beside, path.join(dist, path.relative(root, beside)));
  }
  for (const file of (await readdir(root)).filter((name) => document.test(name))) await cp(path.join(root, file), path.join(stage, file));
  const built = (file: string) => `./dist/${file.replace(/\.ts$/u, "")}`;
  const manifest = {
    ...published,
    files: ["dist", "src"],
    exports: Object.fromEntries(entries.map(([entry, file]) => [entry, { types: `${built(file)}.d.ts`, default: `${built(file)}.js` }])),
    dependencies: await publishedRanges(root, dependencies),
  };
  await writeFile(path.join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return "";
};

export const formErrors = async (installed: string): Promise<readonly string[]> => {
  const files = (await readdir(installed, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => slashed(path.relative(installed, path.join(entry.parentPath, entry.name))))
    .filter((file) => file !== installMark && !file.startsWith("node_modules/"));
  const errors = files.filter((file) => !publishedFile.test(file) || unpublished.test(file)).map((file) => `${file} is no kind of file that a package ships`);
  if (!files.includes("LICENSE")) errors.push("LICENSE is missing");
  const manifest = await readFields(path.join(installed, "package.json"));
  for (const field of ["dependencies", "peerDependencies"]) {
    for (const [name, range] of Object.entries(isFields(manifest[field]) ? manifest[field] : {})) {
      if (typeof range !== "string" || range.includes(":")) errors.push(`${field} names ${name} at ${JSON.stringify(range)}, which only the repository can resolve`);
    }
  }
  for (const file of files.filter((name) => name.endsWith(".js"))) {
    const source = await parsed(path.join(installed, file));
    if (usesBun(source)) errors.push(`${file} uses Bun, which Node does not have`);
    if (waitsAtTop(source)) errors.push(`${file} has a top-level await, so require() fails`);
    for (const beside of await filesBeside(path.join(installed, file))) {
      if (!existsSync(beside)) errors.push(`${file} names ${slashed(path.relative(installed, beside))}, which the package leaves out`);
    }
  }
  for (const file of files.filter((name) => name.endsWith(".map"))) {
    const { sources, sourceRoot } = await readFields(path.join(installed, file));
    const named = Array.isArray(sources) ? sources : [];
    const inside = named.every((source) => {
      if (typeof source !== "string" || path.isAbsolute(source)) return false;
      const target = path.resolve(installed, path.dirname(file), source);
      return target.startsWith(`${path.join(installed, "src")}${path.sep}`) && existsSync(target);
    });
    if (named.length === 0 || !inside || (typeof sourceRoot === "string" && sourceRoot !== "")) errors.push(`${file} names a source outside the package: ${JSON.stringify(named)}`);
  }
  return errors;
};
