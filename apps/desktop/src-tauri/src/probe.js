(() => {
  const bundled = location.protocol === "tauri:" || location.hostname === "tauri.localhost";
  const remote = window.__OWNMCP_PROBE_REMOTE__;
  const internals = () => window.__TAURI_INTERNALS__;
  const channel = () => `__CHANNEL__:${internals().transformCallback(() => undefined)}`;
  const report = (line) => internals().invoke("shown", { destination: `probe ${line}` });
  const settle = (call) =>
    Promise.race([
      call.then(
        (value) => `ok ${JSON.stringify(value)}`,
        (error) => `refused ${String(error).split("\n")[0]}`,
      ),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ]);
  const invoke = (command, args, options) => internals().invoke(command, args, options);
  const calls = (phase, connection) => [
    ["links", () => invoke("links", { listener: channel() })],
    ["links_applied", () => invoke("links_applied", { subscription: 0, number: 0 })],
    ["shown", () => invoke("shown", { destination: "probe call" })],
    ["phases", () => invoke("phases", { listener: channel() })],
    ["phases_close", () => invoke("phases_close", { id: phase })],
    ["rpc_open", () => invoke("rpc_open", { incoming: channel() })],
    ["rpc_send", () => invoke("rpc_send", new Uint8Array([10]), { headers: { "ownmcp-connection": String(connection) } })],
    ["rpc_close", () => invoke("rpc_close", { id: connection })],
  ];

  const running = () =>
    new Promise((resolve) => {
      const listener = internals().transformCallback((raw) => (raw?.message ?? raw) === "running" && resolve());
      void invoke("phases", { listener: `__CHANNEL__:${listener}` });
    });

  const commands = async () => {
    await running();
    const phase = await invoke("phases", { listener: channel() }).catch(() => 0);
    const connection = await invoke("rpc_open", { incoming: channel() }).catch(() => 0);
    const outsiders = [
      ["quit", () => invoke("quit")],
      ["plugin:window|show", () => invoke("plugin:window|show", { label: "main" })],
    ];
    for (const [name, call] of [...calls(phase, connection), ...outsiders]) await report(`${name} ${await settle(call())}`);
    sessionStorage.setItem("ownmcp-probe", "reloaded");
    location.reload();
  };

  const navigation = async () => {
    await report("reloaded");
    await report(`reopened ${await settle(invoke("rpc_open", { incoming: channel() }))}`);
    location.href = "https://example.com/";
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await report(`location ${location.href}`);
    sessionStorage.setItem("ownmcp-probe", "remote");
    location.href = remote;
  };

  const fromRemote = async () => {
    const outcomes = [];
    for (const [name, call] of calls(0, 0)) outcomes.push(`${name} ${internals() === undefined ? "absent" : await settle(call())}`);
    await fetch(new URL("result", remote), { method: "POST", body: outcomes.join("\n") });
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
