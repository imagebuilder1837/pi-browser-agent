// Throwaway: restart/rotation experiment, not a production credential store.
import { createRemoteJWKSet, jwtVerify } from "./jose.js";
import {provider, Stop, terminalCodes, timestamp} from "./renewal.js";

const $ = id => document.getElementById(id);
const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const jwks = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
const planScope = "chatgpt.tokens.use.direct";
const state = {};
let pending;
let connected = false;
let saved = false;
let busy = true;
let refreshPosts = 0;
const modelCache = "prototype-renewal-models";
const chatgpt = provider("real-chatgpt", refresh, show);

function show(label, value) {
  state[label] = value;
  $("live-status").textContent = Object.entries(state).map(([k, v]) => k + "：" + v).join("\n");
}
function controls() {
  $("sign-in").disabled = busy || !!pending || saved;
  $("cancel").disabled = !pending;
  $("model").disabled = $("infer").disabled = $("dual").disabled = busy || !connected || !$("model").length;
  $("models").disabled = busy || !connected;
  $("revoke").disabled = busy || !saved;
}
function describe(record, label) {
  saved = !!record;
  connected = !!record?.access;
  show(label, !record ? "无实验凭据" : record.terminal ? "需要重新登录：" + record.terminal
    : "IndexedDB 第 " + record.generation + " 代；自然过期 " + timestamp(record.expiresAt) +
      "；最早测试时间 " + timestamp(Math.max(record.expiresAt, record.earliestAt || 0)));
}
function random() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}
function b64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function hostId() {
  const key = "prototype-host-id";
  const id = localStorage.getItem(key) ?? ("urn:uuid:" + crypto.randomUUID());
  localStorage.setItem(key, id); // Stable installation ID, not a credential.
  return id;
}

async function request(url, options, timeout = 30000) {
  return fetch(url, {
    credentials: "omit", cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(timeout), ...options,
  });
}
function form(fields) {
  return {method: "POST", body: new URLSearchParams(fields)};
}
const knownErrors = new Set([
  "access_denied", "invalid_authorize_request", "invalid_client", "invalid_grant", "invalid_request",
  "invalid_scope", "unauthorized_client", "unsupported_grant_type", "model_not_found",
  "subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable",
]);
function safeCode(code) {
  return knownErrors.has(code) ? " / " + code : "";
}
async function errorCode(response) {
  const json = await response.json().catch(() => null);
  const error = json?.error;
  return typeof error === "string" ? error : error?.code;
}
async function badStatus(response) {
  return "HTTP " + response.status + safeCode(await errorCode(response));
}

function credential(tokens, receivedAt, previous) {
  if (typeof tokens.access_token !== "string" || !tokens.access_token
      || typeof tokens.refresh_token !== "string" || !tokens.refresh_token
      || tokens.token_type?.toLowerCase() !== "bearer"
      || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) throw new Stop("响应凭据字段不完整");
  if (previous && (tokens.refresh_token === previous.refresh || tokens.access_token === previous.access)) {
    throw new Stop("未收到两种替换令牌；本轮不记为轮换成功");
  }
  const scope = tokens.scope ?? previous?.scope;
  if (typeof scope !== "string" || !scope.split(/\s+/).includes(planScope)) throw new Stop("缺少订阅用量权限");
  const earliest = tokens.earliest_refresh_at;
  const earliestAt = typeof earliest === "number" ? earliest * 1000 : Date.parse(earliest);
  // Starting the server-reported lifetime at receipt waits slightly past issuance + lifetime.
  const expiresAt = receivedAt + tokens.expires_in * 1000;
  return {access: tokens.access_token, refresh: tokens.refresh_token, scope, expiresAt,
    earliestAt: Number.isFinite(earliestAt) ? earliestAt : 0};
}
async function refresh(current) {
  show("本页刷新 POST", ++refreshPosts);
  const response = await request(issuer + "/api/accounts/oauth/token", form({
    grant_type: "refresh_token", client_id: current.clientId, refresh_token: current.refresh, resource,
  }));
  if (!response.ok) {
    const code = await errorCode(response);
    const failure = "HTTP " + response.status + (terminalCodes.has(code) ? " / " + code : safeCode(code));
    show("刷新响应", failure);
    return {code, failure: failure + "；未替换本地记录"};
  }
  const receivedAt = Date.now();
  const next = credential(await response.json(), receivedAt, current);
  show("刷新响应", "HTTP " + response.status + "；收到不同的访问与刷新令牌，等待写入");
  return next;
}

function stopWaiting() {
  const attempt = pending;
  pending = undefined;
  clearTimeout(attempt?.timer);
  controls();
  return attempt;
}
function abandon(message) {
  const attempt = stopWaiting();
  if (!attempt) return;
  void chrome.tabs.remove(attempt.tabId).catch(() => {});
  show("回调", message);
}

