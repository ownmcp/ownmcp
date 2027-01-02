import { crc32, deflateSync } from "node:zlib";

type Colour = readonly [red: number, green: number, blue: number];

const glyphs: Readonly<Record<string, string>> = {
  ...{ A: "ehhvhhh", B: "uhhuhhu", C: "ehggghe", D: "uhhhhhu", E: "vgguggv", F: "vgguggg", G: "ehgnhhe", H: "hhhvhhh", I: "e44444e", J: "72222ic", K: "hikokih", L: "ggggggv", M: "hrllhhh" },
  ...{ N: "hhpljhh", O: "ehhhhhe", P: "uhhuggg", Q: "ehhhlid", R: "uhhukih", S: "fgge11u", T: "v444444", U: "hhhhhhe", V: "hhhhha4", W: "hhhllla", X: "hha4ahh", Y: "hhha444", Z: "v1248gv" },
  ...{ 0: "ehjlphe", 1: "4c4444e", 2: "eh1248v", 3: "v2421he", 4: "26aiv22", 5: "vgu11he", 6: "68guhhe", 7: "v124888", 8: "ehhehhe", 9: "ehhf12c", ":": "0cc0cc0" },
};

const columns = 5;
const advance = columns + 1;
const lineHeight = 11;

const chunk = (name: string, data: Uint8Array) => {
  const named = Buffer.concat([Buffer.from(name, "latin1"), data]);
  const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  check.writeUInt32BE(crc32(named));
  return Buffer.concat([length, named, check]);
};

const canvas = (width: number, height: number, [red, green, blue]: Colour) => {
  const line = width * 3 + 1;
  const bytes = Buffer.alloc(line * height);
  const dot = (x: number, y: number, colour: Colour) => {
    if (x >= 0 && x < width && y >= 0 && y < height) bytes.set(colour, y * line + 1 + x * 3);
  };
  const fill = (isInside: (x: number, y: number) => boolean, colour: Colour) => {
    for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) if (isInside(x, y)) dot(x, y, colour);
  };
  fill(() => true, [red, green, blue]);
  const png = () => {
    const head = Buffer.alloc(13);
    head.writeUInt32BE(width, 0);
    head.writeUInt32BE(height, 4);
    head.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([Buffer.from("\x89PNG\r\n\x1A\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(bytes)), chunk("IEND", new Uint8Array())]);
  };
  return { fill, png };
};

const isLit = (lines: readonly string[], column: number, row: number) => {
  const [line, character] = [Math.floor(row / lineHeight), Math.floor(column / advance)];
  const bits = Number.parseInt(glyphs[lines[line]?.[character] ?? ""]?.[row % lineHeight] ?? "0", 32);
  return ((bits >> (columns - 1 - (column % advance))) & 1) === 1;
};

export const written = (lines: readonly string[], scale = 5) => {
  const margin = 8;
  const width = (Math.max(...lines.map(({ length }) => length)) * advance + 2 * margin) * scale;
  const height = (lines.length * lineHeight + 2 * margin) * scale;
  const { fill, png } = canvas(width, height, [16, 32, 56]);
  fill((x, y) => x >= margin * scale && y >= margin * scale && isLit(lines, Math.floor(x / scale) - margin, Math.floor(y / scale) - margin), [255, 214, 92]);
  return png();
};
