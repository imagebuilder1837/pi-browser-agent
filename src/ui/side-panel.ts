import { createPanelController, type PanelState } from './panel-controller.ts';
import { panelPort, type PanelMessage } from '../extension-messages.ts';
import { modelKey } from '../providers/model-options.ts';
import type { ModelRequestError } from '../session/run.ts';
import { subscriptionText } from './subscription-text.ts';
import { chinese, connect, element, text } from './ui.ts';

const labels = chinese ? {
  sessions: '会话', create: '新会话', unnamed: '会话', you: '你', assistant: '助手',
  interrupted: '运行已中断。', unavailableModel: '不可用', review: '待检查／重发', toDraft: '带回草稿',
  contextWindow: '上下文窗口', maxTokens: '最大输出令牌数', estimatedModel: '未知模型，使用估计参数，建议手动设置。',
  waiting: '待发送', taken: 'Pi 已接手', returning: '待交回', steering: 'Steering（引导）', 'follow-up': 'Follow-up（后续）',
  intent: '待执行', started: '正在执行', succeeded: '已成功', error: '失败', unknown: '结果未知', 'not-executed': '未执行',
  rejected: '会话状态已变化，或所选模型不可用。请重试。', storageFailed: '无法保存或读取会话或草稿。',
  'model-http': (status: number) => `模型请求失败（HTTP ${status}）。`, 'model-network': '无法完成模型网络请求。',
  'model-response': '无法处理模型响应。', 'subscription-unavailable': '此请求的订阅授权不可用。',
} : {
  sessions: 'Session', create: 'New session', unnamed: 'Session', you: 'You', assistant: 'Assistant',
  interrupted: 'Run interrupted.', unavailableModel: 'Unavailable', review: 'Review / resend', toDraft: 'Return to draft',
  contextWindow: 'Context window', maxTokens: 'Max output tokens', estimatedModel: 'Unknown model. Parameters are estimated; consider setting them manually.',
  waiting: 'Queued', taken: 'Taken by Pi', returning: 'Returning to draft', steering: 'Steering', 'follow-up': 'Follow-up',
  intent: 'Waiting to execute', started: 'Executing', succeeded: 'Succeeded', error: 'Failed', unknown: 'Result unknown', 'not-executed': 'Not executed',
  rejected: 'The session changed, or the selected model is unavailable. Try again.', storageFailed: 'Unable to save or load the session or draft.',
  'model-http': (status: number) => `The model request failed (HTTP ${status}).`, 'model-network': 'Unable to complete the model network request.',
  'model-response': 'Unable to process the model response.', 'subscription-unavailable': 'Subscription authorization is unavailable for this request.',
};
const sessions = element<HTMLSelectElement>('session');
const create = element<HTMLButtonElement>('new-session');
const models = element<HTMLSelectElement>('model');
const modelDetails = element('model-details');
const prompt = element<HTMLTextAreaElement>('prompt');
const start = element<HTMLButtonElement>('start');
const stop = element<HTMLButtonElement>('stop');
const steering = element<HTMLButtonElement>('steering');
const followUp = element<HTMLButtonElement>('follow-up');
const recall = element<HTMLButtonElement>('recall');
const status = element('status');
const output = element('output');
const queue = element('queue');
const problem = element('problem');
status.textContent = text.connecting;
element('session-label').textContent = labels.sessions;
create.textContent = labels.create;
steering.textContent = labels.steering;
followUp.textContent = labels['follow-up'];
recall.textContent = `${labels.toDraft} (Alt+Q)`;

let storageKey: string;
let windowId: number;
let composing = false;
let editSelection: [number, number] | undefined;

const panel = createPanelController({
  async load() {
    const saved = await chrome.storage.session.get<Record<string, PanelState | undefined>>(storageKey);
    return saved[storageKey];
  },
  save: state => chrome.storage.session.set({ [storageKey]: state }),
  problem(reason) { problem.textContent = !reason ? '' : reason === 'command-rejected' ? labels.rejected : labels.storageFailed; },
  changed(scope) {
    if (scope === 'session') return renderSession();
    if (scope === 'unavailable') status.textContent = text.unavailable;
    if (scope !== 'controls') showDraft();
    controls();
  },
});

function showDraft() {
  const { draft } = panel.view();
  if (prompt.value !== draft.text) prompt.value = draft.text;
  prompt.readOnly = draft.readOnly;
}

function controls() {
  const { current, snapshot, canWrite, creatingSession } = panel.view();
  const run = current?.run;
  const busy = run?.status === 'running' || run?.status === 'stopping';
  const selected = snapshot?.modelOptions.find(option => modelKey(option) === models.value);
  const hasInput = canWrite && Boolean(prompt.value.trim());
  sessions.disabled = !snapshot;
  create.disabled = !snapshot || creatingSession;
  models.disabled = !current || busy;
  modelDetails.textContent = selected ? `${labels.contextWindow}: ${selected.contextWindow.toLocaleString()} · ` +
    `${labels.maxTokens}: ${selected.maxTokens.toLocaleString()}${selected.estimated ? ` · ${labels.estimatedModel}` : ''}` : '';
  modelDetails.hidden = !selected;
  start.hidden = busy;
  start.disabled = !hasInput || busy || !selected;
  steering.hidden = followUp.hidden = recall.hidden = !busy;
  steering.disabled = followUp.disabled = !hasInput || run?.status !== 'running';
  recall.disabled = run?.status !== 'running' || !current?.queue.some(item => item.state === 'waiting');
  stop.disabled = run?.status !== 'running';
}

