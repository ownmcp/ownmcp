import manifest from "../package.json";

const pinned = manifest.packageManager.replace("bun@", "");

if (Bun.version !== pinned) {
  console.error(`This is Bun ${Bun.version}, and package.json pins ${pinned}. Put Bun ${pinned} first in your PATH.`);
  process.exit(1);
}