$("sign-in").onclick = async () => {
  $("sign-in").disabled = true;
  show("授权", "正在打开 OpenAI 登录页");
  try {
    const {id: tabId} = await chrome.tabs.create({url: "about:blank", active: true});
    const port = 49152 + (crypto.getRandomValues(new Uint16Array(1))[0] & 16383);
    const redirect = "http://127.0.0.1:" + port + "/auth/callback";
    const verifier = random(), state = random(), nonce = random();
    pending = {
      tabId, redirect, verifier, state, nonce,
      timer: setTimeout(() => abandon("5 分钟内未收到匹配的回调"), 300000),
    };
    controls();
    const authorize = new URL(issuer + "/api/accounts/authorize");
    authorize.search = new URLSearchParams({
      client_id: "dynamic_agent_client",
      agent_name_hint: "Pi Browser Agent — Renewal Prototype",
      ext_agent_host_id: hostId(),
      response_type: "code",
      redirect_uri: redirect,
      scope: "openid profile email offline_access resource.invoke " + planScope,
      resource, state, nonce,
      code_challenge_method: "S256",
      code_challenge: b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))),
    });
    if (pending?.tabId === tabId) {
      await chrome.tabs.update(tabId, {url: authorize.href});
      show("授权", "已在专用标签页打开 OpenAI；请在该页确认授权");
    }
  } catch {
    if (pending) abandon("未启动");
    show("授权", "无法打开登录标签页");
    controls();
  }
};

$("cancel").onclick = () => abandon("已取消");
chrome.tabs.onRemoved.addListener(id => {
  if (id === pending?.tabId) {
    stopWaiting();
    show("回调", "登录标签页已关闭");
  }
});
chrome.tabs.onUpdated.addListener((id, {url}) => {
  if (pending?.tabId !== id || !url) return;
  const candidate = new URL(url);
  if (candidate.origin + candidate.pathname !== pending.redirect || candidate.hash
      || candidate.username || candidate.password) return;
  const params = candidate.searchParams;
  const one = name => params.getAll(name).length === 1 ? params.get(name) : null;
  if (one("state") !== pending.state) {
    show("回调", "state 不匹配，已忽略");
    return;
  }
  const attempt = stopWaiting();
  const error = params.has("error");
  const code = one("code");
  const clientId = one("client_id");
  void chrome.tabs.remove(id).catch(() => {});
  if (error) {
    show("回调", "OAuth 拒绝" + safeCode(one("error")));
  } else if (!code || !/^[a-zA-Z0-9_-]{5,256}$/.test(clientId ?? "") || clientId === "dynamic_agent_client") {
    show("回调", "缺少唯一的授权码或已分配的 client_id");
  } else {
    show("回调", "专用标签页、URI 和 state 已匹配");
    void connect(attempt, code, clientId);
  }
});

async function connect(attempt, code, clientId) {
  let step = "令牌交换";
  let tokens;
  busy = true;
  controls();
  try {
    show(step, "进行中");
    const r = await request(issuer + "/api/accounts/oauth/token", form({
      grant_type: "authorization_code", client_id: clientId, code,
      code_verifier: attempt.verifier, redirect_uri: attempt.redirect, resource,
    }));
    if (!r.ok) {
      show(step, await badStatus(r));
      return;
    }
    const receivedAt = Date.now();
    tokens = await r.json();
    if (typeof tokens.id_token !== "string" || typeof tokens.access_token !== "string"
        || tokens.token_type?.toLowerCase() !== "bearer") {
      show(step, "响应缺少 ID token 或 Bearer access token");
      return;
    }
    show(step, "成功");
    step = "身份校验";
    show(step, "验证 OpenAI 签名与声明");
    const {payload} = await jwtVerify(tokens.id_token, jwks, {
      issuer, audience: clientId, algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sub", "nonce"], clockTolerance: 5,
    });
    if (payload.nonce !== attempt.nonce || typeof payload.sub !== "string" || !payload.sub
        || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)
        || (payload.azp !== undefined && payload.azp !== clientId)) {
      show(step, "nonce、sub 或授权方不匹配");
      return;
    }
    show(step, "签名、issuer、audience、有效期和 nonce 已验证");
    step = "订阅授权";
    if (!String(tokens.scope ?? "").split(/\s+/).includes(planScope)) {
      show(step, "未获得 " + planScope);
      return;
    }
    show(step, "已获得 " + planScope);
    step = "首次保存";
    await chatgpt.seed({...credential(tokens, receivedAt), clientId});
    tokens = undefined;
    describe(await chatgpt.read(), step);
    await loadModels();
  } catch (error) {
    show(step, error instanceof Stop ? error.message : "失败（网络、超时、存储或数据校验）");
  } finally {
    if (tokens?.refresh_token) await revoke(tokens.refresh_token, clientId).catch(() => {});
    busy = false;
    controls();
  }
}

