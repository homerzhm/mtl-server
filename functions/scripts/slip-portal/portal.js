const $ = id => document.getElementById(id);
const fileInput = $('file');
const photo = $('photo');
const photoArea = $('photo-area');
const result = $('result');
let catalog = new Map();
let file;
let localUrl;
let requestId;
let task;
let modelOutputs;
let modelOutputError;
let activeId;
let uploading = false;
let poll;
let view = 'model-outputs';
let settings;
let savingSettings = false;
const providerInput = $('provider');
const modelInput = $('model-id');
const keyInput = $('api-key');

function updateControls() {
  $('run').disabled = !file || uploading || savingSettings || !settings?.ready;
  $('save-model').disabled = !settings || !providerInput.value || uploading || savingSettings;
  providerInput.disabled = savingSettings;
  modelInput.disabled = savingSettings;
  keyInput.disabled = savingSettings;
}

function showSettingsMessage(message = '', isError = false) {
  const element = $('settings-message');
  element.textContent = message;
  element.dataset.error = String(isError);
}

function showProvider() {
  const provider = providerInput.value;
  const hasKey = settings.configured[provider];
  modelInput.value = settings.models[provider] ?? '';
  keyInput.value = '';
  keyInput.placeholder = hasKey ? 'Leave blank to keep current key' : 'Enter API key';
  $('key-state').textContent = !provider ? 'Choose a provider to switch.'
    : hasKey ? 'API key set for this session.'
    : settings.fixture ? 'Offline runs use fixed responses.'
    : 'Add an API key to run this provider. The key stays in memory until the launcher stops.';
  updateControls();
}

function applySettings(next) {
  settings = next;
  catalog = new Map(settings.catalog.map(product => [product.id, product.name]));
  const catalogStatus = $('catalog-status');
  const {source, capturedAt, warning} = settings.catalogInfo;
  const count = `${catalog.size} active ${catalog.size === 1 ? 'product' : 'products'}`;
  catalogStatus.textContent = warning ?? (source === 'production'
    ? `Production catalog · ${count} · captured ${new Date(capturedAt).toLocaleString()}`
    : `Synthetic catalog · ${count}`);
  catalogStatus.dataset.warning = String(Boolean(warning));
  catalogStatus.hidden = false;
  $('model').textContent = settings.fixture
    ? `Offline fixture · ${settings.provider} / ${settings.model}`
    : `${settings.provider} / ${settings.model}`;
  providerInput.value = settings.provider === 'vertex' ? '' : settings.provider;
  showProvider();
  render();
}


function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error, {cause: response.status});
  return data;
}

function showError(message = '') {
  const error = $('upload-error');
  error.textContent = message;
  error.hidden = !message;
}

function setPhoto(url, alt) {
  if (localUrl && localUrl !== url) {
    URL.revokeObjectURL(localUrl);
    localUrl = undefined;
  }
  if (url) photo.src = url;
  else photo.removeAttribute('src');
  photo.alt = alt;
  photo.hidden = !url;
  $('photo-empty').hidden = Boolean(url);
}

function chooseFile(selected) {
  if (!selected || uploading) return;
  showError();
  if (!/\.jpe?g$/i.test(selected.name) && selected.type !== 'image/jpeg') return showError('Choose a JPEG image.');
  if (!selected.size || selected.size > 4 * 1024 * 1024) return showError('Choose a JPEG up to 4 MiB.');
  file = selected;
  requestId = undefined;
  const url = URL.createObjectURL(file);
  setPhoto(url, 'Selected order slip');
  localUrl = url;
  $('filename').textContent = file.name;
  updateControls();
  clearTimeout(poll);
  activeId = undefined;
  task = undefined;
  modelOutputs = undefined;
  modelOutputError = undefined;
  render();
}

