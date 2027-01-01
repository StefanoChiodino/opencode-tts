const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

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
});
