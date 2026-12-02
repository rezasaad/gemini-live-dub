# Gemini Live Dub

<div dir="rtl">

**افزونه‌ی کروم برای دوبله‌ی زنده، ترجمه‌ی گفتار و دستیار صوتی — بر پایه‌ی Gemini Live API با کلید API خودتان.**

صدای هر تبِ کروم را زنده می‌گیرد، به Gemini 4 Live Translate می‌فرستد و صدای ترجمه‌شده را همان لحظه پخش می‌کند. هیچ سرور واسطی در مسیر نیست؛ صدا و کلید API مستقیم به گوگل می‌رود.

---

## نصب در ۳ قدم

۱. پوشه‌ی `gemini-live-dub` را از فایل zip خارج کنید (یا مستقیم از همین پوشه استفاده کنید).
۲. در کروم به `chrome://extensions` بروید، **Developer mode** را روشن کنید و **Load unpacked** را بزنید و پوشه‌ی `gemini-live-dub` را انتخاب کنید.
۳. کلید API را از <https://aistudio.google.com/apikey> بگیرید، داخل افزونه بگذارید و **Start dubbing** را بزنید.

> نیازمندی: کروم ۱۱۶ به بالا، و تبی که واقعاً در حال پخش صدا باشد. صفحات `chrome://` و فروشگاه قابل ضبط نیستند.

## استفاده

| حالت | کارکرد |
| --- | --- |
| **Translate** | صدای تب را زنده به زبان دلخواه ترجمه می‌کند و ترجمه را با صدای AI پخش می‌کند (زیرنویس اختیاری روی صفحه). |
| **Assistant** | به میکروفون گوش می‌دهد و با Gemini 4 Live حرف می‌زند؛ دکمه‌ی **Ask about this tab** هم محتوای صفحه‌ی باز را برایش می‌خواند. |

تنظیمات (چرخ‌دنده): مدل، بلندی صدای اصلی، بلندی صدای دوبله، زیرنویس روی صفحه، `Echo target language` و دستور سیستم.

## نکته‌ها

- کلید API فقط روی همین دستگاه ذخیره می‌شود و مستقیم به `generativelanguage.googleapis.com` فرستاده می‌شود.
- هزینه‌ی ترجمه از سهمیه‌ی Gemini API شما کم می‌شود (مدل‌های Live مصرف توکن صوتی دارند).
- اگر اتصال قطع شود، افزونه خودش با backoff دوباره وصل می‌شود.

</div>

---

# English reference

## What it does

A minimal, light-theme Manifest V3 extension that turns any Chrome tab into a live
dubbing pipeline powered by Google's **Gemini 4 Live / Gemini 4 Live Translate** models
through the Gemini Live API.

- **Translate mode** — captures the audio of the active tab, streams it to
  `gemini-4-live-translate`, and plays the translated speech back locally (24 kHz PCM).
  The original page keeps playing; you can duck it from the settings.
- **Assistant mode** — captures the microphone and talks back with `gemini-4-live`.
  The *Ask about this tab* button sends a text snapshot of the current page as context.
- **Subtitles** — the source and translated transcripts are rendered in the popup and,
  optionally, in a small overlay on the page.

Nothing is proxied: audio and your API key go straight from the browser to
`generativelanguage.googleapis.com`.

## Install

1. Unzip this folder (or use it as-is).
2. Open `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the
   `gemini-live-dub` folder.
3. Get an API key from <https://aistudio.google.com/apikey>, paste it into the popup and
   press **Start dubbing**.

Requires Chrome 116+ (offscreen documents, `tabCapture` with `targetTabId`). The tab has to
actually be playing sound — Chrome system pages and the Web Store cannot be captured.

## Using it

| Mode | Behaviour |
| --- | --- |
| **Translate** | Live dubbing of the tab audio into the target language, with an optional subtitle overlay. |
| **Assistant** | Push-to-talk style conversation with the microphone; *Ask about this tab* adds page context. |

Advanced settings (gear icon): model id, original-audio volume, dubbed-audio volume,
subtitles on the page, *Echo target language*, and the assistant system instruction.

## How it works

```
popup ──(start)──▶ service worker ──▶ chrome.tabCapture.getMediaStreamId()
                                        │
                                        ▼
                            offscreen document
                             ├── AudioContext @ 16 kHz ── AudioWorklet ──▶ PCM16 frames
                             ├── WebSocket ──▶ Gemini Live API (v1beta)
                             └── AudioContext @ 24 kHz ──▶ speakers
