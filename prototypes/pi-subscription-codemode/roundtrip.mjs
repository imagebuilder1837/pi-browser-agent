// Throwaway: exercise the published Pi APIs; no web/CDP tools and no persistent credentials.
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

const models = createModels();
models.setProvider(openaiProvider());
const provider = "openai";
export const knownModel = id => models.getModel(provider, id);

function execute(code) {
  return new Promise(resolve => {
    const worker = new Worker(new URL("./codemode-worker.js", import.meta.url), {type: "module"});
    function finish(result) {
      clearTimeout(timer);
      worker.terminate();
      resolve(result);
    }
    const timer = setTimeout(() => finish({ok: false, kind: "worker-timeout"}), 5000);
    worker.onmessage = ({data}) => finish(data);
    worker.onerror = event => { event.preventDefault(); finish({ok: false, kind: "worker-start"}); };
    worker.postMessage({code});
  });
}

function traceShape(body) {
  const items = body.input.map(x => x.type === "message" || !x.type ? x.role : x.type);
  const tools = list => (list ?? []).map(x => `${x.type}:${x.name ?? "?"}`).join(",") || "—";
  const additional = body.input.filter(x => x.type === "additional_tools");
  return `input=[${items.join(",")}] tools=${tools(body.tools)} ` +
    `additional_tools=${additional.map(x => `${x.role}(${tools(x.tools)})`).join(",") || "—"} ` +
    `store=${body.store} stream=${body.stream} keys=${Object.keys(body).join(",")} ` +
    `effort=${body.reasoning?.effort ?? "—"}`;
}

