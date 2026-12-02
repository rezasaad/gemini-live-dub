/*
 * background.js — service worker that owns the session lifecycle.
 *
 * The popup never talks to the offscreen engine directly: it asks the worker,
 * the worker grabs a tab capture stream id (which requires the extension to
 * have been invoked on that tab), spins up the offscreen document and hands
 * everything over.
 */

const OFFSCREEN_URL = 'offscreen.html';
const SESSION_STATE_KEY = 'sessionState';

let activeTabId = null;
let originalVolume = null;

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

// Serialised read-modify-write so a stop/start pair cannot land out of order.
let stateQueue = Promise.resolve();

function setSessionState(patch) {
  stateQueue = stateQueue
    .then(async () => {
      const stored = await chrome.storage.session.get(SESSION_STATE_KEY);
      const next = Object.assign({}, stored[SESSION_STATE_KEY] || {}, patch);
      await chrome.storage.session.set({ [SESSION_STATE_KEY]: next });
    })
    .catch(() => {});
}

async function injectContentScript(tabId) {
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
    /* the tab may not have the content script (chrome:// pages, web store) */
  }
}

async function handleStart(config) {
  await stopSession();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    return { ok: false, error: 'No active tab to dub.' };
  }

  await ensureOffscreen();

  let streamId = null;
  if (config.mode !== 'assistant') {
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    } catch (err) {
      return { ok: false, error: 'Could not capture tab audio: ' + err.message };
    }
  }

  activeTabId = tab.id;

  const injected = await injectContentScript(tab.id);
  if (injected && typeof config.originalVolume === 'number') {
    originalVolume = config.originalVolume;
    await sendToTab(tab.id, { target: 'content', type: 'volume', value: config.originalVolume });
  }

  const response = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'start',
    config: config,
    streamId: streamId,
  });

  setSessionState({
    running: true,
    mode: config.mode,
    tabId: tab.id,
    targetLang: config.targetLang,
    status: 'starting',
  });

  return response && response.ok ? { ok: true } : { ok: false, error: 'The audio engine did not start.' };
}

async function stopSession() {
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
  } catch (_) {
    /* engine was not running */
  }
  if (activeTabId !== null) {
    await sendToTab(activeTabId, { target: 'content', type: 'volume', value: 1 });
    await sendToTab(activeTabId, { target: 'content', type: 'overlay', visible: false });
  }
  activeTabId = null;
  originalVolume = null;
  await closeOffscreen();
  setSessionState({ running: false, status: 'idle', source: '', target: '', history: [] });
}

async function handleAskAboutTab() {
  const state = await chrome.storage.session.get(SESSION_STATE_KEY);
  const session = state[SESSION_STATE_KEY] || {};
  if (!session.running || !session.tabId) {
    return { ok: false, error: 'Start the assistant first.' };
  }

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
  ].filter(Boolean).join('\n');

  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ask', text: question });
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.target) return undefined;

  if (message.target === 'popup') {
    // Mirror engine state into session storage so a reopened popup is in sync.
    setSessionState(message);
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
      chrome.storage.session.get(SESSION_STATE_KEY).then((stored) => {
        sendResponse(stored[SESSION_STATE_KEY] || { running: false, status: 'idle' });
      });
      return true;
    }
    if (message.type === 'ask-tab') {
      handleAskAboutTab().then(sendResponse);
      return true;
    }
    if (message.type === 'volume') {
      chrome.runtime
        .sendMessage({ target: 'offscreen', type: 'volume', value: message.value })
        .catch(() => {});
      sendResponse({ ok: true });
      return true;
    }
  }

  return undefined;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['apiKey']).then(() => {});
});
