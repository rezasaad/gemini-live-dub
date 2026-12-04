/*
 * content.js — runs in the page.
 *
 * Responsibilities:
 *   1. render the live subtitle overlay (source + translation)
 *   2. hand a text snapshot of the page to the assistant when asked
 */

if (!window.__geminiLiveDubLoaded) {
  window.__geminiLiveDubLoaded = true;

  const OVERLAY_ID = '__gemini_live_dub_overlay__';

  let overlayHost = null;
  let overlayRoot = null;
  let overlayEls = null;

  function buildOverlay() {
    if (overlayHost) return;
    overlayHost = document.createElement('div');
    overlayHost.id = OVERLAY_ID;
    overlayHost.style.cssText =
      'all:initial;position:fixed;z-index:2147483647;left:0;right:0;bottom:0;pointer-events:none;';
    overlayRoot = overlayHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .wrap {
        pointer-events: none;
        position: absolute;
        left: 50%;
        bottom: 24px;
        transform: translateX(-50%);
        max-width: min(760px, 92vw);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        text-align: center;
      }
      .card {
        background: rgba(255, 255, 255, 0.94);
        border: 1px solid rgba(15, 23, 42, 0.10);
        border-radius: 12px;
        padding: 10px 16px;
        box-shadow: 0 6px 24px rgba(15, 23, 42, 0.10);
        backdrop-filter: blur(6px);
      }
      .src {
        font-size: 13px;
        line-height: 1.45;
        color: #6b7280;
        margin: 0 0 4px;
        white-space: pre-wrap;
        unicode-bidi: plaintext;
      }
      .tgt {
        font-size: 16px;
        line-height: 1.5;
        color: #111827;
        font-weight: 500;
        margin: 0;
        white-space: pre-wrap;
        unicode-bidi: plaintext;
      }
      .src:empty, .tgt:empty { display: none; }
    `;

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const card = document.createElement('div');
    card.className = 'card';
    const src = document.createElement('p');
    src.className = 'src';
    src.dir = 'auto';
    const tgt = document.createElement('p');
    tgt.className = 'tgt';
    tgt.dir = 'auto';
    card.append(src, tgt);
    wrap.append(card);

    overlayRoot.append(style, wrap);
    overlayEls = { src: src, tgt: tgt };
  }

  function showOverlay(source, target) {
    if (!source && !target) {
      hideOverlay();
      return;
    }
    if (!overlayHost || !overlayHost.isConnected) {
      buildOverlay();
      document.documentElement.appendChild(overlayHost);
    }
    if (overlayEls) {
      overlayEls.src.textContent = source || '';
      overlayEls.tgt.textContent = target || '';
    }
  }

  function hideOverlay() {
    if (overlayHost && overlayHost.isConnected) overlayHost.remove();
  }

  function pageText() {
    let text = '';
    try {
      text = (document.body && document.body.innerText) || '';
    } catch (_) {
      text = '';
    }
    text = text.replace(/\n{3,}/g, '\n\n').trim();
    return { text: text.slice(0, 8000), title: document.title || '' };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== 'content') return undefined;

    if (message.type === 'ping') {
      sendResponse({ ok: true });
      return true;
    }
    if (message.type === 'overlay') {
      if (message.visible === false) hideOverlay();
      else showOverlay(message.source || '', message.target || '');
      sendResponse({ ok: true });
      return true;
    }
    if (message.type === 'page-text') {
      sendResponse(pageText());
      return true;
    }
    return undefined;
  });
}
