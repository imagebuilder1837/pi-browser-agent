import { advancedModelFields, compatibilityFields, customProvider, defaultProviderApi, exportConfiguration, normalizedBaseUrl, providerApis,
  subscriptionOverrides, type Configuration, type ConfigurationChange, type ConfigurationIssue,
  type ConfiguredModel, type ProviderApi } from '../providers/configuration.ts';
import { configurationPort, type ConfigurationMessage } from '../extension-messages.ts';
import { subscriptionApi } from '../providers/model-options.ts';
import { chinese, connect, element, text } from './ui.ts';

const en = {
  general: 'General', modelServices: 'Model services', importExport: 'Import and export', save: 'Save', saved: 'Saved.',
  swapKeys: 'Use Enter for Follow-up and Alt+Enter for Steering during a Run',
  subscriptionOverrides: 'Subscription model preferences', providers: 'Custom Providers', provider: 'Provider',
  providerId: 'Provider ID', providerName: 'Display name', baseUrl: 'Base URL', api: 'Protocol', apiKey: 'API Key (optional)',
  modelId: 'Model ID', modelName: 'Model display name', model: 'Model', addModel: 'Add model', removeModel: 'Remove model',
  addProvider: 'Add Provider', removeProvider: 'Delete Provider', selectProvider: 'Select a Provider',
  confirmRemove: 'Delete this Provider and its configured models?', advanced: 'Advanced settings',
  defaults: 'Empty fields use Pi defaults.', jsonValue: 'Enter a JSON value, or leave blank for the default.',
  defaultsOption: 'Default', yes: 'Yes', no: 'No', compatibilityFields: 'Fields for',
  httpWarning: 'HTTP sends the API Key and request content in plaintext.',
  addressChanged: 'Base URL changed. The existing API Key was kept unless you edited it.',
  configurationFile: 'Configuration JSON file', importConfiguration: 'Import configuration',
  exportConfiguration: 'Export configuration', exportWithKeys: 'Export configuration (with API Keys)',
  backupWarning: 'Treat backups with plaintext API Keys like passwords. ChatGPT sign-in credentials stay in this browser.',
  selectFile: 'Select a configuration JSON file.', fileReadError: 'Unable to read the file.',
  syntax: 'The file contains invalid JSON.', version: 'Unsupported configuration file version (expected schemaVersion: 1).',
  imported: 'Configuration imported.', skipped: 'Configuration imported. The following fields or entries were skipped:',
  storageError: 'Unable to access extension settings. Reopen Settings to retry.',
  invalid: 'Invalid value.', unsupported: 'Field not supported here.', duplicate: 'This ID is already used.',
  reserved: 'The ID openai is reserved for ChatGPT subscription.', missingAddress: 'An API Key requires a valid Base URL in the same record.',
};
const zh: typeof en = {
  general: '常规', modelServices: '模型服务', importExport: '导入与导出', save: '保存', saved: '已保存。',
  swapKeys: '运行中使用 Enter 发送 Follow-up，Alt+Enter 发送 Steering',
  subscriptionOverrides: '订阅模型偏好', providers: '自定义 Provider', provider: 'Provider',
  providerId: 'Provider ID', providerName: '显示名', baseUrl: 'Base URL', api: '协议', apiKey: 'API Key（可选）',
  modelId: '模型 ID', modelName: '模型显示名', model: '模型', addModel: '添加模型', removeModel: '移除模型',
  addProvider: '添加 Provider', removeProvider: '删除 Provider', selectProvider: '选择 Provider',
  confirmRemove: '删除此 Provider 及其配置的模型？', advanced: '高级设置',
  defaults: '留空使用 Pi 默认值。', jsonValue: '输入 JSON 值，留空使用默认值。',
  defaultsOption: '默认', yes: '是', no: '否', compatibilityFields: '适用字段：',
  httpWarning: 'HTTP 会明文传输 API Key 及请求内容。',
  addressChanged: 'Base URL 已更改。原 API Key 已保留，手动修改的 Key 除外。',
  configurationFile: '配置 JSON 文件', importConfiguration: '导入配置',
  exportConfiguration: '导出配置', exportWithKeys: '导出配置（含 API Key）',
  backupWarning: '请像密码一样保管含明文 API Key 的备份。ChatGPT 登录凭据留在当前浏览器。',
  selectFile: '请选择配置 JSON 文件。', fileReadError: '无法读取文件。',
  syntax: '文件含有无效的 JSON。', version: '不支持该配置文件版本（需要 schemaVersion: 1）。',
  imported: '已导入配置。', skipped: '已导入配置，以下字段或条目已跳过：',
  storageError: '无法访问扩展设置。请重新打开设置页重试。',
  invalid: '值的格式无效。', unsupported: '此处不支持该字段。', duplicate: '此 ID 已被使用。',
  reserved: 'openai 是 ChatGPT 订阅的保留 ID。', missingAddress: 'API Key 需要同条记录提供有效的 Base URL。',
};
const copy = chinese ? zh : en;
for (const node of document.querySelectorAll<HTMLElement>('[data-config-text]')) {
  node.textContent = copy[node.dataset.configText as keyof typeof copy];
}
for (const link of document.querySelectorAll<HTMLButtonElement>('[data-settings-section]')) {
  link.onclick = () => {
    const section = element(link.dataset.settingsSection!);
    section.tabIndex = -1;
    section.focus();
    section.scrollIntoView();
  };
}

