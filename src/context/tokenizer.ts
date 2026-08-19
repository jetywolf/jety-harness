import type { Directive, MemoryRecord, Message, MessagePart, ModelToolDefinition } from "../types.js";

export interface TokenCounter {
  countText(text: string): number;
  countMessage(message: Message): number;
  countDirective(directive: Directive): number;
  countTool(tool: ModelToolDefinition): number;
  countMemory(memory: MemoryRecord): number;
}

function partText(part: MessagePart): string {
  switch (part.type) {
    case "text": return part.text;
    case "image": return `[image ${part.mimeType} ${part.url ?? part.dataBase64?.length ?? ""}]`;
    case "file": return `[file ${part.name} ${part.mimeType} ${part.url ?? part.fileId ?? part.dataBase64?.length ?? ""}]`;
    case "tool_call": return `${part.name} ${JSON.stringify(part.arguments)}`;
    case "tool_result": return `${part.name} ${typeof part.output === "string" ? part.output : JSON.stringify(part.output)}`;
  }
}

export class HeuristicTokenCounter implements TokenCounter {
  countText(text: string): number {
    if (!text) return 0;
    const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
    const words = text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, " ").match(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)?.length ?? 0;
    const bytes = Buffer.byteLength(text);
    return Math.max(1, Math.ceil(cjk * 0.95 + words * 1.15 + bytes / 24));
  }

  countMessage(message: Message): number {
    return 6 + message.parts.reduce((sum, part) => sum + this.countText(partText(part)), 0);
  }

  countDirective(directive: Directive): number { return 8 + this.countText(directive.text); }
  countTool(tool: ModelToolDefinition): number { return 18 + this.countText(tool.name) + this.countText(tool.description) + this.countText(JSON.stringify(tool.inputSchema)); }
  countMemory(memory: MemoryRecord): number { return 8 + this.countText(`${memory.category} ${memory.key ?? ""} ${memory.content} ${JSON.stringify(memory.value ?? null)}`); }
}
