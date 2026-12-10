import type { SettingsCommand } from '../extension-messages.ts';
import type { SubscriptionView } from '../subscription/subscription.ts';
import { subscriptionText as copy } from './subscription-text.ts';
import { element, text } from './ui.ts';

export function subscriptionSettings(send: (command: SettingsCommand) => void) {
  for (const label of element('subscription-settings').querySelectorAll<HTMLElement>('[data-subscription-text]')) {
    label.textContent = copy[label.dataset.subscriptionText as keyof typeof copy];
  }
  const status = element('status');
  const detail = element('detail');
  const account = element('account');
  const local = element('sign-out-local');
  const remote = element('sign-out-remote');
  const disconnect = element('disconnect');
  status.textContent = text.connecting;
  function action(id: string, kind: SettingsCommand['kind']) {
    const button = element<HTMLButtonElement>(id);
    button.onclick = () => send({ kind });
    return button;
  }
  const signIn = action('sign-in', 'sign-in');
  const enableUsage = action('enable-usage', 'enable-usage');
  const switchAccount = action('switch-account', 'switch-account');
  const cancel = action('cancel', 'cancel-sign-in');
  const models = action('models', 'refresh-models');
  const signOut = action('sign-out', 'sign-out');
  const confirm = action('confirm-authorization-closed', 'confirm-authorization-closed');

  return function render(subscription?: SubscriptionView) {
    const connection = subscription?.status;
    const blocked = subscription?.authorizationNeedsConfirmation;
    const waiting = subscription?.authorizing;
    const signOutResult = subscription?.signOut;
    status.textContent = connection ? copy[connection] : text.unavailable;
    detail.textContent = blocked ? copy.confirmInterrupted : waiting ? copy.authorizing : subscription?.notice ? copy[subscription.notice] :
      subscription?.refreshingModels ? text.modelsLoading : '';
    account.textContent = subscription?.account ? `${copy.account}: ${subscription.account}` : '';
    account.hidden = !account.textContent;
    signIn.textContent = subscription?.account ? copy.relogin : copy.signIn;
    signIn.hidden = !!blocked || !!waiting || (connection !== 'signed-out' && connection !== 'expired');
    enableUsage.hidden = !!blocked || !!waiting || connection !== 'missing-usage';
    switchAccount.hidden = !!blocked || !!waiting || !subscription?.canSwitchAccount;
    cancel.hidden = !waiting;
    models.hidden = !connection;
    models.disabled = !!subscription?.refreshingModels;
    confirm.hidden = !blocked;
    signOut.hidden = !!waiting || (connection !== 'connected' && connection !== 'missing-usage' && connection !== 'expired' &&
      signOutResult?.local !== 'failed');
    signOut.textContent = signOutResult?.local === 'failed' ? copy.retrySignOut : copy.signOut;
    local.textContent = signOutResult ? { pending: copy.localPending, cleared: copy.localCleared, failed: copy.localFailed }[signOutResult.local] : '';
    remote.textContent = signOutResult ? copy[signOutResult.remote] : '';
    disconnect.hidden = signOutResult?.remote !== 'unconfirmed';
  };
}
