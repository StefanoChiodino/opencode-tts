const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RESPONSE_FORMAT_OPTIONS = [
  { value: "mp3", label: "MP3" },
  { value: "opus", label: "Opus" },
  { value: "aac", label: "AAC" },
  { value: "flac", label: "FLAC" },
  { value: "wav", label: "WAV" },
  { value: "pcm", label: "PCM" },
];

const SETTINGS_ENTRIES = [
  { id: "tts-enabled", title: "Enabled", description: "Automatically speak responses when a session goes idle.", keywords: "tts text to speech enable disable" },
  { id: "tts-mode", title: "Mode", description: "Speak a summary or the full response text.", keywords: "summary full" },
  { id: "tts-backend", title: "Backend", description: "TTS engine used to synthesize speech.", keywords: "edge-tts openai-compatible say" },
  { id: "tts-playback", title: "Playback", description: "Play audio on the server host or inside the OpenCode web client.", keywords: "local remote web client audio" },
  { id: "tts-debug", title: "Debug logging", description: "Write TTS debug events to opencode-tts.log.", keywords: "debug log" },
  { id: "tts-openai-base-url", title: "OpenAI-compatible base URL", description: "Endpoint root URL or URL ending in /v1.", keywords: "openai base url endpoint" },
  { id: "tts-openai-api-key", title: "API key", description: "Optional bearer token for the speech endpoint.", keywords: "openai api key token auth" },
  { id: "tts-openai-model", title: "Model", description: "Optional model ID sent to the speech endpoint.", keywords: "openai model" },
  { id: "tts-openai-voice", title: "OpenAI-compatible voice", description: "Optional voice ID sent to the speech endpoint.", keywords: "openai voice" },
  { id: "tts-openai-format", title: "Response format", description: "Audio format requested from the endpoint.", keywords: "mp3 opus aac flac wav pcm format" },
  { id: "tts-voice", title: "Global voice override", description: "Default voice for the active backend.", keywords: "voice" },
  { id: "tts-summary-length", title: "Summary length", description: "Length hint passed to the summary model.", keywords: "summary length sentences words" },
  { id: "tts-summary-provider", title: "Summary provider", description: "Optional provider ID for the summary model.", keywords: "summary provider model" },
  { id: "tts-summary-model", title: "Summary model", description: "Optional model ID for generating summaries.", keywords: "summary model" },
  { id: "tts-edge-voice", title: "Edge TTS voice", description: "Voice used by the Edge TTS backend.", keywords: "edge tts voice" },
  { id: "tts-edge-rate", title: "Edge TTS rate", description: "Speaking rate for the Edge TTS backend.", keywords: "edge tts rate speed" },
  { id: "tts-edge-volume", title: "Edge TTS volume", description: "Volume adjustment for the Edge TTS backend.", keywords: "edge tts volume" },
  { id: "tts-save", title: "Save settings", description: "Persist changes to opencode-tts.jsonc.", keywords: "save apply settings" },
];

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const changed = ctx.CreateSignal();
  let current = null;
  let lastUrl = null;

  Server.OnEvent("rpc.opencode-tts.clip").Connect((event) => {
    const data = event.data || {};
    if (!data.url || data.url === lastUrl) return;
    const endpoint = Servers.Endpoint(event.server || undefined) || Servers.Endpoint();
    if (!endpoint || !endpoint.url) return;
    const base = endpoint.url.replace(/\/+$/, "");
    const url = data.url.startsWith("http://") || data.url.startsWith("https://") ? data.url : base + data.url;
    lastUrl = data.url;
    current = { seq: data.seq, url };
    changed.Fire();
  });

  ctx.AddSlot({
    id: "tts-audio",
    at: "window.overlay",
    render: (view) => {
      const clip = current;
      return view.Memo("tts-audio", clip ? clip.seq + ":" + clip.url : "none", () => {
        if (!clip) return null;
        return ui.video({
          key: "tts-audio-player",
          src: clip.url,
          playing: true,
          muted: false,
          loop: false,
          volume: 1,
          w: 1,
          h: 1,
          opacity: 0,
        });
      });
    },
  });

  // Editors are allocated in fixed setup order so their identities survive hot reloads.
  const voiceEditor = ctx.CreateEditor("");
  const openaiBaseUrlEditor = ctx.CreateEditor("");
  const openaiApiKeyEditor = ctx.CreateEditor("");
  const openaiModelEditor = ctx.CreateEditor("");
  const openaiVoiceEditor = ctx.CreateEditor("");
  const summaryLengthEditor = ctx.CreateEditor("");
  const summaryProviderEditor = ctx.CreateEditor("");
  const summaryModelEditor = ctx.CreateEditor("");
  const edgeVoiceEditor = ctx.CreateEditor("");
  const edgeRateEditor = ctx.CreateEditor("");
  const edgeVolumeEditor = ctx.CreateEditor("");

  let rawConfig = {};
  let draft = {
    enabled: true,
    mode: "summary",
    backend: "edge_tts",
    playback: "local",
    debug: false,
    responseFormat: "mp3",
  };
  let loaded = false;
  let loading = false;
  let saving = false;
  let statusMessage = "";
  let statusError = false;

  function setEditor(editor, value) {
    const next = typeof value === "string" ? value : "";
    if (editor.Text() !== next) editor.SetText(next);
  }

  function editorText(editor) {
    return String(editor.Text() || "").trim();
  }

  function assignOptional(target, key, editor) {
    const value = editorText(editor);
    if (value) target[key] = value;
    else delete target[key];
  }

  function normalizeConfig(config) {
    const source = config && typeof config === "object" && !Array.isArray(config) ? config : {};
    const openai = source.openai_compatible && typeof source.openai_compatible === "object" ? source.openai_compatible : {};
    const edge = source.edge_tts && typeof source.edge_tts === "object" ? source.edge_tts : {};
    const responseFormat = RESPONSE_FORMAT_OPTIONS.some((option) => option.value === openai.responseFormat)
      ? openai.responseFormat
      : "mp3";
    return {
      raw: source,
      draft: {
        enabled: source.enabled !== false,
        mode: source.mode === "full" ? "full" : "summary",
        backend: source.backend === "openai_compatible" || source.backend === "say" ? source.backend : "edge_tts",
        playback: source.playback === "remote" ? "remote" : "local",
        debug: source.debug === true,
        responseFormat,
      },
      editors: {
        voice: typeof source.voice === "string" ? source.voice : "",
        summaryLength: typeof source.summaryLength === "string" ? source.summaryLength : "",
        summaryProvider: typeof source.summaryProvider === "string" ? source.summaryProvider : "",
        summaryModel: typeof source.summaryModel === "string" ? source.summaryModel : "",
        openaiBaseUrl: typeof openai.baseURL === "string" ? openai.baseURL : "",
        openaiApiKey: typeof openai.apiKey === "string" ? openai.apiKey : "",
        openaiModel: typeof openai.model === "string" ? openai.model : "",
        openaiVoice: typeof openai.voice === "string" ? openai.voice : "",
        edgeVoice: typeof edge.voice === "string" ? edge.voice : "",
        edgeRate: typeof edge.rate === "string" ? edge.rate : "",
        edgeVolume: typeof edge.volume === "string" ? edge.volume : "",
      },
    };
  }

  function applyConfig(config) {
    const normalized = normalizeConfig(config);
    rawConfig = normalized.raw;
    draft = normalized.draft;
    const editors = normalized.editors;
    setEditor(voiceEditor, editors.voice);
    setEditor(openaiBaseUrlEditor, editors.openaiBaseUrl);
    setEditor(openaiApiKeyEditor, editors.openaiApiKey);
    setEditor(openaiModelEditor, editors.openaiModel);
    setEditor(openaiVoiceEditor, editors.openaiVoice);
    setEditor(summaryLengthEditor, editors.summaryLength);
    setEditor(summaryProviderEditor, editors.summaryProvider);
    setEditor(summaryModelEditor, editors.summaryModel);
    setEditor(edgeVoiceEditor, editors.edgeVoice);
    setEditor(edgeRateEditor, editors.edgeRate);
    setEditor(edgeVolumeEditor, editors.edgeVolume);
  }

  function rpcOutput(response) {
    if (!response || !response.ok) return null;
    const json = response.json;
    if (!json || typeof json !== "object") return null;
    if (Object.prototype.hasOwnProperty.call(json, "output")) return json.output;
    if (json.data && typeof json.data === "object" && Object.prototype.hasOwnProperty.call(json.data, "output")) {
      return json.data.output;
    }
    if (Object.prototype.hasOwnProperty.call(json, "config")) return json;
    return null;
  }

  function rpcError(response) {
    if (!response) return "No response";
    const json = response.json;
    if (json && typeof json === "object" && typeof json.message === "string") return json.message;
    if (typeof response.error === "string" && response.error) return response.error;
    if (typeof response.text === "string" && response.text) return response.text;
    return "HTTP " + String(response.status || 0);
  }

  function errorMessage(error) {
    if (error && typeof error.message === "string") return error.message;
    return String(error);
  }

  async function loadConfig() {
    try {
      const response = await Server.RpcAsync("opencode-tts", "getConfig", {});
      if (!response || !response.ok) throw new Error(rpcError(response));
      const output = rpcOutput(response);
      applyConfig(output && output.config && typeof output.config === "object" ? output.config : {});
      loaded = true;
      statusMessage = "";
      statusError = false;
    } catch (error) {
      loaded = false;
      statusMessage = "Could not load settings: " + errorMessage(error);
      statusError = true;
    } finally {
      loading = false;
      changed.Fire();
    }
  }

  function startLoad() {
    if (loading) return;
    loading = true;
    statusMessage = "";
    statusError = false;
    changed.Fire();
    task.spawn(loadConfig);
  }

  function buildConfig() {
    const next = JSON.parse(JSON.stringify(rawConfig || {}));
    next.enabled = draft.enabled;
    next.mode = draft.mode;
    next.backend = draft.backend;
    next.playback = draft.playback;
    next.debug = draft.debug;
    assignOptional(next, "voice", voiceEditor);
    assignOptional(next, "summaryLength", summaryLengthEditor);
    assignOptional(next, "summaryProvider", summaryProviderEditor);
    assignOptional(next, "summaryModel", summaryModelEditor);

    const openai = JSON.parse(JSON.stringify(rawConfig.openai_compatible || {}));
    assignOptional(openai, "baseURL", openaiBaseUrlEditor);
    assignOptional(openai, "apiKey", openaiApiKeyEditor);
    assignOptional(openai, "model", openaiModelEditor);
    assignOptional(openai, "voice", openaiVoiceEditor);
    openai.responseFormat = draft.responseFormat;
    next.openai_compatible = openai;

    const edge = JSON.parse(JSON.stringify(rawConfig.edge_tts || {}));
    assignOptional(edge, "voice", edgeVoiceEditor);
    assignOptional(edge, "rate", edgeRateEditor);
    assignOptional(edge, "volume", edgeVolumeEditor);
    if (Object.keys(edge).length > 0) next.edge_tts = edge;
    else delete next.edge_tts;
    return next;
  }

  async function saveConfig() {
    if (saving) return;
    const next = buildConfig();
    if (next.backend === "openai_compatible" && !next.openai_compatible.baseURL) {
      statusMessage = "Base URL is required when using the OpenAI-compatible backend.";
      statusError = true;
      changed.Fire();
      return;
    }
    saving = true;
    statusMessage = "Saving…";
    statusError = false;
    changed.Fire();
    try {
      const response = await Server.RpcAsync("opencode-tts", "updateConfig", { config: next });
      if (!response || !response.ok) throw new Error(rpcError(response));
      const output = rpcOutput(response);
      const saved = output && output.config && typeof output.config === "object" ? output.config : next;
      applyConfig(saved);
      statusMessage = "Settings saved.";
      statusError = false;
    } catch (error) {
      statusMessage = "Could not save settings: " + errorMessage(error);
      statusError = true;
    } finally {
      saving = false;
      changed.Fire();
    }
  }

  function updateDraft(key, value) {
    draft[key] = value;
    changed.Fire();
  }

  function fieldRow(id, title, description, editor, props) {
    return ui.settingsRow(
      { id, title, description },
      ui.field(Object.assign({ key: id + "-field", editor, w: 280, shrink: true, minW: 160 }, props || {}))
    );
  }

  function selectRow(id, title, description, key, options) {
    return ui.settingsRow(
      { id, title, description },
      ui.select({
        key: id + "-select",
        label: title,
        value: draft[key],
        options,
        w: 220,
        shrink: true,
        minW: 150,
        onChange: (event) => {
          if (event && typeof event.value === "string") updateDraft(key, event.value);
        },
      })
    );
  }

  function switchRow(id, title, description, key) {
    return ui.settingsRow(
      { id, title, description },
      ui.switch({
        key: id + "-switch",
        label: title,
        checked: draft[key] === true,
        onChange: (event) => {
          updateDraft(key, event != null && event.checked === true);
        },
      })
    );
  }

  function renderSettingsPage() {
    if (!loaded) {
      if (!loading && !statusError) {
        loading = true;
        task.delay(0, loadConfig);
      }
      if (loading) {
        return ui.col({ key: "tts-settings-loading", w: "full", gap: 12 }, [
          ui.text("Loading OpenCode TTS settings…", { key: "tts-loading", size: 13, color: "text-muted" }),
        ]);
      }
      return ui.col({ key: "tts-settings-error", w: "full", gap: 12 }, [
        ui.text(statusMessage || "Could not load settings.", { key: "tts-load-error", size: 13, color: "status-danger", role: "alert", wrap: true }),
        ui.button({ key: "tts-retry", text: "Retry", variant: "neutral", onPress: () => startLoad() }),
      ]);
    }

    const generalRows = [
      switchRow("tts-enabled", "Enabled", "Automatically speak assistant responses when a session goes idle.", "enabled"),
      selectRow("tts-mode", "Mode", "Speak a summarized version or the full response text.", "mode", [
        { value: "summary", label: "Summary" },
        { value: "full", label: "Full response" },
      ]),
      selectRow("tts-backend", "Backend", "TTS engine used to synthesize speech.", "backend", [
        { value: "edge_tts", label: "Edge TTS" },
        { value: "openai_compatible", label: "OpenAI-compatible" },
        { value: "say", label: "System say" },
      ]),
      selectRow("tts-playback", "Playback", "Play audio on the server host or inside the OpenCode web client.", "playback", [
        { value: "local", label: "Server host" },
        { value: "remote", label: "OpenCode web client" },
      ]),
      switchRow("tts-debug", "Debug logging", "Write TTS debug events to opencode-tts.log.", "debug"),
    ];

    const openaiRows = [
      fieldRow("tts-openai-base-url", "Base URL", "Endpoint root URL or URL ending in /v1.", openaiBaseUrlEditor, {
        placeholder: "http://localhost:8000",
        dir: "ltr",
      }),
      fieldRow("tts-openai-api-key", "API key", "Optional bearer token for the speech endpoint.", openaiApiKeyEditor, {
        placeholder: "Optional",
        secure: true,
      }),
      fieldRow("tts-openai-model", "Model", "Optional model ID sent to the speech endpoint.", openaiModelEditor, {
        placeholder: "e.g. breeze-tts-2",
      }),
      fieldRow("tts-openai-voice", "Voice", "Optional voice ID sent to the speech endpoint.", openaiVoiceEditor, {
        placeholder: "e.g. narrator-male",
      }),
      selectRow("tts-openai-format", "Response format", "Audio format requested from the endpoint.", "responseFormat", RESPONSE_FORMAT_OPTIONS),
    ];

    const summaryRows = [
      fieldRow("tts-voice", "Global voice override", "Default voice for the active backend.", voiceEditor, {
        placeholder: "Optional",
      }),
      fieldRow("tts-summary-length", "Summary length", "Length hint passed to the summary model.", summaryLengthEditor, {
        placeholder: "2 sentences",
      }),
      fieldRow("tts-summary-provider", "Summary provider", "Optional provider ID for the summary model.", summaryProviderEditor, {
        placeholder: "Optional",
      }),
      fieldRow("tts-summary-model", "Summary model", "Optional model ID for generating summaries.", summaryModelEditor, {
        placeholder: "Optional",
      }),
    ];

    const edgeRows = [
      fieldRow("tts-edge-voice", "Voice", "Voice used by the Edge TTS backend.", edgeVoiceEditor, {
        placeholder: "en-US-AvaNeural",
      }),
      fieldRow("tts-edge-rate", "Rate", "Speaking rate for the Edge TTS backend.", edgeRateEditor, {
        placeholder: "+25%",
      }),
      fieldRow("tts-edge-volume", "Volume", "Volume adjustment for the Edge TTS backend.", edgeVolumeEditor, {
        placeholder: "+0%",
      }),
    ];

    const actionRow = ui.settingsRow(
      { id: "tts-save", title: "Save settings", description: "Persist these settings to ~/.config/opencode/opencode-tts.jsonc." },
      ui.row({ key: "tts-actions", gap: 8, align: "center" }, [
        ui.button({
          key: "tts-reload",
          text: "Reload",
          variant: "neutral",
          disabled: saving || loading,
          onPress: () => startLoad(),
        }),
        ui.button({
          key: "tts-save-button",
          text: saving ? "Saving…" : "Save changes",
          variant: "primary",
          loading: saving,
          disabled: saving || loading,
          onPress: () => {
            task.spawn(saveConfig);
          },
        }),
      ])
    );

    const sections = [
      ui.settingsList({ key: "tts-general", title: "General" }, generalRows),
      ui.settingsList({ key: "tts-openai", title: "OpenAI-compatible backend" }, openaiRows),
      ui.settingsList({ key: "tts-summary", title: "Voice and summary" }, summaryRows),
      ui.settingsList({ key: "tts-edge", title: "Edge TTS backend" }, edgeRows),
      ui.settingsList({ key: "tts-actions-list" }, [actionRow]),
    ];
    if (statusMessage) {
      sections.push(
        ui.text(statusMessage, {
          key: "tts-status",
          size: 12,
          color: statusError ? "status-danger" : "status-success",
          role: "status",
          wrap: true,
        })
      );
    }
    return ui.col({ key: "tts-settings-page", w: "full", gap: 16 }, sections);
  }

  // Render directly instead of through view.Memo: memoized pages do not give ui.field text inputs pointer focus in the web client.
  ctx.AddSettingsPage({
    id: "opencode-tts",
    icon: "waveform",
    title: "OpenCode TTS",
    description: "Configure speech playback, backends, and summaries.",
    entries: SETTINGS_ENTRIES,
    render: () => renderSettingsPage(),
  });
});
