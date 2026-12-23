import path from "node:path";

export const endpointFile = path.join(import.meta.dir, "endpoint.ts");

export const endpointScript = async () => {
  const built = await Bun.build({ entrypoints: [path.join(import.meta.dir, "index.ts")], target: "browser", format: "esm", minify: true });
  const [output] = built.outputs;
  if (!built.success || output === undefined || built.outputs.length !== 1) throw new AggregateError(built.logs, "The endpoint script does not bundle into one file.");
  return output.text();
};

export const endpointSource = (script: string) => `export const endpoint = ${JSON.stringify(script)};\n`;

if (import.meta.main) {
  const generated = endpointSource(await endpointScript());
  if (!process.argv.includes("--check")) await Bun.write(endpointFile, generated);
  else if ((await Bun.file(endpointFile).text()).replaceAll("\r\n", "\n") !== generated) {
    console.error(`${path.relative(process.cwd(), endpointFile)} differs from the bundle of index.ts. Run bun run generate:endpoint.`);
    process.exitCode = 1;
  }
}
