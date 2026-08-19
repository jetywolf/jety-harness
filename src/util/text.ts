export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text);
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buffer[end] ?? 0) >> 6 === 0b10) end -= 1;
  return { text: `${buffer.subarray(0, end).toString("utf8")}\n…[truncated]`, truncated: true };
}

export function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("**", "\u0000").replaceAll("*", "[^.]*").replaceAll("\u0000", ".*").replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function matchesGlob(value: string, pattern: string): boolean {
  return globToRegExp(pattern).test(value);
}

export function tokenizeForSearch(text: string): string[] {
  const latin = text.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  const cjk = [...text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)].map((match) => match[0]);
  return [...new Set([...latin, ...cjk])];
}

export function lexicalScore(query: string, candidate: string): number {
  const queryTokens = tokenizeForSearch(query);
  if (queryTokens.length === 0) return 0;
  const normalized = candidate.toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (normalized.includes(token.toLowerCase())) score += token.length > 1 ? 1 : 0.35;
  }
  if (normalized.includes(query.toLowerCase().trim())) score += 2;
  return score / Math.max(1, queryTokens.length);
}

export function escapeFtsQuery(query: string): string {
  const tokens = tokenizeForSearch(query).filter((token) => token.length > 1 || /[^\x00-\x7f]/.test(token));
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"*`).join(" OR ");
}

export function renderTemplate(template: string, data: unknown): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, path: string) => {
    let cursor: unknown = data;
    for (const segment of path.split(".")) {
      if (!cursor || typeof cursor !== "object") return "";
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    return cursor === undefined || cursor === null ? "" : typeof cursor === "string" ? cursor : JSON.stringify(cursor);
  });
}
