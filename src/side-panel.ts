import { panelPort, type PanelCommand, type PanelMessage } from './extension-messages.ts';
import { modelKey } from './model-options.ts';
import type { ModelRequestError } from './run.ts';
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

interface Submission {
  id: string;
  sessionId: string;
  spans: [number, number][];
}
interface PanelState {
  selected?: string;
  drafts: Record<string, string>;
  submission?: Submission;
  returning: Extract<PanelMessage, { kind: 'return' }>[];
}
let state: PanelState = { drafts: {}, returning: [] };
let storageKey: string;
let windowId: number;
let pendingWrites = Promise.resolve();
let requestedSession: string | undefined;
let composing = false;
let editSelection: [number, number] | undefined;
let snapshot: Extract<PanelMessage, { kind: 'snapshot' }> | undefined;
let port: chrome.runtime.Port | undefined;

const session = () => snapshot?.sessions.find(item => item.id === state.selected) ?? snapshot?.sessions[0];
const choices = () => snapshot?.modelOptions ?? [];
const append = (draft: string, messages: { text: string }[]) => [draft, ...messages.map(item => item.text)].filter(Boolean).join('\n');

function savePanel() {
  const value = structuredClone(state);
  const write = pendingWrites.then(() => chrome.storage.session.set({ [storageKey]: value }));
  pendingWrites = write.catch(() => { problem.textContent = labels.storageFailed; });
  return write;
}

function send(command: PanelCommand) {
  if (!port) return false;
  if (command.kind !== 'check-models') problem.textContent = '';
  try { port.postMessage(command); return true; }
  catch { render(); return false; }
}

function showDraft(id = session()?.id ?? state.selected) {
  const draft = id ? state.drafts[id] ?? '' : '';
  const staged = snapshot && state.returning.filter(item => item.sessionId === id);
  const value = staged ? append(draft, staged.flatMap(item => item.messages)) : draft;
  if (prompt.value !== value) prompt.value = value;
  prompt.readOnly = Boolean(staged?.length);
}

function controls() {
  const current = session();
  const run = current?.run;
  const busy = run?.status === 'running' || run?.status === 'stopping';
  const selected = choices().find(option => modelKey(option) === models.value);
  const canWrite = Boolean(port && current && prompt.value.trim() && !state.submission && !prompt.readOnly);
  sessions.disabled = !snapshot;
  create.disabled = !snapshot || Boolean(requestedSession);
  models.disabled = !current || busy;
  modelDetails.textContent = selected ? `${labels.contextWindow}: ${selected.contextWindow.toLocaleString()} · ` +
    `${labels.maxTokens}: ${selected.maxTokens.toLocaleString()}${selected.estimated ? ` · ${labels.estimatedModel}` : ''}` : '';
  modelDetails.hidden = !selected;
  start.hidden = busy;
  start.disabled = !canWrite || busy || !selected;
  steering.hidden = followUp.hidden = recall.hidden = !busy;
  steering.disabled = followUp.disabled = !canWrite || run?.status !== 'running';
  recall.disabled = run?.status !== 'running' || !current?.queue.some(item => item.state === 'waiting');
  stop.disabled = run?.status !== 'running';
}

function submissionAccepted(submission: Submission) {
  let draft = state.drafts[submission.sessionId] ?? '';
  for (const [start, end] of submission.spans.toReversed()) draft = draft.slice(0, start) + draft.slice(end);
  state.drafts[submission.sessionId] = draft;
  state.submission = undefined;
}

