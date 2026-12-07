import { serviceWorker, type Snapshot } from './extension-messages.ts';

const en = {
  settings: 'Settings', chatgptSubscription: 'ChatGPT subscription', chooseModel: 'Model',
  continueWithChatGPT: 'Continue with ChatGPT', cancelSignIn: 'Cancel sign-in', loadModels: 'Load models',
  connecting: 'Connecting to Pi Browser Agent…', unavailable: 'The extension connection ended. Reopen this page to connect.',
  'signed-out': 'Sign in with ChatGPT to use your subscription.', authorizing: 'Complete authorization in the dedicated ChatGPT tab.',
  connected: 'ChatGPT subscription connected.', 'missing-usage': 'Signed in; subscription usage has not been enabled.',
  expired: 'The connection has expired. Sign in to continue.',
  'authorization-open-failed': 'Unable to open the sign-in tab.', 'authorization-closed': 'The sign-in tab was closed.',
  'authorization-cancelled': 'Sign-in cancelled.', 'authorization-timeout': 'Sign-in timed out.',
  'authorization-denied': 'Authorization declined.', 'authorization-invalid': 'The authorization response could not be verified.',
  'token-exchange-failed': 'Unable to complete the ChatGPT authorization request.',
  'identity-failed': 'Unable to verify the ChatGPT identity.', 'storage-failed': 'Unable to access the saved subscription.',
  'models-failed': 'Unable to load subscription models. Try loading them again.', 'models-empty': 'The subscription returned no listed models.',
  modelsLoading: 'Loading subscription models…', modelsNeeded: 'Connect a subscription or configure a custom Provider in Settings.',
  prompt: 'Message', start: 'Run', stop: 'Stop', running: 'Running…', stopping: 'Stopping…', stopped: 'Stopped.',
  completed: 'Completed.', failed: 'The Run failed. Check the selected model and its Provider, then try again.',
};
const zh: typeof en = {
  settings: '设置', chatgptSubscription: 'ChatGPT 订阅', chooseModel: '模型',
  continueWithChatGPT: '使用 ChatGPT 登录', cancelSignIn: '取消登录', loadModels: '加载模型',
  connecting: '正在连接 Pi Browser Agent…', unavailable: '扩展连接已结束。请重新打开页面连接。',
  'signed-out': '登录 ChatGPT 后即可使用订阅。', authorizing: '请在专用 ChatGPT 标签页完成授权。',
  connected: 'ChatGPT 订阅已连接。', 'missing-usage': '已登录，未启用订阅用量。', expired: '连接已过期。请登录后继续。',
  'authorization-open-failed': '无法打开登录标签页。', 'authorization-closed': '登录标签页已关闭。',
  'authorization-cancelled': '已取消登录。', 'authorization-timeout': '登录超时。',
  'authorization-denied': '授权被拒绝。', 'authorization-invalid': '无法验证授权响应。',
  'token-exchange-failed': '无法完成 ChatGPT 授权请求。', 'identity-failed': '无法验证 ChatGPT 身份。',
  'storage-failed': '无法访问已保存的订阅。', 'models-failed': '无法加载订阅模型。请重试。',
  'models-empty': '订阅没有返回可显示的模型。',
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
