import { afterEach, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { connect } from "node:tls";
import { pinOf } from "./certificate.ts";
import { startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>> | undefined;

afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

const secured = async () => {
  fixture = await startSite({ https: true });
  const { secure } = fixture.site;
  if (secure === undefined) throw new Error("The fixture serves no https origin.");
  return secure;
};

const servedPin = (origin: string) =>
  new Promise<string>((resolve, reject) => {
    const { hostname, port } = new URL(origin);
    const socket = connect({ host: hostname, port: Number(port), rejectUnauthorized: false }, () => {
      resolve(pinOf(new X509Certificate(socket.getPeerCertificate().raw)));
      socket.destroy();
    });
    socket.once("error", reject);
  });

const insecurely = { tls: { rejectUnauthorized: false } } as const;

test("serves no https origin by default", async () => {
  fixture = await startSite();

  expect(fixture.site.secure).toBeUndefined();
});

test("serves the site over https with the certificate of the returned pin", async () => {
  const { origin, pin } = await secured();

  expect(new URL(origin).protocol).toBe("https:");
  expect(await servedPin(origin)).toBe(pin);
  expect(await (await fetch(`${origin}/home`, insecurely)).text()).toContain("<h1>Home</h1>");
});

test("makes a new certificate for each run", async () => {
  const { pin } = await secured();
  await fixture?.close();

  expect((await secured()).pin).not.toBe(pin);
});

test("packs an answer that is smaller on the way than after decoding", async () => {
  const { origin } = await secured();
  const asked = 100_001;

  const packed = await fetch(`${origin}/packed/${asked}`, { ...insecurely, decompress: false });
  expect(packed.headers.get("content-encoding")).toBe("gzip");
  expect((await packed.arrayBuffer()).byteLength).toBeLessThan(1_000);
  expect((await (await fetch(`${origin}/packed/${asked}`, insecurely)).arrayBuffer()).byteLength).toBe(asked);
});

test("forbids a page to connect anywhere", async () => {
  const { origin } = await secured();

  expect((await fetch(`${origin}/strict`, insecurely)).headers.get("content-security-policy")).toContain("connect-src 'none'");
});