function trackDraftEdit(id: string, next: string, inputType: string, selection?: [number, number]) {
  const submission = state.submission;
  const previous = state.drafts[id] ?? '';
  if (submission?.sessionId === id) {
    // Only untouched spans still belong to the submitted text; replacement text is a new draft.
    const deleted = Math.max(previous.length - next.length, 0);
    let [from, to] = selection ?? [previous.length, 0];
    if (selection && from === to && inputType.endsWith('Backward')) from = Math.max(from - deleted, 0);
    if (selection && from === to && inputType.endsWith('Forward')) to = Math.min(to + deleted, previous.length);
    let prefix = 0;
    while (prefix < Math.min(from, next.length) && previous[prefix] === next[prefix]) prefix++;
    let suffix = 0;
    const limit = Math.min(previous.length - Math.max(to, prefix), next.length - prefix);
    while (suffix < limit && previous.at(-suffix - 1) === next.at(-suffix - 1)) suffix++;
    const replacedEnd = previous.length - suffix;
    const shift = next.length - previous.length;
    submission.spans = submission.spans.flatMap(([start, end]) => {
      const kept: [number, number][] = [];
      if (start < prefix) kept.push([start, Math.min(end, prefix)]);
      if (end > replacedEnd) kept.push([Math.max(start, replacedEnd) + shift, end + shift]);
      return kept;
    });
  }
  state.drafts[id] = next;
}

function reconcile(next: NonNullable<typeof snapshot>, first: boolean) {
  let changed = false;
  if (requestedSession && next.sessions.some(item => item.id === requestedSession)) {
    state.selected = requestedSession;
    requestedSession = undefined;
    changed = true;
  }
  if (!state.selected && next.sessions.length) {
    state.selected = next.sessions[0].id;
    changed = true;
  }
  const submitted = state.submission;
  if (submitted) {
    const row = next.sessions.find(item => item.id === submitted.sessionId);
    if (row?.queue.some(item => item.id === submitted.id) || row?.history.some(item => item.role === 'user' && item.id === submitted.id)) {
      submissionAccepted(submitted);
      changed = true;
    } else if (first) {
      state.submission = undefined;
      changed = true;
    }
  }
  state.returning = state.returning.filter(handoff => {
    const row = next.sessions.find(item => item.id === handoff.sessionId);
    if (!row || row.queue.some(item => item.returnId === handoff.returnId)) return true;
    // A missing message completed the handoff; a review item survived an unconfirmed handoff.
    const returned = handoff.messages.filter(message => !row.queue.some(item => item.id === message.id));
    state.drafts[row.id] = append(state.drafts[row.id] ?? '', returned);
    changed = true;
    return false;
  });
  if (changed) void savePanel().catch(() => {});
}

function render(message?: PanelMessage) {
  if (!message) {
    const id = session()?.id;
    port = undefined;
    snapshot = undefined;
    requestedSession = undefined;
    status.textContent = text.unavailable;
    showDraft(id);
    controls();
    return;
  }
  if (message.kind === 'accepted') {
    if (state.submission?.id === message.id) {
      submissionAccepted(state.submission);
      void savePanel().catch(() => {});
      showDraft();
      controls();
    }
    return;
  }
  if (message.kind === 'problem') {
    problem.textContent = message.reason === 'command-rejected' ? labels.rejected : labels.storageFailed;
    if (state.submission && state.submission.id === message.submissionId) {
      state.submission = undefined;
      void savePanel().catch(() => {});
    }
    requestedSession = undefined;
    if (!snapshot) status.textContent = text.unavailable;
    controls();
    return;
  }
  if (message.kind === 'return') {
    state.returning.push(message);
    showDraft();
    controls();
    const connection = port;
    void savePanel().then(() => {
      if (port === connection) send({ kind: 'confirm-return', sessionId: message.sessionId, returnId: message.returnId });
    }, () => connection?.disconnect());
    return;
  }
  reconcile(message, !snapshot);
  snapshot = message;
  renderSession();
}

