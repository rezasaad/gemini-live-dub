/*
 * popup.js — the extension UI.
 *
 * Keeps every setting in chrome.storage.local (the API key never leaves the
 * browser), drives the service worker, and renders the live transcript that
 * the offscreen engine streams back.
 */

const LANGUAGES = [
  ['en', 'English'],
  ['fa', 'Persian (Farsi)'],
  ['ar', 'Arabic'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['pt-PT', 'Portuguese (Portugal)'],
  ['ru', 'Russian'],
  ['uk', 'Ukrainian'],
  ['pl', 'Polish'],
  ['cs', 'Czech'],
  ['sk', 'Slovak'],
  ['hu', 'Hungarian'],
  ['ro', 'Romanian'],
  ['bg', 'Bulgarian'],
  ['hr', 'Croatian'],
  ['sr', 'Serbian'],
  ['sl', 'Slovenian'],
  ['el', 'Greek'],
  ['tr', 'Turkish'],
  ['sv', 'Swedish'],
  ['da', 'Danish'],
  ['no', 'Norwegian'],
  ['fi', 'Finnish'],
  ['et', 'Estonian'],
  ['lv', 'Latvian'],
  ['lt', 'Lithuanian'],
  ['nl', 'Dutch'],
  ['ca', 'Catalan'],
  ['eu', 'Basque'],
  ['gl', 'Galician'],
  ['is', 'Icelandic'],
  ['ga', 'Irish'],
  ['cy', 'Welsh'],
  ['sq', 'Albanian'],
  ['mk', 'Macedonian'],
  ['ka', 'Georgian'],
  ['hy', 'Armenian'],
  ['az', 'Azerbaijani'],
  ['kk', 'Kazakh'],
  ['uz', 'Uzbek'],
  ['mn', 'Mongolian'],
  ['hi', 'Hindi'],
  ['bn', 'Bengali'],
  ['ur', 'Urdu'],
  ['fa-AF', 'Persian (Afghanistan)'],
  ['ta', 'Tamil'],
  ['te', 'Telugu'],
  ['kn', 'Kannada'],
  ['ml', 'Malayalam'],
  ['mr', 'Marathi'],
  ['gu', 'Gujarati'],
  ['pa', 'Punjabi'],
  ['ne', 'Nepali'],
  ['si', 'Sinhala'],
  ['th', 'Thai'],
  ['lo', 'Lao'],
  ['km', 'Khmer'],
  ['my', 'Burmese'],
  ['vi', 'Vietnamese'],
  ['id', 'Indonesian'],
  ['ms', 'Malay'],
  ['tl', 'Filipino'],
  ['zh-CN', 'Chinese (Simplified)'],
  ['zh-TW', 'Chinese (Traditional)'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['sw', 'Swahili'],
  ['am', 'Amharic'],
  ['af', 'Afrikaans'],
  ['he', 'Hebrew'],
  ['yue', 'Cantonese'],
];

const VOICES = [
  ['auto', 'Auto — mirror the speaker'],
  ['Puck', 'Puck'],
  ['Charon', 'Charon'],
  ['Kore', 'Kore'],
  ['Fenrir', 'Fenrir'],
  ['Aoede', 'Aoede'],
  ['Leda', 'Leda'],
  ['Orus', 'Orus'],
  ['Zephyr', 'Zephyr'],
];

const DEFAULTS = {
  apiKey: '',
  mode: 'translate',
  targetLang: 'fa',
  voice: 'auto',
  model: '',
  originalVolume: 100,
  volume: 90,
  showOverlay: true,
  echoTargetLanguage: false,
  systemInstruction: 'You are a concise, helpful voice assistant inside the browser.',
};

const el = (id) => document.getElementById(id);

const ui = {
  apiKey: el('apiKey'),
  toggleKey: el('toggleKey'),
  targetLang: el('targetLang'),
  voice: el('voice'),
  model: el('model'),
  systemInstruction: el('systemInstruction'),
  originalVolume: el('originalVolume'),
  originalVolumeValue: el('originalVolumeValue'),
  dubVolume: el('dubVolume'),
  dubVolumeValue: el('dubVolumeValue'),
  showOverlay: el('showOverlay'),
  echoTarget: el('echoTarget'),
  toggleSettings: el('toggleSettings'),
  settings: el('settings'),
  toggleSession: el('toggleSession'),
  statusDot: el('statusDot'),
  statusText: el('statusText'),
  sourceText: el('sourceText'),
  targetText: el('targetText'),
  askTab: el('askTab'),
  translateOptions: el('translateOptions'),
  assistantOptions: el('assistantOptions'),
};

let settings = Object.assign({}, DEFAULTS);
let running = false;
let tabId = null;
let modelTouched = false;

/* ---------------------------------------------------------------- setup */

function fillSelect(select, entries) {
  entries.forEach(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  });
}

function saveSettings() {
  chrome.storage.local.set(settings).catch(() => {});
}

function readSettings() {
  settings.apiKey = ui.apiKey.value.trim();
  settings.targetLang = ui.targetLang.value;
  settings.voice = ui.voice.value;
  settings.systemInstruction = ui.systemInstruction.value;
  settings.model = ui.model.value.trim();
  settings.originalVolume = Number(ui.originalVolume.value);
  settings.volume = Number(ui.dubVolume.value);
  settings.showOverlay = ui.showOverlay.checked;
  settings.echoTargetLanguage = ui.echoTarget.checked;
}

function applySettings() {
  ui.apiKey.value = settings.apiKey || '';
  ui.targetLang.value = settings.targetLang || DEFAULTS.targetLang;
  ui.voice.value = settings.voice || DEFAULTS.voice;
  ui.systemInstruction.value = settings.systemInstruction || '';
  ui.originalVolume.value = settings.originalVolume;
  ui.dubVolume.value = settings.volume;
  ui.originalVolumeValue.textContent = settings.originalVolume + '%';
  ui.dubVolumeValue.textContent = settings.volume + '%';
  ui.showOverlay.checked = settings.showOverlay !== false;
  ui.echoTarget.checked = !!settings.echoTargetLanguage;
  modelTouched = !!settings.model;
  ui.model.value = settings.model || defaultModel(settings.mode);
  setMode(settings.mode, false);
}

function defaultModel(mode) {
  return mode === 'assistant' ? 'gemini-4-live' : 'gemini-4-live-translate';
}

function setMode(mode, persist) {
  settings.mode = mode;
  document.querySelectorAll('.seg').forEach((button) => {
    const active = button.dataset.mode === mode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  ui.translateOptions.hidden = mode !== 'translate';
  ui.assistantOptions.hidden = mode !== 'assistant';
  ui.askTab.hidden = mode !== 'assistant' || !running;
  if (!modelTouched) ui.model.value = defaultModel(mode);
  if (persist) saveSettings();
}

/* ----------------------------------------------------------------- ui */

const STATUS_LABELS = {
  idle: 'Idle',
  starting: 'Starting…',
  connecting: 'Connecting to Gemini…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  error: 'Error',
};

function renderStatus(status, detail, error) {
  const key = status || 'idle';
  ui.statusText.textContent = error ? error : STATUS_LABELS[key] || key;
  if (detail && !error && key !== 'live') ui.statusText.textContent = detail;
  ui.statusDot.className = 'dot';
  if (key === 'live') ui.statusDot.classList.add('live');
  else if (key === 'error') ui.statusDot.classList.add('error');
  else if (key !== 'idle') ui.statusDot.classList.add('busy');
}

function renderTranscript(source, target, history) {
  ui.sourceText.textContent = source || '';
  ui.targetText.textContent = target || '';
  if (history && history.length) {
    const last = history[history.length - 1];
    if (!ui.sourceText.textContent && last.source) ui.sourceText.textContent = last.source;
    if (!ui.targetText.textContent && last.target) ui.targetText.textContent = last.target;
  }
  pushOverlay(source, target);
}

let overlayPending = false;
function pushOverlay(source, target) {
  if (!settings.showOverlay || tabId === null || !running) return;
  if (overlayPending) return;
  overlayPending = true;
  setTimeout(() => {
    overlayPending = false;
    chrome.tabs
      .sendMessage(tabId, { target: 'content', type: 'overlay', visible: true, source: source, target: target })
      .catch(() => {});
  }, 120);
}

function renderRunning(value) {
  running = value;
  ui.toggleSession.textContent = value ? 'Stop' : settings.mode === 'assistant' ? 'Start assistant' : 'Start dubbing';
  ui.toggleSession.classList.toggle('stop', value);
  ui.askTab.hidden = settings.mode !== 'assistant' || !value;
}

/* -------------------------------------------------------------- actions */

async function start() {
  readSettings();
  if (!settings.apiKey) {
    renderStatus('error', '', 'Add your Gemini API key first.');
    ui.apiKey.focus();
    return;
  }
  if (settings.mode === 'translate' && !settings.targetLang) {
    renderStatus('error', '', 'Pick a target language.');
    return;
  }
  saveSettings();

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tabs && tabs.length ? tabs[0].id : null;

  const config = {
    apiKey: settings.apiKey,
    mode: settings.mode,
    targetLang: settings.targetLang,
    voice: settings.voice,
    model: ui.model.value.trim(),
    originalVolume: settings.originalVolume / 100,
    volume: settings.volume / 100,
    echoTargetLanguage: settings.echoTargetLanguage,
    systemInstruction: settings.systemInstruction,
  };

  ui.toggleSession.disabled = true;
  const response = await chrome.runtime.sendMessage({ target: 'background', type: 'start', config });
  ui.toggleSession.disabled = false;

  if (response && response.ok) {
    renderRunning(true);
    renderStatus('starting');
  } else {
    renderRunning(false);
    renderStatus('error', '', (response && response.error) || 'Could not start the session.');
  }
}

async function stop() {
  ui.toggleSession.disabled = true;
  await chrome.runtime.sendMessage({ target: 'background', type: 'stop' });
  ui.toggleSession.disabled = false;
  renderRunning(false);
  renderStatus('idle');
  ui.sourceText.textContent = '';
  ui.targetText.textContent = '';
}

/* ------------------------------------------------------------- messages */

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.target !== 'popup') return;
  if (message.type !== 'state') return;

  if (typeof message.status === 'string') {
    renderStatus(message.status, message.statusDetail, message.error);
  }
  if (typeof message.source === 'string' || typeof message.target === 'string') {
    renderTranscript(message.source || '', message.target || '', message.history);
  }
  if (typeof message.running === 'boolean') renderRunning(message.running);
});

