export default {
  name: "example-utilities",
  activate(api) {
    api.registerTool({
      name: "example.word_count",
      displayName: "Word count",
      description: "Count Unicode-aware whitespace-delimited words and characters in text.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", maxLength: 100000 }
        },
        required: ["text"],
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          words: { type: "integer", minimum: 0 },
          characters: { type: "integer", minimum: 0 },
          bytes: { type: "integer", minimum: 0 }
        },
        required: ["words", "characters", "bytes"],
        additionalProperties: false
      },
      tags: ["example", "text", "count"],
      risk: "low",
      sideEffect: "none",
      readOnly: true,
      idempotent: true,
      requiresApproval: "never",
      timeoutMs: 1000,
      maxRetries: 0,
      maxResultBytes: 10000,
      alwaysExpose: false,
      provider: "plugin:example-utilities",
      metadata: {}
    }, async ({ text }) => {
      const value = String(text);
      const words = value.trim() ? value.trim().split(/\s+/u).length : 0;
      return {
        words,
        characters: Array.from(value).length,
        bytes: Buffer.byteLength(value)
      };
    });
  }
};
