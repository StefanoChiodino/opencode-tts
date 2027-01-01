const STYLE = `
:root { color-scheme: dark; --bg: #111317; --panel: #1a1e25; --border: #2c333e; --text: #e8edf3; --muted: #9aa6b5; --accent: #5aa7ff; --ok: #55d187; --warn: #e7b04a; --error: #ff7b7b; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); }
main { max-width: 760px; margin: 0 auto; padding: 28px 18px 48px; }
h1 { font-size: 22px; margin: 0 0 4px; }
p { margin: 0 0 14px; color: var(--muted); }
.card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; margin-top: 14px; }
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
button { background: var(--accent); color: #07111f; border: 0; border-radius: 8px; padding: 10px 14px; font-weight: 650; cursor: pointer; }
button.secondary { background: #29313d; color: var(--text); }
button:disabled { opacity: .55; cursor: default; }
input { flex: 1; min-width: 180px; background: #0d1015; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
.status { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; }
.dot { width: 9px; height: 9px; border-radius: 50%; background: var(--muted); }
.status.ok .dot { background: var(--ok); }
.status.pending .dot { background: var(--warn); }
.status.error .dot { background: var(--error); }
.hint { margin-top: 10px; color: var(--muted); font-size: 13px; }
#log { list-style: none; margin: 10px 0 0; padding: 0; max-height: 260px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
#log li { padding: 5px 0; border-bottom: 1px solid var(--border); color: var(--muted); }
#log li.error { color: var(--error); }
#log li.playing { color: var(--accent); }
#log li.done { color: var(--ok); }
.meta { color: var(--muted); font-size: 13px; margin-left: auto; }
`

export const REMOTE_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>opencode-tts remote playback</title>
<style>${STYLE}</style>
</head>
<body>
<main>
  <h1>opencode-tts remote playback</h1>
  <p>Audio generated on your OpenCode server plays in this tab on this device. Keep this tab open and enable audio once.</p>

  <section class="card">
    <div class="row">
      <button id="enable" type="button">Enable audio</button>
      <button id="test" type="button" class="secondary">Test sound</button>
      <span id="status" class="status pending"><span class="dot"></span><span id="status-text">Connecting…</span></span>
    </div>
    <div id="hint" class="hint">Browsers block sound until you click “Enable audio”.</div>
  </section>

  <section class="card">
    <form id="token-form" class="row">
      <input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="Access token (if configured)">
      <button type="submit">Connect</button>
      <span id="queue" class="meta">0 clips queued</span>
    </form>
  </section>

  <section class="card">
    <div class="row">
      <strong>Activity</strong>
    </div>
    <ul id="log"></ul>
  </section>
