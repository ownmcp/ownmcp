import { afterEach, describe, expect, test } from "bun:test";
import { closeRoutes, host } from "./harness.ts";
import { binding } from "./issuer.ts";
import { callback, challengeOf, owner, refusalOf, resource, signInAt, verifier, type Wire } from "./sign-in.ts";

afterEach(closeRoutes);

const minute = 60_000;

const refused = [400, "invalid_grant"];

const wrong = verifier.replaceAll("0", "1");

const pairOf = ({ body }: Awaited<ReturnType<Wire["refresh"]>>) => ({ access: String(body.access_token), refresh: String(body.refresh_token) });

describe("the exchange of a code", () => {
  test("answers with a pair for the one scope, and no answer is stored", async () => {
    const { register, authorize, exchange, list } = await signInAt();
    const id = await register();
    const { status, headers, body } = await exchange(id, await authorize(id));
    const secret = expect.stringMatching(/^[A-Za-z0-9_-]{43}$/);
    expect({ status, store: headers.get("cache-control"), pragma: headers.get("pragma"), body, reads: await list(body.access_token) }).toEqual({
      status: 200,
      store: "no-store",
      pragma: "no-cache",
      body: { access_token: secret, token_type: "Bearer", expires_in: 3600, refresh_token: secret, scope: "mcp" },
      reads: 200,
    });
  });

  test("refuses each wrong or missing field, leaves the living family as it is, and takes the same code afterwards", async () => {
    const { inRow, register, signedIn, authorize, exchange, list } = await signInAt();
    const { id, access } = await signedIn();
    const other = await register();
    const code = await authorize(id);
    const cases = [
      [id, { code: undefined }, "invalid_request"],
      [id, { client_id: undefined }, "invalid_request"],
      [id, { code_verifier: undefined }, "invalid_request"],
      [id, { code_verifier: "short" }, "invalid_request"],
      [id, { code: [code, code] }, "invalid_request"],
      [id, { redirect_uri: [callback, callback] }, "invalid_request"],
      [id, { grant_type: undefined }, "invalid_request"],
      [id, { grant_type: "password" }, "unsupported_grant_type"],
      [id, { code_verifier: wrong }, "invalid_grant"],
      [other, {}, "invalid_grant"],
      [id, { redirect_uri: callback.replace("41234", "41235") }, "invalid_grant"],
      [id, { resource: undefined }, "invalid_target"],
      [id, { resource: `${resource}/other` }, "invalid_target"],
      [id, { resource: [resource, resource] }, "invalid_target"],
    ] as const;
    await inRow(cases, async ([client, fields, error]) => expect({ fields, refusal: refusalOf(await exchange(client, code, fields)), reads: await list(access) }).toEqual({ fields, refusal: [400, error], reads: 200 }));
    const taken = await exchange(id, code, { redirect_uri: undefined, resource: `HTTPS://${host.toUpperCase()}/mcp` });
    expect([taken.status, await list(access), await list(pairOf(taken).access)]).toEqual([200, 401, 200]);
  });

  test("takes the example of RFC 7636, Appendix B", async () => {
    const { register, authorize, exchange } = await signInAt();
    const id = await register();
    const code = await authorize(id, { code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" });
    expect((await exchange(id, code, { code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk" })).status).toBe(200);
  });

  test("ends 60 s after the code was made", async () => {
    const { register, authorize, exchange, later } = await signInAt();
    const id = await register();
    const [early, late] = [await authorize(id), await authorize(id)];
    later(minute - 1);
    const statuses = [(await exchange(id, early)).status];
    const next = await register();
    const code = await authorize(next);
    later(minute);
    expect([...statuses, refusalOf(await exchange(next, code)), refusalOf(await exchange(id, late))]).toEqual([200, refused, refused]);
  });

  test("of two codes made for one state exactly one wins, for an idle client and for one that is signed in", async () => {
    const { register, authorize, exchange, list, signedIn } = await signInAt();
    const control = await signedIn();
    const id = await register();
    const race = async () => {
      const codes = [await authorize(id), await authorize(id)];
      const answers = await Promise.all(codes.map((code) => exchange(id, code)));
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 400]);
      const winner = answers.find(({ status }) => status === 200);
      if (winner === undefined) throw new Error("No code won.");
      return pairOf(winner);
    };
    const first = await race();
    const second = await race();
    expect([await list(first.access), await list(second.access), await list(control.access)]).toEqual([401, 200, 200]);
  });

  test("a code made before a rotation still replaces the family, and one made before the family ended does not start another", async () => {
    const { signedIn, authorize, exchange, refresh, revoke } = await signInAt();
    const { id, refresh: token } = await signedIn();
    const before = await authorize(id);
    await refresh(id, token);
    const next = pairOf(await exchange(id, before));
    const outstanding = await authorize(id);
    await revoke(id, next.refresh);
    expect(refusalOf(await exchange(id, outstanding))).toEqual(refused);
  });
});

describe("a code that was redeemed before", () => {
  const redeemed = async (wire: Wire) => {
    const id = await wire.register();
    const code = await wire.authorize(id);
    return { id, code, ...pairOf(await wire.exchange(id, code)) };
  };

  test("ends what it started before its deadline, also after a rotation and a restart, and nothing of another client", async () => {
    const wire = await signInAt();
    const control = await wire.signedIn();
    const [plain, rotated, restarted] = [await redeemed(wire), await redeemed(wire), await redeemed(wire)];
    const next = pairOf(await wire.refresh(rotated.id, rotated.refresh));
    const answers = [refusalOf(await wire.exchange(plain.id, plain.code)), refusalOf(await wire.exchange(rotated.id, rotated.code))];
    const reads = [await wire.list(plain.access), await wire.list(next.access)];
    await wire.stop();
    const again = await signInAt({ root: wire.root, time: wire });
    answers.push(refusalOf(await again.exchange(restarted.id, restarted.code)));
    reads.push(await again.list(restarted.access));
    expect({ answers, reads, control: await again.list(control.access) }).toEqual({ answers: [refused, refused, refused], reads: [401, 401, 401], control: 200 });
  });

  test("changes nothing with a wrong proof after a restart either", async () => {
    const wire = await signInAt();
    const { id, code, access } = await redeemed(wire);
    const other = await wire.register();
    await wire.stop();
    const again = await signInAt({ root: wire.root, time: wire });
    const answers = [await again.exchange(id, code, { code_verifier: wrong }), await again.exchange(id, code, { redirect_uri: `${callback}x` }), await again.exchange(other, code)].map(refusalOf);
    expect({ answers, reads: await again.list(access) }).toEqual({ answers: [refused, refused, refused], reads: 200 });
  });

  test("changes nothing at its deadline, with a wrong proof or once its family was replaced", async () => {
    const wire = await signInAt();
    const [late, forged, replaced] = [await redeemed(wire), await redeemed(wire), await redeemed(wire)];
    const next = pairOf(await wire.exchange(replaced.id, await wire.authorize(replaced.id)));
    const answers = [
      refusalOf(await wire.exchange(forged.id, forged.code, { code_verifier: wrong })),
      refusalOf(await wire.exchange(forged.id, forged.code, { redirect_uri: `${callback}x` })),
      refusalOf(await wire.exchange(late.id, forged.code)),
      refusalOf(await wire.exchange(replaced.id, replaced.code)),
    ];
    wire.later(minute);
    answers.push(refusalOf(await wire.exchange(late.id, late.code)));
    expect({ answers, reads: [await wire.list(late.access), await wire.list(forged.access), await wire.list(next.access)] }).toEqual({ answers: Array(5).fill(refused), reads: [200, 200, 200] });
  });
});

describe("a refresh", () => {
  test("gives a new pair, keeps the earlier access token for its hour, and takes the scope repeated or left out", async () => {
    const { signedIn, refresh, list, later } = await signInAt();
    const { id, access, refresh: token } = await signedIn();
    later(30 * minute);
    const second = pairOf(await refresh(id, token, { scope: "mcp" }));
    const third = await refresh(id, second.refresh);
    expect([await list(access), await list(second.access), third.body.scope, third.body.expires_in]).toEqual([200, 200, "mcp", 3600]);
    later(30 * minute);
    expect([await list(access), await list(second.access)]).toEqual([401, 200]);
  });

  test("refuses a wrong field and takes the same token afterwards", async () => {
    const { inRow, signedIn, refresh, register } = await signInAt();
    const { id, refresh: token } = await signedIn();
    const other = await register();
    const cases = [
      [id, { refresh_token: undefined }, "invalid_request"],
      [id, { client_id: undefined }, "invalid_request"],
      [id, { resource: undefined }, "invalid_target"],
      [id, { resource: "https://example.com/mcp" }, "invalid_target"],
      [id, { resource: [resource, resource] }, "invalid_target"],
      [id, { scope: "mcp secret-scope" }, "invalid_scope"],
      [other, {}, "invalid_grant"],
    ] as const;
    await inRow(cases, async ([client, fields, error]) => expect({ fields, refusal: refusalOf(await refresh(client, token, fields)) }).toEqual({ fields, refusal: [400, error] }));
    expect((await refresh(id, token)).status).toBe(200);
  });

  test("leaves the token usable when nothing was saved", async () => {
    let isLost = false;
    const { signedIn, refresh } = await signInAt({ fixture: { commit: () => (isLost ? "before" : undefined) } });
    const { id, refresh: token } = await signedIn();
    isLost = true;
    const during = await refresh(id, token);
    isLost = false;
    expect([refusalOf(during), (await refresh(id, token)).status]).toEqual([[503, "temporarily_unavailable"], 200]);
  });

  test("two 0.7 s apart get the same pair with the time that is left, and both clients go on", async () => {
    const { signedIn, refresh, list, later } = await signInAt();
    const { id, refresh: token } = await signedIn();
    const first = await refresh(id, token);
    later(700);
    const second = await refresh(id, token);
    expect([second.status, pairOf(second), second.body.expires_in]).toEqual([200, pairOf(first), 3599]);
    expect(await list(pairOf(second).access)).toBe(200);
    expect((await refresh(id, pairOf(second).refresh)).status).toBe(200);
  });

  test("two at once get the same pair", async () => {
    const { signedIn, refresh } = await signInAt();
    const { id, refresh: token } = await signedIn();
    const [first, second] = await Promise.all([refresh(id, token), refresh(id, token)]);
    expect([first.status, pairOf(second)]).toEqual([200, pairOf(first)]);
  });

  test("with a token spent 61 s ago ends the family and its codes before the answer, and one of a former family ends nothing", async () => {
    const { signedIn, refresh, authorize, exchange, list, later } = await signInAt();
    const { id, refresh: token } = await signedIn();
    const next = pairOf(await refresh(id, token));
    const code = await authorize(id);
    later(61_000);
    const outstanding = await authorize(id);
    expect([refusalOf(await refresh(id, token)), await list(next.access), refusalOf(await refresh(id, next.refresh)), refusalOf(await exchange(id, outstanding)), refusalOf(await exchange(id, code))]).toEqual([refused, 401, refused, refused, refused]);
    const again = await signedIn(id);
    expect([refusalOf(await refresh(id, token)), refusalOf(await refresh(id, next.refresh)), await list(again.access)]).toEqual([refused, refused, 200]);
  });

  test("by two holders of one successor ends the family once the second comes after the window", async () => {
    const { signedIn, refresh, list, later } = await signInAt();
    const { id, refresh: token } = await signedIn();
    const [one, other] = [pairOf(await refresh(id, token)), pairOf(await refresh(id, token))];
    const next = pairOf(await refresh(id, one.refresh));
    later(61_000);
    expect([refusalOf(await refresh(id, other.refresh)), await list(next.access)]).toEqual([refused, 401]);
  });

  test("of a spent token right after a restart is refused, and its successor works", async () => {
    const wire = await signInAt();
    const { id, refresh: token } = await wire.signedIn();
    const next = pairOf(await wire.refresh(id, token));
    await wire.stop();
    const again = await signInAt({ root: wire.root, time: wire });
    expect([refusalOf(await again.refresh(id, token)), (await again.refresh(id, next.refresh)).status]).toEqual([refused, 200]);
  });

  test("gives no pair again after a revocation of either token", async () => {
    const { signedIn, refresh, revoke } = await signInAt();
    for (const kind of ["access", "refresh"] as const) {
      const { id, refresh: token } = await signedIn();
      const next = pairOf(await refresh(id, token));
      await revoke(id, next[kind]);
      expect([kind, ...refusalOf(await refresh(id, token))]).toEqual([kind, ...refused]);
    }
  });
});

describe("a revocation", () => {
  test("of an access token ends that one alone, and of a refresh token its family, with any hint, also a second time", async () => {
    const { signedIn, refresh, revoke, list } = await signInAt();
    const [a, b] = [await signedIn(), await signedIn()];
    const next = pairOf(await refresh(a.id, a.refresh));
    const [first, again] = [await revoke(a.id, a.access, { token_type_hint: "refresh_token" }), await revoke(a.id, a.access)];
    expect([first.status, first.text, again.status, await list(a.access), await list(next.access)]).toEqual([200, "", 200, 401, 200]);
    expect([(await revoke(a.id, next.refresh, { token_type_hint: "access_token" })).status, await list(next.access), refusalOf(await refresh(a.id, next.refresh)), (await revoke(a.id, next.refresh)).status]).toEqual([200, 401, refused, 200]);
    expect([await list(b.access), (await refresh(b.id, b.refresh)).status]).toEqual([200, 200]);
  });

  test("of a spent refresh token ends its family", async () => {
    const { signedIn, refresh, revoke, list } = await signInAt();
    const { id, refresh: token } = await signedIn();
    const next = pairOf(await refresh(id, token));
    expect([(await revoke(id, token)).status, await list(next.access)]).toEqual([200, 401]);
  });

  test("of another client's token is refused and changes nothing, and an unknown token gets 200", async () => {
    const { signedIn, revoke, refresh, list } = await signInAt();
    const [a, b] = [await signedIn(), await signedIn()];
    expect([refusalOf(await revoke(a.id, b.refresh)), refusalOf(await revoke(a.id, b.access)), (await revoke(a.id, "secret-unknown")).status, refusalOf(await revoke(a.id, ""))]).toEqual([refused, refused, 200, [400, "invalid_request"]]);
    expect(refusalOf(await revoke(b.id, b.refresh, { token_type_hint: ["refresh_token", "refresh_token"] }))).toEqual([400, "invalid_request"]);
    expect([await list(b.access), (await refresh(b.id, b.refresh)).status]).toEqual([200, 200]);
  });
});

test("a client without a usable registration gets one answer at the token endpoint, whatever the cause, and the page at the authorization", async () => {
  const wire = await signInAt();
  const { inRow, register, authorize, authorizing, exchange, refresh, signedIn, later, issuer, run } = wire;
  const [replaced, removed, changed] = [await register(), await signedIn(), await signedIn()];
  later(10 * minute);
  await inRow(Array(31).keys(), () => register());
  const code = await authorize(replaced);
  await register();
  const outstanding = await authorize(removed.id);
  await run(issuer.remove({ issuer: binding.issuer, clientId: removed.id }));
  const answers = [await exchange("secret-unknown", code), await refresh("secret-unknown", removed.refresh), await exchange(replaced, code), await exchange(removed.id, outstanding), await refresh(removed.id, removed.refresh)];
  const pages = [await authorizing("secret-unknown"), await authorizing(replaced), await authorizing(removed.id)];
  await run(issuer.bind({ ...owner, node: "secret-other-node", resource }));
  answers.push(await refresh(changed.id, changed.refresh));
  pages.push(await authorizing(changed.id));
  const seen = ({ status, text, headers }: { readonly status: number; readonly text: string; readonly headers: Headers }) => JSON.stringify([status, text, [...headers].filter(([name]) => name !== "date")]);
  expect([refusalOf(answers[0] ?? { status: 0 }), new Set(answers.map(seen)).size]).toEqual([refused, 1]);
  expect([pages.map(({ status, location }) => [status, location]), new Set(pages.map(seen)).size]).toEqual([Array(4).fill([400, null]), 1]);
  await wire.stop();
  const again = await signInAt({ root: wire.root, time: wire });
  expect([refusalOf(await again.refresh(removed.id, removed.refresh)), (await again.authorizing(removed.id)).status]).toEqual([refused, 400]);
});

test("a challenge is the digest of its verifier", () => {
  expect(challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});
