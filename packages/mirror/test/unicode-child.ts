import { Effect } from "effect";
import { installedUnicode, unicodeAt } from "../unicode.ts";

const [mode = "", first = "", second = ""] = Bun.argv.slice(2);

const files = mode === "installed" ? installedUnicode(first) : { library: first, data: second };

const outcome = await Effect.runPromise(
  unicodeAt(files).pipe(
    Effect.map((unicode) => ({ nfc: Array.from(unicode.nfc("éÅ").text, (character) => character.codePointAt(0)), graphemes: Array.from(unicode.graphemes("ab cd")).slice(0, 5) })),
    Effect.catchTag("UnicodeUnavailable", (error) => Effect.succeed({ unavailable: error.reason, path: error.path })),
  ),
);

console.log(JSON.stringify(outcome));
