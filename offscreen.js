/*
 * offscreen.js — the live audio engine.
 *
 * Runs in an offscreen document so it can keep a capture stream and WebSocket
 * alive while the popup is closed. Responsibilities:
 *   1. capture tab audio (or microphone) and stream 16 kHz mono PCM16 to Gemini
 *   2. play back the original tab audio at full quality via a local monitor
 *   3. decode and play Gemini's 24 kHz signed PCM16 audio seamlessly
 *   4. relay transcripts, status, and audio levels to background/popup
 */

const WS_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

const INPUT_RATE = 16000; // Gemini expects 16 kHz mono PCM16 on the wire
const OUTPUT_RATE = 24000; // Gemini returns 24 kHz mono PCM16
const FRAME_SAMPLES = 1600; // 100 ms
const MAX_WS_BUFFERED = 256 * 1024; // drop audio frames if socket backs up >256 KB

const engine = {
  running: false,
  status: 'idle',
  statusDetail: '',
  mode: 'translate',
  config: null,
  ws: null,
  wsReady: false,
  setupDone: false,
  retries: 0,
  reconnectTimer: null,
  stream: null,
  monitor: null,
  captureCtx: null,
  worklet: null,
  playCtx: null,
  gain: null,
  sources: [],
  playHead: 0,
  level: 0,
  lastLevelBroadcast: 0,
  curSource: '',
  curTarget: '',
  history: [],
  lastError: '',
};

const reconnectDelays = [500, 1000, 2000, 4000, 8000, 16000, 30000];

/* ---------------------------------------------------------------- utils */

function broadcast(payload) {
  try {
    chrome.runtime.sendMessage(
      Object.assign({ target: 'popup', type: 'state' }, payload),
      () => void chrome.runtime.lastError
    );
  } catch (_) {
    /* no receiver is fine */
  }
}

function setStatus(status, detail, extra) {
  engine.status = status;
  if (detail !== undefined) engine.statusDetail = detail;
  broadcast(
    Object.assign(
      {
        running: engine.running,
        status: engine.status,
        statusDetail: engine.statusDetail || '',
        error: engine.lastError,
      },
      extra || {}
    )
  );
}

function base64FromBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function bytesFromBase64(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/* ------------------------------------------------------------ websocket */

function buildSetup() {
  const cfg = engine.config || {};
  const model = cfg.model || (engine.mode === 'translate' ? 'gemini-4-live-translate' : 'gemini-4-live');
  const generationConfig = { responseModalities: ['AUDIO'] };

  if (engine.mode === 'translate') {
    generationConfig.translationConfig = {
      targetLanguageCode: cfg.targetLang || 'en',
      echoTargetLanguage: !!cfg.echoTargetLanguage,
    };
  }

  if (cfg.voice && cfg.voice !== 'auto') {
    generationConfig.speechConfig = {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice } },
    };
  }

  const setup = {
    model: model.startsWith('models/') ? model : 'models/' + model,
    generationConfig: generationConfig,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };

  if (engine.mode === 'assistant') {
    setup.realtimeInputConfig = { automaticActivityDetection: { disabled: false } };
    if (cfg.systemInstruction) {
      setup.systemInstruction = { parts: [{ text: cfg.systemInstruction }] };
    }
  } else if (cfg.systemInstruction && cfg.useTranslationInstruction) {
    setup.systemInstruction = { parts: [{ text: cfg.systemInstruction }] };
  }

  return { setup: setup };
}

function connect() {
  if (engine.reconnectTimer) {
    clearTimeout(engine.reconnectTimer);
    engine.reconnectTimer = null;
  }

  const key = (engine.config && engine.config.apiKey) || '';
  if (!key) {
    fail('Missing Gemini API key.');
    stopSession();
    return;
  }

  setStatus('connecting', '');
  engine.setupDone = false;
  engine.wsReady = false;

  let ws;
  try {
    ws = new WebSocket(`${WS_BASE}?key=${encodeURIComponent(key)}`);
  } catch (err) {
    fail('Could not open the Gemini connection: ' + err.message);
    stopSession();
    return;
  }
  engine.ws = ws;

  ws.onopen = () => {
    if (engine.ws !== ws) return;
    engine.wsReady = true;
    ws.send(JSON.stringify(buildSetup()));
  };

  ws.onmessage = (event) => {
    if (engine.ws !== ws) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    handleServerMessage(msg);
  };

  ws.onerror = () => {
    /* onclose carries the details */
  };

  ws.onclose = (event) => {
    if (engine.ws !== ws) return;
    engine.wsReady = false;
    engine.setupDone = false;
    if (!engine.running) return;
    const reason = (event && event.reason) || '';
    if (reason && (reason.indexOf('KEY') === 0 || /api key/i.test(reason))) {
      fail('Gemini rejected the API key: ' + reason);
      stopSession();
      return;
    }
    scheduleReconnect(reason || 'Connection closed, reconnecting…');
  };
}