function renderSession() {
  const current = session();
  sessions.replaceChildren(...(snapshot?.sessions ?? []).map((item, index) => new Option(
    item.history.find(entry => entry.role === 'user')?.text.replace(/\s+/g, ' ').trim().slice(0, 72) || `${labels.unnamed} ${index + 1}`, item.id,
  )));
  if (current) sessions.value = current.id;
  const options = choices();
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
      button.onclick = () => send({ kind: 'return-to-draft', sessionId: current.id, id: item.id });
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

function submit(kind: 'steering' | 'follow-up' = 'steering') {
  const current = session();
  if (!port || !current || !prompt.value.trim() || state.submission || prompt.readOnly) return;
  const model = choices().find(option => modelKey(option) === models.value);
  const run = current.run;
  const message = { sessionId: current.id, id: crypto.randomUUID(), text: prompt.value };
  const command: PanelCommand | undefined = run?.status === 'running' ? { ...message, kind: 'queue', runId: run.id, queue: kind } :
    run?.status !== 'stopping' && model && snapshot ? { ...message, kind: 'run', windowId,
      model: { provider: model.provider, id: model.id }, providerRevision: snapshot.providerRevision } : undefined;
  if (!command) return;
  state.drafts[current.id] = message.text;
  state.submission = { sessionId: message.sessionId, id: message.id, spans: [[0, message.text.length]] };
  controls();
  const connection = port;
  void savePanel().then(() => {
    if (port === connection) send(command);
  }, () => { state.submission = undefined; controls(); });
}

function recallWaiting() {
  const current = session();
  if (current?.run?.status === 'running') send({ kind: 'recall', sessionId: current.id, runId: current.run.id });
}

element('settings').onclick = () => { void chrome.runtime.openOptionsPage().catch(() => {}); };
create.onclick = () => {
  requestedSession = crypto.randomUUID();
  send({ kind: 'create-session', sessionId: requestedSession });
  controls();
};
sessions.onchange = () => {
  state.selected = sessions.value;
  void savePanel().catch(() => {});
  renderSession();
};
const checkModels = () => send({ kind: 'check-models' });
models.addEventListener('pointerdown', checkModels);
models.addEventListener('focus', checkModels);
models.addEventListener('keydown', event => {
  if (!event.repeat && [' ', 'Enter', 'ArrowDown', 'ArrowUp', 'F4'].includes(event.key)) checkModels();
});
models.onchange = () => {
  const current = session();
  const model = choices().find(option => modelKey(option) === models.value);
  if (current && model && snapshot) send({ kind: 'select-model', sessionId: current.id,
    model: { provider: model.provider, id: model.id }, providerRevision: snapshot.providerRevision });
  controls();
};
prompt.addEventListener('beforeinput', () => { editSelection = [prompt.selectionStart, prompt.selectionEnd]; });
prompt.addEventListener('input', event => {
  const current = session();
  if (current) {
    trackDraftEdit(current.id, prompt.value, (event as InputEvent).inputType ?? '', editSelection);
    void savePanel().catch(() => {});
    controls();
  }
  editSelection = undefined;
});
prompt.addEventListener('compositionstart', () => { composing = true; });
prompt.addEventListener('compositionend', () => { composing = false; });
prompt.onkeydown = event => {
  if (composing || event.isComposing || event.keyCode === 229 || event.shiftKey || event.ctrlKey || event.metaKey || event.repeat) return;
  if (event.altKey && event.code === 'KeyQ') {
    event.preventDefault();
    recallWaiting();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const swap = snapshot?.swapSteeringAndFollowUp ?? false;
    submit(event.altKey !== swap ? 'follow-up' : 'steering');
  }
};
start.onclick = () => submit();
steering.onclick = () => submit('steering');
followUp.onclick = () => submit('follow-up');
recall.onclick = recallWaiting;
stop.onclick = () => {
  const current = session();
  if (current?.run?.status === 'running') send({ kind: 'stop', sessionId: current.id, runId: current.run.id });
};

async function initialize() {
  const window = await chrome.windows.getCurrent();
  if (window.id === undefined) throw new Error('Side panel window is unavailable');
  windowId = window.id;
  storageKey = `side-panel:${windowId}`;
  const saved = await chrome.storage.session.get<Record<string, PanelState | undefined>>(storageKey);
  state = saved[storageKey] ?? state;
  port = await connect<PanelMessage>(panelPort, render);
  controls();
}
void initialize().catch(() => { problem.textContent = labels.storageFailed; render(); });
