import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import ts from "typescript";
import { replacedByBun } from "../apps/engine/src/bridge/replaced.ts";

export const knownKinds = ["import() of a computed name", "require() of a computed name", "import of a package that Bun replaces", "Worker", "eval", "Function", "_compile", "node:vm", "node:child_process", "node:cluster", "bun:ffi", "dlopen", "loadExtension", "setCustomSQLite", "execve", "Bun", "BUN_BE_BUN", "BUN_OPTIONS", "network", "a syntax error"] as const;
type KnownKind = (typeof knownKinds)[number];

export const KnownPlace = Schema.Struct({ file: Schema.NonEmptyString, sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)), kind: Schema.Literals(knownKinds), places: Schema.Int.check(Schema.isGreaterThan(0)) });
export type KnownPlace = typeof KnownPlace.Type;

export type TreeFile = { readonly file: string; readonly bytes: Uint8Array };

type Place = { readonly kind: KnownKind; readonly at: string };
type Import = { readonly name: string; readonly line: number };
type Read = { readonly places: readonly Place[]; readonly imports: readonly Import[] };

const isScript = (file: string) => /\.[cm]?js$/u.test(file);
const isRead = (file: string) => isScript(file) || file.endsWith(".json");
const isReplaced = (name: string) => replacedByBun.some((replaced) => replaced === name);

const octalsOfCommonJs = [1121, 1487, 1488, 1489];

const syntaxErrors = (file: string, text: string) =>
  (ts.transpileModule(text, { fileName: file, reportDiagnostics: true, compilerOptions: { allowJs: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve } }).diagnostics ?? []).filter(({ code }) => !octalsOfCommonJs.includes(code));

const isTarget = (node: ts.Node): boolean => {
  const { parent } = node;
  if (ts.isBinaryExpression(parent)) return parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  if (ts.isForOfStatement(parent)) return parent.initializer === node;
  if (ts.isPropertyAssignment(parent)) return parent.initializer === node && isTarget(parent.parent);
  return (ts.isArrayLiteralExpression(parent) || ts.isSpreadElement(parent)) && isTarget(parent);
};

const isAssigned = ({ parent }: ts.Node) => isTarget(parent);

const isTaken = (node: ts.Node): boolean => {
  const { parent } = node;
  if (ts.isComputedPropertyName(parent)) return isTaken(parent);
  if (ts.isBindingElement(parent)) return (parent.propertyName ?? parent.name) === node && ts.isObjectBindingPattern(parent.parent);
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return (parent.propertyName ?? parent.name) === node;
  return (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) && parent.name === node && isAssigned(parent);
};

const isKey = (node: ts.Identifier) => ((ts.isPropertyAssignment(node.parent) && !isAssigned(node.parent)) || ts.isMethodDeclaration(node.parent) || ts.isPropertyDeclaration(node.parent)) && node.parent.name === node;

const isTypeCheck = (node: ts.Identifier) =>
  (ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && node.parent.right === node) || (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text === "prototype");

const memberOf = (node: ts.Node): string | undefined => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
};

const takenBy = (node: ts.Node) => ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && isTaken(node) ? node.text : undefined);

const nameIn = (node: ts.Node): string | undefined => {
  if (!ts.isIdentifier(node)) return ts.isElementAccessExpression(node) ? memberOf(node) : takenBy(node);
  return isKey(node) || (node.text === "Function" && isTypeCheck(node)) ? undefined : node.text;
};

const dangerous = ["Worker", "eval", "Function", "_compile", "dlopen", "execve"] as const;
const modules = ["node:vm", "node:child_process", "node:cluster", "bun:ffi"] as const;
const extensions = ["loadExtension", "setCustomSQLite"] as const;
const variables = ["BUN_BE_BUN", "BUN_OPTIONS"] as const;
const networkModules = [
  "net", "tls", "http", "https", "http2", "dgram", "dns", "dns/promises", "inspector", "inspector/promises",
  "_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server", "_tls_common", "_tls_wrap",
];
const networkGlobals = ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"];
const networkOfBun = ["fetch", "FetchSession", "connect", "listen", "udpSocket", "serve", "dns", "sql", "SQL", "postgres", "redis", "RedisClient", "s3", "S3Client"];
const globalObjects = ["globalThis", "global", "self", "window"];
const escaping = ["spawn", "spawnSync", "$", "cron", "openInEditor", "WebView", "ModuleGraph", "plugin"];

const isBun = (node: ts.Node) => (ts.isIdentifier(node) ? node.text === "Bun" && !isKey(node) : (memberOf(node) ?? takenBy(node)) === "Bun");

const readsTruth = (node: ts.Node): boolean => {
  const { parent } = node;
  if (ts.isPrefixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.ExclamationToken;
  if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return true;
  if (ts.isForStatement(parent) || ts.isConditionalExpression(parent)) return parent.condition === node;
  const isPassed = ts.isParenthesizedExpression(parent) || (ts.isBinaryExpression(parent) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind));
  return isPassed && readsTruth(parent);
};

