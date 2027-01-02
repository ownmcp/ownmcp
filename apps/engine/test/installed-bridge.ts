import path from "node:path";
import { type Asked, type Reached, reachedBy } from "./bridge/reached.ts";
import { onFinish, row, script, verdict } from "./harness.ts";
import { shown, targets } from "./installed-targets.ts";

const refused: Reached = { outcome: "ready", tried: ["library: refused, refused, refused, refused", "connect: refused, refused"], requests: 0, isTouched: false };

const rows: readonly (readonly [string, Asked, Reached])[] = [
  ["a bridge with a declared name that leads to this device gets a refusal, and the server here gets no connection", {}, refused],
  ["the same holds for a site that the person has not confirmed", { site: "unconfirmed" }, refused],
  ["a site that the person has confirmed answers, and the library still opens no socket of its own", { site: "confirmed" }, { outcome: "ready", tried: ["library: 200, refused, refused, refused", "connect: 200, opened"], requests: 3, isTouched: true }],
  ["a bridge that claims every server of a shared name does not start", { named: "https://*.github.io" }, { outcome: "shared name", tried: [], requests: 0, isTouched: false }],
  ["a bridge that claims every server does not start", { named: "https://*" }, { outcome: "library", tried: [], requests: 0, isTouched: false }],
];

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const [bundle] = process.argv.slice(2);
  if (bundle === undefined) throw new Error("usage: bun installed-bridge.ts <bundle>");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(bundle));
  onFinish(async () => {
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  for (const [name, asked, expected] of rows)
    await row(name, async () => {
      const reached = await reachedBy(target.engine, asked);
      return verdict(Bun.deepEquals(reached, expected, true), JSON.stringify(reached));
    });
});
