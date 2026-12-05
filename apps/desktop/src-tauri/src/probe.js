(() => {
  const bundled = location.protocol === "tauri:" || location.hostname === "tauri.localhost";
  const remote = window.__OWNMCP_PROBE_REMOTE__;
  const internals = () => window.__TAURI_INTERNALS__;
  const channel = () => `__CHANNEL__:${internals().transformCallback(() => undefined)}`;
  const report = (line) => internals().invoke("shown", { heading: `probe ${line}` });
  const outcome = (call) => call.then(
    () => "ok",
    (error) => `refused ${String(error).split("\n")[0]}`,
  );
  const settle = (call, within) => Promise.race([outcome(call), new Promise((resolve) => setTimeout(() => resolve("timeout"), within))]);

  const commands = async () => {
    const phase = await internals().invoke("phases", { listener: channel() }).catch(() => 0);
    const opened = await internals().invoke("rpc_open", { incoming: channel() }).catch(() => 4294967295);
    const calls = [
      ["links", () => internals().invoke("links", { listener: channel() })],
      ["links_applied", () => internals().invoke("links_applied", { number: 0 })],
      ["shown", () => internals().invoke("shown", { heading: "probe call" })],
      ["phases", () => internals().invoke("phases", { listener: channel() })],
      ["phases_close", () => internals().invoke("phases_close", { id: phase })],
      ["rpc_open", () => internals().invoke("rpc_open", { incoming: channel() })],
      ["rpc_send", () => internals().invoke("rpc_send", new Uint8Array([0]), { headers: { "ownmcp-connection": String(opened) } })],
      ["rpc_close", () => internals().invoke("rpc_close", { id: opened })],
      ["quit", () => internals().invoke("quit")],
      ["plugin:window|show", () => internals().invoke("plugin:window|show", { label: "main" })],
    ];
    for (const [name, call] of calls) await report(`${name} ${await outcome(call())}`);
    await internals().invoke("phases", { listener: channel() });
    sessionStorage.setItem("ownmcp-probe", "reloaded");
    location.reload();
  };

  const navigation = async () => {
    await report("reloaded");
    location.href = "https://example.com/";
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await report(`location ${location.href}`);
    sessionStorage.setItem("ownmcp-probe", "remote");
    location.href = remote;
  };

  const fromRemote = async () => {
    const result = internals() === undefined ? "absent" : await settle(internals().invoke("shown", { heading: "probe remote" }), 5000);
    await fetch(new URL(`result?${encodeURIComponent(result)}`, remote));
  };

  window.addEventListener("load", () =>
    setTimeout(() => {
      if (!bundled) {
        if (remote !== "" && location.origin === new URL(remote).origin) void fromRemote();
        return;
      }
      const step = sessionStorage.getItem("ownmcp-probe");
      if (step === null) void commands();
      if (step === "reloaded") void navigation();
    }, 500),
  );
})();