function scheduleReconnect(reason) {
  if (!engine.running) return;
  const delay = reconnectDelays[Math.min(engine.retries, reconnectDelays.length - 1)];
  engine.retries += 1;
  setStatus('reconnecting', reason);
  engine.reconnectTimer = setTimeout(() => {
    engine.reconnectTimer = null;
    if (engine.running) connect();
  }, delay);
}

function fail(message) {
  engine.lastError = message;
  setStatus('error', message);
}

function handleServerMessage(msg) {
  if (msg.setupComplete) {
    engine.setupDone = true;
    engine.retries = 0;
    engine.lastError = '';
    setStatus('live', '');
    return;
  }
  if (msg.error) {
    const detail = msg.error.message || JSON.stringify(msg.error);
    stopSession();
    fail('Gemini error: ' + detail);
    return;
  }
  const sc = msg.serverContent;
  if (!sc) return;

  if (sc.interrupted) {
    flushPlayback();
  }

  const parts = (sc.modelTurn && sc.modelTurn.parts) || [];
  for (const part of parts) {
    if (part && part.inlineData && part.inlineData.data) {
      enqueuePlayback(part.inlineData.data);
    }
  }

  let transcriptChanged = false;
  if (sc.inputTranscription && sc.inputTranscription.text) {
    engine.curSource += sc.inputTranscription.text;
    transcriptChanged = true;
  }
  if (sc.outputTranscription && sc.outputTranscription.text) {
    engine.curTarget += sc.outputTranscription.text;
    transcriptChanged = true;
  }
  if (sc.turnComplete) {
    if (engine.curSource || engine.curTarget) {
      engine.history.push({ source: engine.curSource, target: engine.curTarget });
      if (engine.history.length > 12) engine.history.shift();
    }
    engine.curSource = '';
    engine.curTarget = '';
    transcriptChanged = true;
  }

  if (transcriptChanged) {
    broadcast({
      running: engine.running,
      source: engine.curSource,
      target: engine.curTarget,
      history: engine.history,
      level: engine.level,
    });
  }
}

/* --------------------------------------------------------------- capture */

async function startCapture(streamId) {
  if (engine.mode === 'assistant') {
    engine.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
  } else {
    if (!streamId) {
      throw new Error('Missing tab capture stream ID.');
    }
    engine.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
    });

    // Play original tab audio at full native quality while keeping Gemini's input at 100%.
    const monitor = new Audio();
    monitor.srcObject = engine.stream;
    const origVol = engine.config && typeof engine.config.originalVolume === 'number' ? engine.config.originalVolume : 0.25;
    monitor.volume = Math.max(0, Math.min(1, origVol));
    monitor.play().catch(() => {});
    engine.monitor = monitor;
  }

  const ctx = new AudioContext({ sampleRate: INPUT_RATE });
  engine.captureCtx = ctx;
  await ctx.audioWorklet.addModule(chrome.runtime.getURL('worklets/pcm-tap.js'));

  const source = ctx.createMediaStreamSource(engine.stream);
  const node = new AudioWorkletNode(ctx, 'pcm-tap', {
    processorOptions: { outRate: INPUT_RATE, frameSize: FRAME_SAMPLES },
  });
  node.port.onmessage = (event) => {
    const data = event.data;
    if (!data || !data.pcm) return;
    engine.level = data.rms || 0;

    const now = performance.now();
    if (now - engine.lastLevelBroadcast >= 120) {
      engine.lastLevelBroadcast = now;
      broadcast({ level: engine.level });
    }

    if (!engine.wsReady || !engine.setupDone) return;
    sendAudio(data.pcm);
  };

  // Keep the worklet in the rendering graph without outputting the 16 kHz tap.
  const silent = ctx.createGain();
  silent.gain.value = 0;
  source.connect(node);
  node.connect(silent);
  silent.connect(ctx.destination);

  engine.worklet = node;
  if (ctx.state === 'suspended') await ctx.resume();
}

function sendAudio(arrayBuffer) {
  if (!engine.ws || engine.ws.readyState !== WebSocket.OPEN) return;
  if (engine.ws.bufferedAmount > MAX_WS_BUFFERED) return;

  const message = {
    realtimeInput: {
      audio: {
        mimeType: `audio/pcm;rate=${INPUT_RATE}`,
        data: base64FromBuffer(arrayBuffer),
      },
    },
  };
  try {
    engine.ws.send(JSON.stringify(message));
  } catch (_) {
    /* transient send failure; the socket will close and we reconnect */
  }
}

/* -------------------------------------------------------------- playback */

