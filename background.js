/*
 * background.js — service worker that owns the session lifecycle.
 *
 * State is persisted in chrome.storage.session so MV3 service worker restarts
 * never lose the active tab ID or overlay settings.
 */

const OFFSCREEN_URL = 'offscreen.html';
const SESSION_STATE_KEY = 'sessionState';

let stateQueue = Promise.resolve();
let overlayTimer = null;
let pendingOverlay = null;

function setSessionState(patch) {
  stateQueue = stateQueue
    .then(async () => {
      const stored = await chrome.storage.session.get(SESSION_STATE_KEY);
      const next = Object.assign({}, stored[SESSION_STATE_KEY] || {}, patch);
      await chrome.storage.session.set({ [SESSION_STATE_KEY]: next });
      return next;
    })
    .catch(() => ({}));
  return stateQueue;
}

async function getSessionState() {
  const stored = await chrome.storage.session.get(SESSION_STATE_KEY);
  return stored[SESSION_STATE_KEY] || { running: false, status: 'idle' };
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;

  const reasons = ['USER_MEDIA', 'AUDIO_PLAYBACK'];
  if (chrome.offscreen.Reason && chrome.offscreen.Reason.AUDIO_CAPTURE) {
    reasons.push(chrome.offscreen.Reason.AUDIO_CAPTURE);
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: reasons,
    justification:
      'Capture tab audio or microphone input and play back the Gemini Live translation.',
  });
}

async function closeOffscreen() {
  if (await chrome.offscreen.hasDocument()) {
    await chrome.offscreen.closeDocument();
  }
}

async function ensureContentScript(tabId) {
  if (!tabId) return false;
  try {
    const res = await chrome.tabs.sendMessage(tabId, { target: 'content', type: 'ping' });
    if (res && res.ok) return true;
  } catch (_) {
    /* not injected yet */
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['content.js'],
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function sendToTab(tabId, payload) {
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, payload);
  } catch (_) {
    /* tab may be closed or a restricted chrome:// / web store page */
  }
}

function scheduleOverlayPush(tabId, source, target) {
  pendingOverlay = { tabId, source, target };
  if (overlayTimer) return;
  overlayTimer = setTimeout(() => {
    overlayTimer = null;
    if (!pendingOverlay) return;
    const item = pendingOverlay;
    pendingOverlay = null;
    sendToTab(item.tabId, {
      target: 'content',
      type: 'overlay',
      visible: true,
      source: item.source,
      target: item.target,
    });
  }, 100);
}

async function handleStart(config) {
  await stopSession();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    return { ok: false, error: 'No active tab to dub.' };
  }

  let streamId = null;
  if (config.mode !== 'assistant') {
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (err) {
      return { ok: false, error: 'Could not capture tab audio: ' + err.message };
    }
  }

  await ensureOffscreen();
  await ensureContentScript(tab.id);

  await setSessionState({
    running: true,
    mode: config.mode,
    tabId: tab.id,
    targetLang: config.targetLang,
    showOverlay: config.showOverlay !== false,
    status: 'starting',
    statusDetail: '',
    error: '',
    source: '',
    target: '',
    history: [],
  });

  let response;
  try {
    response = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'start',
      config: config,
      streamId: streamId,
    });
  } catch (err) {
    await stopSession();
    return { ok: false, error: 'Could not reach the audio engine: ' + err.message };
  }

  if (!response || !response.ok) {
    const errMsg = (response && response.error) || 'The audio engine did not start.';
    await stopSession();
    return { ok: false, error: errMsg };
  }

  return { ok: true };
}

async function stopSession() {
  if (overlayTimer) {
    clearTimeout(overlayTimer);
    overlayTimer = null;
  }
  pendingOverlay = null;

  const session = await getSessionState();

  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
  } catch (_) {
    /* engine was not running */
  }

  if (typeof session.tabId === 'number') {
    await sendToTab(session.tabId, { target: 'content', type: 'overlay', visible: false });
  }

  await closeOffscreen();
  await setSessionState({
    running: false,
    tabId: null,
    status: 'idle',
    statusDetail: '',
    source: '',
    target: '',
    history: [],
  });
}

async function handleAskAboutTab() {
  const session = await getSessionState();
  if (!session.running || typeof session.tabId !== 'number') {
    return { ok: false, error: 'Start the assistant first.' };
  }

  await ensureContentScript(session.tabId);

  let pageText = '';
  let pageTitle = '';
  try {
    const reply = await chrome.tabs.sendMessage(session.tabId, { target: 'content', type: 'page-text' });
    pageText = (reply && reply.text) || '';
    pageTitle = (reply && reply.title) || '';
  } catch (_) {
    pageText = '';
  }

  const question = [
    'The user is asking about the page that is currently open in their browser tab.',
    pageTitle ? `Page title: ${pageTitle}` : '',
    pageText ? `Page content:\n${pageText.slice(0, 6000)}` : 'No page text could be read from this tab.',
    'Answer the user out loud, briefly and concretely, based on this page.',
  ]
    .filter(Boolean)
    .join('\n');

  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ask', text: question });
  return { ok: true };
}

chrome.tabs.onRemoved.addListener(async (closedTabId) => {
  const session = await getSessionState();
  if (session.running && session.tabId === closedTabId) {
    await stopSession();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.target) return undefined;

  if (message.target === 'popup') {
    // Mirror engine state into session storage and keep the page overlay updated even when popup is closed.
    const patch = {};
    if (typeof message.running === 'boolean') patch.running = message.running;
    if (typeof message.status === 'string') patch.status = message.status;
    if (typeof message.statusDetail === 'string') patch.statusDetail = message.statusDetail;
    if (typeof message.error === 'string') patch.error = message.error;
    if (typeof message.source === 'string') patch.source = message.source;
    if (typeof message.target === 'string') patch.target = message.target;
    if (Array.isArray(message.history)) patch.history = message.history;

    setSessionState(patch).then((next) => {
      if (
        next.running &&
        next.showOverlay !== false &&
        typeof next.tabId === 'number' &&
        (typeof message.source === 'string' || typeof message.target === 'string')
      ) {
        const src = next.source || (next.history && next.history.length ? next.history[next.history.length - 1].source : '');
        const tgt = next.target || (next.history && next.history.length ? next.history[next.history.length - 1].target : '');
        if (src || tgt) scheduleOverlayPush(next.tabId, src, tgt);
      }
    });
    return undefined;
  }

  if (message.target === 'background') {
    if (message.type === 'start') {
      handleStart(message.config || {}).then(sendResponse);
      return true;
    }
    if (message.type === 'stop') {
      stopSession().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (message.type === 'state') {
      getSessionState().then(sendResponse);
      return true;
    }
    if (message.type === 'ask-tab') {
      handleAskAboutTab().then(sendResponse);
      return true;
    }
    if (message.type === 'volume') {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'volume', value: message.value }).catch(() => {});
      sendResponse({ ok: true });
      return true;
    }
    if (message.type === 'original-volume') {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'original-volume', value: message.value }).catch(() => {});
      sendResponse({ ok: true });
      return true;
    }
    if (message.type === 'overlay-toggle') {
      const visible = !!message.visible;
      setSessionState({ showOverlay: visible }).then((next) => {
        if (!visible && typeof next.tabId === 'number') {
          sendToTab(next.tabId, { target: 'content', type: 'overlay', visible: false });
        }
      });
      sendResponse({ ok: true });
      return true;
    }
  }

  return undefined;
});