function fields(preview) {
  const {prefill, paperAmounts} = preview;
  return [
    ...prefill.items.flatMap(({productId, quantity}, index) => [
      [`Item ${index + 1}`, productId, value => catalog.get(value) ?? value],
      [`Quantity ${index + 1}`, quantity],
    ]),
    ...['year', 'month', 'day', 'hour', 'minute', 'meridiem'].map(name => [`Pickup ${name}`, prefill.pickup[name]]),
    ['Contact name', prefill.contactName], ['Phone', prefill.contactPhoneNumber], ['Notes', prefill.notes],
    ...[['Paper total', paperAmounts.totalCents], ['Paper PAY', paperAmounts.payCents],
      ['Paper balance', paperAmounts.balanceCents], ['Suggested deposit', prefill.depositReceivedCents]]
      .map(([name, field]) => [name, field, value => new Intl.NumberFormat('en-CA', {style: 'currency', currency: 'CAD'}).format(value / 100)]),
  ];
}

function fieldTable(preview) {
  const table = node('table', null, 'field-table');
  const headings = table.createTHead().insertRow();
  for (const label of ['Field', 'Value', 'Confidence', 'Sources']) headings.append(node('th', label));
  const body = table.createTBody();
  for (const [label, field, format = String] of fields(preview)) {
    const row = body.insertRow();
    const confidence = node('td', field.confidence, 'confidence');
    confidence.dataset.confidence = field.confidence;
    row.append(node('td', label), node('td', field.value === null ? '—' : format(field.value)),
      confidence, node('td', field.sourceLineIds.join(', ') || '—'));
  }
  return table;
}

function evidenceList(preview) {
  if (!preview.sources.length) return node('p', 'The model returned no readable source lines.', 'muted');
  const list = node('ul', null, 'evidence');
  for (const source of preview.sources) {
    const item = node('li');
    item.append(node('code', source.id), document.createTextNode(source.text));
    list.append(item);
  }
  return list;
}

function formatModelOutput(output) {
  if (output === null) return 'No model text returned.';
  if (!output) return 'Empty model reply.';
  try { return JSON.stringify(JSON.parse(output), null, 2); }
  catch { return output; }
}

function instructionsPanel(label, instructions, open = false) {
  const details = node('details', null, 'instructions');
  details.open = open;
  details.append(node('summary', label), node('p', instructions));
  return details;
}

function restartMessage(error) {
  return error.cause === 404
    ? 'This launcher started before prompt and reply recording was available. Restart it, then submit a new slip.'
    : error.message;
}

async function refreshPrompts() {
  const panel = $('active-prompts');
  try {
    const {prompts} = await api('/api/prompts');
    const openReview = panel.querySelector('[data-stage="review"]')?.open ?? false;
    const openTranscription = panel.querySelector('[data-stage="transcription"]')?.open ?? true;
    const transcription = instructionsPanel('Transcription', prompts.transcription, openTranscription);
    const review = instructionsPanel('Review', prompts.review, openReview);
    transcription.dataset.stage = 'transcription';
    review.dataset.stage = 'review';
    panel.replaceChildren(node('p', 'Instructions for new slips', 'muted'), transcription, review);
  } catch (error) {
    panel.replaceChildren(node('p', restartMessage(error), 'error'));
  }
}