</main>
<script>
(function () {
  var STORAGE_KEY = "opencode-tts-remote-token";
  var params = new URLSearchParams(location.search);
  var queryToken = params.get("token");
  if (queryToken !== null) {
    try { localStorage.setItem(STORAGE_KEY, queryToken); } catch (_) {}
    params.delete("token");
    var qs = params.toString();
    history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
  }
  var token = queryToken !== null ? queryToken : "";
  if (queryToken === null) {
    try { token = localStorage.getItem(STORAGE_KEY) || ""; } catch (_) {}
  }

  var enableButton = document.getElementById("enable");
  var testButton = document.getElementById("test");
  var statusEl = document.getElementById("status");
  var statusText = document.getElementById("status-text");
  var hintEl = document.getElementById("hint");
  var tokenInput = document.getElementById("token");
  var tokenForm = document.getElementById("token-form");
  var queueEl = document.getElementById("queue");
  var logEl = document.getElementById("log");

  tokenInput.value = token;

  var source = null;
  var audio = null;
  var pendingBuffers = [];
  var activeSources = 0;
  var nextStart = 0;

  function setStatus(text, kind) {
    statusText.textContent = text;
    statusEl.className = "status " + kind;
  }

  function addLog(text, kind) {
    var item = document.createElement("li");
    item.textContent = new Date().toLocaleTimeString() + "  " + text;
    if (kind) item.className = kind;
    logEl.insertBefore(item, logEl.firstChild);
    while (logEl.children.length > 40) logEl.removeChild(logEl.lastChild);
  }

  function updateQueue() {
    var total = pendingBuffers.length + activeSources;
    queueEl.textContent = total + (total === 1 ? " clip queued" : " clips queued");
  }

  function updateHint() {
    if (!audio || !audio.enabled) {
      hintEl.textContent = "Browsers block sound until you click “Enable audio”.";
    } else if (audio.ctx.state !== "running") {
      hintEl.textContent = "Audio is still suspended by the browser. Click “Enable audio” again.";
    } else {
      hintEl.textContent = "Audio ready. New clips will play automatically.";
    }
  }

  function withToken(path) {
    var url = new URL(path, location.href);
    if (token) url.searchParams.set("token", token);
    return url.toString();
  }

  function scheduleBuffer(buffer, meta) {
    if (!audio || !audio.enabled || audio.ctx.state !== "running") {
      pendingBuffers.push({ buffer: buffer, meta: meta });
      updateQueue();
      updateHint();
      return;
    }
    var sourceNode = audio.ctx.createBufferSource();
    sourceNode.buffer = buffer;
    sourceNode.connect(audio.ctx.destination);
    var now = audio.ctx.currentTime;
    var start = Math.max(now + 0.03, nextStart);
    nextStart = start + buffer.duration;
    activeSources += 1;
    updateQueue();
    addLog("Playing clip " + (meta && meta.seq !== undefined ? meta.seq : "?"), "playing");
    sourceNode.onended = function () {
      activeSources -= 1;
      updateQueue();
      addLog("Finished clip " + (meta && meta.seq !== undefined ? meta.seq : "?"), "done");
    };
    sourceNode.start(start);
  }

  function decodeAndSchedule(data, meta) {
    if (!audio) return;
    var copy = data.slice(0);
    audio.ctx.decodeAudioData(copy).then(function (buffer) {
      scheduleBuffer(buffer, meta);
    }).catch(function (error) {
      addLog("Could not decode clip: " + error.message, "error");
    });
  }

  function handleClip(meta) {
    addLog("Received clip " + meta.seq + " (" + meta.extension + ", " + Math.max(1, Math.round(meta.size / 1024)) + " KB)", "queued");
    fetch(withToken("/clip/" + encodeURIComponent(meta.seq))).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.arrayBuffer();
    }).then(function (data) {
      if (audio && audio.enabled) {
        decodeAndSchedule(data, meta);
      } else {
        pendingBuffers.push({ data: data, meta: meta });
        updateQueue();
        updateHint();
      }
    }).catch(function (error) {
      addLog("Could not download clip: " + error.message, "error");
    });
  }

  function enableAudio() {
    var AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) {
      addLog("Web Audio is not supported in this browser", "error");
      return Promise.resolve(false);
    }
    if (!audio) audio = { ctx: new AudioCtor(), enabled: false };
    var resume = audio.ctx.state === "running" ? Promise.resolve() : audio.ctx.resume();
    return resume.then(function () {
      audio.enabled = true;
      if (audio.ctx.state === "running") {
        enableButton.textContent = "Audio enabled";
        enableButton.disabled = true;
      }
      updateHint();
      var queued = pendingBuffers;
      pendingBuffers = [];
      queued.forEach(function (item) {
        if (item.buffer) {
          scheduleBuffer(item.buffer, item.meta);
        } else if (item.data) {
          decodeAndSchedule(item.data, item.meta);
        }
      });
      updateQueue();
      return audio.ctx.state === "running";
    }).catch(function (error) {
      addLog("Could not enable audio: " + error.message, "error");
      updateHint();
      return false;
    });
  }

  function connect() {
    if (source) {
      source.close();
      source = null;
    }
    setStatus("Connecting…", "pending");
    try {
      source = new EventSource(withToken("/events"));
    } catch (error) {
      setStatus("Invalid receiver URL", "error");
      addLog("Could not connect: " + error.message, "error");
      return;
    }
    source.onopen = function () {
      setStatus("Connected — waiting for audio", "ok");
    };
    source.onerror = function () {
      setStatus("Disconnected — retrying (check token)", "error");
    };
    source.addEventListener("clip", function (event) {
      var meta;
      try { meta = JSON.parse(event.data); } catch (_) { return; }
      handleClip(meta);
    });
  }

  enableButton.addEventListener("click", function () {
    enableAudio();
  });

  testButton.addEventListener("click", function () {
    enableAudio().then(function () {
      return fetch(withToken("/test"));
    }).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      addLog("Requested test sound");
    }).catch(function (error) {
      addLog("Test failed: " + error.message, "error");
    });
  });

  tokenForm.addEventListener("submit", function (event) {
    event.preventDefault();
    token = tokenInput.value.trim();
    try {
      if (token) localStorage.setItem(STORAGE_KEY, token);
      else localStorage.removeItem(STORAGE_KEY);
    } catch (_) {}
    connect();
  });

  updateQueue();
  updateHint();
  connect();
})();
</script>
</body>
</html>
`
