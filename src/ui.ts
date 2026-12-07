import { serviceWorker, type Snapshot } from './extension-messages.ts';

const en = {
  settings: 'Settings', chooseModel: 'Model',
  connecting: 'Connecting to Pi Browser Agent…', unavailable: 'The extension connection ended. Reopen this page to connect.',
  modelsLoading: 'Loading subscription models…', modelsNeeded: 'Connect a subscription or configure a custom Provider in Settings.',
  prompt: 'Message', start: 'Run', stop: 'Stop', running: 'Running…', stopping: 'Stopping…', stopped: 'Stopped.',
  completed: 'Completed.', failed: 'The Run failed. Check the selected model and its Provider, then try again.',
};
const zh: typeof en = {
  settings: '设置', chooseModel: '模型',
  connecting: '正在连接 Pi Browser Agent…', unavailable: '扩展连接已结束。请重新打开页面连接。',
  modelsLoading: '正在加载订阅模型…', modelsNeeded: '请在设置中连接订阅或配置自定义 Provider。',
  prompt: '消息', start: '运行', stop: '停止', running: '正在运行…', stopping: '正在停止…', stopped: '已停止。',
  completed: '已完成。', failed: '运行失败。请检查所选模型及其 Provider 后重试。'
};
export const chinese = /^zh\b/i.test(chrome.i18n.getUILanguage());
export const text = chinese ? zh : en;
document.documentElement.lang = chinese ? 'zh-CN' : 'en';
for (const element of document.querySelectorAll<HTMLElement>('[data-text]')) {
  element.textContent = text[element.dataset.text as keyof typeof text];
}

export function element<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

export async function connect<T = Snapshot>(name: string, render: (snapshot?: T) => void) {
  try {
    await serviceWorker({ kind: 'ensure-offscreen' });
    const port = chrome.runtime.connect({ name });
    port.onMessage.addListener(render);
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      render();
    });
    return port;
  } catch { render(); }
}
