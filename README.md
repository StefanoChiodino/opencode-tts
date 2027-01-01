# opencode-tts

An [OpenCode](https://opencode.ai) plugin that automatically speaks assistant responses when a session goes idle.

https://github.com/user-attachments/assets/cf1c3166-dbd7-43b8-8215-1ea12d336463

## How it works

The plugin listens for session idle events and automatically:

1. Captures the latest assistant message
2. Either summarizes it (default) or uses the full text (configurable)
3. Converts it to speech using a local TTS engine or an OpenAI-compatible TTS endpoint

## Install

Add the plugin to the OpenCode V2 `plugins` array in your OpenCode config (`~/.config/opencode/opencode.json` or `opencode.jsonc`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-tts"]
}
```

## Modes

- **summary** (default): Auto-speaks a summarized version of each response
- **full**: Auto-speaks the complete response text

## User controls

Use these slash commands to manage TTS behavior:

| Command | Effect |
| --- | --- |
| `/tts-mode-summary` | Switch to summary mode (default) |
| `/tts-mode-full` | Switch to full text mode |
| `/tts-on` | Enable automatic TTS |
| `/tts-off` | Disable automatic TTS |
| `/tts-speak <text>` | Speak arbitrary text immediately |
| `/tts-repeat` | Re-speak the last response in the current session |
| `/tts-uninstall` | Remove plugin files and clean up `opencode.json` |

Mode and status changes persist across sessions.

## Configuration

Plugin settings live in `~/.config/opencode/plugins/opencode-tts.jsonc`:

```jsonc
{
  "enabled": true,          // false to disable TTS — persisted across sessions
  "mode": "summary",        // "summary" | "full" — persisted across sessions
  "debug": false,
  "backend": "edge_tts",    // "edge_tts" | "openai_compatible" | "say"
  "playback": "local",      // "local" (server host) | "remote" (browser receiver on another device)
  "remotePlayback": {
    "host": "127.0.0.1",    // set "0.0.0.0" to let devices on LAN/Tailscale connect directly
    "port": 17860,
    "token": "...",         // optional; generated and saved on first remote start, "" disables auth
    "publicURL": "http://my-server:17860" // optional URL shown/logged for the receiver
  },
  "voice": "...",           // voice override for the active backend
  "openai_compatible": {
    "baseURL": "http://localhost:8000", // server root or a URL ending in /v1
    "apiKey": "...",          // optional; omit for servers without authentication
    "model": "...",           // optional model ID
    "voice": "...",           // optional endpoint-specific voice
    "responseFormat": "mp3"   // "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm"
  },
  "summaryLength": "2 sentences", // free-text length hint passed to the LLM (e.g. "30 words", "3 short sentences")
  "summaryProvider": "...", // provider ID for the summary model
  "summaryModel": "...",    // model ID for the summary model
  "edge_tts": {
    "voice": "en-US-AvaNeural",
    "rate": "+25%",
    "volume": "+0%"
  }
}
```

The plugin auto-installs `edge-tts` into a managed Python venv at `~/.config/opencode/tts-venv` on first use.

### Summary model

The plugin resolves the model for summary generation in this order:

1. `summaryProvider` + `summaryModel` from the plugin config
2. The model that produced the assistant response
3. The OpenCode default model
4. `small_model` / `model` from your OpenCode config (legacy fallback)
5. Text fallback: first 40 words of the raw response

Summary generation uses OpenCode's model API, so provider credentials and settings stay managed by OpenCode.

## Remote playback

By default (`"playback": "local"`), audio is played on the machine running the OpenCode server with `afplay`, `ffplay`, or `mpg123`. That requires a working audio output device there.

When OpenCode runs on a headless server (for example an SSH or Tailscale host) and you use a remote TUI or the web client, set `"playback": "remote"` instead:

```jsonc
{
  "backend": "openai_compatible",
  "playback": "remote",
  "remotePlayback": {
    "host": "0.0.0.0",
    "port": 17860,
    "token": "choose-a-secret"
  },
  "openai_compatible": {
    "baseURL": "http://ichor-svr:8005",
    "model": "breeze-tts-2",
    "voice": "narrator-male",
    "responseFormat": "mp3"
  }
}
```

In remote mode the plugin generates the audio as usual and publishes each clip to a small token-protected receiver server. Open the receiver URL in a browser on the device that should play sound:

```text
http://<server-host>:17860/?token=<token>
```

Click **Enable audio** once (browsers block sound before a user gesture) and leave that tab open. You can use **Test sound** to check the connection. The receiver works for both TUI sessions (including TUI running on the server over SSH) and the OpenCode web client, since playback happens in your laptop's browser rather than on the server.

Notes:

- `remotePlayback.host` defaults to `127.0.0.1`. Set it to `0.0.0.0` for direct Tailscale/LAN access, or keep the default and forward the port over SSH (`ssh -L 17860:127.0.0.1:17860 my-server`).
- If `remotePlayback.token` is omitted, a random token is generated and saved to the plugin config on first start. An empty string (`""`) disables authentication.
- Clips are kept briefly for reconnect/replay; opening the receiver later does not replay old responses.
- If multiple OpenCode processes on the same host load the plugin with the same port and token (for example the background service and a standalone `opencode serve`), the first one hosts the receiver and the others forward clips to it.
- The `say` backend synthesizes directly on the server host and cannot be used with `"playback": "remote"`. Use `edge_tts` or `openai_compatible` instead.

## TTS backends

**`edge_tts`** (default): Uses Microsoft Edge's neural TTS. Auto-installed. Requires an audio player: `afplay` (macOS built-in), `ffplay`, or `mpg123`.

The default voice is `en-US-AvaNeural`, which is recommended for English. Edge TTS supports a wide range of languages and locales — you can use any multilingual voice (e.g. `en-US-AvaMultilingualNeural`) or switch to a completely different language (e.g. `it-IT-ElsaNeural` for Italian, `fr-FR-DeniseNeural` for French). Run `edge-tts --list-voices` to see all available voices.

**`openai_compatible`**: Uses an OpenAI-compatible `POST /v1/audio/speech` endpoint. Configure `baseURL`, and optionally `apiKey`, `model`, `voice`, and `responseFormat` under `openai_compatible`. The global `voice` setting is used when the endpoint does not define one. Playback uses `afplay`, `ffplay`, or `mpg123` as with the other file-based backend. Raw PCM playback assumes signed 16-bit, 24 kHz, mono audio and requires `ffplay`.

Playback happens on the machine running the OpenCode server with the default `"playback": "local"`, so that machine needs a working audio output device (or a configured system audio route). Remote TUI/Web clients do not receive audio in local mode; use [`"playback": "remote"`](#remote-playback) to play audio in a browser on your own device. Playback failures are reported as command errors and logged when `debug` is enabled.

For example, to use the `breeze-tts` service published on `ichor-svr`:

```jsonc
{
  "backend": "openai_compatible",
  "openai_compatible": {
    "baseURL": "http://ichor-svr:8005",
    "model": "breeze-tts-2",
    "voice": "narrator-male",
    "responseFormat": "mp3"
  }
}
```

**`say`**: Uses macOS `say` or Linux `spd-say`/`espeak`. No install needed.

To use a custom edge-tts executable:

```jsonc
{
  "edge_tts": {
    "command": ["python3", "-m", "edge_tts"]
  }
}
```

## Local development

Build:

```bash
npm install
npm test
npm run typecheck
npm run build
```

Checkout and point to the local plugin directory (OpenCode V2 uses `plugins`):

```json
{
  "plugins": ["file:///path/to/opencode-tts"]
}
```
