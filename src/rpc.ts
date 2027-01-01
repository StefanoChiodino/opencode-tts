import { Rpc } from "@opencode/plugin/rpc"

export const TtsRpc = Rpc.define({
  id: "opencode-tts",
  methods: {
    ping: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    clip: {
      schema: {
        type: "object",
        properties: {
          seq: { type: "number" },
          url: { type: "string" },
          extension: { type: "string" },
        },
        required: ["seq", "url", "extension"],
        additionalProperties: false,
      },
    },
  },
})