function renderModelOutputs() {
  const results = node('div', null, 'model-outputs');
  if (task.failureCode) results.append(node('p', `Worker failure: ${task.failureCode}`, 'error'));
  if (modelOutputError) results.append(node('p', modelOutputError, 'error'));
  else if (!modelOutputs) results.append(node('p', 'Loading model conversation…', 'muted'));
  else if (!modelOutputs.length) {
    const pending = task.status === 'QUEUED' || task.status === 'PROCESSING';
    results.append(node('p', pending ? 'Waiting for the first model reply…' : 'No model conversation was recorded for this slip.', 'muted'));
  } else {
    const expanded = new Set([...result.querySelectorAll('details[open][data-turn]')].map(detail => detail.dataset.turn));
    for (const entry of modelOutputs) {
      const stage = entry.stage === 'order_slip_transcript' ? 'Transcription' : 'Review';
      const section = node('section', null, 'model-output');
      const prompt = node('div', null, 'turn prompt-turn');
      const turn = `${task.taskId}:${entry.attempt}:${entry.stage}`;
      const instructions = instructionsPanel('Instructions sent', entry.instructions, expanded.has(turn));
      instructions.dataset.turn = turn;
      prompt.append(instructions);
      if (entry.inputText.length) {
        const input = node('details', null, 'instructions');
        input.dataset.turn = `${turn}:input`;
        input.open = expanded.has(input.dataset.turn);
        input.append(node('summary', 'Text sent with the slip'), ...entry.inputText.map(text => node('pre', formatModelOutput(text))));
        prompt.append(input);
      }
      const reply = node('div', null, 'turn model-turn');
      reply.append(node('h4', 'Model reply'));
      if (entry.failure) reply.append(node('p', `Model failure: ${entry.failure}`, 'error'));
      reply.append(node('pre', formatModelOutput(entry.output)));
      section.append(
        node('h3', stage),
        node('p', `${entry.provider} / ${entry.model} · Attempt ${entry.attempt} · ${entry.elapsedMs} ms`, 'turn-meta muted'),
        prompt, reply,
      );
      results.append(section);
    }
  }
  return results;
}

async function refreshModelOutputs(taskId) {
  try {
    const data = await api(`/api/tasks/${taskId}/model-outputs`);
    if (activeId !== taskId) return;
    const changed = modelOutputError || JSON.stringify(modelOutputs) !== JSON.stringify(data.outputs);
    modelOutputs = data.outputs;
    modelOutputError = undefined;
    if (changed && view === 'model-outputs') render();
  } catch (error) {
    if (activeId !== taskId) return;
    modelOutputError = restartMessage(error);
    if (view === 'model-outputs') render();
  }
}

function render() {
  const badge = $('status');
  badge.textContent = task?.status ?? (uploading ? 'Submitting' : 'Idle');
  badge.dataset.status = task?.status ?? '';
  $('task-id').textContent = task?.taskId ?? '';
  $('copy').disabled = view === 'model-outputs' ? !modelOutputs?.length : !task;
  $('copy').textContent = view === 'model-outputs' ? 'Copy trace' : 'Copy JSON';
  let content;
  if (view === 'model-outputs' && task) content = renderModelOutputs();
  else if (view === 'json' && task) content = node('pre', JSON.stringify(task, null, 2));
  else if (task?.preview) content = view === 'fields' ? fieldTable(task.preview) : evidenceList(task.preview);
  else if (task?.failureCode) content = node('p', `Worker failure: ${task.failureCode}`, 'error');
  else if (task) content = node('p', 'Waiting for the worker to save a preview…', 'muted');
  else content = node('p', 'Run a slip or select a recent task to inspect the saved result.', 'muted');
  result.replaceChildren(content);
}

async function refreshHistory() {
  const history = $('history');
  try {
    const {tasks} = await api('/api/tasks');
    const rows = tasks.map(item => {
      const button = node('button', null, 'task-row');
      button.type = 'button';
      button.setAttribute('aria-current', String(item.taskId === activeId));
      const summary = node('span');
      const time = node('time', new Date(item.createdAt).toLocaleString());
      time.dateTime = item.createdAt;
      summary.append(node('code', item.taskId), time);
      const badge = node('span', item.status, 'status');
      badge.dataset.status = item.status;
      button.append(summary, badge);
      button.addEventListener('click', () => {
        if (uploading) return;
        file = undefined;
        requestId = undefined;
        fileInput.value = '';
        $('filename').textContent = '';
        updateControls();
        showError();
        setPhoto(`/api/tasks/${item.taskId}/photo`, 'Saved order slip');
        inspect(item);
      });
      return button;
    });
    history.replaceChildren(...(rows.length ? rows : [node('p', 'No slips submitted yet.', 'muted')]));
  } catch (error) {
    history.replaceChildren(node('p', error.message, 'error'));
  }
}

