import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
const file = `${realpathSync(new URL("../node_modules/effect", import.meta.url).pathname)}/dist/internal/effect.js`;
let text = readFileSync(file, "utf8");
const swap = (from, to) => {
  if (text.split(from).length !== 2) throw new Error(`Found ${text.split(from).length - 1} places for ${from}`);
  text = text.replace(from, () => to);
};
const names = "(ops) => ops.map((op) => String(op && (op['~effect/Effect/identifier'] ?? op.op ?? op._tag ?? op.constructor?.name)) + Object.getOwnPropertySymbols(Object.getPrototypeOf(op) ?? {}).length)";
swap("            this._stack.length = 0;\n", `            this._lost = { error: String(error) + " " + String(error?.stack).slice(0, 1200), current: String(current), why: current?._why, yielded: String(this._yielded), deferred: this._deferredInterrupt, stack: (${names})(this._stack), ops: (this._ops ?? []).slice(-60) };\n            this._stack.length = 0;\n`);
if (process.argv.includes("ops")) {
  swap("          this.currentOpCount++;\n          // Refresh", "          (this._ops ??= []).push(String(current?.['~effect/Effect/identifier'] ?? current?.op ?? current) .slice(0, 60) + ' ' + this._stack.length + (this.interruptible ? ' i' : ' u') + (this._interruptedCause ? ' x' : ''));\n          if (this._ops.length > 200) this._ops.splice(0, 100);\n          this.currentOpCount++;\n          // Refresh");
  swap("  evaluate(effect) {\n", "  evaluate(effect) {\n    (this._ops ??= []).push('EVALUATE ' + String(effect?._tag ?? effect) .slice(0, 60) + ' running ' + this._running + ' yielded ' + (this._yielded !== undefined) + ' ' + String(new Error().stack).split('\\n').slice(1, 6).join(' < ').slice(0, 400));\n");
}
rmSync(file);
writeFileSync(file, text);

const helper = `${realpathSync(new URL("../node_modules/effect", import.meta.url).pathname)}/dist/Function.js`;
const source = readFileSync(helper, "utf8");
const last = "    return self => body(self, ...args);";
if (source.split(last).length !== 2) throw new Error("No single place in Function.js");
const told = `    const made = self => body(self, ...args);
    const first = args[0];
    made._why = { arity: String(arity).slice(0, 120), body: String(body).slice(0, 160), again: typeof arity === "function" ? [arity(arguments), arity(args), arity([first])].map(String) : [], length: arguments.length, kinds: args.map((arg) => arg === null ? "null" : typeof arg + " " + String(arg?.constructor?.name) + " " + String(arg).slice(0, 80)), keys: first && typeof first === "object" ? [...Object.keys(first).slice(0, 12), ...Object.keys(Object.getPrototypeOf(first) ?? {})] : [], stack: String(new Error().stack).split("\\n").slice(0, 10).map((line) => line.replace(/http:.*assets[/]/, "")) };
    return made;`;
rmSync(helper);
writeFileSync(helper, source.replace(last, () => told));

const client = `${realpathSync(new URL("../node_modules/effect", import.meta.url).pathname)}/dist/rpc/RpcClient.js`;
let rpc = readFileSync(client, "utf8");
const put = (from, to) => {
  if (rpc.split(from).length !== 2) throw new Error(`Found ${rpc.split(from).length - 1} places for ${from}`);
  rpc = rpc.replace(from, () => to);
};
put("      fiber.addObserver(exit => {", "      entry.made = fiber;\n      fiber.addObserver(exit => {");
put("    }), interruptors => {\n      entries.delete(id);\n", `    }), interruptors => {
      if (fiber === undefined) { const entry = entries.get(id); console.log("MISSING round " + rpc._tag + " callback " + (entry === undefined ? "left no entry" : entry.made === undefined ? "left no fiber" : "had set the fiber")); } else (globalThis.ownmcpKept = (globalThis.ownmcpKept ?? 0) + 1);
      entries.delete(id);
`);
rmSync(client);
writeFileSync(client, rpc);
