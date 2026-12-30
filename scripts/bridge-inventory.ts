import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";

export const inventoryFolder = path.join(import.meta.dir, "..", "fixtures", "conformance", "whatsapp");

const root = "/archive";

const longestSignature = 4000;

export interface Release {
  readonly name: string;
  readonly version: string;
  readonly sha512: string;
  readonly inventorySha256: string;
  readonly client: string;
  readonly events: string;
}

type Members = Readonly<Record<string, string>>;

export interface Inventory {
  readonly name: string;
  readonly version: string;
  readonly address: string;
  readonly sha512: string;
  readonly callables: Members;
  readonly events: Members;
  readonly exports: Members;
}

const whatsapp = { name: "@oxidezap/whatsapp-rust-bridge", client: "WasmWhatsAppClient", events: "WhatsAppEvent" };

const baileys = { name: "baileys", client: "makeWASocket", events: "BaileysEventMap" };

export const releases: ReadonlyArray<Release> = [
  { ...whatsapp, version: "0.26.9", sha512: "7OfFvpAOHI1Zcjeq60oF8Fv4F2wSlxruL42tyjCXfrpZxY94Qe1ZFzTujsequLcbjjWlt0wBcklE68zj4TxOdQ==", inventorySha256: "71e51eeb7eacadfcc5668efc4fa5bc9959dcae783ba8b79a0a7a76a23ffbedbb" },
  { ...whatsapp, version: "0.28.3", sha512: "T6JmMilevw5LQFGCh8usZBfJNYsknAXlC8S+0QmhSdYjGkF6Y1EWBC5Q8jiu5d5XM1SvmqJpzBl2tyRRb/AuyQ==", inventorySha256: "72263f4c7f15cfe84e6df128e3c5e98909e8c663cf46afa8f07568c1fef34d4a" },
  { ...baileys, version: "6.7.24", sha512: "cJzG7Iff21kCCCBinCqJbWqpt3cinolYeVjyQmhOl1f21M7pz0OPee+R6eC/CM3I8I3zHVlLCxb7qsZHFEbmwA==", inventorySha256: "b5a3f0cc5b1e2d2df495b14db10f9edc27188dadb9dbb9c6f34186ac01e8da43" },
  { ...baileys, version: "7.0.0-rc14", sha512: "pewtrljhWx5JTUBvvkXZz1fL3JPiwzjBsnhx/DWf2LWBx1cZNH7J/sF22xDehba5mySWUQU4a1Pwt7lWARUxaA==", inventorySha256: "d539f10ad1498f13f81106bcf3a7ab863d856a6a58f40766b5a5d2e434bfd9c5" },
];

const bareName = (name: string) => name.slice(name.indexOf("/") + 1);

export const addressOf = ({ name, version }: Pick<Release, "name" | "version">) => `https://registry.npmjs.org/${name}/-/${bareName(name)}-${version}.tgz`;

export const fileOf = ({ name, version }: Pick<Release, "name" | "version">) => path.join(inventoryFolder, `${bareName(name)}-${version}.json`);

const options: ts.CompilerOptions = { noEmit: true, skipLibCheck: true, strict: true, types: [], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };

const hostOver = (files: ReadonlyMap<string, string>): ts.CompilerHost => {
  const host = ts.createCompilerHost(options);
  const isHeld = (file: string) => file.startsWith(`${root}/`);
  const library = path.dirname(ts.getDefaultLibFilePath(options)).replaceAll("\\", "/");
  const isLibrary = (file: string) => file.startsWith(`${library}/`);
  return {
    ...host,
    getCurrentDirectory: () => root,
    getDirectories: () => [],
    realpath: (file) => file,
    directoryExists: (folder) => [...files.keys()].some((file) => file.startsWith(`${folder}/`)),
    fileExists: (file) => files.has(file) || (isLibrary(file) && host.fileExists(file)),
    readFile: (file) => files.get(file) ?? (isLibrary(file) ? host.readFile(file) : undefined),
    getSourceFile: (file, language) => {
      const text = files.get(file);
      if (text !== undefined) return ts.createSourceFile(file, text, language);
      return isHeld(file) ? undefined : host.getSourceFile(file, language);
    },
  };
};

