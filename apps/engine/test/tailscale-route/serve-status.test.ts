import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Option, Schema } from "effect";
import { measuredSystems, programIn } from "../../src/tailscale-route/serve/host.ts";
import { confirmedIn, isOwn, isPublic, isTaken, leadsTo, ServeDocument, StatusDocument } from "../../src/tailscale-route/serve/status.ts";
import { scratch } from "../harness.ts";
import { host } from "./harness.ts";
import { emptyStatus, forwarding, statusWith } from "./tailscale.ts";

const status = (document: unknown) => confirmedIn(Schema.decodeUnknownSync(StatusDocument)(document));

const target = "http://127.0.0.1:41999/00112233445566778899aabbccddeeff";

const session = { Foreground: { "0123456789abcdef": forwarding(target) } };

describe("the status of Tailscale", () => {
  test("gives the owner and the name only when it is complete, and the reason otherwise", () => {
    const second = { "1003": { ID: 1003, LoginName: "second@example.com", DisplayName: "Second" }, "1001": { ID: 1001, LoginName: "owner@example.com", DisplayName: "Owner" } };
    expect({
      running: status(statusWith({ User: second })),
      others: [emptyStatus("Starting"), statusWith({ BackendState: "Starting" }), statusWith({ Self: { UserID: 1004 } }), statusWith({ Self: { DNSName: "" } }), statusWith({ CurrentTailnet: null }), statusWith({ CertDomains: ["other.secret-net.ts.net"] }), statusWith({ Self: { DNSName: "a/b.ts.net." } }), statusWith({ host: "secret-host.secret-net.example.com" }), statusWith({ host: "secret-net.ts.net" })].map(status),
    }).toEqual({
      running: { host, owner: { device: "secret-device", node: "secret-node", user: "1001", login: "owner@example.com", issuer: `https://${host}` } },
      others: ["not_running", "not_running", "incomplete", "incomplete", "incomplete", "https_off", "incomplete", "incomplete", "incomplete"],
    });
  });
});

describe("the mappings of Tailscale Serve", () => {
  const answers = (document: unknown) => {
    const read = Schema.decodeUnknownSync(ServeDocument)(document);
    return { taken: isTaken(read), own: isOwn(read, host, target), public: isPublic(read, host), left: leadsTo(read, 41_999) };
  };
  const none = { taken: false, own: false, public: false, left: false };

  test.each([
    ["nothing", {}, none],
    ["no document", null, none],
    ["a forward on another port", { TCP: { "8317": { TCPForward: "127.0.0.1:22" } } }, none],
    ["the own session", session, { taken: true, own: true, public: false, left: true }],
    ["the own session beside Funnel on another port", { ...session, AllowFunnel: { [`${host}:8443`]: true } }, { taken: true, own: true, public: false, left: true }],
    ["the own session with Funnel on its port", { ...session, AllowFunnel: { [`${host}:443`]: true } }, { taken: true, own: true, public: true, left: true }],
    ["the same target in the background", forwarding(target), { taken: true, own: false, public: false, left: true }],
    ["the own session beside one in the background", { ...session, ...forwarding("http://127.0.0.1:3000") }, { taken: true, own: false, public: false, left: true }],
    ["the own session beside another one", { Foreground: { ...session.Foreground, fedcba9876543210: forwarding("http://127.0.0.1:3000") } }, { taken: true, own: false, public: false, left: true }],
    ["the session of another program", { Foreground: { fedcba9876543210: forwarding("http://127.0.0.1:3000") } }, { taken: true, own: false, public: false, left: false }],
    ["the port under another prefix", { Foreground: { fedcba9876543210: forwarding("http://127.0.0.1:41999/other") } }, { taken: true, own: false, public: false, left: true }],
    ["the port under another name", { Foreground: { fedcba9876543210: forwarding(target, "other.secret-net.ts.net") } }, { taken: true, own: false, public: false, left: true }],
    ["the port under localhost", forwarding("http://localhost:41999"), { taken: true, own: false, public: false, left: true }],
    ["a longer port", forwarding("http://127.0.0.1:4199"), { taken: true, own: false, public: false, left: false }],
    ["a TCP forward on 443", { TCP: { "443": { TCPForward: "127.0.0.1:41999" } } }, { taken: true, own: false, public: false, left: true }],
    ["a service of its own", { Services: { "svc:files": forwarding(target) } }, none],
    ["a session without a value", { Foreground: { fedcba9876543210: null } }, none],
  ])("%s", (_, document, expected) => {
    expect(answers(document)).toEqual(expected);
  });
});

test("this version treats no system as measured", () => {
  expect([...measuredSystems]).toEqual([]);
});

test("finds tailscale in the folders of PATH first, then at its usual places", () => {
  const name = process.platform === "win32" ? "tailscale.exe" : "tailscale";
  const [folder, usual] = [scratch("program"), scratch("usual")].map((directory) => {
    const file = path.join(directory, name);
    writeFileSync(file, "");
    chmodSync(file, 0o755);
    return { directory, file };
  });
  const places = ["/missing/tailscale", usual?.file ?? ""];
  expect([programIn(folder?.directory, places), programIn("/missing", places), programIn(undefined, places), programIn(undefined, ["/missing/tailscale"])]).toEqual([Option.some(folder?.file ?? ""), Option.some(usual?.file ?? ""), Option.some(usual?.file ?? ""), Option.none()]);
});
