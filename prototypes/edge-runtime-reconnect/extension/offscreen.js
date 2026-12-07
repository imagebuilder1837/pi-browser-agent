import { all, record } from "./db.js";

const host = crypto.randomUUID();
const channel = new BroadcastChannel("pi-reconnect-progress");
const rows = new Map(["A", "B"].map((name) => [name, { name, run: null, queue: [], review: [], saved: {} }]));
const workers = new Map();
const snapshot = () => ({ host, sessions: [...rows.values()] });
const publish = () => channel.postMessage(snapshot());
const save = (event, row, extra = {}) => record(event, {
  host, name: row.name, run: row.run, queue: row.queue, saved: row.saved, ...extra,
}, row);

const restored = (async () => {
  await record("offscreen.start", { host });
  for (const row of await all("sessions")) {
    if (row.run?.status === "running") {
      row.run.status = "interrupted";
      row.run.result = "unknown";
      row.review = [...row.review, ...row.queue];
      row.queue = [];
      await save("run.recovered-checkpoint", row);
    }
    rows.set(row.name, row);
  }
})();

async function start(row) {
  if (row.run?.status === "running") throw new Error("这个会话已有运行");
  const run = row.run = {
    id: crypto.randomUUID(), host, worker: crypto.randomUUID(), step: 0,
    limit: row.name === "A" ? 180 : 10, status: "running", since: Date.now(),
  };
  await save("run.started", row);
  if (run.status !== "running") return;
  const worker = new Worker("worker.js", { type: "module" });
  workers.set(row.name, worker);
  const settle = async ({ result, error }) => {
    if (workers.get(row.name) !== worker) return;
    workers.delete(row.name);
    worker.terminate();
    run.status = result?.ok ? "completed" : "failed";
    run.result = result?.ok ? result.value : error ?? result.error;
    if (result?.ok) {
      for (const key of result.storeWrites.delete) delete row.saved[key];
      Object.assign(row.saved, result.storeWrites.set);
    }
    row.review = [...row.review, ...row.queue];
    row.queue = [];
    await save("run.settled", row);
    publish();
  };
  worker.onmessage = ({ data }) => {
    if (workers.get(row.name) !== worker) return;
    if (data.step) {
      Object.assign(run, { step: data.step, token: data.token, sum: data.sum, progressedAt: Date.now() });
      if (data.step === 1 || data.step % 5 === 0) void save("run.checkpoint", row);
      publish();
    } else {
      void settle(data);
    }
  };
  worker.onerror = (event) => void settle({ error: event.message });
  worker.postMessage({ id: run.id, limit: run.limit, saved: row.saved });
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message.to !== "offscreen") return;
  (async () => {
    await restored;
    if (message.kind === "snapshot") return snapshot();
    const row = rows.get(message.session);
    if (message.kind === "start") await start(row);
    if (message.kind === "stop" && row.run?.status === "running") {
      workers.get(row.name)?.terminate();
      workers.delete(row.name);
      row.run.status = "stopped";
      row.review = [...row.review, ...row.queue];
      row.queue = [];
      await save("run.stopped", row);
    }
    if (message.kind === "queue") {
      if (row.run?.status !== "running") throw new Error("先启动这个会话的运行");
      row.queue.push({ kind: message.route, text: message.text });
      await save("input.queued", row);
    }
    let recalled;
    if (message.kind === "recall") {
      recalled = row.queue.splice(0).map((item) => item.text);
      await save("input.recalled", row, { recalled });
    }
    publish();
    return { ...snapshot(), recalled };
  })().then(respond, (error) => respond({ error: String(error) }));
  return true;
});
