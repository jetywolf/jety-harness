import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, SkillDefinition } from "../types.js";
import { lexicalScore } from "../util/text.js";

function parseScalar(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  }
  return trimmed.replace(/^['"]|['"]$/g, "");
}

function parseFrontmatter(text: string): { metadata: Record<string, unknown>; body: string } {
  if (!text.startsWith("---\n")) return { metadata: {}, body: text.trim() };
  const end = text.indexOf("\n---", 4);
  if (end < 0) return { metadata: {}, body: text.trim() };
  const metadata: Record<string, unknown> = {};
  for (const line of text.slice(4, end).split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match) metadata[match[1]!] = parseScalar(match[2]!);
  }
  return { metadata, body: text.slice(end + 4).trim() };
}

async function walk(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(target));
    else if (entry.isFile() && (entry.name === "SKILL.md" || entry.name.endsWith(".skill.md") || entry.name.endsWith(".skill.json"))) files.push(target);
  }
  return files;
}

export class SkillRegistry {
  #skills = new Map<string, SkillDefinition>();

  register(skill: SkillDefinition, options: { replace?: boolean } = {}): () => void {
    if (this.#skills.has(skill.id) && !options.replace) throw new Error(`Skill already registered: ${skill.id}`);
    this.#skills.set(skill.id, structuredClone(skill));
    return () => this.#skills.delete(skill.id);
  }

  unregister(id: string): boolean { return this.#skills.delete(id); }

  get(id: string): SkillDefinition | undefined { const skill = this.#skills.get(id); return skill ? structuredClone(skill) : undefined; }
  require(id: string): SkillDefinition {
    const skill = this.get(id);
    if (!skill) throw new Error(`Unknown skill: ${id}`);
    return skill;
  }
  list(): SkillDefinition[] { return [...this.#skills.values()].map((skill) => structuredClone(skill)).sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id)); }

  async loadDirectories(directories: string[]): Promise<void> {
    for (const directory of directories) {
      for (const filename of await walk(directory)) {
        const raw = await readFile(filename, "utf8");
        if (filename.endsWith(".json")) {
          const parsed = JSON.parse(raw) as SkillDefinition;
          this.register({ ...parsed, sourcePath: filename }, { replace: true });
          continue;
        }
        const { metadata, body } = parseFrontmatter(raw);
        const id = String(metadata.id ?? metadata.name ?? path.basename(path.dirname(filename))).toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
        const activation = new Set(["explicit", "auto", "always"]).has(String(metadata.activation)) ? metadata.activation as SkillDefinition["activation"] : "explicit";
        const toolPatterns = Array.isArray(metadata.tools) ? metadata.tools.map(String) : [];
        const keywords = Array.isArray(metadata.keywords) ? metadata.keywords.map(String) : [];
        const known = new Set(["id", "name", "description", "activation", "tools", "keywords", "priority"]);
        const extra = Object.fromEntries(Object.entries(metadata).filter(([key]) => !known.has(key))) as JsonObject;
        this.register({
          id,
          name: String(metadata.name ?? id),
          description: String(metadata.description ?? body.slice(0, 240)),
          activation,
          instructions: body,
          toolPatterns,
          keywords,
          priority: Number(metadata.priority ?? 0),
          sourcePath: filename,
          metadata: extra,
        }, { replace: true });
      }
    }
  }

  select(query: string, options: { allowedIds?: string[]; explicitIds?: string[]; maxAuto?: number } = {}): SkillDefinition[] {
    const allowed = options.allowedIds?.length ? new Set(options.allowedIds) : undefined;
    const explicit = new Set(options.explicitIds ?? []);
    const selected = this.list().filter((skill) => !allowed || allowed.has(skill.id)).filter((skill) => skill.activation === "always" || explicit.has(skill.id));
    const selectedIds = new Set(selected.map((skill) => skill.id));
    const auto = this.list()
      .filter((skill) => (!allowed || allowed.has(skill.id)) && skill.activation === "auto" && !selectedIds.has(skill.id))
      .map((skill) => ({ skill, score: lexicalScore(query, `${skill.id} ${skill.name} ${skill.description} ${skill.keywords.join(" ")}`) }))
      .filter((item) => item.score >= 0.35)
      .sort((a, b) => b.score - a.score || b.skill.priority - a.skill.priority)
      .slice(0, options.maxAuto ?? 3)
      .map((item) => item.skill);
    return [...selected, ...auto].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  }
}
