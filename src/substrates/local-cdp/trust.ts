// Browser-trust destination boundary for local CDP runs: IPv4/IPv6 address-range
// classification, DNS destination resolution, entry URL validation, and per-hop
// request/WebSocket filtering.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isHttpUrl, isLoopbackUrl } from "../../study/parse/subject.js";

export type HostAddressResolver = (hostname: string) => Promise<readonly string[]>;

export interface LocalCdpTrustBoundary {
  readonly allowPublicTargets: boolean;
  readonly appOrigin: string;
  readonly appIsLoopback: boolean;
  readonly allowedOrigins: ReadonlySet<string>;
}

const DNS_LOOKUP_TIMEOUT_MS = 3_000;

function normalizeHost(hostname: string): string {
  const stripped = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const zoneIndex = stripped.indexOf("%");
  const withoutZone = zoneIndex >= 0 ? stripped.slice(0, zoneIndex) : stripped;
  return withoutZone.endsWith(".") ? withoutZone.slice(0, -1) : withoutZone;
}

function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return null;
  return parts as unknown as readonly [number, number, number, number];
}

function expandIpv6Part(part: string): number[] | null {
  if (part === "") return [];
  const pieces = part.split(":");
  const groups: number[] = [];
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index]!;
    if (piece.includes(".")) {
      if (index !== pieces.length - 1) return null;
      const octets = parseIpv4Octets(piece);
      if (!octets) return null;
      groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
    groups.push(Number.parseInt(piece, 16));
  }
  return groups;
}

/** Expand a canonical or abbreviated IPv6 literal into eight 16-bit groups, or null. */
function parseIpv6Groups(ip: string): readonly number[] | null {
  const clean = normalizeHost(ip);
  if (isIP(clean) !== 6) return null;
  const halves = clean.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = expandIpv6Part(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = expandIpv6Part(halves[0]!);
  const right = expandIpv6Part(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function ipv4FromGroups(hi: number, lo: number): readonly [number, number, number, number] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isIpv4LinkLocal(octets: readonly [number, number, number, number]): boolean {
  return octets[0] === 169 && octets[1] === 254;
}

function isIpv4PrivateOrReserved(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a >= 224
  );
}

/** True when an IP literal is a link-local address (169.254.0.0/16, fe80::/10, or mapped IPv4). */
export function isLinkLocalIp(ip: string): boolean {
  const clean = normalizeHost(ip);
  const v4 = parseIpv4Octets(clean);
  if (v4) return isIpv4LinkLocal(v4);
  const v6 = parseIpv6Groups(clean);
  if (!v6) return false;
  if ((v6[0]! & 0xffc0) === 0xfe80) return true;
  const mappedV4 =
    v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff;
  const nat64V4 =
    v6[0] === 0x0064 &&
    v6[1] === 0xff9b &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0;
  if (mappedV4 || nat64V4) return isIpv4LinkLocal(ipv4FromGroups(v6[6]!, v6[7]!));
  return false;
}

/** True when an IP literal is loopback, link-local, private, shared-address or reserved. */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const clean = normalizeHost(ip);
  const v4 = parseIpv4Octets(clean);
  if (v4) return isIpv4PrivateOrReserved(v4);
  const v6 = parseIpv6Groups(clean);
  if (!v6) return false;
  const allZero = v6.every((group) => group === 0);
  const isLoopback6 = v6.slice(0, 7).every((group) => group === 0) && v6[7] === 1;
  if (allZero || isLoopback6) return true;
  if ((v6[0]! & 0xffc0) === 0xfe80) return true;
  if ((v6[0]! & 0xfe00) === 0xfc00) return true;
  if ((v6[0]! & 0xff00) === 0xff00) return true;
  const mappedV4 =
    v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff;
  const compatV4 = v6.slice(0, 6).every((group) => group === 0) && (v6[6]! !== 0 || v6[7]! > 1);
  const nat64V4 =
    v6[0] === 0x0064 &&
    v6[1] === 0xff9b &&
    v6[2] === 0 &&
    v6[3] === 0 &&
    v6[4] === 0 &&
    v6[5] === 0;
  if (mappedV4 || compatV4 || nat64V4) {
    return isIpv4PrivateOrReserved(ipv4FromGroups(v6[6]!, v6[7]!));
  }
  return false;
}

function isLinkLocalHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (host === "metadata.google.internal" || host === "metadata.goog") return true;
  return isIP(host) !== 0 ? isLinkLocalIp(host) : false;
}

