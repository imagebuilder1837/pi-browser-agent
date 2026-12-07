import { all } from "./db.js";

const $ = (id) => document.getElementById(id);
const panel = crypto.randomUUID();
const short = (id) => id?.slice(0, 8) ?? "—";
const draft = $("draft");
let current;
let composing = false;
let lost = false;
const channel = new BroadcastChannel("pi-reconnect-progress");
const status = (value) => { $("status").textContent = value; };
const showErrors = (fn) => async (...args) => {
  try { await fn(...args); } catch (error) { status(String(error)); }
};

function render(data) {
  if (lost) return;
  current = data;
  $("identity").textContent = `本次侧栏 ${short(panel)} · Offscreen ${short(data.host)}`;
  $("runs").replaceChildren(...data.sessions.map((row) => {
    const card = document.createElement("article");
    const run = row.run;
    const rows = document.createElement("dl");
    const add = (label, value) => {
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = label;
      dd.textContent = value;
      rows.append(dt, dd);
    };
    add("会话", row.name);
    add("运行 / Worker", run ? `${short(run.id)} / ${short(run.worker)}` : "—");
    add("进度 / 沙箱标记", run ? `${run.status} · ${run.step}/${run.limit} · ${run.token ?? "—"}` : "尚未运行");
    if (run?.result) add("工具结果", run.result === "unknown" ? "未知" : JSON.stringify(run.result));
    add("待发送", row.queue.map((item) => `${item.kind}: ${item.text}`).join("；") || "—");
    add("待检查／重发", row.review.map((item) => item.text).join("；") || "—");
    add("已提交的 store", JSON.stringify(row.saved));
    card.append(rows);
    return card;
  }));
}

channel.onmessage = ({ data }) => render(data);

async function send(to, kind, extra = {}) {
  const result = await chrome.runtime.sendMessage({ to, kind, panel, ...extra });
  if (!result || result.error) throw new Error(result?.error ?? "后台未响应，请点「连接」");
  return result;
}
const mark = (event, details = {}) => send("sw", "mark", { event, details });
const offscreen = async (kind, extra) => {
  if (lost) throw new Error("先点「连接」");
  const result = await send("offscreen", kind, { session: $("session").value, ...extra });
  render(result);
  return result;
};

async function attach() {
  lost = true;
  const attached = await send("sw", "attach");
  lost = false;
  const { host, sessions } = await offscreen("snapshot");
  const state = sessions.map(({ name, run }) => ({ name, run }));
  await mark("panel.snapshot", { host, state });
  status(`已连接。存在 ${attached.panels} 个本原型侧栏文档。`);
}
$("attach").onclick = showErrors(attach);

for (const button of document.querySelectorAll("[data-start]")) {
  button.onclick = showErrors(async () => {
    await offscreen("start", { session: button.dataset.start });
    status(`会话 ${button.dataset.start} 已启动`);
  });
}
$("stop").onclick = showErrors(async () => { await offscreen("stop"); status("已请求停止所选运行"); });

$("mark-close").onclick = showErrors(async () => {
  await mark("operator.about-to-close-panel", {
    host: current?.host, state: current?.sessions.map(({ name, run }) => ({ name, run })),
  });
  status("已标记：现在点 Edge 侧栏顶部 ×");
});
$("drop").onclick = showErrors(async () => {
  lost = true;
  try {
    await send("sw", "drop");
  } catch (error) {
    lost = false;
    throw error;
  }
  current = undefined;
  $("identity").textContent = `侧栏 ${short(panel)} · Offscreen 已关闭（上下文=0）`;
  $("runs").replaceChildren();
  status("现在点「连接／重新加载保存记录」创建新 Offscreen。");
});

for (const [event, active] of [["compositionstart", true], ["compositionend", false]]) {
  draft.addEventListener(event, showErrors(async () => {
    composing = active;
    await mark(`keyboard.${event}`);
  }));
}
$("mark-ime").onclick = showErrors(async () => {
  const row = current?.sessions.find(({ name }) => name === $("session").value);
  await mark("operator.ime-draft", { draft: draft.value, queue: row?.queue, session: row?.name });
  status(`已记录 IME 草稿：「${draft.value}」`);
});
draft.addEventListener("keydown", showErrors(async (event) => {
  const enter = event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";
  const recall = event.altKey && event.code === "KeyQ";
  if (!enter && !recall) return;
  const ime = composing || event.isComposing || event.keyCode === 229;
  const route = ime ? "ime-pass-through" : recall ? "recall" : event.altKey ? "Follow-up" : "Steering";
  const details = { key: event.key, code: event.code, alt: event.altKey, isComposing: event.isComposing,
    imeActive: composing, keyCode: event.keyCode, trusted: event.isTrusted, route };
  if (!ime && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.repeat && (recall || event.key === "Enter")) {
    event.preventDefault();
    if (recall) {
      const { recalled } = await offscreen("recall");
      draft.value = [draft.value, ...recalled].filter(Boolean).join("\n");
      details.draftAfter = draft.value;
    } else if (draft.value.trim()) {
      const text = draft.value;
      await offscreen("queue", { route, text });
      if (draft.value === text) draft.value = "";
    }
  }
  await mark("keyboard.keydown", details);
}));

$("export").onclick = showErrors(async () => {
  const full = await navigator.userAgentData?.getHighEntropyValues(["fullVersionList"]);
  const data = { edge: full?.fullVersionList?.find(({ brand }) => brand === "Microsoft Edge")?.version,
    userAgent: navigator.userAgent, sessions: await all("sessions"), trace: await all("trace") };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "pi-edge-reconnect-evidence.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  status("已导出实测 JSON，可从 Edge 下载记录查看位置。");
});

void showErrors(attach)();
