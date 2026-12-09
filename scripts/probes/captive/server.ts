import { captiveJson } from "./adapter.ts";

const [modeFile, port, hostname, certFile, keyFile] = process.argv.slice(2);
if (modeFile === undefined || port === undefined || hostname === undefined) {
  console.error("Usage: bun scripts/probes/captive/server.ts <mode file> <port> <hostname> [<cert PEM> <key PEM>]");
  process.exit(2);
}

const respond = (mode: string) => {
  if (mode === "captive-true") return Response.json({ captive: true, "user-portal-url": "https://portal.invalid/" }, { headers: { "content-type": captiveJson } });
  if (mode === "captive-false") return Response.json({ captive: false }, { headers: { "content-type": captiveJson } });
  if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "http://portal.invalid/login" } });
  if (mode === "511") return new Response("<html><body>Network authentication required</body></html>", { status: 511, headers: { "content-type": "text/html" } });
  if (mode.startsWith("text:")) return new Response(mode.slice("text:".length), { headers: { "content-type": "text/plain" } });
  return new Response("unknown mode", { status: 500 });
};

const tls = certFile === undefined || keyFile === undefined ? undefined : { cert: Bun.file(certFile), key: Bun.file(keyFile) };
const server = Bun.serve({
  port: Number(port),
  hostname,
  ...(tls === undefined ? {} : { tls }),
  fetch: async (request) => {
    const mode = (await Bun.file(modeFile).text()).trim();
    console.log(JSON.stringify({ at: new Date().toISOString(), path: new URL(request.url).pathname, mode }));
    return respond(mode);
  },
});
console.log(JSON.stringify({ listening: server.url.href }));