/**
 * True when `hostname` is a loopback, link-local, or private network address or reserved local
 * DNS name. Regular DNS names starting with `fc` or `fd` are not classified as unique-local IPv6.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "metadata.google.internal" ||
    host === "metadata.goog"
  ) {
    return true;
  }
  return isIP(host) !== 0 ? isPrivateOrLoopbackIp(host) : false;
}

/** Default host DNS lookup bounded by a short timeout. */
export async function defaultHostResolver(hostname: string): Promise<readonly string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const records = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS lookup timed out.")), DNS_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return records.map((record) => record.address);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Synchronous structural validation of a local CDP entry URL before launching Chromium. */
export function validateLocalCdpEntryUrl(
  appUrl: string,
  allowPublicTargets: boolean,
  extraAllowedOrigins: readonly string[] = [],
): LocalCdpTrustBoundary {
  if (!isHttpUrl(appUrl)) {
    throw new Error("Local CDP target URL must be a valid http(s) URL without credentials.");
  }
  const parsed = new URL(appUrl);
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Local CDP target URL must not contain embedded credentials.");
  }
  const appIsLoopback = isLoopbackUrl(appUrl);
  if (!allowPublicTargets && !appIsLoopback) {
    throw new Error(
      "Local CDP targets must be loopback (localhost, 127.0.0.1 or ::1) unless policies.allowPublicTargets is enabled.",
    );
  }
  if (!appIsLoopback && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      "Local CDP public targets may not point at private network or link-local addresses.",
    );
  }
  const allowedOrigins = new Set<string>([parsed.origin]);
  for (const candidate of extraAllowedOrigins) {
    if (!isHttpUrl(candidate)) continue;
    const originUrl = new URL(candidate);
    if (originUrl.username === "" && originUrl.password === "") {
      allowedOrigins.add(originUrl.origin);
    }
  }
  return {
    allowPublicTargets,
    appOrigin: parsed.origin,
    appIsLoopback,
    allowedOrigins,
  };
}

/**
 * Validate the entry URL including DNS destination resolution for non-loopback hostnames, so a
 * public-looking domain resolving to loopback, link-local or RFC1918 space is refused up front.
 */
export async function validateLocalCdpEntryUrlAsync(
  appUrl: string,
  allowPublicTargets: boolean,
  extraAllowedOrigins: readonly string[] = [],
  resolveHost: HostAddressResolver = defaultHostResolver,
): Promise<LocalCdpTrustBoundary> {
  const boundary = validateLocalCdpEntryUrl(appUrl, allowPublicTargets, extraAllowedOrigins);
  if (boundary.appIsLoopback) return boundary;
  const host = normalizeHost(new URL(appUrl).hostname);
  if (isIP(host) !== 0) return boundary;
  const addresses = await resolveHost(host).catch(() => []);
  if (addresses.some((ip) => isPrivateOrLoopbackIp(ip))) {
    throw new Error(
      "Local CDP public target resolves to a loopback, link-local or private network address.",
    );
  }
  return boundary;
}

/**
 * Synchronous host-string trust check for HTTP(S) and WebSocket URLs.
 * - Blocks non-HTTP(S) schemes (file://, chrome://, devtools://, ftp://) and embedded credentials.
 * - Blocks link-local and cloud metadata hosts everywhere unless in explicit allowedOrigins.
 * - In loopback-only mode, restricts document navigations to loopback and allowedOrigins.
 * - With public targets enabled, blocks any loopback or private network destination outside
 *   explicit allowedOrigins, even when the study started on a loopback appUrl.
 */
export function isLocalCdpRequestAllowed(
  reqUrl: string,
  isNavigation: boolean,
  boundary: LocalCdpTrustBoundary,
): boolean {
  if (reqUrl === "about:blank") return true;
  if (!isNavigation && (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:"))) {
    return true;
  }
  let parsed: URL;
  try {
    parsed = new URL(reqUrl);
  } catch {
    return false;
  }
  const isSocket = parsed.protocol === "ws:" || parsed.protocol === "wss:";
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && (!isSocket || isNavigation)) {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") return false;
  const httpOrigin = isSocket
    ? `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`
    : parsed.origin;
  if (boundary.allowedOrigins.has(httpOrigin)) return true;
  if (isLinkLocalHost(parsed.hostname)) return false;

  const comparableUrl = isSocket
    ? `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}${parsed.pathname}${parsed.search}`
    : reqUrl;

  if (!boundary.allowPublicTargets) {
    if (isNavigation) return isLoopbackUrl(comparableUrl);
    return isLoopbackUrl(comparableUrl) || !isPrivateOrLoopbackHost(parsed.hostname);
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    return false;
  }
  return true;
}

/**
 * Full destination policy check with fresh DNS resolution for non-IP hostnames outside
 * `boundary.allowedOrigins`, blocking DNS rebinding and hostnames mapping to private space.
 */
export async function isLocalCdpRequestAllowedAsync(
  reqUrl: string,
  isNavigation: boolean,
  boundary: LocalCdpTrustBoundary,
  resolveHost: HostAddressResolver = defaultHostResolver,
): Promise<boolean> {
  if (!isLocalCdpRequestAllowed(reqUrl, isNavigation, boundary)) return false;
  if (reqUrl === "about:blank" || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) {
    return true;
  }
  const parsed = new URL(reqUrl);
  const isSocket = parsed.protocol === "ws:" || parsed.protocol === "wss:";
  const httpOrigin = isSocket
    ? `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`
    : parsed.origin;
  if (boundary.allowedOrigins.has(httpOrigin)) return true;

  const host = normalizeHost(parsed.hostname);
  if (isIP(host) !== 0) return true;
  const comparableUrl = isSocket
    ? `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}${parsed.pathname}${parsed.search}`
    : reqUrl;
  if (!boundary.allowPublicTargets && isLoopbackUrl(comparableUrl)) return true;

  let addresses: readonly string[];
  try {
    addresses = await resolveHost(host);
  } catch {
    return false;
  }
  if (addresses.length === 0) return false;
  return !addresses.some((ip) => isPrivateOrLoopbackIp(ip));
}
