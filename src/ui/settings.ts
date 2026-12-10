import './configuration-ui.ts';
import { settingsPort } from '../extension-messages.ts';
import { subscriptionSettings } from './subscription-settings.ts';
import { connect } from './ui.ts';

let port: Awaited<ReturnType<typeof connect>>;
const renderSubscription = subscriptionSettings(command => port?.postMessage(command));
void connect(settingsPort, snapshot => renderSubscription(snapshot?.subscription)).then(connection => { port = connection; });
