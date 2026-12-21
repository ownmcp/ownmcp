ObjC.import("AppKit");
ObjC.import("Foundation");
function run(argv) {
  const pid = Number(argv[0]);
  const out = $.NSProcessInfo.processInfo.environment.objectForKey("D7_OUT");
  const file = (out.isNil() ? "/tmp" : out.js) + "/o10f-hide.jsonl";
  const started = Date.now();
  const lines = [];
  let hidden = false;
  while (Date.now() - started < 120000) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
    if (!app.isNil() && app.finishedLaunching && !app.hidden) {
      const asked = app.hide;
      lines.push(JSON.stringify({ atMs: Date.now() - started, asked, hidden: app.hidden, activationPolicy: Number(app.activationPolicy) }));
      $(lines.join("\n") + "\n").writeToFileAtomicallyEncodingError(file, true, $.NSUTF8StringEncoding, null);
      hidden = true;
    }
    delay(hidden ? 0.5 : 0.05);
  }
}
