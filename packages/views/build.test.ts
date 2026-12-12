import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ViewRejected } from "@ownmcp/format/view";
import { BuildRejected, buildView, checkEndpoint, endpointScript, readLimit, syntheticProfile, type ViewSource } from "./build.ts";

const endpoint = await endpointScript();
const profile = await syntheticProfile();

const padded = (padding: string): ViewSource => ({ integration: "synthetic", name: "bound", template: `<p>${padding}</p>`, css: "" });

const paddingFor = (readBytes: number) => {
  const missing = readBytes - buildView(padded(""), endpoint).readBytes;
  return '"'.repeat(Math.floor(missing / 2)) + "a".repeat(missing % 2);
};

const reason = (run: () => unknown) => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (error instanceof ViewRejected || error instanceof BuildRejected) return error.reason;
    throw error;
  }
};

describe("the view build", () => {
  test("injects exactly the one endpoint script into one HTML document", () => {
    const { html } = buildView(profile, endpoint);
    expect(html.match(/<script/gi)).toEqual(["<script"]);
    expect(html).toContain(`<script type="module">${endpoint}</script></body></html>`);
    expect(html.match(/<html/gi)).toEqual(["<html"]);
  });

  test("puts each bound field of the profile in its own isolate", () => {
    const { html, fields } = buildView(profile, endpoint);
    expect(fields).toEqual(["displayName", "headline", "location", "connections", "about"]);
    for (const field of fields) expect(html).toContain(`<bdi data-field="${field}" lang="" dir="auto"></bdi>`);
  });

  test("addresses the view by the digest of its HTML", () => {
    const built = buildView(profile, endpoint);
    expect(built.uri).toBe(`ui://synthetic/profile/${createHash("sha256").update(built.html).digest("hex")}.html`);
    expect(buildView({ ...profile, template: profile.template.replace("connections", "contacts") }, endpoint).uri).not.toBe(built.uri);
  });

  test("records an encoded read within the limit and refuses a remote style sheet", () => {
    expect(buildView(profile, endpoint).readBytes).toBeLessThanOrEqual(readLimit);
    expect(reason(() => buildView({ ...profile, css: "@import 'https://example.com/a.css';" }, endpoint))).toBe("css-remote");
  });

  test("builds a document with many escaped characters whose encoded read holds exactly the limit", () => {
    const built = buildView(padded(paddingFor(readLimit)), endpoint);
    expect(built.readBytes).toBe(readLimit);
    expect(new TextEncoder().encode(JSON.stringify(built.read)).byteLength).toBe(1_044_480);
  });

  test("fails the build when the encoded read holds one byte more", () => {
    const source = padded(paddingFor(readLimit + 1));
    expect(new TextEncoder().encode(source.template).byteLength).toBeLessThan(readLimit / 2);
    expect(reason(() => buildView(source, endpoint))).toBe("size");
  });

  test("refuses an endpoint that parses a value as markup", () => {
    expect(reason(() => checkEndpoint("for(const e of f)e.innerHTML=v"))).toBe("unescaped-binding");
    expect(reason(() => checkEndpoint('const a="</script>"'))).toBe("endpoint-markup");
  });
});