const filesOf = async (archive: Uint8Array): Promise<ReadonlyMap<string, string>> => {
  const held = [...(await new Bun.Archive(archive).files())].filter(([name]) => /(?:\.d\.[cm]?ts|(?:^|\/)package\.json)$/u.test(name));
  return new Map(await Promise.all(held.map(async ([name, file]) => [`${root}/${name.slice(name.indexOf("/") + 1)}`, await file.text()] as const)));
};

const typesOf = (files: ReadonlyMap<string, string>) => {
  const manifest: unknown = JSON.parse(files.get(`${root}/package.json`) ?? "{}");
  const types = typeof manifest === "object" && manifest !== null && "types" in manifest ? String(manifest.types) : "index.d.ts";
  return path.posix.join(root, types);
};

const sorted = (members: ReadonlyArray<readonly [string, string]>): Members => Object.fromEntries(members.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

const readMembers = (files: ReadonlyMap<string, string>, { client, events }: Pick<Release, "client" | "events">) => {
  const entry = typesOf(files);
  const program = ts.createProgram([entry], options, hostOver(files));
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  const module = source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (source === undefined || module === undefined) throw new Error(`The archive has no declarations at ${entry}.`);
  const printer = ts.createPrinter({ removeComments: true });

  const printed = (node: ts.Node) => {
    const text = printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()).replaceAll(/\s+/gu, " ").replace(/;$/u, "");
    return text.length > longestSignature ? `${text.length} characters, SHA-256 ${createHash("sha256").update(text).digest("hex")}` : text;
  };
  const declarationsOf = (symbol: ts.Symbol) => (symbol.declarations ?? []).filter((node) => files.has(node.getSourceFile().fileName));
  const isPublic = (node: ts.Declaration) => (ts.getCombinedModifierFlags(node) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) === 0;
  const nameOf = (symbol: ts.Symbol) => {
    const [first] = declarationsOf(symbol);
    const name = first === undefined ? undefined : ts.getNameOfDeclaration(first);
    return name !== undefined && ts.isComputedPropertyName(name) ? printed(name) : symbol.name;
  };
  const typeOf = (symbol: ts.Symbol) => checker.getTypeOfSymbolAtLocation(symbol, source);
  const membersOf = (type: ts.Type) => checker.getPropertiesOfType(type).filter((symbol) => declarationsOf(symbol).some(isPublic) && !/^(?:prototype$|__w)/u.test(symbol.name));
  const signatureOf = (symbol: ts.Symbol) => declarationsOf(symbol).filter(isPublic).map(printed).join("; ");
  const flat = (prefix: string, symbols: ReadonlyArray<ts.Symbol>) => symbols.map((symbol) => [`${prefix}${nameOf(symbol)}`, signatureOf(symbol)] as const);
  const isCallable = (symbol: ts.Symbol) => checker.getNonNullableType(typeOf(symbol)).getCallSignatures().length > 0;

  const exported = new Map(checker.getExportsOfModule(module).map((symbol) => [symbol.name, symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol] as const));
  const named = (name: string) => {
    const symbol = exported.get(name);
    if (symbol === undefined) throw new Error(`The package exports no ${name}.`);
    return symbol;
  };

  const clientMembers = () => {
    const symbol = named(client);
    const [made] = symbol.flags & ts.SymbolFlags.Class ? [] : typeOf(symbol).getCallSignatures();
    return membersOf(made === undefined ? checker.getDeclaredTypeOfSymbol(symbol) : made.getReturnType());
  };

  const eventMembers = () => {
    const type = checker.getDeclaredTypeOfSymbol(named(events));
    if (!type.isUnion()) return flat("", membersOf(type));
    return type.types.flatMap((member) => {
      const [kind, data] = ["type", "data"].map((name) => member.getProperty(name));
      const label = kind === undefined ? undefined : typeOf(kind);
      return label?.isStringLiteral() === true ? [[label.value, data === undefined ? "" : signatureOf(data)] as const] : [];
    });
  };

  const exportedMembers = ([name, symbol]: readonly [string, ts.Symbol]): ReadonlyArray<readonly [string, string]> => {
    if (declarationsOf(symbol).length === 0) return [];
    if (symbol === named(client) || symbol === named(events)) return [];
    if (symbol.flags & ts.SymbolFlags.Namespace && !(symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Function | ts.SymbolFlags.Enum))) return [[name, "namespace"]];
    if (symbol.flags & ts.SymbolFlags.Enum) return flat(`${name}.`, [...(symbol.exports?.values() ?? [])]);
    if (symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface)) {
      const statics = symbol.flags & ts.SymbolFlags.Class ? flat(`${name}.static `, membersOf(typeOf(symbol))) : [];
      return [[name, symbol.flags & ts.SymbolFlags.Class ? "class" : "interface"], ...statics, ...flat(`${name}.`, membersOf(checker.getDeclaredTypeOfSymbol(symbol)))];
    }
    const [declaration] = declarationsOf(symbol);
    if (declaration !== undefined && ts.isTypeAliasDeclaration(declaration)) {
      const type = checker.getDeclaredTypeOfSymbol(symbol);
      const members = type.isUnion() ? [] : membersOf(type);
      return members.length === 0 ? [[name, printed(declaration.type)]] : [[name, "type"], ...flat(`${name}.`, members)];
    }
    return [[name, signatureOf(symbol)]];
  };

  const held = clientMembers();
  return {
    callables: sorted(flat("", held.filter(isCallable))),
    events: sorted(eventMembers()),
    exports: sorted([...[...exported].flatMap(exportedMembers), ...flat(`${client}.`, held.filter((symbol) => !isCallable(symbol)))]),
  };
};

