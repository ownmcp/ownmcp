import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
const file = `${realpathSync(new URL("../node_modules/effect", import.meta.url).pathname)}/dist/internal/effect.js`;
let text = readFileSync(file, "utf8");
const swap = (from, to) => {
  if (text.split(from).length !== 2) throw new Error(`Found ${text.split(from).length - 1} places for ${from}`);
  text = text.replace(from, () => to);
};
const names = "(ops) => ops.map((op) => String(op && (op['~effect/Effect/identifier'] ?? op.op ?? op._tag ?? op.constructor?.name)) + Object.getOwnPropertySymbols(Object.getPrototypeOf(op) ?? {}).length)";
swap("            this._stack.length = 0;\n", `            this._lost = { error: String(error) + " " + String(error?.stack).slice(0, 1200), current: String(current), yielded: String(this._yielded), deferred: this._deferredInterrupt, stack: (${names})(this._stack), ops: (this._ops ?? []).slice(-60) };\n            this._stack.length = 0;\n`);
if (process.argv.includes("ops")) {
  swap("          this.currentOpCount++;\n          // Refresh", "          (this._ops ??= []).push(String(current?.['~effect/Effect/identifier'] ?? current?.op ?? current) .slice(0, 60) + ' ' + this._stack.length + (this.interruptible ? ' i' : ' u') + (this._interruptedCause ? ' x' : ''));\n          if (this._ops.length > 200) this._ops.splice(0, 100);\n          this.currentOpCount++;\n          // Refresh");
  swap("  evaluate(effect) {\n", "  evaluate(effect) {\n    (this._ops ??= []).push('EVALUATE ' + String(effect?._tag ?? effect) .slice(0, 60) + ' running ' + this._running + ' yielded ' + (this._yielded !== undefined) + ' ' + String(new Error().stack).split('\\n').slice(1, 6).join(' < ').slice(0, 400));\n");
}
rmSync(file);
writeFileSync(file, text);