function api(access, path, options = {}) {
  return request(resource + path, {
    ...options, headers: {Authorization: "Bearer " + access, ...options.headers},
  }, 120000);
}

function setModels(entries) {
  $("model").replaceChildren(...entries.map(({slug, display_name}) => new Option(display_name || slug, slug)));
}

async function loadModels() {
  show("模型目录", "正在请求 GET /v1/models");
  try {
    const {access} = await chatgpt.token();
    const response = await api(access, "/models");
    if (!response.ok) {
      show("模型目录", await badStatus(response));
      return;
    }
    const models = (await response.json()).models;
    if (!Array.isArray(models)) throw new Stop("未返回预期模型目录");
    const entries = models.filter(model => model?.visibility === "list" && typeof model.slug === "string" && model.slug)
      .map(({slug, display_name}) => ({slug, display_name}));
    localStorage.setItem(modelCache, JSON.stringify(entries));
    setModels(entries);
    show("模型目录", entries.length ? "已加载 " + entries.length + " 个模型" : "没有可选模型");
  } catch (error) {
    show("模型目录", error instanceof Stop ? error.message : "请求或存储失败");
  }
}

async function batch(count) {
  const model = $("model").value;
  if (!connected || busy || !model) return;
  busy = true;
  controls();
  const start = refreshPosts;
  if (count === 1) show("请求 2", "本轮未发起");
  await Promise.all(Array.from({length: count}, (_, i) => infer(model, "请求 " + (i + 1))));
  show("本轮刷新 POST", refreshPosts - start);
  try { describe(await chatgpt.read(), "当前磁盘记录"); }
  catch { show("当前磁盘记录", "读取失败"); }
  busy = false;
  controls();
}

$("infer").onclick = () => batch(1);
$("dual").onclick = () => batch(2);
$("models").onclick = async () => {
  busy = true;
  controls();
  await loadModels();
  try { describe(await chatgpt.read(), "当前磁盘记录"); }
  catch { show("当前磁盘记录", "读取失败"); }
  busy = false;
  controls();
};

async function infer(model, label) {
  show(label, "等待可用凭据");
  let credentialNote = "";
  try {
    const {access, generation} = await chatgpt.token();
    credentialNote = "使用第 " + generation + " 代；";
    show(label, credentialNote + "正在请求流式推理");
    const response = await api(access, "/responses", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        model, input: [{role: "user", content: "Say exactly: Hello, world!"}],
        store: false, stream: true,
      }),
    });
    if (!response.ok) {
      show(label, credentialNote + await badStatus(response));
      return;
    }
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let end;
      while ((end = /\r?\n\r?\n/.exec(buffer))) {
        const data = buffer.slice(0, end.index).split(/\r?\n/)
          .filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        buffer = buffer.slice(end.index + end[0].length);
        if (!data || data === "[DONE]") continue;
        const event = JSON.parse(data);
        if (event.type === "response.completed") {
          show(label, credentialNote + "成功：收到 response.completed");
          return;
        }
        if (["response.failed", "response.incomplete", "error"].includes(event.type)) {
          show(label, credentialNote + event.type + safeCode(event.response?.error?.code ?? event.code));
          return;
        }
      }
    }
    show(label, credentialNote + "流已关闭，未收到 response.completed");
  } catch (error) {
    show(label, credentialNote + (error instanceof Stop ? error.message : "刷新、写入或请求失败"));
  }
}

async function revoke(refresh, clientId) {
  return (await request(issuer + "/api/accounts/oauth/revoke", form({
    token: refresh, token_type_hint: "refresh_token", client_id: clientId,
  }))).ok;
}

$("revoke").onclick = async () => {
  if (busy) return;
  busy = true;
  controls();
  try {
    const result = await chatgpt.clear(({refresh, clientId}) => revoke(refresh, clientId).catch(() => false));
    describe(undefined, "当前磁盘记录");
    localStorage.removeItem(modelCache);
    setModels([]);
    show("清理", (result ? "已撤销" : "远端撤销未确认") + "；本地凭据已清空");
  } catch {
    show("清理", "本地清理失败");
  } finally {
    busy = false;
    controls();
  }
};

async function initialize() {
  show("本页打开", timestamp(Date.now()));
  show("本页刷新 POST", refreshPosts);
  try {
    describe(await chatgpt.read(), "启动时恢复");
    if (connected) setModels(JSON.parse(localStorage.getItem(modelCache) ?? "[]"));
  } catch {
    show("启动时恢复", "读取失败");
    saved = true; // Do not overwrite state when the disk read failed.
  }
  busy = false;
  controls();
}
void initialize();
