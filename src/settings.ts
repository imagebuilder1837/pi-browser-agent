import { settingsPort, type SettingsCommand, type Snapshot } from './extension-messages.ts';
import { connect, element, text } from './ui.ts';

const signIn = element<HTMLButtonElement>('sign-in');
const cancel = element<HTMLButtonElement>('cancel');
const models = element<HTMLButtonElement>('models');
const status = element('status');
const detail = element('detail');
status.textContent = text.connecting;

type Port = Awaited<ReturnType<typeof connect>>;
let port: Port;
function send(command: SettingsCommand) { port?.postMessage(command); }
function render(snapshot?: Snapshot) {
  const subscription = snapshot?.subscription;
  status.textContent = subscription ? text[subscription.status] : text.unavailable;
  detail.textContent = subscription?.notice ? text[subscription.notice] : subscription?.refreshingModels ? text.modelsLoading : '';
  signIn.disabled = subscription?.status !== 'signed-out' && subscription?.status !== 'expired';
  cancel.disabled = subscription?.status !== 'authorizing';
  models.disabled = subscription?.status !== 'connected' || subscription.refreshingModels;
}

signIn.onclick = () => send({ kind: 'sign-in' });
cancel.onclick = () => send({ kind: 'cancel-sign-in' });
models.onclick = () => send({ kind: 'load-models' });
void connect(settingsPort, render).then(connection => { port = connection; });

import './configuration-ui.ts';
