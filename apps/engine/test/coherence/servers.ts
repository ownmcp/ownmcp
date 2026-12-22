import { createHash, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import path from "node:path";

const pages = path.join(import.meta.dir, "pages");

const loopback = "127.0.0.1";

const reportWithin = 60_000;

export const probePath = "/api/clean";

export const probeSubject = "h2";

export type Visit = { readonly release: () => void; readonly released: Promise<void>; readonly counting: Promise<void>; readonly count: () => void; readonly report: Promise<unknown>; readonly deliver: (report: unknown) => void; readonly silentWorker: boolean; readonly beforeGo: () => Promise<unknown> };

const visit = (silentWorker = false, beforeGo: Visit["beforeGo"] = () => Promise.resolve()): Visit => {
  const [released, counting, report] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<unknown>()];
  return { release: released.resolve, released: released.promise, counting: counting.promise, count: counting.resolve, report: report.promise, deliver: report.resolve, silentWorker, beforeGo };
};

export class PageFailed extends Error {}

export const reported = async ({ report }: Visit) => {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error(`The page sent no report within ${reportWithin} ms.`)), reportWithin);
  try {
    const received = await Promise.race([report, late.promise]);
    if (typeof received === "object" && received !== null && "failed" in received) throw new PageFailed(`The page failed: ${received.failed}`);
    return received;
  } finally {
    clearTimeout(timer);
  }
};

const shared = { "access-control-allow-origin": "*" };

export const startSite = () => {
  let current = visit();
  const page = (name: string) => () => new Response(Bun.file(path.join(pages, name)));
  const frames = Bun.serve({ hostname: loopback, port: 0, routes: { "/frame.html": page("frame.html"), "/values.js": page("values.js") }, fetch: () => new Response(null, { status: 404 }) });
  let acceptLanguage: string | null = null;
  const site = Bun.serve({
    hostname: loopback,
    port: 0,
    idleTimeout: 120,
    routes: {
      "/": (request) => {
        acceptLanguage = request.headers.get("accept-language");
        return page("page.html")();
      },
      "/page.js": page("page.js"),
      "/values.js": page("values.js"),
      "/worker.js": () => (current.silentWorker ? new Response("", { headers: { "content-type": "text/javascript" } }) : page("worker.js")()),
      "/service-worker.js": page("service-worker.js"),
      "/navigation": () => Response.json({ acceptLanguage, frameOrigin: `http://localhost:${frames.port}` }),
      [probePath]: () => Response.json({ http_version: probeSubject }),
      "/go": async () => {
        const { beforeGo, released } = current;
        await released;
        await beforeGo();
        return new Response(null, { status: 204, headers: shared });
      },
      "/counting": () => {
        current.count();
        return new Response(null, { status: 204 });
      },
      "/report": async (request) => {
        const { deliver } = current;
        deliver(await request.json());
        return new Response(null, { status: 204, headers: shared });
      },
    },
    fetch: () => new Response(null, { status: 404 }),
  });
  return {
    origin: `http://localhost:${site.port}`,
    open: (silentWorker = false, beforeGo?: Visit["beforeGo"]) => (current = visit(silentWorker, beforeGo)),
    stop: async () => {
      await site.stop(true);
      await frames.stop(true);
    },
  };
};

export type Site = ReturnType<typeof startSite>;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, loopback, () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("No free port."))));
    });
  });

const listens = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, loopback, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const certificateIn = async (directory: string) => {
  const [key, certificate] = [path.join(directory, "key.pem"), path.join(directory, "cert.pem")];
  const made = Bun.spawn(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", certificate], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if ((await made.exited) !== 0) throw new Error("openssl made no certificate.");
  const { publicKey } = new X509Certificate(readFileSync(certificate));
  return { key, certificate, spki: createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64") };
};

export const startWire = async (binary: string, collector: string) => {
  const directory = mkdtempSync("/tmp/ownmcp-coherence-wire-");
  mkdirSync(path.join(directory, "static"));
  writeFileSync(path.join(directory, "static", "index.html"), readFileSync(path.join(pages, "wire.html"), "utf8").replace("COLLECTOR", collector));
  writeFileSync(path.join(directory, "static", "404.html"), "");
  writeFileSync(path.join(directory, "blockedIPs"), "");
  const { key, certificate, spki } = await certificateIn(directory);
  const [port, redirect] = [await freePort(), await freePort()];
  const origin = `https://localhost:${port}`;
  const config = { tls_port: String(port), http_port: String(redirect), cert_file: certificate, key_file: key, host: loopback, http_redirect: origin, device: "", cors_key: "", enable_quic: false, log_to_parquet: false, parquet_dir: "", parquet_log_ips: false };
  writeFileSync(path.join(directory, "config.json"), JSON.stringify(config));
  const server = Bun.spawn([binary], { cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const stop = async () => {
    server.kill("SIGKILL");
    await server.exited;
    rmSync(directory, { recursive: true, force: true });
  };
  const deadline = Date.now() + 10_000;
  while (!(await listens(port))) {
    if (server.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error("TrackMe does not listen.");
    }
    await Bun.sleep(50);
  }
  return { origin, trust: [`--ignore-certificate-errors-spki-list=${spki}`, "--test-type"], stop };
};

export type WireServer = Awaited<ReturnType<typeof startWire>>;