const general = element<HTMLFieldSetElement>('general-fields');
const swapKeys = element<HTMLInputElement>('swap-keys');
const picker = element<HTMLFieldSetElement>('provider-picker');
const providerSelect = element<HTMLSelectElement>('provider-select');
const providerForm = element<HTMLFormElement>('provider-edit');
const overridesForm = element<HTMLFormElement>('subscription-overrides');
const transfer = element<HTMLFieldSetElement>('transfer-fields');
const file = element<HTMLInputElement>('import-file');
const outputs = { general: element('general-result'), provider: element('provider-result'), overrides: element('overrides-result'),
  transfer: element('transfer-result') };
const protocolName = { 'openai-responses': 'Responses', 'openai-completions': 'Chat Completions' };

let current: Configuration | undefined;
let port: Awaited<ReturnType<typeof connect<ConfigurationMessage>>>;
let pending: { output: HTMLElement; change: ConfigurationChange; fields?: EditorFields } | undefined;
let selectedProvider = '';
let adding = false;
let fieldId = 0;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, content = '') {
  const value = document.createElement(tag);
  value.textContent = content;
  return value;
}
function button(label: string, action?: () => void) {
  const result = node('button', label);
  result.type = action ? 'button' : 'submit';
  if (action) result.onclick = action;
  return result;
}

function editorField<T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(root: HTMLElement, title: string, control: T, value: string) {
  const id = `configuration-field-${++fieldId}`;
  control.id = id;
  control.value = value;
  const group = node('div');
  group.className = 'configuration-field';
  const label = node('label', title);
  label.htmlFor = id;
  const detail = node('small');
  detail.id = `${id}-detail`;
  const error = node('small');
  error.id = `${id}-error`;
  error.setAttribute('aria-live', 'polite');
  control.setAttribute('aria-describedby', `${detail.id} ${error.id}`);
  group.append(label, control, detail, error);
  root.append(group);
  return { control, detail, error };
}
type EditorField = ReturnType<typeof editorField>;
type EditorFields = Map<string, EditorField>;

function showIssues(issues: ConfigurationIssue[], fields: EditorFields) {
  let first: EditorField | undefined;
  for (const issue of issues) {
    let path = issue.path;
    while (!fields.has(path) && path.includes('.')) path = path.slice(0, path.lastIndexOf('.'));
    const field = fields.get(path);
    if (!field) continue;
    field.error.textContent += `${field.error.textContent ? ' ' : ''}${path === issue.path ? '' : `${issue.path.slice(path.length + 1)}: `}${copy[issue.reason]}`;
    field.control.setAttribute('aria-invalid', 'true');
    const details = field.control.closest('details');
    if (details) details.open = true;
    first ??= field;
  }
  first?.control.focus();
}

function clearIssues(fields: EditorFields) {
  for (const field of fields.values()) {
    field.error.textContent = '';
    field.control.removeAttribute('aria-invalid');
  }
}

