import { promises as fs } from "node:fs";
import path from "node:path";
import dns from "node:dns/promises";
import net from "node:net";
import { JetyError } from "../util/errors.js";

export class PathSandbox {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async resolve(input: string, options: { allowMissing?: boolean; write?: boolean } = {}): Promise<string> {
    if (input.includes("\0")) throw new JetyError("INVALID_PATH", "Path contains a NUL byte", { status: 400 });
    const candidate = path.resolve(this.root, input);
    if (!this.isInside(candidate)) throw new JetyError("PATH_ESCAPE", `Path escapes workspace root: ${input}`, { status: 403 });

    if (options.allowMissing) {
      const targetStat = await fs.lstat(candidate).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (targetStat) {
        if (options.write && targetStat.isSymbolicLink()) {
          throw new JetyError("SYMLINK_WRITE_FORBIDDEN", `Refusing to write through a symbolic link: ${input}`, { status: 403 });
        }
        const real = await fs.realpath(candidate);
        if (!this.isInside(real)) throw new JetyError("SYMLINK_ESCAPE", `Resolved path escapes workspace root: ${input}`, { status: 403 });
        return candidate;
      }

      // `createParents` may target several not-yet-created directories. Validate the
      // nearest existing ancestor rather than requiring the immediate parent to exist.
      let ancestor = path.dirname(candidate);
      while (true) {
        const stat = await fs.lstat(ancestor).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (stat) {
          const real = await fs.realpath(ancestor);
          if (!this.isInside(real)) throw new JetyError("PATH_ESCAPE", `Ancestor path escapes workspace root: ${input}`, { status: 403 });
          break;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw new JetyError("PATH_ESCAPE", `No safe existing ancestor for path: ${input}`, { status: 403 });
        ancestor = parent;
      }
      return candidate;
    }

    const real = await fs.realpath(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new JetyError("FILE_NOT_FOUND", `Path does not exist: ${input}`, { status: 404, cause: error });
      throw error;
    });
    if (!this.isInside(real)) throw new JetyError("SYMLINK_ESCAPE", `Resolved path escapes workspace root: ${input}`, { status: 403 });
    return real;
  }

  relative(absolute: string): string {
    const resolved = path.resolve(absolute);
    if (!this.isInside(resolved)) throw new JetyError("PATH_ESCAPE", "Path is outside workspace", { status: 403 });
    return path.relative(this.root, resolved) || ".";
  }

  private isInside(candidate: string): boolean {
    const relative = path.relative(this.root, path.resolve(candidate));
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  }
}

function isPrivateIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => Number.isNaN(value))) return true;
  const [a, b] = octets as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

function normalizeIpHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isPrivateIpv6(address: string): boolean {
  const normalized = normalizeIpHostname(address).toLowerCase();
  if (net.isIP(normalized) !== 6) return true;
  const hextets = normalized.split(":");
  const first = Number.parseInt(hextets[0] || "0", 16);
  const second = Number.parseInt(hextets[1] || "0", 16);

  // Be conservative: currently routable global-unicast IPv6 is 2000::/3.
  // Everything outside it (unspecified, loopback, mapped IPv4, ULA, link-local,
  // multicast, and transition/local ranges) is rejected.
  if (first < 0x2000 || first > 0x3fff) return true;
  if (first === 0x2001 && (
    second === 0x0000 || // Teredo
    second === 0x0002 || // benchmarking
    (second >= 0x0010 && second <= 0x002f) || // ORCHID and related special-use ranges
    second === 0x0db8 // documentation
  )) return true;
  if (first === 0x2002) return true; // 6to4 can tunnel non-public IPv4.
  if (first === 0x3fff && second <= 0x0fff) return true; // documentation prefix 3fff::/20.
  return false;
}

export async function assertSafeRemoteUrl(url: URL, options: { allowedHosts?: string[]; allowPrivate?: boolean } = {}): Promise<void> {
  if (!new Set(["http:", "https:"]).has(url.protocol)) throw new JetyError("UNSAFE_PROTOCOL", `Unsupported URL protocol: ${url.protocol}`, { status: 400 });
  if (url.username || url.password) throw new JetyError("URL_CREDENTIALS_FORBIDDEN", "Credentials embedded in URLs are forbidden", { status: 400 });
  if (options.allowedHosts?.length && !options.allowedHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw new JetyError("HOST_NOT_ALLOWED", `Host is not allowed: ${url.hostname}`, { status: 403 });
  }
  if (options.allowPrivate) return;
  const hostname = normalizeIpHostname(url.hostname);
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) throw new JetyError("SSRF_BLOCKED", `Private host is blocked: ${url.hostname}`, { status: 403 });
  const literalType = net.isIP(hostname);
  const addresses = literalType ? [{ address: hostname, family: literalType }] : await dns.lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0) throw new JetyError("DNS_EMPTY", `Host did not resolve: ${url.hostname}`, { status: 502, retriable: true });
  for (const record of addresses) {
    if ((record.family === 4 && isPrivateIpv4(record.address)) || (record.family === 6 && isPrivateIpv6(record.address))) {
      throw new JetyError("SSRF_BLOCKED", `Host resolves to a private or reserved address: ${record.address}`, { status: 403 });
    }
  }
}

export async function safeFetch(
  input: string | URL,
  init: RequestInit & { allowedHosts?: string[]; allowPrivate?: boolean; maxRedirects?: number } = {},
): Promise<Response> {
  let url = input instanceof URL ? input : new URL(input);
  const maxRedirects = init.maxRedirects ?? 5;
  const { allowedHosts, allowPrivate, maxRedirects: _ignored, ...fetchInit } = init;
  for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
    await assertSafeRemoteUrl(url, { ...(allowedHosts ? { allowedHosts } : {}), ...(allowPrivate !== undefined ? { allowPrivate } : {}) });
    const response = await fetch(url, { ...fetchInit, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    if (redirect === maxRedirects) throw new JetyError("TOO_MANY_REDIRECTS", `Exceeded ${maxRedirects} redirects`, { status: 508 });
    url = new URL(location, url);
  }
  throw new JetyError("TOO_MANY_REDIRECTS", "Redirect loop", { status: 508 });
}
