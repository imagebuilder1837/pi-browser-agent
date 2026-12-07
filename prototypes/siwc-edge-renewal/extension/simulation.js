// Fake issuer: commits its own record before replying, never contacts OpenAI.
import {provider, record, Stop} from "./renewal.js";

const serverKey = "fixture-issuer";
const $ = id => document.getElementById(id);
const status = {};
function show(key, value) {
  status[key] = value;
  $("fixture-status").textContent = Object.entries(status).map(([k, v]) => k + "：" + v).join("\n");
}

const fixture = provider("fixture-client", async current => {
  const server = await record(serverKey);
  if (server !== current.refresh) {
    show("模拟服务端", "拒绝上一代刷新令牌");
    return {code: "invalid_grant"};
  }
  await record(serverKey, "fake-rotated");
  return {access: "fake-new-access", refresh: "fake-rotated", expiresAt: Date.now() + 3600000};
}, show, () => {
  show("模拟服务端", "已轮换；客户端已收到新令牌并暂停在写入之前。现在可以完全退出 Edge。");
  // No client write until this resolves; restart destroys the suspended page.
  return new Promise(() => {});
});

async function snapshot() {
  const client = await fixture.read();
  const server = await record(serverKey);
  show("恢复快照", client?.terminal ? "已确认需要重新登录" :
    "客户端" + (client ? "第 " + client.generation + " 代" : "无记录") +
    "；模拟服务端" + (server === "fake-rotated" ? "已轮换" : server ? "未轮换" : "无记录"));
}
async function action(work) {
  $("fixture-start").disabled = $("fixture-resume").disabled = true;
  try { await work(); }
  catch (error) { show("结果", error instanceof Stop ? error.message : "实验存储失败"); }
  finally { $("fixture-start").disabled = $("fixture-resume").disabled = false; }
}

$("fixture-start").onclick = () => action(async () => {
  await fixture.clear(async () => {});
  await record(serverKey, "fake-initial");
  await fixture.seed({clientId: "fake-client", access: "fake-expired", refresh: "fake-initial", expiresAt: 0});
  await fixture.token();
});
$("fixture-resume").onclick = () => action(async () => {
  await snapshot();
  await fixture.token();
});
snapshot().catch(() => show("恢复快照", "无法读取实验存储"));
