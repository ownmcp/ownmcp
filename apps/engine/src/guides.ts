import fs from "node:fs";
import path from "node:path";
import { installedUnicode } from "@ownmcp.dev/mirror/unicode";

export const guideFiles = { local: "local.txt", leaveClient: "leave-client.txt", startFresh: "start-fresh.txt", signedOut: "signed-out.txt", tailscale: "tailscale.txt", leaveRemote: "leave-remote.txt" } as const;

export type Guides = { readonly [G in keyof typeof guideFiles]?: string };

export const guidesFolder = (executable: string, platform = process.platform) => {
  const paths = platform === "win32" ? path.win32 : path.posix;
  return paths.join(paths.dirname(installedUnicode(executable, platform).data), "guides");
};

export const guidesBeside = (engine: string): Guides => {
  const folder = guidesFolder(engine);
  return Object.fromEntries(
    Object.entries(guideFiles)
      .map(([guide, name]) => [guide, path.join(folder, name)] as const)
      .filter(([, file]) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true),
  );
};