/* ---------------------------------------------------------------- init */

function wire() {
  ui.toggleSession.addEventListener('click', () => (running ? stop() : start()));

  ui.toggleKey.addEventListener('click', () => {
    const hidden = ui.apiKey.type === 'password';
    ui.apiKey.type = hidden ? 'text' : 'password';
    ui.toggleKey.textContent = hidden ? 'Hide' : 'Show';
  });

  ui.toggleSettings.addEventListener('click', () => {
    ui.settings.hidden = !ui.settings.hidden;
  });

  document.querySelectorAll('.seg').forEach((button) => {
    button.addEventListener('click', () => {
      setMode(button.dataset.mode, true);
      renderRunning(running);
    });
  });

  ui.apiKey.addEventListener('input', () => {
    settings.apiKey = ui.apiKey.value.trim();
    saveSettings();
  });

  ui.targetLang.addEventListener('change', () => {
    settings.targetLang = ui.targetLang.value;
    saveSettings();
  });

  ui.voice.addEventListener('change', () => {
    settings.voice = ui.voice.value;
    saveSettings();
  });

  ui.model.addEventListener('input', () => {
    modelTouched = ui.model.value.trim().length > 0;
    settings.model = ui.model.value.trim();
    saveSettings();
  });

  ui.systemInstruction.addEventListener('input', () => {
    settings.systemInstruction = ui.systemInstruction.value;
    saveSettings();
  });

  ui.originalVolume.addEventListener('input', () => {
    settings.originalVolume = Number(ui.originalVolume.value);
    ui.originalVolumeValue.textContent = settings.originalVolume + '%';
    saveSettings();
  });

  ui.dubVolume.addEventListener('input', () => {
    settings.volume = Number(ui.dubVolume.value);
    ui.dubVolumeValue.textContent = settings.volume + '%';
    saveSettings();
    if (running) {
      chrome.runtime.sendMessage({ target: 'background', type: 'volume', value: settings.volume / 100 }).catch(() => {});
    }
  });

  ui.showOverlay.addEventListener('change', () => {
    settings.showOverlay = ui.showOverlay.checked;
    saveSettings();
    if (!settings.showOverlay && tabId !== null) {
      chrome.tabs.sendMessage(tabId, { target: 'content', type: 'overlay', visible: false }).catch(() => {});
    }
  });

  ui.echoTarget.addEventListener('change', () => {
    settings.echoTargetLanguage = ui.echoTarget.checked;
    saveSettings();
  });

  ui.askTab.addEventListener('click', async () => {
    ui.askTab.disabled = true;
    const response = await chrome.runtime.sendMessage({ target: 'background', type: 'ask-tab' });
    ui.askTab.disabled = false;
    if (response && !response.ok) renderStatus('error', '', response.error);
  });
}

async function init() {
  fillSelect(ui.targetLang, LANGUAGES);
  fillSelect(ui.voice, VOICES);

  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  settings = Object.assign({}, DEFAULTS, stored);
  applySettings();
  wire();

  const state = await chrome.runtime.sendMessage({ target: 'background', type: 'state' });
  if (state && state.running) {
    renderRunning(true);
    renderStatus(state.status || 'live');
    if (state.source || state.target) renderTranscript(state.source || '', state.target || '', state.history);
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs && tabs.length) tabId = tabs[0].id;
  } else {
    renderRunning(false);
    renderStatus('idle');
  }
}

init();