const dangerOfBun = (node: ts.Node): KnownKind | undefined => {
  if (ts.isIdentifier(node) && node.text !== "Bun") return variables.find((name) => name === node.text);
  if (!isBun(node) || ts.isTypeOfExpression(node.parent) || readsTruth(node)) return undefined;
  const member = memberOf(node.parent);
  if (member === "FFI") return "bun:ffi";
  if (member !== undefined && networkOfBun.includes(member)) return "network";
  return member === undefined || escaping.includes(member) ? "Bun" : undefined;
};

const loaders = ["require", "getBuiltinModule"];

const isLiteralCall = (callee: ts.Node) => {
  const { parent } = callee;
  return ts.isCallExpression(parent) && parent.expression === callee && parent.arguments[0] !== undefined && ts.isStringLiteralLike(parent.arguments[0]);
};

const isDeclared = (node: ts.Node) => {
  const { parent } = node;
  if (ts.isBindingElement(parent) || ts.isImportSpecifier(parent)) return parent.name === node && parent.propertyName === undefined;
  return (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent)) && parent.name === node;
};

const isMadeRequire = (callee: ts.Node) => {
  const call = callee.parent;
  if (!ts.isCallExpression(call) || call.expression !== callee) return false;
  return isLiteralCall(call) || (ts.isVariableDeclaration(call.parent) && ts.isIdentifier(call.parent.name) && call.parent.name.text === "require");
};

const hidesItsName = (node: ts.Node) => {
  const name = nameIn(node);
  if (name === undefined || (name !== "createRequire" && !loaders.includes(name)) || isDeclared(node)) return false;
  const whole = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
  if (name === "createRequire") return !isMadeRequire(whole);
  return !isLiteralCall(whole) && !ts.isTypeOfExpression(whole.parent) && !readsTruth(whole) && memberOf(whole.parent) !== "resolve";
};

const isImportCall = (callee: ts.Expression) => {
  const member = memberOf(callee);
  return member === undefined || loaders.includes(member);
};

const isImported = (node: ts.StringLiteralLike) => ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent) || (ts.isCallExpression(node.parent) && node.parent.arguments[0] === node && isImportCall(node.parent.expression));

const dangerOfText = (node: ts.StringLiteralLike): KnownKind | undefined => {
  if (node.text === "bun") return isImported(node) ? "Bun" : undefined;
  if (node.text === "cluster") return isImported(node) ? "node:cluster" : undefined;
  if (networkModules.includes(node.text.replace(/^node:/u, "")) && isImported(node)) return "network";
  return modules.find((name) => name === node.text || name === `node:${node.text}`) ?? variables.find((name) => name === node.text);
};

const dangerIn = (node: ts.Node): KnownKind | undefined => {
  const ofText = ts.isStringLiteralLike(node) ? dangerOfText(node) : undefined;
  if (ofText !== undefined) return ofText;
  const ofBun = dangerOfBun(node);
  if (ofBun !== undefined) return ofBun;
  if (hidesItsName(node)) return "require() of a computed name";
  const ofDatabase = memberOf(node) ?? takenBy(node);
  const extension = extensions.find((word) => word === ofDatabase);
  if (extension !== undefined) return extension;
  if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && memberOf(node.expression) === "constructor") return "Function";
  const name = nameIn(node);
  return dangerous.find((word) => word === name);
};

const checkerOf = (source: ts.SourceFile) =>
  ts
    .createProgram({
      rootNames: [source.fileName],
      options: { allowJs: true, noLib: true, noResolve: true, types: [] },
      host: {
        getSourceFile: (name) => (name === source.fileName ? source : undefined),
        getDefaultLibFileName: () => "",
        writeFile: () => undefined,
        getCurrentDirectory: () => "",
        getCanonicalFileName: (name) => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        fileExists: (name) => name === source.fileName,
        readFile: () => undefined,
      },
    })
    .getTypeChecker();

const isAskedFor = (node: ts.Expression) => ts.isTypeOfExpression(node.parent) || readsTruth(node) || (ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && node.parent.right === node);

const isNameOfOther = (node: ts.Identifier) => {
  const { parent } = node;
  return (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isBindingElement(parent) && parent.propertyName === node) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent);
};

const sourceOf = (pattern: ts.Node): ts.Expression | undefined => {
  const { parent } = pattern;
  if (ts.isVariableDeclaration(parent) || ts.isParameter(parent)) return parent.initializer;
  return ts.isBinaryExpression(parent) && parent.left === pattern && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? parent.right : undefined;
};

const choices: ReadonlySet<ts.SyntaxKind> = new Set([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken]);

