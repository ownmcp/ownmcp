import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface Certificate {
  readonly key: string;
  readonly cert: string;
  readonly pin: string;
}

export const pinOf = (certificate: X509Certificate) => createHash("sha256").update(certificate.publicKey.export({ type: "spki", format: "der" })).digest("base64");

export const selfSigned = (holders: readonly string[] = ["IP:127.0.0.1", "DNS:localhost"]): Certificate => {
  const folder = mkdtempSync(path.join(tmpdir(), "ownmcp-fixture-certificate-"));
  try {
    const [keyFile, certFile] = [path.join(folder, "key.pem"), path.join(folder, "cert.pem")];
    const names = ["-subj", "/CN=127.0.0.1", "-addext", `subjectAltName=${holders.join(",")}`];
    const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "2", ...names], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`openssl made no certificate: ${made.error?.message ?? made.stderr}`);
    const cert = readFileSync(certFile, "utf8");
    return { key: readFileSync(keyFile, "utf8"), cert, pin: pinOf(new X509Certificate(cert)) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};
