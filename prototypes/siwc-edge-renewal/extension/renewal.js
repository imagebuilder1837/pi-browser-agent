// Throwaway: IndexedDB rotation and refresh arbitration for one Provider.
let database;
function open() {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("PROTOTYPE-wipe-me-renewal", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("records");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function record(key, value) {
  const db = await open();
  const read = value === undefined;
  const tx = read ? db.transaction("records") : db.transaction("records", "readwrite", {durability: "strict"});
  const store = tx.objectStore("records");
  const request = read ? store.get(key) : value === null ? store.delete(key) : store.put(value, key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

export {record};

export const terminalCodes = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
  "refresh_token_invalidated", "refresh_token_reused",
]);

export class Stop extends Error {}

export function provider(key, exchange, show, beforeCommit) {
  const locked = work => navigator.locks.request("prototype-refresh:" + key, work);
  let resolving;

  return {
    read: () => record(key),
    seed: initial => locked(async () => {
      if (await record(key)) throw new Stop("磁盘已有实验记录；不会覆盖");
      await record(key, {...initial, generation: 0});
    }),
    clear: revoke => locked(async () => {
      const current = await record(key);
      await record(key, null);
      return current?.refresh ? await revoke(current) : null;
    }),
    token: () => resolving ??= locked(async () => {
      const current = await record(key);
      if (!current?.access) throw new Stop(current?.terminal ? "需要重新登录：" + current.terminal : "没有已保存的授权");
      const now = Date.now();
      if (now < current.expiresAt) {
        show("凭据来源", "仍在有效期内：使用已保存的第 " + current.generation + " 代");
        return current;
      }
      if (now < current.earliestAt) throw new Stop("已过期；等待服务端允许刷新：" + timestamp(current.earliestAt));
      show("刷新触发", "访问令牌已过期；第 " + current.generation + " 代 → " + timestamp(now));
      const next = await exchange(current);
      if (terminalCodes.has(next.code)) {
        await record(key, {clientId: current.clientId, generation: current.generation, terminal: next.code});
        throw new Stop("需要重新登录：" + next.code + "；已清除失效令牌");
      }
      if (!next.access) throw new Stop(next.failure ?? "刷新响应不可用；未替换本地记录");
      const replacement = {...next, clientId: current.clientId, generation: current.generation + 1};
      if (beforeCommit) await beforeCommit();
      await record(key, replacement);
      show("轮换提交", "IndexedDB 已提交第 " + replacement.generation + " 代：" + timestamp(Date.now()));
      return replacement;
    }).finally(() => { resolving = undefined; }),
  };
}

export const timestamp = ms => new Date(ms).toLocaleString("zh-CN", {hour12: false});