function renderSession() {
  const { current, snapshot } = panel.view();
  sessions.replaceChildren(...(snapshot?.sessions ?? []).map((item, index) => new Option(
    item.history.find(entry => entry.role === 'user')?.text.replace(/\s+/g, ' ').trim().slice(0, 72) || `${labels.unnamed} ${index + 1}`, item.id,
  )));
  if (current) sessions.value = current.id;
  const options = snapshot?.modelOptions ?? [];
  models.replaceChildren(...options.map(model => new Option(`${model.name} — ${model.providerName}` +
    (model.provider === model.providerName ? '' : ` (${model.provider})`), modelKey(model))));
  if (current?.model) {
    const selection = modelKey(current.model);
    if (!options.some(option => modelKey(option) === selection)) {
      const option = new Option(`${current.model.provider}/${current.model.id} · ${labels.unavailableModel}`, selection);
      option.disabled = true;
      models.add(option);
    }
    models.value = selection;
  }
  const run = current?.run;
  status.textContent = !snapshot ? text.unavailable : run?.status === 'interrupted' ? labels.interrupted :
    run?.status === 'failed' && run.requestError ? requestErrorText(run.requestError) :
      run ? text[run.status] : snapshot.subscription.refreshingModels ? text.modelsLoading : options.length ? '' : text.modelsNeeded;
  output.replaceChildren();
  for (const entry of current?.history ?? []) {
    if (entry.text) addLine(output, `${labels[entry.role === 'user' ? 'you' : 'assistant']}: ${entry.text}`);
    if ('tools' in entry) for (const tool of entry.tools ?? []) {
      addLine(output, `${tool.name} · ${labels[tool.status]}${'text' in tool ? `\n${tool.text}` : ''}`);
    }
  }
  if (current?.partial) addLine(output, `${labels.assistant}: ${current.partial}`);
  queue.replaceChildren();
  for (const item of current?.queue ?? []) {
    const row = addLine(queue, `${labels[item.state]} · ${labels[item.kind]}: ${item.text}`);
    if (item.state === 'review' && current) {
      const button = document.createElement('button');
      button.textContent = labels.toDraft;
      button.onclick = () => panel.returnToDraft(item.id);
      row.append(' ', button);
    }
  }
  showDraft();
  controls();
}

function requestErrorText(error: ModelRequestError) {
  const { kind } = error;
  if (kind === 'model-http') return labels[kind](error.status);
  if (kind === 'refresh-failed' || kind === 'refresh-invalid' || kind === 'storage-failed') return subscriptionText[kind];
  return labels[kind];
}

function addLine(parent: HTMLElement, content: string) {
  const line = document.createElement('p');
  line.textContent = content;
  parent.append(line);
  return line;
}

function selectedModel() {
  const selected = panel.view().snapshot?.modelOptions.find(option => modelKey(option) === models.value);
  return selected && { provider: selected.provider, id: selected.id };
}

function submit(kind: 'steering' | 'follow-up' = 'steering') {
  panel.submit(prompt.value, selectedModel(), windowId, kind);
}

element('settings').onclick = () => { void chrome.runtime.openOptionsPage().catch(() => {}); };
create.onclick = panel.createSession;
sessions.onchange = () => panel.selectSession(sessions.value);
models.addEventListener('pointerdown', panel.checkModels);
models.addEventListener('focus', panel.checkModels);
models.addEventListener('keydown', event => {
  if (!event.repeat && [' ', 'Enter', 'ArrowDown', 'ArrowUp', 'F4'].includes(event.key)) panel.checkModels();
});
models.onchange = () => panel.selectModel(selectedModel());
prompt.addEventListener('beforeinput', () => { editSelection = [prompt.selectionStart, prompt.selectionEnd]; });
prompt.addEventListener('input', event => {
  panel.edit(prompt.value, (event as InputEvent).inputType ?? '', editSelection);
  editSelection = undefined;
});
prompt.addEventListener('compositionstart', () => { composing = true; });
prompt.addEventListener('compositionend', () => { composing = false; });
prompt.onkeydown = event => {
  if (composing || event.isComposing || event.keyCode === 229 || event.shiftKey || event.ctrlKey || event.metaKey || event.repeat) return;
  if (event.altKey && event.code === 'KeyQ') {
    event.preventDefault();
    panel.recall();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const swap = panel.view().snapshot?.swapSteeringAndFollowUp ?? false;
    submit(event.altKey !== swap ? 'follow-up' : 'steering');
  }
};
start.onclick = () => submit();
steering.onclick = () => submit('steering');
followUp.onclick = () => submit('follow-up');
recall.onclick = panel.recall;
stop.onclick = panel.stop;

async function initialize() {
  const window = await chrome.windows.getCurrent();
  if (window.id === undefined) throw new Error('Side panel window is unavailable');
  windowId = window.id;
  storageKey = `side-panel:${windowId}`;
  await panel.restore();
  const port = await connect<PanelMessage>(panelPort, panel.receive);
  if (port) panel.connected({ send: command => port.postMessage(command), disconnect: () => port.disconnect() });
}
void initialize().catch(() => { problem.textContent = labels.storageFailed; panel.receive(); });
