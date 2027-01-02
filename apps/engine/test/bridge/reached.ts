import { writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";
import { RouteId } from "@ownmcp.dev/bridge-sdk/identity";
import { selfSigned } from "../../../../fixtures/site/certificate.ts";
import { makeGenerations } from "../../src/bridge/generation.ts";
import { ownBridges } from "../../src/bridge/own-bridges.ts";
import { memoryKeeper } from "../../src/bridge/session.ts";
import { workerMode } from "../../src/bridge/wire.ts";
import { scratch } from "../harness.ts";
import { linesOf, outcomeOf, withVariables } from "./worker.ts";

export type Asked = { readonly named?: string; readonly site?: "confirmed" | "unconfirmed" };

export type Reached = { readonly outcome: string; readonly tried: readonly string[]; readonly requests: number; readonly isTouched: boolean };

const counted = async (port: number) => {
  let connections = 0;
  const door = net.createServer((socket) => {
    connections += 1;
    const inside = net.connect(port, "127.0.0.1");
    for (const [one, other] of [[socket, inside], [inside, socket]] as const) one.on("error", () => other.destroy()).pipe(other);
  });
  await new Promise<void>((resolve) => door.listen(0, "127.0.0.1", resolve));
  const address = door.address();
  if (address === null || typeof address === "string") throw new Error("The server has no port.");
  return { port: address.port, connections: () => connections, close: () => door.close() };
};

export const reachedBy = async (engine: string, { named, site }: Asked = {}): Promise<Reached> => {
  const { key, cert } = selfSigned();
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { key, cert },
    fetch: (request, listening) => {
      requests += 1;
      return listening.upgrade(request, { data: undefined }) ? undefined : new Response("ok");
    },
    websocket: { message: () => undefined },
  });
  const door = await counted(server.port ?? 0);
  try {
    const home = SiteAddress.make(`https://localhost:${door.port}`);
    const development = scratch("folder-bridge");
    const [mark, trusted] = [path.join(development, "mark"), path.join(development, "trusted.pem")];
    writeFileSync(trusted, cert);
    writeFileSync(path.join(development, "library.ts"), "export const send = globalThis.fetch;\nexport const Socket = globalThis.WebSocket;\nexport const Source = globalThis.EventSource;\n");
    writeFileSync(
      path.join(development, "bridge.ts"),
      `import * as library from "./library.ts";\nimport { reachingBridge } from ${JSON.stringify(path.join(import.meta.dir, "reaching-bridge.ts"))};\nexport default reachingBridge(${[mark, named ?? home].map((text) => JSON.stringify(text)).join(", ")}, library);\n`,
    );
    const outcome = await outcomeOf({
      library: { generations: makeGenerations(scratch("installation")), lock: ownBridges.lock, target: ownBridges.target },
      id: "from-a-folder",
      development,
      binding: { account: "a", route: RouteId.make("linked"), generation: 1 },
      keeper: memoryKeeper().keeper,
      folders: { directory: scratch("account"), assets: scratch("assets") },
      workingFolders: scratch("working"),
      program: withVariables({ NODE_EXTRA_CA_CERTS: trusted }, { executable: engine, args: [workerMode] }),
      ...(site === undefined ? {} : { site: home }),
      ...(site === "confirmed" ? { isNear: true as const } : {}),
    });
    return { outcome, tried: linesOf(mark), requests, isTouched: door.connections() > 0 };
  } finally {
    door.close();
    await server.stop(true);
  }
};