function inspect(item) {
  clearTimeout(poll);
  activeId = item.taskId;
  task = item;
  modelOutputs = undefined;
  modelOutputError = undefined;
  render();
  refreshHistory();
  async function update() {
    try {
      const latest = await api(`/api/tasks/${item.taskId}`);
      if (activeId !== item.taskId) return;
      if (JSON.stringify(task) !== JSON.stringify(latest)) {
        task = latest;
        render();
        refreshHistory();
      }
      if (view === 'model-outputs') await refreshModelOutputs(item.taskId);
      if (activeId === item.taskId && (latest.status === 'QUEUED' || latest.status === 'PROCESSING')) {
        poll = setTimeout(update, 750);
      }
    } catch (error) {
      if (activeId === item.taskId) showError(error.message);
    }
  }
  update();
}

$('upload').addEventListener('submit', async event => {
  event.preventDefault();
  if (!file || uploading || savingSettings || !settings?.ready) return;
  uploading = true;
  activeId = undefined;
  task = undefined;
  modelOutputs = undefined;
  modelOutputError = undefined;
  clearTimeout(poll);
  showError();
  updateControls();
  requestId ??= crypto.randomUUID();
  render();
  try {
    const item = await api('/api/tasks', {
      method: 'POST', headers: {'Content-Type': 'image/jpeg', 'X-Slip-Request-Id': requestId}, body: file,
    });
    requestId = undefined;
    refreshPrompts();
    inspect(item);
  } catch (error) {
    showError(error.message);
  } finally {
    uploading = false;
    updateControls();
    render();
  }
});
fileInput.addEventListener('change', () => chooseFile(fileInput.files[0]));
photo.addEventListener('error', () => showError('The slip photo could not be displayed.'));
photoArea.addEventListener('dragover', event => { event.preventDefault(); photoArea.classList.add('drag'); });
photoArea.addEventListener('dragleave', () => photoArea.classList.remove('drag'));
photoArea.addEventListener('drop', event => {
  event.preventDefault();
  photoArea.classList.remove('drag');
  chooseFile(event.dataTransfer.files[0]);
});
document.querySelectorAll('.view').forEach(button => button.addEventListener('click', () => {
  view = button.dataset.view;
  document.querySelectorAll('.view').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  render();
  if (view === 'model-outputs' && activeId) refreshModelOutputs(activeId);
}));
$('copy').addEventListener('click', async () => {
  try {
    const output = view === 'model-outputs' ? modelOutputs : task;
    await navigator.clipboard.writeText(JSON.stringify(output, null, 2));
    $('copy').textContent = 'Copied';
    setTimeout(() => { $('copy').textContent = view === 'model-outputs' ? 'Copy trace' : 'Copy JSON'; }, 1000);
  } catch {
    showError('Clipboard access is unavailable. Select and copy the displayed text.');
  }
});
$('refresh').addEventListener('click', refreshHistory);
providerInput.addEventListener('change', () => {
  if (!settings) return;
  showSettingsMessage();
  showProvider();
});
$('model-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!settings || uploading || savingSettings || !providerInput.value) return;
  savingSettings = true;
  showSettingsMessage();
  updateControls();
  const key = keyInput.value.trim();
  try {
    const next = await api('/api/settings', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({provider: providerInput.value, model: modelInput.value.trim(), ...(key ? {key} : {})}),
    });
    applySettings(next);
    showSettingsMessage(next.ready ? 'Settings saved for new slips.' : 'Add an API key to run this model.');
  } catch (error) {
    showSettingsMessage(error.message, true);
  } finally {
    savingSettings = false;
    updateControls();
  }
});
updateControls();
$('refresh-prompts').addEventListener('click', refreshPrompts);
refreshPrompts();
api('/api/settings').then(applySettings).catch(error => { $('model').textContent = error.message; });
refreshHistory();
