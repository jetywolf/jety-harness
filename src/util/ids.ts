import { randomBytes, randomUUID } from "node:crypto";

export function id(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

export function compactId(prefix: string, bytes = 10): string {
  return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}
