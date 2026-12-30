import { describe, expect, test } from "bun:test";
import { type Place, placeOf } from "./peers.ts";

const borders: readonly (readonly [before: string, first: string, last: string, after: string, places: readonly [Place, Place, Place]])[] = [
  ["0.0.0.0", "0.0.0.0", "0.255.255.255", "1.0.0.0", ["never", "never", "public"]],
  ["9.255.255.255", "10.0.0.0", "10.255.255.255", "11.0.0.0", ["public", "near", "public"]],
  ["100.63.255.255", "100.64.0.0", "100.127.255.255", "100.128.0.0", ["public", "near", "public"]],
  ["126.255.255.255", "127.0.0.0", "127.255.255.255", "128.0.0.0", ["public", "near", "public"]],
  ["169.253.255.255", "169.254.0.0", "169.254.255.255", "169.255.0.0", ["public", "near", "public"]],
  ["172.15.255.255", "172.16.0.0", "172.31.255.255", "172.32.0.0", ["public", "near", "public"]],
  ["191.255.255.255", "192.0.0.0", "192.0.0.255", "192.0.1.0", ["public", "never", "public"]],
  ["192.0.1.255", "192.0.2.0", "192.0.2.255", "192.0.3.0", ["public", "never", "public"]],
  ["192.88.98.255", "192.88.99.0", "192.88.99.255", "192.88.100.0", ["public", "never", "public"]],
  ["192.167.255.255", "192.168.0.0", "192.168.255.255", "192.169.0.0", ["public", "near", "public"]],
  ["198.17.255.255", "198.18.0.0", "198.19.255.255", "198.20.0.0", ["public", "never", "public"]],
  ["198.51.99.255", "198.51.100.0", "198.51.100.255", "198.51.101.0", ["public", "never", "public"]],
  ["203.0.112.255", "203.0.113.0", "203.0.113.255", "203.0.114.0", ["public", "never", "public"]],
  ["223.255.255.255", "224.0.0.0", "239.255.255.255", "240.0.0.0", ["public", "never", "never"]],
  ["239.255.255.255", "240.0.0.0", "255.255.255.255", "255.255.255.255", ["never", "never", "never"]],
  ["::", "::1", "::1", "::2", ["never", "near", "never"]],
  ["::fffe:ffff:ffff", "::ffff:1.0.0.0", "::ffff:223.255.255.255", "::1:0:0:0", ["never", "public", "never"]],
  ["64:ff9a:ffff:ffff:ffff:ffff:ffff:ffff", "64:ff9b::1.0.0.0", "64:ff9b::223.255.255.255", "64:ff9b::1:0:0", ["never", "public", "never"]],
  ["1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2000::", "2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2001::", ["never", "public", "never"]],
  ["2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2001::", "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff", "2001:200::", ["public", "never", "public"]],
  ["2001:db7:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db8::", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff", "2001:db9::", ["public", "never", "public"]],
  ["2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2002::", "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "2003::", ["public", "never", "public"]],
  ["3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "3fff::", "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff", "3fff:1000::", ["public", "never", "public"]],
  ["3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff", "3fff:1000::", "3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "4000::", ["never", "public", "never"]],
  ["fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "fc00::", "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "fe00::", ["never", "near", "never"]],
];

const within: readonly (readonly [address: string, place: Place])[] = [
  ["10.0.0.1", "near"],
  ["127.0.0.1", "near"],
  ["192.168.1.20", "near"],
  ["198.18.0.1", "never"],
  ["255.255.255.255", "never"],
  ["93.184.216.34", "public"],
];

describe("the place of an address", () => {
  for (const [before, first, last, after, [ahead, inside, behind]] of borders) {
    test(`${first} to ${last} is ${inside}, with ${ahead} ahead and ${behind} behind`, () => {
      expect([before, first, last, after].map(placeOf)).toEqual([ahead, inside, inside, behind]);
    });
  }

  for (const [address, place] of within) {
    test(`${address} is ${place}, alone and inside IPv6`, () => {
      expect([address, `::ffff:${address}`, `64:ff9b::${address}`].map(placeOf)).toEqual([place, place, place]);
    });
  }

  for (const address of ["::", "fe80::1", "fe80::1%1", "2606:4700::1%1", "::7f00:1", "100::1", "5f00::1", "64:ff9b:1::1", "2002:a00:1::1", "2001::1", "", "localhost", "10.0.0", "010.0.0.1", "[::1]"]) {
    test(`${JSON.stringify(address)} is never taken`, () => {
      expect(placeOf(address)).toBe("never");
    });
  }

  test("a public IPv6 address is public", () => {
    expect(["2606:4700:4700::1111", "2A00:1450:4001:0:0:0:0:200E"].map(placeOf)).toEqual(["public", "public"]);
  });
});
