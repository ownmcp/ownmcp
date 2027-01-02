import type { Row, Value } from "@ownmcp.dev/sqlcipher";
import { batchCharacters, dirty, index, type Slot, text } from "./slot.ts";

const stepPostings = 20_000;
const stepWords = 500;
const stepTexts = 250;
const stepRows = 2_000;

const prime = 2_147_483_647;
const largestSum = 4_503_599_627_370_449;

const place = `(((unicode(term) * 1241245548544 + unicode(substr(term, 2)) * 1114112 + unicode(substr(term, 3))) % ${prime}) * 48271 + (doc % ${prime}) * 69621 + (offset % ${prime}) * 16807 + (CASE col WHEN 'text' THEN 0 ELSE 1 END) * 40692) % ${prime}`;

const summed = (postings: string) => `SELECT count(*) AS count, coalesce(sum(place * place % ${prime} * place % ${prime}), 0) AS sum, max(term) AS last FROM (SELECT term, ${place} AS place FROM ${postings})`;

const numbersOf = (block: Uint8Array) => {
  const numbers: Array<number> = [];
  let number = 0;
  for (const byte of block) {
    number = number * 128 + (byte & 127);
    if (byte < 128) {
      numbers.push(number);
      number = 0;
    }
  }
  return numbers;
};

export type Read = (sql: string, params?: ReadonlyArray<Value>) => ReadonlyArray<Row>;

const temporary = ["words", "postings", "expected_postings", "expected"];

const summing = () => {
  const total = { count: 0, sum: 0 };
  return {
    total,
    add: (part: Row) => {
      total.count += Number(part["count"]);
      total.sum = (total.sum + Number(part["sum"])) % largestSum;
    },
  };
};

const textsIn = (read: Read, slot: Slot, betweenSteps: () => void) => {
  const seen = { texts: 0, sizes: 0, wrong: 0 };
  const { total, add } = summing();
  let after = 0;
  const sized = (last: number) => {
    const [part] = read(`SELECT count(*) AS sizes, coalesce(sum(s.sz IS NOT x.sz), 0) AS wrong FROM ${index(slot)}_docsize s LEFT JOIN temp.expected_docsize x ON x.id = s.id WHERE s.id > ? AND s.id <= ?`, [after, last]);
    seen.sizes += Number(part?.["sizes"]);
    seen.wrong += Number(part?.["wrong"]);
  };
  for (;;) {
    const rows = read(`SELECT entry, length(text) AS characters FROM ${text(slot)} WHERE entry > ? ORDER BY entry LIMIT ${stepTexts}`, [after]);
    let characters = 0;
    const end = rows.findIndex((row, at) => (characters += Number(row["characters"])) > batchCharacters && at > 0);
    const step = end < 0 ? rows : rows.slice(0, end);
    if (step.length === 0) {
      sized(Number.MAX_SAFE_INTEGER);
      return { ...seen, total };
    }
    const last = Number(step.at(-1)?.["entry"]);
    read(`INSERT INTO temp.expected (rowid, text) SELECT entry, text FROM ${text(slot)} WHERE entry > ? AND entry <= ? ORDER BY entry`, [after, last]);
    read(summed("temp.expected_postings")).forEach(add);
    sized(last);
    read("INSERT INTO temp.expected (expected) VALUES ('delete-all')");
    seen.texts += step.length;
    after = last;
    betweenSteps();
  }
};

const upTo = `coalesce((SELECT term FROM (SELECT term, sum(cnt) OVER (ORDER BY term ROWS UNBOUNDED PRECEDING) AS reached FROM (SELECT term, cnt FROM temp.words WHERE term > ? ORDER BY term LIMIT ${stepWords})) WHERE reached >= ${stepPostings} LIMIT 1), (SELECT max(term) FROM (SELECT term FROM temp.words WHERE term > ? ORDER BY term LIMIT ${stepWords})))`;

const postingsIn = (read: Read, betweenSteps: () => void) => {
  const { total, add } = summing();
  let after = "";
  for (;;) {
    const [part] = read(summed(`temp.postings WHERE term > ? AND term <= ${upTo}`), [after, after, after]);
    const last = part?.["last"];
    if (part === undefined || typeof last !== "string") return total;
    add(part);
    after = last;
    betweenSteps();
  }
};

const entitiesIn = (read: Read, slot: Slot, betweenSteps: () => void) => {
  const seen = { texts: 0, wrong: 0 };
  let after = 0;
  for (;;) {
    const [part] = read(
      `SELECT max(e.entry) AS last, count(t.entry) AS texts, coalesce(sum((e.removed_at IS NULL) <> (t.entry IS NOT NULL) AND d.entry IS NULL), 0) AS wrong
       FROM (SELECT entry, removed_at FROM entity WHERE entry > ? ORDER BY entry LIMIT ${stepRows}) e LEFT JOIN ${text(slot)} t ON t.entry = e.entry LEFT JOIN ${dirty(slot)} d ON d.entry = e.entry`,
      [after],
    );
    if (part === undefined || part["last"] === null) return seen;
    seen.texts += Number(part["texts"]);
    seen.wrong += Number(part["wrong"]);
    after = Number(part["last"]);
    betweenSteps();
  }
};

const totalsOf = (read: Read, slot: Slot) => {
  const block = read(`SELECT block FROM ${index(slot)}_data WHERE id = 1`)[0]?.["block"];
  const [rows = 0, words = 0] = numbersOf(block instanceof Uint8Array ? block : new Uint8Array());
  return { rows, words };
};

const isEqual = (read: Read, slot: Slot, betweenSteps: () => void) => {
  const structure = read(`PRAGMA integrity_check(${index(slot)})`).flatMap((row) => Object.values(row));
  if (structure.length !== 1 || structure[0] !== "ok") return false;
  betweenSteps();
  const texts = textsIn(read, slot, betweenSteps);
  const postings = postingsIn(read, betweenSteps);
  const entities = entitiesIn(read, slot, betweenSteps);
  const totals = totalsOf(read, slot);
  return (
    totals.rows === texts.texts &&
    totals.words === texts.total.count &&
    texts.sizes === texts.texts &&
    texts.wrong === 0 &&
    postings.count === texts.total.count &&
    postings.sum === texts.total.sum &&
    entities.wrong === 0 &&
    entities.texts === texts.texts
  );
};

export const isProven = (read: Read, slot: Slot, betweenSteps: () => void = () => undefined) => {
  for (const table of temporary) read(`DROP TABLE IF EXISTS temp.${table}`);
  read(`CREATE VIRTUAL TABLE temp.words USING fts5vocab('main', '${index(slot)}', 'row')`);
  read(`CREATE VIRTUAL TABLE temp.postings USING fts5vocab('main', '${index(slot)}', 'instance')`);
  read("CREATE VIRTUAL TABLE temp.expected USING fts5(text, content='', tokenize='trigram case_sensitive 1', detail=full)");
  read("CREATE VIRTUAL TABLE temp.expected_postings USING fts5vocab('temp', 'expected', 'instance')");
  read("BEGIN");
  const outcome = isEqual(read, slot, betweenSteps);
  read("ROLLBACK");
  return outcome;
};
