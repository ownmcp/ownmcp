import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Schema } from "effect";
import ts from "typescript";
import { replacedByBun } from "../apps/engine/src/bridge/replaced.ts";

export const knownKinds = ["import() of a computed name", "require() of a computed name", "import of a package that Bun replaces", "Worker", "eval", "Function", "_compile", "node:vm", "node:child_process", "node:cluster", "bun:ffi", "dlopen", "loadExtension", "setCustomSQLite", "execve", "Bun", "BUN_BE_BUN", "BUN_OPTIONS", "a syntax error"] as const;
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

const read = (file: string, text: string): Read => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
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
    const danger = dangerIn(node);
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
