import { platform } from "node:process";

if (platform === "linux") await import("./own-endpoint-preload.ts");

await import("../src/main.ts");