export const inventoryOf = async (release: Omit<Release, "inventorySha256">, archive: Uint8Array): Promise<Inventory> => {
  const { name, version, sha512 } = release;
  const actual = createHash("sha512").update(archive).digest("base64");
  if (actual !== sha512) throw new Error(`The archive of ${name} ${version} has the SHA-512 ${actual}, and the list names ${sha512}.`);
  return { name, version, address: addressOf(release), sha512, ...readMembers(await filesOf(archive), release) };
};

export const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

export const textOf = (inventory: Inventory) => `${JSON.stringify(inventory, null, 2)}\n`;

const parts = ["callables", "events", "exports"] as const;

export const addedBy = (newer: Inventory, older: Inventory) => {
  const [callables, events, exports] = parts.map((part) => Object.keys(newer[part]).filter((name) => !Object.hasOwn(older[part], name)));
  return { callables, events, exports };
};

const fetched = async (release: Release) => {
  const response = await fetch(addressOf(release));
  if (!response.ok) throw new Error(`${addressOf(release)} answered ${response.status}.`);
  return inventoryOf(release, await response.bytes());
};

if (import.meta.main) {
  const { values } = parseArgs({ options: { write: { type: "boolean", default: false } } });
  for (const release of releases) {
    const text = textOf(await fetched(release));
    const file = fileOf(release);
    if (values.write) writeFileSync(file, text);
    const isSame = values.write || readFileSync(file, "utf8") === text;
    if (digestOf(text) !== release.inventorySha256) {
      console.log(`${release.name} ${release.version}: the inventory has the SHA-256 ${digestOf(text)}, and the list names ${release.inventorySha256}`);
      process.exitCode = 1;
    }
    console.log(`${release.name} ${release.version}: ${values.write ? "written" : isSame ? "the inventory is the one of the archive" : `the archive has another inventory, run bun scripts/bridge-inventory.ts --write`}`);
    if (!isSame) process.exitCode = 1;
  }
}
