import path from "node:path";
import ts from "typescript";

export const specSource = {
  url: "https://raw.githubusercontent.com/modelcontextprotocol/ext-apps/ea3e9d0e624a20bc1c51310292f09d9b8ed17161/src/spec.types.ts",
  sha256: "f46212be3355fa0437c81b01659187efacdeef6fa50be23be02a47d03610bc6a",
} as const;

export const styleKeysFile = path.join(import.meta.dir, "style-keys.ts");

const typeName = "McpUiStyleVariableKey";

export const styleKeysSource = (spec: string) => {
  const tree = ts.createSourceFile("spec.types.ts", spec, ts.ScriptTarget.Latest, true);
  const alias = tree.statements.find((statement): statement is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(statement) && statement.name.text === typeName);
  if (alias === undefined || !ts.isUnionTypeNode(alias.type)) throw new Error(`The source declares no union ${typeName}.`);
  const keys = alias.type.types.map((member) => {
    if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal)) throw new Error(`${typeName} has a member that is no string literal: ${member.getText(tree)}`);
    return member.literal.text;
  });
  return ["export const styleKeys = [", ...keys.map((key) => `  ${JSON.stringify(key)},`), "] as const;", "", "export type StyleKey = (typeof styleKeys)[number];", ""].join("\n");
};

export const fetchSpec = async () => {
  const response = await fetch(specSource.url);
  if (!response.ok) throw new Error(`${specSource.url} answered ${response.status}.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (digest !== specSource.sha256) throw new Error(`${specSource.url} has the SHA-256 ${digest}, and the pin is ${specSource.sha256}.`);
  return new TextDecoder().decode(bytes);
};

if (import.meta.main) {
  const generated = styleKeysSource(await fetchSpec());
  if (!process.argv.includes("--check")) await Bun.write(styleKeysFile, generated);
  else if ((await Bun.file(styleKeysFile).text()).replaceAll("\r\n", "\n") !== generated) {
    console.error(`${path.relative(process.cwd(), styleKeysFile)} differs from the keys of ${specSource.url}. Run bun run generate:style-keys.`);
    process.exitCode = 1;
  }
}