function ensurePlayback() {
  if (engine.playCtx) return;
  const ctx = new AudioContext({ sampleRate: OUTPUT_RATE });
  const gain = ctx.createGain();
  const vol = engine.config && typeof engine.config.volume === 'number' ? engine.config.volume : 0.9;
  gain.gain.value = Math.max(0, Math.min(1, vol));
  gain.connect(ctx.destination);
  engine.playCtx = ctx;
  engine.gain = gain;
  engine.playHead = ctx.currentTime;
}

function enqueuePlayback(base64) {
  try {
    ensurePlayback();
    const ctx = engine.playCtx;
    if (ctx.state === 'suspended') ctx.resume();

    const bytes = bytesFromBase64(base64);
    const samples = Math.floor(bytes.length / 2);
    if (!samples) return;

    const buffer = ctx.createBuffer(1, samples, OUTPUT_RATE);
    const channel = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < samples; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }

    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(engine.gain);

    const now = ctx.currentTime;
    if (engine.playHead < now + 0.02) engine.playHead = now + 0.02;
    node.start(engine.playHead);
    engine.playHead += buffer.duration;

    engine.sources.push(node);
    node.onended = () => {
      const idx = engine.sources.indexOf(node);
      if (idx >= 0) engine.sources.splice(idx, 1);
    };
  } catch (err) {
    engine.lastError = 'Playback error: ' + err.message;
  }
}

function flushPlayback() {
  if (!engine.playCtx) return;
  for (const node of engine.sources) {
    try {
      node.stop();
    } catch (_) {
      /* already stopped */
    }
  }
  engine.sources = [];
  engine.playHead = engine.playCtx.currentTime;
}

/* --------------------------------------------------------------- session */

async function startSession(request) {
  stopSession();

  const cfg = request.config || {};
  engine.mode = cfg.mode === 'assistant' ? 'assistant' : 'translate';
  engine.config = cfg;
  engine.running = true;
  engine.retries = 0;
  engine.curSource = '';
  engine.curTarget = '';
  engine.history = [];
  engine.lastError = '';

  setStatus('starting', '');

  try {
    ensurePlayback();
    await startCapture(request.streamId);
    connect();
    return { ok: true };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    stopSession();
    fail(msg);
    return { ok: false, error: msg };
  }
}

function stopSession() {
  engine.running = false;
  if (engine.reconnectTimer) {
    clearTimeout(engine.reconnectTimer);
    engine.reconnectTimer = null;
  }
  if (engine.ws) {
    try {
      engine.ws.close();
    } catch (_) {
      /* ignore */
    }
    engine.ws = null;
  }
  engine.wsReady = false;
  engine.setupDone = false;

  if (engine.monitor) {
    try {
      engine.monitor.pause();
      engine.monitor.srcObject = null;
    } catch (_) {
      /* ignore */
    }
    engine.monitor = null;
  }
  if (engine.worklet) {
    try {
      engine.worklet.port.onmessage = null;
      engine.worklet.disconnect();
    } catch (_) {
      /* ignore */
    }
    engine.worklet = null;
  }
  if (engine.stream) {
    engine.stream.getTracks().forEach((track) => track.stop());
    engine.stream = null;
  }
  if (engine.captureCtx) {
    engine.captureCtx.close().catch(() => {});
    engine.captureCtx = null;
  }
  flushPlayback();
  if (engine.playCtx) {
    engine.playCtx.close().catch(() => {});
    engine.playCtx = null;
    engine.gain = null;
  }
  engine.level = 0;
}

function sendText(text) {
  if (!engine.ws || engine.ws.readyState !== WebSocket.OPEN) return;
  const message = {
    clientContent: {
      turns: [{ role: 'user', parts: [{ text: text }] }],
      turnComplete: true,
    },
  };
  try {
    engine.ws.send(JSON.stringify(message));
  } catch (_) {
    /* ignore */
  }
}

/* -------------------------------------------------------------- messages */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return undefined;

  if (message.type === 'start') {
    startSession(message).then(sendResponse);
    return true;
  }
  if (message.type === 'stop') {
    stopSession();
    engine.lastError = '';
    setStatus('idle', '');
    sendResponse({ ok: true });
    return true;
  }
  if (message.type === 'ask') {
    sendText(message.text);
    sendResponse({ ok: true });
    return true;
  }
  if (message.type === 'volume') {
    const val = Math.max(0, Math.min(1, Number(message.value)));
    if (engine.gain) engine.gain.gain.value = val;
    sendResponse({ ok: true });
    return true;
  }
  if (message.type === 'original-volume') {
    const val = Math.max(0, Math.min(1, Number(message.value)));
    if (engine.monitor) engine.monitor.volume = val;
    sendResponse({ ok: true });
    return true;
  }
  if (message.type === 'ping') {
    sendResponse({ ok: true, running: engine.running, status: engine.status });
    return true;
  }
  return undefined;
});
