// Throwaway: one fresh registration, with no persistent credentials.
import { createRemoteJWKSet, jwtVerify } from "./jose.js";
import { fixture, knownModel, runProbe } from "./roundtrip.js";

const $ = id => document.getElementById(id);
const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const jwks = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
const planScope = "chatgpt.tokens.use.direct";
const state = {};
let pending;
let session;
let busy = false;

function show(label, value) {
  state[label] = value;
  $("live-status").textContent = Object.entries(state).map(([k, v]) => k + "：" + v).join("\n");
}
function controls() {
  $("cancel").disabled = !pending;
  $("sign-in").disabled = busy || !!pending || !!session;
  $("preflight").disabled = busy || !!pending;
  $("model").disabled = $("infer").disabled = busy || !session?.hasModels;
  $("revoke").disabled = busy || !session;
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
async function badStatus(response) {
  const json = await response.json().catch(() => null);
  const error = json?.error;
  return "HTTP " + response.status + safeCode(typeof error === "string" ? error : error?.code);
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
      agent_name_hint: "Pi Browser Agent — Code Mode Prototype",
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
  if (!attempt) return;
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
    session = {access: tokens.access_token, refresh: tokens.refresh_token, clientId, hasModels: false};
    tokens = undefined;

    step = "模型目录";
    show(step, "正在请求 GET /v1/models");
    const models = await api("/models");
    if (!models.ok) {
      show(step, await badStatus(models));
      return;
    }
    const entries = (await models.json()).models;
    if (!Array.isArray(entries)) {
      show(step, "未返回预期的订阅模型目录");
      return;
    }
    for (const model of entries) {
      if (model?.visibility === "list" && typeof model.slug === "string" && model.slug) {
        $("model").add(new Option(model.display_name || model.slug, model.slug));
      }
    }
    session.hasModels = $("model").length > 0;
    const ids = Array.from($("model").options, option => option.value);
    const preferred = ["gpt-6-luna", "gpt-6.1-sol"].find(id => ids.includes(id) && knownModel(id)) ?? ids.find(id => knownModel(id)?.compat?.supportsAdditionalTools) ?? ids.find(knownModel);
    if (preferred) $("model").value = preferred;
    show(step, session.hasModels ? "已加载 " + $("model").length + " 个模型；请选择并验证工具往返" : "没有可选模型");
  } catch {
    show(step, "失败（网络、超时或数据校验）");
  } finally {
    if (tokens?.refresh_token) await revoke(tokens.refresh_token, clientId).catch(() => {});
    busy = false;
    controls();
  }
}

function api(path, options = {}) {
  return request(resource + path, {
    ...options, headers: {Authorization: "Bearer " + session.access, ...options.headers},
  }, 120000);
}

async function probe(preflight) {
  if (busy || pending || (!preflight && !session?.hasModels)) return;
  busy = true;
  controls();
  $("output").hidden = false;
  $("output").textContent = "";
  const log = line => { $("output").textContent += line + "\n"; };
  log(preflight ? "本地预检：模拟 Responses SSE，不发真实订阅请求" : "真实订阅：api.openai.com");
  const id = preflight ? "gpt-6-luna" : $("model").value;
  try {
    await runProbe({id, accountIds: preflight ? [id] : Array.from($("model").options, option => option.value),
      access: preflight ? "local-fixture-not-a-credential" : session.access, log,
      transport: preflight ? fixture : undefined});
  } catch {
    log("原型未完成（启动、传输或运行异常）");
  } finally {
    busy = false;
    controls();
  }
}
$("infer").onclick = () => probe(false);
$("preflight").onclick = () => probe(true);

async function revoke(refresh, clientId) {
  return (await request(issuer + "/api/accounts/oauth/revoke", form({
    token: refresh, token_type_hint: "refresh_token", client_id: clientId,
  }))).ok;
}

$("revoke").onclick = async () => {
  if (!session || busy) return;
  const {refresh, clientId} = session;
  session = undefined;
  $("model").replaceChildren();
  busy = true;
  controls();
  show("清理", "内存会话已清空");
  try {
    if (refresh) show("清理", await revoke(refresh, clientId) ? "已撤销；内存会话已清空" : "撤销未确认；内存会话已清空");
  } catch {
    show("清理", "撤销未确认；内存会话已清空");
  } finally {
    busy = false;
    controls();
  }
};
