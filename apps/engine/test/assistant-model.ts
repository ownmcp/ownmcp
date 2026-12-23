export type Wanted = { readonly server: string; readonly tool: string; readonly input: object; readonly answer: RegExp };

export const refusal = "No answer: ";

type Tool = { readonly type?: string; readonly name?: string; readonly function?: { readonly name: string }; readonly tools?: ReadonlyArray<Tool> };

type Body = { readonly model: string; readonly stream?: boolean; readonly tools?: ReadonlyArray<Tool>; readonly messages?: ReadonlyArray<object>; readonly input?: ReadonlyArray<object> };

const isBody = (value: unknown): value is Body => typeof value === "object" && value !== null && "model" in value && typeof value.model === "string";

const bodyOf = (value: unknown): Body => {
  if (!isBody(value)) throw new Error("The assistant sent no question for a model.");
  return value;
};

type Named = { readonly name: string; readonly namespace?: string };

export type Asked = { readonly path: string; readonly agent: string; readonly tools: ReadonlyArray<string>; readonly step: string };

const namesOf = (tools: ReadonlyArray<Tool>): ReadonlyArray<Named> =>
  tools.flatMap((tool) => (tool.tools === undefined ? [{ name: tool.name ?? tool.function?.name ?? tool.type ?? "" }] : namesOf(tool.tools).map(({ name }) => ({ name, namespace: tool.name ?? "" }))));

type Step = { readonly text: string } | { readonly call: Named; readonly input: object };

const stepOf = ({ server, tool, input, answer }: Wanted, tools: ReadonlyArray<Named>, said: string): Step => {
  const found = answer.exec(said)?.[0];
  if (found !== undefined) return { text: `The site says ${found}.` };
  const has = (name: string) => tools.some((held) => held.name === name);
  const direct = tools.find(({ name, namespace }) => name === `mcp__${server}__${tool}` || (name === tool && namespace !== undefined && namespace.includes(server)));
  const answeredWithout = { text: `${refusal}${said.slice(-1_000)}` };
  if (direct !== undefined) return said.includes(`"name":"${direct.name}"`) ? answeredWithout : { call: direct, input };
  if (has("CallMcpTool")) return said.includes('"CallMcpTool"') ? answeredWithout : said.includes('"GetMcpTools"') ? { call: { name: "CallMcpTool" }, input: { server, toolName: tool, arguments: input } } : { call: { name: "GetMcpTools" }, input: { server, toolName: tool } };
  if (has("ToolSearch") && !said.includes('"tool_result"')) return { call: { name: "ToolSearch" }, input: { query: `select:mcp__${server}__${tool}`, max_results: 5 } };
  return { text: "No such tool." };
};

const events = (list: ReadonlyArray<readonly [string | undefined, unknown]>) =>
  new Response(list.map(([event, data]) => `${event === undefined ? "" : `event: ${event}\n`}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

const messagesReply = ({ model, stream }: Body, step: Step) => {
  const stop = "text" in step ? "end_turn" : "tool_use";
  const block = "text" in step ? { type: "text", text: step.text } : { type: "tool_use", id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`, name: step.call.name, input: step.input };
  const message = { id: `msg_${crypto.randomUUID()}`, type: "message", role: "assistant", model, content: [block], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  if (stream !== true) return Response.json(message);
  const empty = "text" in step ? { type: "text", text: "" } : { ...block, input: {} };
  const delta = "text" in step ? { type: "text_delta", text: step.text } : { type: "input_json_delta", partial_json: JSON.stringify(step.input) };
  return events([
    ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: empty }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", { type: "message_stop" }],
  ]);
};

const chatReply = ({ model, stream }: Body, step: Step) => {
  const base = { id: `chatcmpl-${crypto.randomUUID()}`, created: 1, model };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const finish = "text" in step ? "stop" : "tool_calls";
  const calls = "text" in step ? [] : [{ id: `call_${crypto.randomUUID()}`, type: "function", function: { name: step.call.name, arguments: JSON.stringify(step.input) } }];
  const content = "text" in step ? step.text : null;
  if (stream !== true) return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content, ...(calls.length === 0 ? {} : { tool_calls: calls }) } }], usage });
  const chunk = (delta: object, reason: string | null) => ({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }] });
  return events([
    [undefined, chunk({ role: "assistant", content, ...(calls.length === 0 ? {} : { tool_calls: calls.map((call, index) => ({ index, ...call })) }) }, null)],
    [undefined, { ...chunk({}, finish), usage }],
    [undefined, "[DONE]"],
  ]);
};

const responsesReply = (step: Step) => {
  const id = `resp_${crypto.randomUUID()}`;
  const item =
    "text" in step
      ? { type: "message", role: "assistant", id: `msg_${crypto.randomUUID()}`, content: [{ type: "output_text", text: step.text }] }
      : { type: "function_call", call_id: `call_${crypto.randomUUID()}`, name: step.call.name, arguments: JSON.stringify(step.input), ...(step.call.namespace === undefined ? {} : { namespace: step.call.namespace }) };
  return events([
    ["response.created", { type: "response.created", response: { id } }],
    ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
    ["response.completed", { type: "response.completed", response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }],
  ]);
};

export const scriptedModel = () => {
  let wanted: Wanted | undefined;
  const asked: Array<Asked> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (request.method === "GET" && pathname.endsWith("/models")) return Response.json({ object: "list", data: [{ id: "scripted", object: "model", created: 1, owned_by: "ownmcp" }] });
      const body = request.method === "POST" ? bodyOf(await request.json()) : { model: "" };
      const tools = namesOf(body.tools ?? []);
      if (wanted === undefined) return new Response(null, { status: 503 });
      const step = stepOf(wanted, tools, JSON.stringify(body.messages ?? body.input ?? []));
      asked.push({ path: pathname, agent: request.headers.get("user-agent") ?? "", tools: tools.map(({ name, namespace }) => (namespace === undefined ? name : `${namespace}/${name}`)), step: "text" in step ? step.text : step.call.name });
      if (pathname.endsWith("/messages/count_tokens")) return Response.json({ input_tokens: 1 });
      if (pathname.endsWith("/messages")) return messagesReply(body, step);
      if (pathname.endsWith("/chat/completions")) return chatReply(body, step);
      if (pathname.endsWith("/responses")) return responsesReply(step);
      return Response.json({ error: { type: "not_found_error", message: "Not scripted." } }, { status: 404 });
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, ask: (next: Wanted) => {
      asked.length = 0;
      wanted = next;
    }, asked: () => [...asked], stop: () => server.stop(true) };
};
