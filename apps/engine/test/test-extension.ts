import { createHash } from "node:crypto";

export const extensionFolder = process.platform === "win32" ? "C:\\ownmcp-extension" : process.platform === "darwin" ? "/Users/Shared/ownmcp-extension" : "/var/tmp/ownmcp-extension";

const idOf = (folder: string) => {
  const digest = createHash("sha256").update(Buffer.from(folder, process.platform === "win32" ? "utf16le" : "utf8")).digest("hex");
  return [...digest.slice(0, 32)].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
};

export const testExtension = idOf(extensionFolder);

export const testOrigin = `chrome-extension://${testExtension}/`;

if (import.meta.main) console.log(testOrigin);
