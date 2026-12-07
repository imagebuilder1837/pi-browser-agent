import { panelPort, type PanelCommand, type Snapshot } from './extension-messages.ts';
import { subscriptionProviderId } from './configuration.ts';
import { modelKey, modelSelection } from './model-options.ts';
import { subscriptionText } from './subscription-text.ts';
import { connect, element, text } from './ui.ts';

const models = element<HTMLSelectElement>('model');
const prompt = element<HTMLTextAreaElement>('prompt');
const start = element<HTMLButtonElement>('start');
const stop = element<HTMLButtonElement>('stop');
const status = element('status');
const output = element('output');
status.textContent = text.connecting;

type Port = Awaited<ReturnType<typeof connect>>;
let port: Port;
let snapshot: Snapshot | undefined;
function send(command: PanelCommand) { port?.postMessage(command); }
function controls() {
  const run = snapshot?.run;
  const busy = run?.status === 'running' || run?.status === 'stopping';
  models.disabled = busy || !models.options.length;
  start.disabled = busy || !models.value || !prompt.value.trim();
  stop.disabled = run?.status !== 'running';
}
function render(next?: Snapshot) {
  snapshot = next;
  const previous = modelSelection(models.value);
  const rename = next?.providerRename;
  const selected = previous && modelKey(rename?.from === previous.provider ? { ...previous, provider: rename.to } : previous);
  const options = next?.modelOptions ?? [];
  models.replaceChildren(...options.map(model => new Option(`${model.name} — ${model.providerName}` +
    (model.provider === model.providerName ? '' : ` (${model.provider})`), modelKey(model))));
  if (selected && options.some(model => modelKey(model) === selected)) models.value = selected;
  const run = next?.run;
  const notice = next?.subscription.notice;
  const accessFailed = previous?.provider === subscriptionProviderId &&
    (notice === 'refresh-failed' || notice === 'refresh-invalid' || notice === 'storage-failed');
  status.textContent = !next ? text.unavailable : run?.status === 'failed' && accessFailed ? subscriptionText[notice] : run?.status ? text[run.status] :
    next.subscription.refreshingModels ? text.modelsLoading : options.length ? '' : text.modelsNeeded;
  output.textContent = run?.status === 'completed' ? run.text : '';
  controls();
}

element('settings').onclick = () => { void chrome.runtime.openOptionsPage().catch(() => {}); };
prompt.oninput = controls;
models.onchange = controls;
start.onclick = () => send({ kind: 'run', modelId: models.value, prompt: prompt.value });
stop.onclick = () => { if (snapshot?.run) send({ kind: 'stop', runId: snapshot.run.id }); };
void connect(panelPort, render).then(connection => { port = connection; });