export async function runProbe({id, accountIds, access, log, transport = fetch}) {
  const exact = knownModel(id);
  const ref = exact ?? models.getModels(provider).filter(candidate =>
    candidate.api === "openai-responses" && accountIds.includes(candidate.id)).at(-1);
  const base = ref ?? {name: id, api: "openai-responses", provider, baseUrl: "https://api.openai.com/v1",
    reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 16384,
    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}};
  const model = {...base, id, name: exact?.name ?? id, compat: {...base.compat,
    supportsAdditionalTools: true, supportsMidConvoSystemMessages: true, supportsToolSearch: false}};
  log(`模型 ${id} · ${exact ? "Pi 精确匹配" : ref ? `估计参数取自 ${ref.id}` : "无参考，使用默认参数"}`);
  log(`pi v1.8.0 · ${model.provider}/${model.api} · reasoning=${model.reasoning} · input=${model.input.join(",")} · contextWindow=${model.contextWindow} · maxTokens=${model.maxTokens} · thinkingLevel=off · thinkingLevelMap=${JSON.stringify(model.thinkingLevelMap ?? {})}`);
  log(`目录 compat=${JSON.stringify(base.compat ?? {})}；实验 compat=${JSON.stringify(model.compat)}`);

  let marker, toolCalls = 0, requests = 0, completed = 0, replayMatched = false;
  const agent = new Agent({
    initialState: {model, thinkingLevel: "off", systemPrompt: "Follow the user's test instructions exactly.",
      tools: [{name: "codemode", label: "Code Mode", description: "Run a local async JavaScript snippet. The only tool is tools.read_probe(), which returns a string. Return that string from your script.",
        parameters: {type: "object", properties: {code: {type: "string"}}, required: ["code"], additionalProperties: false},
        execute: async (_callId, {code}) => {
          toolCalls++;
          log(`工具：收到 codemode({code: string})；参数 ${code.length} 字符`);
          const result = await execute(code);
          log(`Worker：${result.ok ? "portable QuickJS 调用 read_probe 成功，返回随机测试码" : "失败 / " + result.kind}`);
          if (result.ok) marker = result.marker;
          return {content: [{type: "text", text: marker ?? "Code Mode probe failed."}], details: undefined, isError: !result.ok};
        }}]},
    identity: {attribution: {name: "Pi Browser Agent — Code Mode Prototype", url: "https://github.com/imagebuilder1837/pi-browser-agent"}},
    streamFn: (m, context, options) => models.streamSimple(m, context, {...options, apiKey: access,
      timeoutMs: 90000, maxRetries: 0, cacheRetention: "none", fetch: async (target, init) => {
        if (String(target) !== "https://api.openai.com/v1/responses") throw new Error("unexpected endpoint");
        const payload = JSON.parse(init.body);
        const n = ++requests;
        log(`请求 ${n}（实际发出）: ${traceShape(payload)}`);
        if (n === 1 && payload.input.some(x => x.type === "function_call_output")) throw new Error("unexpected initial tool output");
        if (n === 2) {
          const output = payload.input.find(x => x.type === "function_call_output");
          const call = payload.input.find(x => x.type === "function_call" && x.name === "codemode");
          replayMatched = !!(marker && output?.output === marker && output.call_id === call?.call_id);
          log(`回送：function_call_output 值和 call_id ${replayMatched ? "匹配" : "不匹配"}`);
        }
        const response = await transport(target, {...init, credentials: "omit", cache: "no-store", redirect: "error"});
        if (!response.ok) {
          const {error} = await response.clone().json().catch(() => ({}));
          const code = /^[a-z][a-z0-9_]{1,60}$/.test(error?.code ?? "") ? error.code : "unknown";
          const param = /^[a-z][a-z0-9_.\[\]]{1,80}$/.test(error?.param ?? "") ? ` (${error.param})` : "";
          log(`接口拒绝：HTTP ${response.status} / ${code}${param}`);
        }
        return response;
      }}),
    onPayload: (body) => {
      const system = body.input.some(x => x.role === "system");
      if (!system) return;
      log(`Pi 原始指令为 system；经 onPayload 改为 developer`);
      return {...body, input: body.input.map(x => x.role === "system" ? {...x, role: "developer"} : x)};
    },
    onResponse: response => log(`响应 ${requests}：HTTP ${response.status}`),
    onProviderStreamEvent: event => {
      if (["response.completed", "response.failed", "response.incomplete", "error"].includes(event.type)) {
        if (event.type === "response.completed") completed++;
        log(`流 ${requests}：${event.type}`);
      }
    },
    beforeToolCall: () => requests !== 1 || toolCalls > 0 ? {block: true, reason: "One tool call per probe", terminate: true} : undefined,
    finishTurn: () => requests >= 2 ? {action: "end"} : undefined,
    toolExecution: "sequential",
  });
  await agent.prompt("Call codemode exactly once with code: return await tools.read_probe(); Then reply with only the value the tool returned, verbatim. Do not guess a value.");
  const last = agent.state.messages.findLast(m => m.role === "assistant");
  const matchingAnswer = !!(marker && last?.stopReason === "stop" && last.content.filter(x => x.type === "text")
    .map(x => x.text).join("").trim() === marker);
  const passed = requests === 2 && toolCalls === 1 && completed === 2 && replayMatched && matchingAnswer;
  log(`最终回答：${matchingAnswer ? "与工具随机码逐字一致" : `未匹配（${last?.stopReason ?? "无模型回答"}）`}`);
  log(passed ? "通过：工具调用 → Worker 执行 → 回送 → 最终回答" : "未通过：请按上面的最后成功阶段定位");
}

// Only used by the explicitly labeled offline preflight. No OpenAI call occurs.
export async function fixture(_url, init) {
  const body = JSON.parse(init.body);
  const replay = body.input.find(x => x.type === "function_call_output");
  const item = replay ? {type: "message", role: "assistant", id: "msg_fixture", status: "completed",
    content: [{type: "output_text", text: replay.output, annotations: []}]} :
    {type: "function_call", name: "codemode", id: "fc_fixture", call_id: "call_fixture", status: "completed",
      arguments: JSON.stringify({code: "return await tools.read_probe();"})};
  const events = [
    {type: "response.output_item.added", output_index: 0, item: {...item, status: "in_progress", ...(replay ? {content: []} : {arguments: ""})}},
    {type: "response.output_item.done", output_index: 0, item},
    {type: "response.completed", response: {id: "resp_fixture", status: "completed", output: [item]}},
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {headers: {"Content-Type": "text/event-stream"}});
}
