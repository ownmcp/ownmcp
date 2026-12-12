import { createHash } from "node:crypto";
import path from "node:path";
import { checkStyleSheet, compileTemplate } from "@ownmcp/format/view";

export const readLimit = 1_044_480;
export const viewMime = "text/html;profile=mcp-app";

export type BuildRejection = "endpoint-markup" | "unescaped-binding" | "size";

export class BuildRejected extends Error {
  override readonly name = "BuildRejected";
  constructor(
    readonly reason: BuildRejection,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
  }
}

export type ViewSource = { readonly integration: string; readonly name: string; readonly template: string; readonly css: string };

export type ViewRead = {
  readonly contents: readonly [
    {
      readonly uri: string;
      readonly mimeType: typeof viewMime;
      readonly text: string;
      readonly _meta: { readonly ui: { readonly csp: { readonly connectDomains: readonly []; readonly resourceDomains: readonly []; readonly frameDomains: readonly [] } } };
    },
  ];
};

export type BuiltView = { readonly uri: string; readonly html: string; readonly read: ViewRead; readonly readBytes: number; readonly fields: readonly string[] };

const segment = /^[a-z][a-z0-9-]*$/;
const markupSinks = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|srcdoc|write(?:ln)?\s*\()/;

export const endpointScript = async () => {
  const built = await Bun.build({ entrypoints: [path.join(import.meta.dir, "index.ts")], target: "browser", format: "esm", minify: true });
  const [output] = built.outputs;
  if (!built.success || output === undefined || built.outputs.length !== 1) throw new AggregateError(built.logs, "The endpoint script does not bundle into one file.");
  return output.text();
};

export const checkEndpoint = (script: string) => {
  if (/<\/script|<!--/i.test(script)) throw new BuildRejected("endpoint-markup", "the endpoint script holds </script or <!--");
  const sink = markupSinks.exec(script)?.[0];
  if (sink !== undefined) throw new BuildRejected("unescaped-binding", `the endpoint script reaches ${sink}, which parses a value as markup`);
};

export const viewUri = (integration: string, name: string, html: string) => {
  if (!segment.test(integration) || !segment.test(name)) throw new Error(`"${integration}/${name}" is no view address of lowercase letters, digits and hyphens.`);
  return `ui://${integration}/${name}/${createHash("sha256").update(html).digest("hex")}.html`;
};

export const viewRead = (uri: string, html: string): ViewRead => ({
  contents: [{ uri, mimeType: viewMime, text: html, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } } }],
});

export const readSize = (read: ViewRead) => new TextEncoder().encode(JSON.stringify(read)).byteLength;

export const buildView = (source: ViewSource, endpoint: string): BuiltView => {
  const { html: body, fields } = compileTemplate(source.template);
  checkStyleSheet(source.css);
  checkEndpoint(endpoint);
  const html = `<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><style>${source.css}</style></head><body>${body}<script type="module">${endpoint}</script></body></html>`;
  const uri = viewUri(source.integration, source.name, html);
  const read = viewRead(uri, html);
  const readBytes = readSize(read);
  if (readBytes > readLimit) throw new BuildRejected("size", `the encoded read of ${uri} holds ${readBytes} bytes, above the limit of ${readLimit}`);
  return { uri, html, read, readBytes, fields };
};

export const syntheticProfile = async (): Promise<ViewSource> => ({
  integration: "synthetic",
  name: "profile",
  template: await Bun.file(path.join(import.meta.dir, "synthetic", "profile.html")).text(),
  css: await Bun.file(path.join(import.meta.dir, "synthetic", "profile.css")).text(),
});

if (import.meta.main) {
  const view = buildView(await syntheticProfile(), await endpointScript());
  const output = path.join(import.meta.dir, "dist");
  await Bun.write(path.join(output, "synthetic-profile.html"), view.html);
  await Bun.write(path.join(output, "views.json"), `${JSON.stringify([{ uri: view.uri, readBytes: view.readBytes, readLimit }], null, 2)}\n`);
  console.log(`${view.uri}: encoded read ${view.readBytes} of ${readLimit} bytes`);
}
