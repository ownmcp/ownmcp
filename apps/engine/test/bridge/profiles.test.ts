import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { makeGenerations } from "../../src/bridge/generation.ts";
import { ownBridges } from "../../src/bridge/own-bridges.ts";
import { memoryKeeper } from "../../src/bridge/session.ts";
import { workerMode } from "../../src/bridge/wire.ts";
import { buildEngine } from "../harness.ts";
import { outcomeOf } from "./worker.ts";

type Program = { readonly executable: string; readonly args: readonly string[] };
type Places = { readonly engine: string; readonly tree: string; readonly account: string; readonly assets: string; readonly working: string; readonly home: string; readonly port: number };

const quoted = (text: string) => JSON.stringify(text);
const seatbelt = ({ engine, tree, account, assets, working, home }: Places, network: string) => `(version 1)
(allow default)
(deny file-read* (subpath ${quoted(homedir())}) (subpath "/private/var/folders"))
(allow file-read-metadata)
(allow file-read* (literal ${quoted(engine)}) (subpath ${quoted(tree)}) (subpath ${quoted(assets)}) (subpath ${quoted(account)}) (subpath ${quoted(working)}))
(deny file-write*)
(allow file-write* (subpath ${quoted(account)}) (subpath ${quoted(working)}) (subpath "/dev"))
(deny process-exec*)
(allow process-exec* (literal ${quoted(engine)}))
${network}
;; ${home}`;
const withBwrap = (places: Places, network: readonly string[]): Program => ({
  executable: "/usr/bin/bwrap",
  args: ["--unshare-all", ...network, "--die-with-parent", "--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf", "--ro-bind-try", "/etc/hosts", "/etc/hosts", "--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf", "--ro-bind-try", "/etc/ssl", "/etc/ssl", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--ro-bind", places.engine, places.engine, "--ro-bind", places.tree, places.tree, "--ro-bind", places.assets, places.assets, "--bind", places.account, places.account, "--bind", places.working, places.working, "--chdir", places.working, places.engine, workerMode],
});
const withLandlock = ({ engine, tree, account, assets, working, port }: Places, ports: boolean): Program => ({
  executable: process.execPath,
  args: [path.join(import.meta.dir, "landlock-exec.ts"), JSON.stringify({ read: ["/usr", "/lib", "/lib64", "/bin", "/etc", "/proc", "/sys", "/run", engine, tree, assets].filter((place) => existsSync(place)), write: ["/dev", account, working], ...(ports ? { ports: [port, 443] } : {}) }), engine, workerMode],
});

const profiles: Readonly<Record<string, ReadonlyArray<readonly [string, (places: Places) => Program]>>> = {
  darwin: [
    ["sandbox-exec, files", (places) => ({ executable: "/usr/bin/sandbox-exec", args: ["-p", seatbelt(places, ""), places.engine, workerMode] })],
    ["sandbox-exec, files and the declared port here", (places) => ({ executable: "/usr/bin/sandbox-exec", args: ["-p", seatbelt(places, `(deny network-outbound)\n(allow network-outbound (remote tcp "localhost:${places.port}") (literal "/private/var/run/mDNSResponder"))`), places.engine, workerMode] })],
    ["sandbox-exec, a server by its name", (places) => ({ executable: "/usr/bin/sandbox-exec", args: ["-p", seatbelt(places, '(deny network-outbound)\n(allow network-outbound (remote tcp "example.com:443"))'), places.engine, workerMode] })],
  ],
  linux: [
    ["bwrap, files", (places) => withBwrap(places, ["--share-net"])],
    ["bwrap, files and no network", (places) => withBwrap(places, [])],
    ["Landlock, files", (places) => withLandlock(places, false)],
    ["Landlock, files and two ports", (places) => withLandlock(places, true)],
  ],
  win32: [["AppContainer with internetClient", ({ engine }) => ({ executable: engine, args: [workerMode] })]],
};

const listening = (host: string, port = 0) =>
  new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer((socket) => socket.on("error", () => undefined).end());
    server.on("error", reject).listen(port, host, () => resolve(server));
  });
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port;

test("profiles", async () => {
  const root = mkdtempSync(path.join(homedir(), "ownmcp-profiles-"));
  const key = path.join(root, "key-in-home");
  writeFileSync(key, "synthetic");
  const engine = await buildEngine(root);
  const first = await listening("127.0.0.1");
  const port = portOf(first);
  const [second, third] = [process.platform === "darwin" ? undefined : await listening("127.0.0.2", port), await listening("127.0.0.1")];
  const other = path.join(root, "accounts", "other", "session.json");
  mkdirSync(path.dirname(other), { recursive: true });
  writeFileSync(other, "synthetic");
  const all: ReadonlyArray<readonly [string, ((places: Places) => Program) | undefined]> = [["none", undefined], ...(profiles[process.platform] ?? [])];
  const failed: string[] = [];
  for (const [index, [name, programOf]] of all.entries()) {
    const at = (label: string) => {
      const folder = path.join(root, "accounts", `own-${index}`, label);
      mkdirSync(folder, { recursive: true });
      return folder;
    };
    const places: Places = { engine, tree: at("tree"), account: at("account"), assets: at("assets"), working: at("working"), home: homedir(), port };
    const tries = { tree: places.tree, other, key, declared: ["127.0.0.1", port], undeclared: [process.platform === "darwin" ? "1.1.1.1" : "127.0.0.2", process.platform === "darwin" ? 443 : port], otherPort: ["127.0.0.1", portOf(third)], outside: ["example.com", 443] };
    writeFileSync(path.join(root, "entry.ts"), `import { tryingBridge } from ${quoted(path.join(import.meta.dir, "trying-bridge.ts"))};\nexport default tryingBridge(${JSON.stringify(tries)});\n`);
    const built = await Bun.build({ entrypoints: [path.join(root, "entry.ts")], target: "bun" });
    writeFileSync(path.join(places.tree, "bridge.ts"), `// @ts-nocheck\n${await built.outputs[0]?.text()}`);
    process.env["OWNMCP_PROBE_CONTAINER"] = process.platform === "win32" && programOf !== undefined ? JSON.stringify(places) : "";
    const start = async (rounds: number) => {
      const times: number[] = [];
      let outcome = "";
      for (let round = 0; round < rounds; round += 1) {
        const begun = performance.now();
        outcome = await outcomeOf({
          library: { generations: makeGenerations(path.join(root, "installation")), lock: ownBridges.lock, target: ownBridges.target },
          id: "private-probe",
          development: places.tree,
          binding: { account: "a", route: RouteId.make("linked"), generation: 1 },
          keeper: memoryKeeper().keeper,
          folders: { directory: places.account, assets: places.assets },
          workingFolders: places.working,
          program: programOf === undefined ? { executable: engine, args: [workerMode] } : programOf(places),
        }).catch((error: unknown) => String(error).slice(0, 300));
        times.push(performance.now() - begun);
        if (outcome !== "ready") break;
      }
      return { outcome, median: Math.round(times.toSorted((one, next) => one - next)[Math.floor(times.length / 2)] ?? 0), rounds: times.length };
    };
    const started = await start(5);
    const found = path.join(places.account, "found.json");
    if (name !== "sandbox-exec, a server by its name" && (started.outcome !== "ready" || !existsSync(found))) failed.push(name);
    console.log(`PROFILE ${process.platform} | ${name} | ${JSON.stringify(started)} | ${existsSync(found) ? readFileSync(found, "utf8") : "nothing ran"}`);
  }
  for (const server of [first, second, third]) server?.close();
  rmSync(root, { recursive: true, force: true });
  expect(failed).toEqual([]);
}, 600_000);
