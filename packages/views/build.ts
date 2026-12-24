import path from "node:path";
import { endpointScript } from "./generate-endpoint.ts";
import { buildView, readLimit, type ViewSource } from "./view.ts";

const synthetic = (file: string) => Bun.file(path.join(import.meta.dir, "synthetic", file)).text();

export const syntheticProfile = async (): Promise<ViewSource> => ({
  recipe: "synthetic",
  template: await synthetic("profile.html"),
  css: await synthetic("profile.css"),
  bindings: { displayName: "#/displayName", headline: "#/headline", location: "#/location", connections: "#/connections", about: "#/about" },
});

if (import.meta.main) {
  const view = buildView(await syntheticProfile(), await endpointScript());
  const output = path.join(import.meta.dir, "dist");
  await Bun.write(path.join(output, "synthetic-profile.html"), view.html);
  await Bun.write(path.join(output, "views.json"), `${JSON.stringify([{ uri: view.uri, readBytes: view.readBytes, readLimit }], null, 2)}\n`);
  console.log(`${view.uri}: encoded read ${view.readBytes} of ${readLimit} bytes`);
}
