import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const pairsFile = path.join(import.meta.dir, "..", "packages", "browser", "authoring", "letter-pairs.ts");

type Language = "English" | "German" | "Chinese in Latin letters";

interface Source {
  readonly title: string;
  readonly language: Language;
  readonly licence: string;
  readonly address: string;
  readonly sha256: string;
}

const book = (language: Language, number: number, title: string, sha256: string): Source => ({ title, language, licence: "public domain", address: `https://www.gutenberg.org/cache/epub/${number}/pg${number}.txt`, sha256 });

export const sources: ReadonlyArray<Source> = [
  book("English", 29765, "Webster's Unabridged Dictionary, 1913", "368b138a3fa05dcae82eb750cd49b6ec16c9eb06b065efac2f6b36ab907c8204"),
  book("English", 1228, "Charles Darwin, On the Origin of Species", "fb7565f70835b2e1190eb3d57d49d135ebc3af6289d718e73ac6653f14fa8dd9"),
  book("English", 2701, "Herman Melville, Moby Dick", "c3f600c0dd5e400b57fe410e37e9723455f67867f28c2d26aa412a7782c8effc"),
  book("German", 40739, "Sigmund Freud, Die Traumdeutung", "d4a225b63c1538b6bd0e18c53889dd279071f5b4c53ddc845e2fa725de879b9e"),
  book("German", 6343, "Immanuel Kant, Kritik der reinen Vernunft", "86d6dc3cc877c07262612629769483a5f99b76e14c4926fc0a3fedd038d37106"),
  book("German", 5323, "Theodor Fontane, Effi Briest", "7a713f34c2c30f0335870883b46c960167fd61ec00503e8a76c0e7b938c6ada2"),
  book("German", 69327, "Franz Kafka, Der Prozess", "f88d28e2c5916c88bc4f0d7f313c9a91dbc24121a999381798aaaaf250359d21"),
  book("German", 7205, "Friedrich Nietzsche, Also sprach Zarathustra", "fabbaf796a25153d3a3e68682d5d3ee655286a3d9143c32255c0637397fa66ba"),
  { title: "Unicode Han Database 16.0.0, kMandarin", language: "Chinese in Latin letters", licence: "Unicode-3.0", address: "https://www.unicode.org/Public/16.0.0/ucd/Unihan.zip", sha256: "25f6d14893c84638312649567b7e6dd183da41bbb43364b922a5d32ba1fb06dd" },
];

const letters = [..."abcdefghijklmnopqrstuvwxyz"];

const wordsOf = (text: string): ReadonlyArray<string> => [...new Set(text.normalize("NFD").replaceAll(/\p{M}/gu, "").toLowerCase().match(/[a-z]{2,}/gu))];

export const inBook = (text: string): string => /\*\*\* START OF [^\n]*\*\*\*(.*)\*\*\* END OF /su.exec(text.replaceAll("\r\n", "\n"))?.[1] ?? "";

export const inReadings = (text: string): string => {
  const syllables = [...text.matchAll(/^U\+[\dA-F]+\tkMandarin\t(\S+)/gmu)].map(([, syllable = ""]) => syllable);
  return syllables.map((syllable, index) => `${syllable}${syllables[index + 1] ?? ""}`).join(" ");
};

const sharesOf = (texts: ReadonlyArray<string>) => {
  const counts = new Map<string, number>();
  let total = 0;
  for (const word of wordsOf(texts.join("\n")))
    for (let at = 1; at < word.length; at += 1) {
      const pair = word.slice(at - 1, at + 1);
      counts.set(pair, (counts.get(pair) ?? 0) + 1);
      total += 1;
    }
  return (pair: string) => ((counts.get(pair) ?? 0) + 1) / (total + letters.length ** 2);
};

export const tableOf = (languages: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
  const shares = languages.map(sharesOf);
  const digit = (pair: string) => {
    const share = shares.reduce((sum, of) => sum + of(pair), 0) / shares.length;
    return Math.min(9, Math.max(0, Math.round(Math.log2(share * letters.length ** 2) + 5)));
  };
  return letters.map((first) => letters.map((second) => digit(first + second)).join(""));
};

const readingsIn = async (zip: Response) => {
  const directory = await mkdtemp(path.join(tmpdir(), "letter-pairs-"));
  try {
    const file = path.join(directory, "Unihan.zip");
    await Bun.write(file, zip);
    return inReadings(await Bun.$`unzip -p ${file} Unihan_Readings.txt`.text());
  } finally {
    await rm(directory, { recursive: true });
  }
};

const textAt = async ({ title, address, sha256 }: Source) => {
  const response = await fetch(address);
  const text = address.endsWith(".zip") ? await readingsIn(response) : inBook(await response.text());
  const found = new Bun.CryptoHasher("sha256").update(text).digest("hex");
  if (found !== sha256) throw new Error(`${title} is another text than the one of the table: ${found}`);
  return text;
};

if (import.meta.main) {
  const texts = await Promise.all(sources.map(async (source) => ({ language: source.language, text: await textAt(source) })));
  const languages = [...new Set(sources.map(({ language }) => language))].map((language) => texts.filter((one) => one.language === language).map(({ text }) => text));
  await Bun.write(pairsFile, `export const letterPairs = [\n${tableOf(languages).map((line) => `  "${line}",\n`).join("")}] as const;\n`);
}