const networkIn = (source: ts.SourceFile) => {
  let checker: ts.TypeChecker | undefined;
  const declarationsOf = (name: ts.Identifier) => {
    checker ??= checkerOf(source);
    const symbol = ts.isShorthandPropertyAssignment(name.parent) ? checker.getShorthandAssignmentValueSymbol(name.parent) : checker.getSymbolAtLocation(name);
    return symbol?.declarations ?? [];
  };
  const isGlobalObject = (node: ts.Expression, seen: readonly ts.Node[] = []): boolean => {
    if (seen.includes(node)) return false;
    const leads = (next: ts.Expression) => isGlobalObject(next, [...seen, node]);
    if (ts.isParenthesizedExpression(node)) return leads(node.expression);
    if (ts.isConditionalExpression(node)) return leads(node.whenTrue) || leads(node.whenFalse);
    if (ts.isBinaryExpression(node)) return node.operatorToken.kind === ts.SyntaxKind.CommaToken ? leads(node.right) : choices.has(node.operatorToken.kind) && (leads(node.left) || leads(node.right));
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return globalObjects.includes(memberOf(node) ?? "") && leads(node.expression);
    if (!ts.isIdentifier(node)) return false;
    const declared = declarationsOf(node);
    return declared.length === 0 ? globalObjects.includes(node.text) : declared.some((each) => ts.isVariableDeclaration(each) && each.initializer !== undefined && leads(each.initializer));
  };
  return (node: ts.Node): boolean => {
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return networkGlobals.includes(memberOf(node) ?? "") && !isAskedFor(node) && isGlobalObject(node.expression);
    const taken = takenBy(node);
    if (taken !== undefined && networkGlobals.includes(taken)) {
      const pattern = ts.isComputedPropertyName(node.parent) ? node.parent.parent.parent : node.parent.parent;
      const from = sourceOf(pattern);
      if (from !== undefined && isGlobalObject(from)) return true;
    }
    return ts.isIdentifier(node) && networkGlobals.includes(node.text) && !isNameOfOther(node) && !isAskedFor(node) && declarationsOf(node).length === 0;
  };
};

const read = (file: string, text: string): Read => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const reachesNetwork = networkIn(source);
  const places: Place[] = [];
  const imports: Import[] = [];
  const found = (kind: KnownKind, position: number) => {
    const { line, character } = source.getLineAndCharacterOfPosition(position);
    places.push({ kind, at: `${line + 1}:${character + 1}` });
  };
  const imported = (node: ts.Node, name: ts.Expression | undefined) => {
    const start = node.getStart(source);
    if (name === undefined || !ts.isStringLiteralLike(name)) found("import() of a computed name", start);
    else if (isReplaced(name.text)) found("import of a package that Bun replaces", start);
    else imports.push({ name: name.text, line: source.getLineAndCharacterOfPosition(start).line + 1 });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) imported(node, node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) imported(node, node.moduleSpecifier);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) imported(node, node.arguments[0]);
    const danger = dangerIn(node) ?? (reachesNetwork(node) ? "network" : undefined);
    if (danger !== undefined) found(danger, node.getStart(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const { start = 0 } of syntaxErrors(file, text)) found("a syntax error", start);
  return { places, imports };
};

const leadsTo = (root: string, file: string, name: string): string | undefined => {
  try {
    const found = Bun.resolveSync(name, path.dirname(path.join(root, file)));
    if (isBuiltin(found)) return undefined;
    if (!found.startsWith(root + path.sep)) return "a file outside the tree";
    return isRead(found) ? undefined : `${path.relative(root, found).split(path.sep).join("/")}, which is neither JavaScript nor JSON`;
  } catch {
    return "nothing in the tree";
  }
};

const placed = async (root: string, files: readonly TreeFile[]) => {
  await Promise.all([...new Set(files.map(({ file }) => path.dirname(file)))].map((folder) => mkdir(path.join(root, folder), { recursive: true })));
  await Promise.all(files.map(({ file, bytes }) => writeFile(path.join(root, file), bytes)));
};

export const importStops = async (trees: readonly (readonly TreeFile[])[], known: readonly KnownPlace[], temporary = tmpdir()): Promise<readonly string[]> => {
  const work = await realpath(await mkdtemp(path.join(temporary, "bridge-imports-")));
  const stops = new Set<string>();
  const fitting = new Set<KnownPlace>();
  const scripts = new Map<string, Read>();
  try {
    for (const [index, files] of trees.entries()) {
      const root = path.join(work, String(index));
      await placed(root, files);
      for (const { file, bytes } of files.filter((each) => isScript(each.file))) {
        const { places, imports } = scripts.get(file) ?? read(file, new TextDecoder().decode(bytes));
        scripts.set(file, { places, imports });
        for (const { name, line } of imports) {
          const target = leadsTo(root, file, name);
          if (target !== undefined) stops.add(`${file}:${line} imports ${name}, which leads to ${target}.`);
        }
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        for (const [kind, found] of Map.groupBy(places, (place) => place.kind)) {
          const entry = known.find((each) => each.file === file && each.kind === kind && each.sha256 === sha256 && each.places === found.length);
          if (entry !== undefined) fitting.add(entry);
          else stops.add(`${file} has ${kind}, places: ${found.length}, at ${found.map(({ at }) => at).join(", ")}.`);
        }
      }
    }
    for (const entry of known) if (!fitting.has(entry)) stops.add(`The known ${entry.kind} of ${entry.file} does not fit the tree.`);
    return [...stops];
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};