function modelEditor(root: HTMLElement, api: () => ProviderApi, initial: ConfiguredModel[], output: HTMLElement) {
  const list = node('div');
  const rows: Array<{ fields: EditorFields; updateCompat: () => void }> = [];
  function add(model?: ConfiguredModel) {
    const fieldset = node('fieldset');
    fieldset.className = 'configuration-model';
    fieldset.append(node('legend', copy.model));
    const fields: EditorFields = new Map();
    fields.set('id', editorField(fieldset, copy.modelId, node('input'), model?.id ?? ''));
    fields.set('name', editorField(fieldset, copy.modelName, node('input'), model?.name ?? ''));
    const advanced = node('details');
    advanced.append(node('summary', copy.advanced), node('p', copy.defaults));
    let updateCompat = () => {};
    for (const key of advancedModelFields) {
      if (key === 'reasoning') {
        const options = node('select');
        options.append(new Option(copy.defaultsOption, ''), new Option(copy.yes, 'true'), new Option(copy.no, 'false'));
        fields.set(key, editorField(advanced, key, options, model?.reasoning === undefined ? '' : String(model.reasoning)));
      } else if (key === 'contextWindow' || key === 'maxTokens') {
        const input = node('input');
        input.inputMode = 'numeric';
        fields.set(key, editorField(advanced, key, input, model?.[key]?.toString() ?? ''));
      } else {
        const input = node('textarea');
        input.rows = 2;
        input.spellcheck = false;
        const field = editorField(advanced, key, input, model?.[key] === undefined ? '' : JSON.stringify(model[key]));
        field.detail.textContent = copy.jsonValue;
        fields.set(key, field);
        if (key === 'compat') {
          updateCompat = () => { field.detail.textContent = `${copy.jsonValue} ${copy.compatibilityFields} ${protocolName[api()]}: ${compatibilityFields(api()).join(', ')}.`; };
          updateCompat();
        }
      }
    }
    const row = { fields, updateCompat };
    fieldset.append(advanced, button(copy.removeModel, () => { rows.splice(rows.indexOf(row), 1); fieldset.remove(); }));
    list.append(fieldset);
    rows.push(row);
    if (!model) fields.get('id')?.control.focus();
  }
  for (const model of initial) add(model);
  root.append(list, button(copy.addModel, () => { output.textContent = ''; add(); }));
  return {
    updateCompat: () => rows.forEach(row => row.updateCompat()),
    values(fields: EditorFields, path: string) {
      return rows.map(({ fields: row }, index) => Object.fromEntries([...row].flatMap(([key, field]) => {
        fields.set(`${path}.${index}.${key}`, field);
        const input = field.control.value.trim();
        if (!input && key !== 'id') return [];
        if (key === 'id' || key === 'name') return [[key, input]];
        try { return [[key, JSON.parse(input)]]; }
        catch { return [[key, input]]; }
      })));
    },
  };
}

function actions(root: HTMLElement, ...buttons: HTMLButtonElement[]) {
  const row = node('div');
  row.className = 'actions';
  row.append(...buttons);
  root.append(row);
}

function renderProvider() {
  providerForm.replaceChildren();
  if (!current || (!selectedProvider && !adding)) return;
  const provider = Object.hasOwn(current.providers, selectedProvider) ? current.providers[selectedProvider] : undefined;
  if (!adding && !customProvider(provider)) return;
  const saved = !adding && customProvider(provider) ? provider : undefined;
  const editor = node('fieldset');
  editor.className = 'configuration-fields';
  const fields: EditorFields = new Map();
  const id = editorField(editor, copy.providerId, node('input'), adding ? '' : selectedProvider);
  id.control.spellcheck = false;
  fields.set('id', id);
  const name = editorField(editor, copy.providerName, node('input'), saved?.name ?? '');
  fields.set('provider.name', name);
  const address = editorField(editor, copy.baseUrl, node('input'), saved?.baseUrl ?? '');
  address.control.inputMode = 'url';
  address.control.spellcheck = false;
  address.control.placeholder = 'https://api.example.com/v1';
  const updateWarning = () => { address.detail.textContent = normalizedBaseUrl(address.control.value)?.startsWith('http:') ? copy.httpWarning : ''; };
  address.control.oninput = updateWarning;
  updateWarning();
  fields.set('provider.baseUrl', address);
  const options = node('select');
  options.append(...providerApis.map(api => new Option(protocolName[api], api)));
  const api = editorField(editor, copy.api, options, saved?.api ?? defaultProviderApi);
  fields.set('provider.api', api);
  const key = node('input');
  key.type = 'password';
  key.autocomplete = 'off';
  const savedKey = saved?.apiKey ?? '';
  fields.set('provider.apiKey', editorField(editor, copy.apiKey, key, savedKey));
  const models = modelEditor(editor, () => options.value as ProviderApi, saved?.models ?? [], outputs.provider);
  options.onchange = models.updateCompat;
  actions(editor, button(copy.save), ...(saved ? [button(copy.removeProvider, () => {
    if (confirm(copy.confirmRemove)) send({ kind: 'delete-provider', id: selectedProvider }, outputs.provider);
  })] : []));
  providerForm.append(editor);
  providerForm.onsubmit = event => {
    event.preventDefault();
    const editorFields = new Map(fields);
    const provider = { name: name.control.value, baseUrl: address.control.value, api: options.value,
      ...(key.value !== savedKey && { apiKey: key.value }), models: models.values(editorFields, 'provider.models') };
    send({ kind: 'save-provider', id: id.control.value.trim(), previousId: adding ? undefined : selectedProvider, provider },
      outputs.provider, editorFields);
  };
  if (adding) id.control.focus();
}

