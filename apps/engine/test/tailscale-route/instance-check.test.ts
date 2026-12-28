import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { run, scratch } from "../harness.ts";
import { instanceDocument } from "../../src/tailscale-route/issuer/discovery.ts";

const instance = "0123456789abcdef0123456789abcdef";

const certificateIn = async (folder: string) => {
  const [key, certificate] = [path.join(folder, "key.pem"), path.join(folder, "certificate.pem")];
  const { exitCode, stderr } = await run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", certificate]);
  if (exitCode !== 0) throw new Error(`openssl made no certificate: ${stderr}`);
  return { key, certificate };
};

test.skipIf(Bun.which("openssl") === null)("asks the address itself for its instance over HTTPS, follows no redirect, and goes around a proxy", async () => {
  const { key, certificate } = await certificateIn(scratch("instance"));
  const tls = { key: readFileSync(key), cert: readFileSync(certificate) };
  const asked: string[] = [];
  const serving = (name: string, answer: () => Response) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls,
      fetch: ({ url }) => {
        const { pathname } = new URL(url);
        asked.push(`${name} ${pathname}`);
        if (pathname === "/moved") return Response.json({ instance });
        return pathname === instanceDocument ? answer() : new Response(null, { status: 404 });
      },
    });
  const right = serving("right", () => Response.json({ instance }));
  const moved = serving("moved", () => new Response(null, { status: 302, headers: { location: "/moved" } }));
  const proxied: string[] = [];
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: (socket, data) => {
        proxied.push(data.toString().split("\r\n")[0] ?? "");
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      },
    },
  });
  const through = `http://127.0.0.1:${proxy.port}`;
  const env = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined || /^no_proxy$/i.test(name) ? [] : [[name, value]])));
  const child = await run([process.execPath, path.join(import.meta.dir, "instance-asker.ts"), `localhost:${right.port}`, `localhost:${moved.port}`], { env: { ...env, NODE_EXTRA_CA_CERTS: certificate, HTTPS_PROXY: through, https_proxy: through, HTTP_PROXY: through, http_proxy: through } });
  await Promise.all([right.stop(true), moved.stop(true)]);
  proxy.stop(true);
  expect({ answers: child.stdout, asked, proxied, stderr: child.stderr }).toEqual({ answers: JSON.stringify([instance, null]), asked: [`right ${instanceDocument}`, `moved ${instanceDocument}`], proxied: [], stderr: "" });
});