```

Files:

| File | Role |
| --- | --- |
| `manifest.json` | MV3 manifest, permissions, CSP. |
| `popup.html/.css/.js` | The UI. Settings live in `chrome.storage.local`. |
| `background.js` | Session lifecycle: offscreen document, tab capture stream id, content-script injection. |
| `offscreen.html/.js` | The live engine: capture, WebSocket, playback, transcripts. |
| `worklets/pcm-tap.js` | AudioWorklet that resamples the capture graph to 16 kHz mono PCM16. |
| `content.js` | Page overlay, original-audio ducking, page-text extraction. |

### Live API wire format used

Connect to:

```
wss://generativelanguage.googleapis.com/ws/
  google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=<API_KEY>
```

First frame (setup):

```json
{
  "setup": {
    "model": "models/gemini-4-live-translate",
    "generationConfig": {
      "responseModalities": ["AUDIO"],
      "translationConfig": { "targetLanguageCode": "fa", "echoTargetLanguage": false }
    },
    "inputAudioTranscription": {},
    "outputAudioTranscription": {},
    "realtimeInputConfig": { "automaticActivityDetection": { "disabled": false } }
  }
}
```

Audio in — 16 kHz mono PCM16, base64, 100 ms frames:

```json
{ "realtimeInput": { "mediaChunks": [ { "mimeType": "audio/pcm;rate=16000", "data": "<base64>" } ] } }
```

Audio out — 24 kHz mono PCM16 inside `serverContent.modelTurn.parts[].inlineData.data`;
transcripts arrive as `serverContent.inputTranscription.text` and
`serverContent.outputTranscription.text`; `serverContent.interrupted` flushes the
playback queue.

### Models

| Purpose | Model id |
| --- | --- |
| Live dubbing / translation | `gemini-4-live-translate` |
| Voice assistant | `gemini-4-live` |
| Fallback translate model | `gemini-3.5-live-translate-preview` |

The model field in *Advanced settings* is editable, so you can switch to any Live model
your key has access to. Voices are the prebuilt Gemini voices (`Puck`, `Charon`, `Kore`,
`Fenrir`, `Aoede`, `Leda`, `Orus`, `Zephyr`, …); leave it on *Auto* to let the model mirror
the original speaker.

## Privacy

- The API key is stored in `chrome.storage.local` on your machine and is sent only to
  Google.
- Tab audio and microphone audio are streamed to Google's Live API endpoint and are not
  stored by the extension.
- The extension adds no analytics, no remote code and no third-party servers.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Gemini rejected the API key` | The key is wrong or the Live API is not enabled for that project. |
| `Gemini error: model not found` | Change the model id in Advanced settings to one your key can use. |
| No dubbed audio | The tab must be playing sound. Check the **Original audio** slider — set it to 100 % while testing, and confirm the input meter moves. |
| Microphone blocked | Allow the microphone when Chrome asks; reload the tab if the permission prompt does not appear. |
| Connection drops repeatedly | The Live session may have hit a duration limit; the extension reconnects automatically with backoff. |

## Sources

- Gemini Live API docs: <https://ai.google.dev/gemini-api/docs/live-api>
- Gemini 4 Live / Live Translate announcement (2 Dec 2026):
  <https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-live-gemini-4-live-translate/>
- Official translate sample: `google-gemini/gemini-live-api-examples` → `command-line/python/translate.py`
