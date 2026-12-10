import { createReadStream, writeSync } from "node:fs";

const mode = process.env["STAND_IN_MODE"] ?? "obedient";

if (process.argv.includes("--stand-in-helper")) {
  const parent = process.ppid;
  process.on("SIGTERM", () => {
    if (mode !== "ignores-terminate") process.exit(0);
  });
  setInterval(() => {
    if (mode !== "obedient") return;
    try {
      process.kill(parent, 0);
    } catch {
      process.exit(0);
    }
  }, 50);
} else {
  const helper = Bun.spawn([process.execPath, import.meta.path, "--stand-in-helper", ...process.argv.slice(2)], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: process.env });
  helper.unref();
  const reply = (message: unknown) => writeSync(4, `${JSON.stringify(message)}\0`);
  let held = "";
  createReadStream("", { fd: 3 })
    .on("data", (chunk) => {
      held += chunk.toString();
      for (let end = held.indexOf("\0"); end !== -1; end = held.indexOf("\0")) {
        const request = JSON.parse(held.slice(0, end)) as { readonly id: number; readonly method: string };
        held = held.slice(end + 1);
        if (request.method === "Browser.getVersion") {
          if (mode === "oversized") writeSync(4, "x".repeat(2 * 1024 * 1024));
          else {
            reply({ method: "Target.targetCreated", params: { targetInfo: { type: "browser" } } });
            reply({ id: request.id, result: { product: "Chrome/158.0.0.0", revision: "@0", protocolVersion: "1.3" } });
          }
        } else if (request.method === "Browser.close") {
          if (mode === "obedient") {
            reply({ id: request.id, result: {} });
            process.exit(0);
          }
          if (mode === "exits-without-reply") setTimeout(() => process.exit(0), 500);
        } else reply({ id: request.id, error: { message: `${request.method} is not served` } });
      }
    })
    .on("end", () => {
      if (mode === "obedient") process.exit(0);
    });
  process.on("SIGTERM", () => {
    if (mode !== "ignores-terminate") process.exit(0);
  });
  setInterval(() => {}, 1000);
}