function renderOverrides() {
  if (!current) return;
  const editor = node('fieldset');
  editor.className = 'configuration-fields';
  const models = modelEditor(editor, () => subscriptionApi, Object.entries(subscriptionOverrides(current)).map(([id, fields]) => ({ id, ...fields })),
    outputs.overrides);
  actions(editor, button(copy.save));
  overridesForm.replaceChildren(editor);
  overridesForm.onsubmit = event => {
    event.preventDefault();
    const fields: EditorFields = new Map();
    send({ kind: 'save-subscription-overrides', models: models.values(fields, 'models') }, outputs.overrides, fields);
  };
}

function renderProviderList() {
  if (!current) return;
  const options = Object.entries(current.providers).flatMap(([id, provider]) => customProvider(provider)
    ? [new Option(provider.name && provider.name !== id ? `${provider.name} (${id})` : id, id)] : []);
  if (!options.some(option => option.value === selectedProvider)) selectedProvider = options[0]?.value ?? '';
  providerSelect.replaceChildren(new Option(copy.selectProvider, ''), ...options);
  providerSelect.value = selectedProvider;
  renderProvider();
}

function disabled(value: boolean) {
  for (const fields of [general, picker, transfer, ...providerForm.querySelectorAll('fieldset'), ...overridesForm.querySelectorAll('fieldset')]) {
    fields.disabled = value;
  }
}

function send(change: ConfigurationChange, output: HTMLElement, fields?: EditorFields) {
  if (!port || pending) return;
  output.textContent = '';
  if (fields) clearIssues(fields);
  pending = { output, change, fields };
  disabled(true);
  try { port.postMessage(change); }
  catch { receive(); }
}

function receive(message?: ConfigurationMessage) {
  if (message?.kind === 'configuration') {
    current = message.configuration;
    swapKeys.checked = current.settings.swapSteeringAndFollowUp;
    renderProviderList();
    renderOverrides();
    disabled(false);
    return;
  }
  const request = pending;
  pending = undefined;
  if (!message || message.kind === 'configuration-unavailable') {
    (request?.output ?? outputs.general).textContent = message ? copy.storageError : text.unavailable;
    disabled(!message || !current);
    return;
  }
  if (!request) return;
  const { output, change, fields } = request;
  const { configuration, issues, fileError, addressChanged } = message.result;
  disabled(false);
  if (fileError) { output.textContent = copy[fileError]; return; }
  if (!configuration) {
    if (issues?.length && fields) showIssues(issues, fields);
    else output.textContent = copy.invalid;
    return;
  }
  current = configuration;
  if (change.kind === 'save-provider') {
    selectedProvider = change.id;
    adding = false;
    renderProviderList();
  } else if (change.kind === 'delete-provider') renderProviderList();
  else if (change.kind === 'save-subscription-overrides') renderOverrides();
  if (change.kind === 'import') {
    adding = false;
    swapKeys.checked = current.settings.swapSteeringAndFollowUp;
    renderProviderList();
    renderOverrides();
    file.value = '';
    output.textContent = issues?.length ? copy.skipped : copy.imported;
    if (issues?.length) {
      const list = node('ul');
      list.append(...issues.map(issue => node('li', `${issue.path}: ${copy[issue.reason]}`)));
      output.append(list);
    }
    return;
  }
  output.textContent = addressChanged ? `${copy.saved} ${copy.addressChanged}` : copy.saved;
}

function download(includeKeys: boolean) {
  if (!current) return;
  const url = URL.createObjectURL(new Blob([exportConfiguration(current, includeKeys)], { type: 'application/json' }));
  const link = node('a');
  link.href = url;
  link.download = includeKeys ? 'pi-browser-agent-backup.json' : 'pi-browser-agent.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

element('save-general').onclick = () => send({ kind: 'save-general', swapSteeringAndFollowUp: swapKeys.checked }, outputs.general);
providerSelect.onchange = () => {
  selectedProvider = providerSelect.value;
  adding = false;
  outputs.provider.textContent = '';
  renderProvider();
};
element('add-provider').onclick = () => {
  adding = true;
  providerSelect.value = '';
  outputs.provider.textContent = '';
  renderProvider();
};
element('load-configuration').onclick = () => {
  const selected = file.files?.[0];
  if (!selected) { outputs.transfer.textContent = copy.selectFile; return; }
  void selected.text().then(json => send({ kind: 'import', json }, outputs.transfer),
    () => { outputs.transfer.textContent = copy.fileReadError; });
};
element('export-share').onclick = () => download(false);
element('export-backup').onclick = () => download(true);
void connect<ConfigurationMessage>(configurationPort, receive).then(connection => { port = connection; });
