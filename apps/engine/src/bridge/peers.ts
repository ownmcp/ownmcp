import net from "node:net";

export type Place = "public" | "near" | "never";

const never = [
  "0.0.0.0/8",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
];

const near = ["10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"];

const carriers = ["::ffff:", "64:ff9b::"];

const carried = carriers.map((carrier) => `${carrier}0.0.0.0/96`);

const blocksOf = (blocks: readonly string[]) => {
  const list = new net.BlockList();
  for (const block of blocks) {
    const [address = "", bits] = block.split("/");
    if (net.isIPv6(address)) list.addSubnet(address, Number(bits), "ipv6");
    else {
      list.addSubnet(address, Number(bits), "ipv4");
      for (const carrier of carriers) list.addSubnet(`${carrier}${address}`, 96 + Number(bits), "ipv6");
    }
  }
  return list;
};

const blocks = { never: blocksOf(never), near: blocksOf(near), admitted: blocksOf(["2000::/3", ...carried]) };

const familyOf = (address: string) => (net.isIPv4(address) ? "ipv4" : net.isIPv6(address) && !address.includes("%") ? "ipv6" : undefined);

export const placeOf = (address: string): Place => {
  const family = familyOf(address);
  if (family === undefined || blocks.never.check(address, family)) return "never";
  if (blocks.near.check(address, family)) return "near";
  return family === "ipv4" || blocks.admitted.check(address, family) ? "public" : "never";
};
