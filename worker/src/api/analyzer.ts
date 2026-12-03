import type { WorkMode } from "../db/types";

export interface UrlAnalysisResult {
  extractedJob: {
    title?: string;
    company?: string;
    location?: string;
    description?: string;
    work_mode?: WorkMode;
  } | null;
  sourceCandidate: {
    adapter: string;
    slug: string;
    displayName: string;
    configJson: string;
    probeJobCount: number;
    alreadyRegistered: boolean;
  } | null;
  parseBlockedReason?: string;
}

export type SafeFetchResult =
  | { ok: true; finalUrl: string; status: number; body: string }
  | { ok: false; reason: string };

const DEFAULT_TIMEOUT_MS = 4000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "169.254.169.254",
]);

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".arpa"];

const SOCIAL_LOGIN_WALLED_DOMAINS = [
  "linkedin.com",
  "threads.net",
  "threads.com",
  "instagram.com",
  "facebook.com",
  "x.com",
  "twitter.com",
];

function isBlockedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6Groups(rawAddr: string): number[] | null {
  if (!rawAddr || rawAddr.includes("%")) return null;
  let addr = rawAddr.toLowerCase();

  // Handle embedded IPv4 tail if present (e.g., ::ffff:127.0.0.1)
  const lastColon = addr.lastIndexOf(":");
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4Part = parseIpv4(addr.slice(lastColon + 1));
    if (!ipv4Part) return null;
    const hi = ((ipv4Part[0] << 8) | ipv4Part[1]).toString(16);
    const lo = ((ipv4Part[2] << 8) | ipv4Part[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const parts = addr.split("::");
  if (parts.length > 2) return null;

  const parseSegmentList = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  if (parts.length === 1) {
    const groups = parseSegmentList(parts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(parts[0]);
  const tail = parseSegmentList(parts[1]);
  if (!head || !tail) return null;

  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function isBlockedIpv6(rawAddr: string): boolean {
  const groups = parseIpv6Groups(rawAddr);
  if (!groups) return true; // Fail closed on malformed/zone-ID IPv6 literals

  const isAllZeroPrefix = (count: number): boolean =>
    groups.slice(0, count).every((g) => g === 0);

  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) {
    return true;
  }

  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96
  if (
    isAllZeroPrefix(5) &&
    (groups[5] === 0xffff || groups[5] === 0x0000)
  ) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    return isBlockedIpv4Octets(a, b, c, d);
  }

  // IPv4-translated ::ffff:0:0:0/96
  if (isAllZeroPrefix(4) && groups[4] === 0xffff && groups[5] === 0) {
    return true;
  }

  // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    return true;
  }

  // Discard prefix 100::/64
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return true;
  }

  // Teredo 2001::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
  if (groups[0] === 0x2001) {
    if (groups[1] === 0x0000 || groups[1] === 0x0002 || groups[1] === 0x0db8) {
      return true;
    }
  }

  // 6to4 2002::/16 carrying blocked IPv4
  if (groups[0] === 0x2002) {
    const a = (groups[1] >> 8) & 0xff;
    const b = groups[1] & 0xff;
    const c = (groups[2] >> 8) & 0xff;
    const d = groups[2] & 0xff;
    if (isBlockedIpv4Octets(a, b, c, d)) {
      return true;
    }
  }

  // ULA fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 and deprecated site-local fec0::/10
  if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function validatePublicHttpsUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, reason: "URL tidak boleh kosong." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Format URL tidak valid." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Hanya tautan HTTPS publik yang diizinkan." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URL dengan kredensial tidak diizinkan." };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) {
    return { ok: false, reason: "Hostname URL tidak valid." };
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return { ok: false, reason: "Hostname internal atau lokal tidak diizinkan." };
  }

  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return { ok: false, reason: "Alamat IP numerik mentah tidak diizinkan." };
  }

  if (host.startsWith("[") && host.endsWith("]")) {
    const inner = host.slice(1, -1);
    if (isBlockedIpv6(inner)) {
      return { ok: false, reason: "Alamat IPv6 privat/lokal/tercadang tidak diizinkan." };
    }
    return { ok: true, url: parsed };
  }

  const ipv4 = parseIpv4(host);
  if (ipv4) {
    if (isBlockedIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3])) {
      return { ok: false, reason: "Alamat IPv4 privat/lokal/tercadang tidak diizinkan." };
    }
    return { ok: true, url: parsed };
  }

  if (!host.includes(".")) {
    return { ok: false, reason: "Hostname internal atau single-label tidak diizinkan." };
  }

  return { ok: true, url: parsed };
}

async function readStreamWithLimit(res: Response, maxBytes: number): Promise<string> {
  if (maxBytes <= 0) {
    await res.body?.cancel().catch(() => {});
    return "";
  }

  if (!res.body) {
    const text = await res.text();
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength <= maxBytes) return text;
    return new TextDecoder("utf-8").decode(encoded.subarray(0, maxBytes));
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let streamDone = false;

  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      if (!value) continue;

      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8").decode(merged);
}

export async function safeFetchText(
  rawUrl: string,
  fetchFn: typeof fetch = fetch,
  opts?: { timeoutMs?: number; maxBytes?: number; maxRedirects?: number },
): Promise<SafeFetchResult> {
  const initial = validatePublicHttpsUrl(rawUrl);
  if (!initial.ok) {
    return { ok: false, reason: initial.reason };
  }

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  let currentUrl = initial.url.toString();
  let redirectsFollowed = 0;

  while (true) {
    let res: Response;
    try {
      res = await fetchFn(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "User-Agent": "job-radar-discord/1.0",
          Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError" || /timeout|abort/i.test(msg))
      ) {
        return { ok: false, reason: "Permintaan melebihi batas waktu." };
      }
      return { ok: false, reason: `Gagal mengambil URL: ${msg}` };
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      if (redirectsFollowed >= maxRedirects) {
        return { ok: false, reason: `Terlalu banyak redirect (maksimal ${maxRedirects}).` };
      }

      const location = res.headers.get("location");
      if (!location) {
        return { ok: false, reason: "Redirect tanpa header Location." };
      }

      let nextResolved: string;
      try {
        nextResolved = new URL(location, currentUrl).toString();
      } catch {
        return { ok: false, reason: "Target redirect tidak valid." };
      }

      const nextCheck = validatePublicHttpsUrl(nextResolved);
      if (!nextCheck.ok) {
        return { ok: false, reason: `Redirect ke URL tidak aman: ${nextCheck.reason}` };
      }

      currentUrl = nextCheck.url.toString();
      redirectsFollowed += 1;
      continue;
    }

    try {
      const body = await readStreamWithLimit(res, maxBytes);
      return {
        ok: true,
        finalUrl: currentUrl,
        status: res.status,
        body,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `Gagal membaca respons: ${msg}` };
    }
  }
}

const SOCIAL_BLOCKED_REASON = "Tautan media sosial/login-wall tidak dapat di-scrape otomatis.";

function socialBlockedResult(): UrlAnalysisResult {
  return {
    extractedJob: null,
    sourceCandidate: null,
    parseBlockedReason: SOCIAL_BLOCKED_REASON,
  };
}

function isSocialOrLoginWalledHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return SOCIAL_LOGIN_WALLED_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

function safeCodePoint(code: number): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
    ? String.fromCodePoint(code)
    : "";
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&amp;/gi, "&");
}

function stripHtml(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const withoutRawBlocks = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ");
  const decoded = decodeHtmlEntities(withoutRawBlocks);
  const cleaned = decoded
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6])\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned || undefined;
}

function inferWorkMode(
  ...texts: Array<string | undefined>
): WorkMode {
  const combined = texts.filter(Boolean).join(" ");
  if (!combined) return "unknown";
  if (/\bhybrid\b/i.test(combined)) return "hybrid";
  if (/\b(remote|telecommute|work from home|wfh|fully remote)\b/i.test(combined)) {
    return "remote";
  }
  if (/\b(on[- ]?site|onsite|wfo|in[- ]?office)\b/i.test(combined)) {
    return "onsite";
  }
  return "unknown";
}

function toDisplayName(slug: string): string {
  const cleaned = slug.replace(/[_-]+/g, " ").trim();
  if (!cleaned) return slug;
  return cleaned
    .split(/\s+/)
    .map((part) => (part.length > 0 ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

function collectJobPostingsFromNode(node: unknown, out: Record<string, unknown>[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectJobPostingsFromNode(item, out);
    return;
  }

  const record = node as Record<string, unknown>;
  const rawType = record["@type"];
  const types = Array.isArray(rawType) ? rawType : [rawType];
  if (types.some((t) => typeof t === "string" && t.toLowerCase() === "jobposting")) {
    out.push(record);
  }

  if (Array.isArray(record["@graph"])) {
    collectJobPostingsFromNode(record["@graph"], out);
  }
}

function extractJsonLdJobPostings(html: string): Record<string, unknown>[] {
  const matches = html.matchAll(
    /<script\b[^>]*type\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)[^>]*>([\s\S]*?)<\/script>/gi,
  );
  const found: Record<string, unknown>[] = [];
  for (const match of matches) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      collectJobPostingsFromNode(parsed, found);
    } catch {
      // Ignore malformed JSON-LD script blocks
    }
  }
  return found;
}

function extractLocationFromJsonLd(rawLoc: unknown): string | undefined {
  if (!rawLoc) return undefined;
  if (typeof rawLoc === "string") return rawLoc.trim() || undefined;
  if (Array.isArray(rawLoc)) {
    const parts = rawLoc
      .map((item) => extractLocationFromJsonLd(item))
      .filter((v): v is string => Boolean(v));
    return parts.length > 0 ? Array.from(new Set(parts)).join(" / ") : undefined;
  }
  if (typeof rawLoc === "object") {
    const loc = rawLoc as Record<string, unknown>;
    const address = loc.address;
    if (typeof address === "string") return address.trim() || undefined;
    if (address && typeof address === "object") {
      const addr = address as Record<string, unknown>;
      const country =
        typeof addr.addressCountry === "string"
          ? addr.addressCountry
          : addr.addressCountry && typeof addr.addressCountry === "object"
            ? String((addr.addressCountry as Record<string, unknown>).name ?? "")
            : "";
      const parts = [addr.addressLocality, addr.addressRegion, country]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim());
      if (parts.length > 0) return Array.from(new Set(parts)).join(", ");
    }
    if (typeof loc.name === "string" && loc.name.trim()) {
      return loc.name.trim();
    }
  }
  return undefined;
}

function extractJobFromJsonLdPosting(
  posting: Record<string, unknown>,
): NonNullable<UrlAnalysisResult["extractedJob"]> {
  const title = typeof posting.title === "string" ? posting.title.trim() : undefined;

  let company: string | undefined;
  if (typeof posting.hiringOrganization === "string") {
    company = posting.hiringOrganization.trim() || undefined;
  } else if (posting.hiringOrganization && typeof posting.hiringOrganization === "object") {
    const orgName = (posting.hiringOrganization as Record<string, unknown>).name;
    if (typeof orgName === "string") {
      company = orgName.trim() || undefined;
    }
  }

  const location = extractLocationFromJsonLd(posting.jobLocation);
  const description =
    typeof posting.description === "string" ? stripHtml(posting.description) : undefined;

  const isTelecommute =
    typeof posting.jobLocationType === "string" &&
    posting.jobLocationType.toUpperCase() === "TELECOMMUTE";
  const workMode: WorkMode = isTelecommute
    ? "remote"
    : inferWorkMode(title, location, description);

  return {
    ...(title ? { title } : {}),
    ...(company ? { company } : {}),
    ...(location ? { location } : {}),
    ...(description ? { description } : {}),
    work_mode: workMode,
  };
}

function parseHtmlAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(tag)) !== null) {
    const key = m[1].toLowerCase();
    const val = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? "").trim();
    attrs[key] = val;
  }
  return attrs;
}

function extractOpenGraphFallback(
  html: string,
): NonNullable<UrlAnalysisResult["extractedJob"]> | null {
  const metaMap = new Map<string, string>();
  const metaTags = html.matchAll(/<meta\b[^>]*>/gi);
  for (const match of metaTags) {
    const attrs = parseHtmlAttributes(match[0]);
    const key = (attrs.property || attrs.name || "").toLowerCase();
    const content = attrs.content;
    if (key && content && !metaMap.has(key)) {
      metaMap.set(key, content);
    }
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const docTitle = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  const ogTitle = metaMap.get("og:title")?.trim();
  const ogSiteName = metaMap.get("og:site_name")?.trim();
  const ogDescription = (metaMap.get("og:description") || metaMap.get("description"))?.trim();

  const rawTitle = ogTitle || docTitle;
  if (!rawTitle) return null;

  const genericOrBlockedTitle =
    /^(just a moment\.{0,3}|attention required.*|access denied|403 forbidden|404 not found|sign in|log in|login|verify you are human|careers|home)$/i;
  if (genericOrBlockedTitle.test(rawTitle)) {
    return null;
  }

  return {
    title: rawTitle,
    ...(ogSiteName ? { company: ogSiteName } : {}),
    ...(ogDescription ? { description: ogDescription } : {}),
    work_mode: inferWorkMode(rawTitle, ogDescription),
  };
}

function detectBlockedHtmlReason(
  html: string,
  finalUrl: string,
  originalUrl: string,
): string | null {
  const lower = html.toLowerCase();
  if (
    lower.includes("cf-challenge-running") ||
    lower.includes("cf-browser-verification") ||
    lower.includes("/cdn-cgi/challenge-platform") ||
    lower.includes("challenges.cloudflare.com/turnstile") ||
    /<title[^>]*>\s*(just a moment\.{0,3}|attention required[^<]*)\s*<\/title>/i.test(html)
  ) {
    return "Halaman dilindungi tantangan keamanan/anti-bot.";
  }

  const origPath = new URL(originalUrl).pathname.toLowerCase();
  const finalPath = new URL(finalUrl).pathname.toLowerCase();
  if (
    /\/(login|signin|sign-in|auth\/login)/.test(finalPath) &&
    !/\/(login|signin|sign-in|auth\/login)/.test(origPath)
  ) {
    return "Halaman memerlukan login untuk melihat detail lowongan.";
  }

  if (
    /<title[^>]*>\s*(sign in|log in|login|access denied|verify you are human)\b/i.test(html)
  ) {
    return "Halaman memerlukan login atau verifikasi manual.";
  }

  return null;
}

async function isSourceRegistered(
  db: D1Database,
  adapter: string,
  slug: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS found FROM sources_registry WHERE adapter = ? AND LOWER(slug_or_key) = LOWER(?) LIMIT 1",
    )
    .bind(adapter, slug)
    .first<{ found: number }>();
  return Boolean(row);
}

type AtsTarget =
  | {
      adapter: "greenhouse" | "lever" | "ashby" | "smartrecruiters" | "workable";
      slug: string;
      jobId?: string;
      probeUrl: string;
      configJson: string;
    }
  | {
      adapter: "workday";
      slug: string;
      displayName: string;
      probeUrl: string;
      configJson: string;
    };

function detectAtsTarget(url: URL): AtsTarget | null {
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);

  // Greenhouse
  if (
    host === "boards.greenhouse.io" ||
    host === "boards.eu.greenhouse.io" ||
    host === "job-boards.greenhouse.io" ||
    host === "job-boards.eu.greenhouse.io"
  ) {
    let slug: string | undefined;
    let jobId: string | undefined;

    if (segments[0] === "embed") {
      slug = url.searchParams.get("for") ?? undefined;
      jobId = url.searchParams.get("token") ?? undefined;
    } else if (segments[0]) {
      slug = segments[0];
      if (segments[1] === "jobs" && segments[2]) {
        jobId = segments[2];
      } else {
        jobId = url.searchParams.get("gh_jid") ?? undefined;
      }
    }

    if (slug) {
      return {
        adapter: "greenhouse",
        slug,
        jobId,
        probeUrl: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`,
        configJson: JSON.stringify({ board_token: slug }),
      };
    }
  }

  // Lever
  if ((host === "jobs.lever.co" || host === "jobs.eu.lever.co") && segments[0]) {
    const slug = segments[0];
    const jobId = segments[1] && segments[1] !== "apply" ? segments[1] : undefined;
    return {
      adapter: "lever",
      slug,
      jobId,
      probeUrl: `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
      configJson: JSON.stringify({ slug }),
    };
  }

  // Ashby
  if (host === "jobs.ashbyhq.com" && segments[0]) {
    const slug = segments[0];
    const jobId = segments[1] && segments[1] !== "application" ? segments[1] : undefined;
    return {
      adapter: "ashby",
      slug,
      jobId,
      probeUrl: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`,
      configJson: JSON.stringify({ slug }),
    };
  }

  // SmartRecruiters
  if (host === "jobs.smartrecruiters.com" && segments[0]) {
    const slug = segments[0];
    const jobId = segments[1];
    return {
      adapter: "smartrecruiters",
      slug,
      jobId,
      probeUrl: `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=20`,
      configJson: JSON.stringify({ company_identifier: slug }),
    };
  }

  // Workable
  if (host === "apply.workable.com" && segments[0]) {
    const slug = segments[0];
    const jobId = segments[1] === "j" ? segments[2] : undefined;
    return {
      adapter: "workable",
      slug,
      jobId,
      probeUrl: `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}`,
      configJson: JSON.stringify({ slug }),
    };
  }

  // Workday
  if (host.endsWith(".myworkdayjobs.com")) {
    const tenant = host.split(".")[0];
    const jobIdx = segments.findIndex((s) => s.toLowerCase() === "job");
    const prefixSegments = jobIdx >= 0 ? segments.slice(0, jobIdx) : segments;
    const nonLocaleSegments =
      prefixSegments.length > 0 && /^[a-z]{2}(?:-[A-Z]{2})?$/i.test(prefixSegments[0])
        ? prefixSegments.slice(1)
        : prefixSegments;
    const site = nonLocaleSegments[0] ?? "";
    const basePath =
      prefixSegments.length > 0 ? `/${prefixSegments.join("/")}` : "/";
    const slug = site ? `${tenant}/${site}` : tenant;

    return {
      adapter: "workday",
      slug,
      displayName: `${toDisplayName(tenant)} (Workday)`,
      probeUrl: url.toString(),
      configJson: JSON.stringify({ host, base_path: basePath }),
    };
  }

  return null;
}

function extractAtsFromJson(
  target: Exclude<AtsTarget, { adapter: "workday" }>,
  payload: unknown,
): {
  extractedJob: UrlAnalysisResult["extractedJob"];
  probeJobCount: number;
  displayName: string;
} {
  const defaultDisplay = `${toDisplayName(target.slug)} (${toDisplayName(target.adapter)})`;

  if (target.adapter === "greenhouse" && payload && typeof payload === "object") {
    const jobs = Array.isArray((payload as { jobs?: unknown }).jobs)
      ? ((payload as { jobs: Array<Record<string, unknown>> }).jobs)
      : [];
    const matched = target.jobId
      ? jobs.find((j) => String(j.id ?? "") === String(target.jobId))
      : undefined;

    if (!matched) {
      return {
        extractedJob: null,
        probeJobCount: jobs.length,
        displayName: `${toDisplayName(target.slug)} (Greenhouse)`,
      };
    }

    const title = typeof matched.title === "string" ? matched.title.trim() : undefined;
    const locObj = matched.location as Record<string, unknown> | undefined;
    const location = typeof locObj?.name === "string" ? locObj.name.trim() : undefined;
    const description =
      typeof matched.content === "string" ? stripHtml(matched.content) : undefined;
    const company =
      typeof matched.company_name === "string" && matched.company_name.trim()
        ? matched.company_name.trim()
        : toDisplayName(target.slug);

    return {
      extractedJob: {
        ...(title ? { title } : {}),
        company,
        ...(location ? { location } : {}),
        ...(description ? { description } : {}),
        work_mode: inferWorkMode(title, location, description),
      },
      probeJobCount: jobs.length,
      displayName: `${company} (Greenhouse)`,
    };
  }

  if (target.adapter === "lever" && Array.isArray(payload)) {
    const postings = payload as Array<Record<string, unknown>>;
    const matched = target.jobId
      ? postings.find((p) => String(p.id ?? "") === String(target.jobId))
      : undefined;

    if (!matched) {
      return {
        extractedJob: null,
        probeJobCount: postings.length,
        displayName: `${toDisplayName(target.slug)} (Lever)`,
      };
    }

    const title = typeof matched.text === "string" ? matched.text.trim() : undefined;
    const categories = matched.categories as Record<string, unknown> | undefined;
    const location =
      typeof categories?.location === "string" ? categories.location.trim() : undefined;
    const description =
      typeof matched.descriptionPlain === "string"
        ? matched.descriptionPlain.trim() || undefined
        : typeof matched.description === "string"
          ? stripHtml(matched.description)
          : undefined;
    const workplace =
      typeof matched.workplaceType === "string" ? matched.workplaceType : undefined;

    return {
      extractedJob: {
        ...(title ? { title } : {}),
        company: toDisplayName(target.slug),
        ...(location ? { location } : {}),
        ...(description ? { description } : {}),
        work_mode: inferWorkMode(workplace, title, location, description),
      },
      probeJobCount: postings.length,
      displayName: `${toDisplayName(target.slug)} (Lever)`,
    };
  }

  if (target.adapter === "ashby" && payload && typeof payload === "object") {
    const jobs = Array.isArray((payload as { jobs?: unknown }).jobs)
      ? ((payload as { jobs: Array<Record<string, unknown>> }).jobs)
      : [];
    const matched = target.jobId
      ? jobs.find(
          (j) =>
            String(j.id ?? "") === String(target.jobId) ||
            (typeof j.jobUrl === "string" && j.jobUrl.includes(target.jobId!)),
        )
      : undefined;

    if (!matched) {
      return {
        extractedJob: null,
        probeJobCount: jobs.length,
        displayName: `${toDisplayName(target.slug)} (Ashby)`,
      };
    }

    const title = typeof matched.title === "string" ? matched.title.trim() : undefined;
    const location = typeof matched.location === "string" ? matched.location.trim() : undefined;
    const description =
      typeof matched.descriptionPlain === "string"
        ? matched.descriptionPlain.trim() || undefined
        : typeof matched.descriptionHtml === "string"
          ? stripHtml(matched.descriptionHtml)
          : undefined;
    const workMode: WorkMode =
      matched.isRemote === true
        ? "remote"
        : inferWorkMode(
            typeof matched.workplaceType === "string" ? matched.workplaceType : undefined,
            title,
            location,
            description,
          );

    return {
      extractedJob: {
        ...(title ? { title } : {}),
        company: toDisplayName(target.slug),
        ...(location ? { location } : {}),
        ...(description ? { description } : {}),
        work_mode: workMode,
      },
      probeJobCount: jobs.length,
      displayName: `${toDisplayName(target.slug)} (Ashby)`,
    };
  }

  if (target.adapter === "smartrecruiters" && payload && typeof payload === "object") {
    const record = payload as {
      totalFound?: unknown;
      content?: Array<Record<string, unknown>>;
    };
    const postings = Array.isArray(record.content) ? record.content : [];
    const totalFound =
      typeof record.totalFound === "number" ? record.totalFound : postings.length;
    const matched = target.jobId
      ? postings.find(
          (p) =>
            String(p.id ?? "") === String(target.jobId) ||
            target.jobId!.startsWith(`${String(p.id ?? "")}-`),
        )
      : undefined;

    if (!matched) {
      return {
        extractedJob: null,
        probeJobCount: totalFound,
        displayName: `${toDisplayName(target.slug)} (SmartRecruiters)`,
      };
    }

    const title = typeof matched.name === "string" ? matched.name.trim() : undefined;
    const companyObj = matched.company as Record<string, unknown> | undefined;
    const company =
      typeof companyObj?.name === "string" && companyObj.name.trim()
        ? companyObj.name.trim()
        : toDisplayName(target.slug);
    const locObj = matched.location as Record<string, unknown> | undefined;
    const location =
      typeof locObj?.fullLocation === "string" && locObj.fullLocation.trim()
        ? locObj.fullLocation.trim()
        : [locObj?.city, locObj?.country]
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .join(", ") || undefined;
    const workMode: WorkMode =
      locObj?.remote === true ? "remote" : inferWorkMode(title, location);

    return {
      extractedJob: {
        ...(title ? { title } : {}),
        company,
        ...(location ? { location } : {}),
        work_mode: workMode,
      },
      probeJobCount: totalFound,
      displayName: `${company} (SmartRecruiters)`,
    };
  }

  if (target.adapter === "workable" && payload && typeof payload === "object") {
    const record = payload as {
      name?: unknown;
      jobs?: Array<Record<string, unknown>>;
    };
    const jobs = Array.isArray(record.jobs) ? record.jobs : [];
    const company =
      typeof record.name === "string" && record.name.trim()
        ? record.name.trim()
        : toDisplayName(target.slug);
    const matched = target.jobId
      ? jobs.find((j) => String(j.shortcode ?? "") === String(target.jobId))
      : undefined;

    if (!matched) {
      return {
        extractedJob: null,
        probeJobCount: jobs.length,
        displayName: `${company} (Workable)`,
      };
    }

    const title = typeof matched.title === "string" ? matched.title.trim() : undefined;
    const locObj = matched.location as Record<string, unknown> | undefined;
    const location =
      typeof locObj?.location_str === "string" && locObj.location_str.trim()
        ? locObj.location_str.trim()
        : [matched.city ?? locObj?.city, matched.country ?? locObj?.country]
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
            .join(", ") || undefined;
    const workMode: WorkMode =
      matched.telecommuting === true
        ? "remote"
        : inferWorkMode(
            typeof locObj?.work_mode === "string" ? locObj.work_mode : undefined,
            title,
            location,
          );

    return {
      extractedJob: {
        ...(title ? { title } : {}),
        company,
        ...(location ? { location } : {}),
        work_mode: workMode,
      },
      probeJobCount: jobs.length,
      displayName: `${company} (Workable)`,
    };
  }

  return {
    extractedJob: null,
    probeJobCount: 0,
    displayName: defaultDisplay,
  };
}

async function analyzeHtmlPage(
  rawUrl: string,
  fetchRes: Extract<SafeFetchResult, { ok: true }>,
  db: D1Database,
  options: { includeJsonLdCandidate: boolean },
): Promise<UrlAnalysisResult> {
  const finalUrlObj = new URL(fetchRes.finalUrl);
  if (isSocialOrLoginWalledHost(finalUrlObj.hostname)) {
    return socialBlockedResult();
  }

  if (fetchRes.status === 401 || fetchRes.status === 403 || fetchRes.status === 429) {
    return {
      extractedJob: null,
      sourceCandidate: null,
      parseBlockedReason: `Akses halaman ditolak (HTTP ${fetchRes.status}).`,
    };
  }

  if (fetchRes.status >= 400) {
    return {
      extractedJob: null,
      sourceCandidate: null,
      parseBlockedReason: `Halaman gagal dimuat (HTTP ${fetchRes.status}).`,
    };
  }

  const postings = extractJsonLdJobPostings(fetchRes.body);
  if (postings.length > 0) {
    const extractedJob = extractJobFromJsonLdPosting(postings[0]);
    if (!options.includeJsonLdCandidate) {
      return { extractedJob, sourceCandidate: null };
    }

    const finalUrl = new URL(fetchRes.finalUrl);
    const normalizedPath = finalUrl.pathname.replace(/\/+$/, "");
    const slug = `${finalUrl.hostname.toLowerCase()}${normalizedPath}`;
    const alreadyRegistered = await isSourceRegistered(db, "jsonld", slug);
    const displayName = extractedJob.company
      ? `${extractedJob.company} (${finalUrl.hostname})`
      : finalUrl.hostname;

    return {
      extractedJob,
      sourceCandidate: {
        adapter: "jsonld",
        slug,
        displayName,
        configJson: JSON.stringify({ url: fetchRes.finalUrl }),
        probeJobCount: postings.length,
        alreadyRegistered,
      },
    };
  }

  const blockedReason = detectBlockedHtmlReason(fetchRes.body, fetchRes.finalUrl, rawUrl);
  if (blockedReason) {
    return {
      extractedJob: null,
      sourceCandidate: null,
      parseBlockedReason: blockedReason,
    };
  }

  const ogJob = extractOpenGraphFallback(fetchRes.body);
  if (ogJob) {
    return {
      extractedJob: ogJob,
      sourceCandidate: null,
    };
  }

  return {
    extractedJob: null,
    sourceCandidate: null,
    parseBlockedReason: "Tidak ditemukan metadata lowongan (JSON-LD/OpenGraph) yang dapat diekstrak.",
  };
}

export async function analyzeSubmittedJobUrl(
  rawUrl: string,
  db: D1Database,
  fetchFn: typeof fetch = fetch,
): Promise<UrlAnalysisResult> {
  const urlCheck = validatePublicHttpsUrl(rawUrl);
  if (!urlCheck.ok) {
    return {
      extractedJob: null,
      sourceCandidate: null,
      parseBlockedReason: urlCheck.reason,
    };
  }

  const url = urlCheck.url;
  if (isSocialOrLoginWalledHost(url.hostname)) {
    return socialBlockedResult();
  }

  const atsTarget = detectAtsTarget(url);
  if (atsTarget) {
    const alreadyRegistered = await isSourceRegistered(db, atsTarget.adapter, atsTarget.slug);

    if (atsTarget.adapter === "workday") {
      const fetchRes = await safeFetchText(atsTarget.probeUrl, fetchFn);
      if (!fetchRes.ok) {
        return {
          extractedJob: null,
          sourceCandidate: null,
          parseBlockedReason: fetchRes.reason,
        };
      }
      if (isSocialOrLoginWalledHost(new URL(fetchRes.finalUrl).hostname)) {
        return socialBlockedResult();
      }
      if (fetchRes.status === 401 || fetchRes.status === 403 || fetchRes.status === 429) {
        return {
          extractedJob: null,
          sourceCandidate: null,
          parseBlockedReason: `Akses Workday ditolak (HTTP ${fetchRes.status}).`,
        };
      }

      // Try CXS JSON first if returned, otherwise parse HTML JSON-LD / OG
      const trimmed = fetchRes.body.trim();
      if (trimmed.startsWith("{")) {
        try {
          const json = JSON.parse(trimmed) as {
            total?: unknown;
            jobPostings?: Array<Record<string, unknown>>;
          };
          const postings = Array.isArray(json.jobPostings) ? json.jobPostings : [];
          const count = typeof json.total === "number" ? json.total : postings.length;
          const first = postings[0];
          const extractedJob = first
            ? {
                ...(typeof first.title === "string" ? { title: first.title } : {}),
                company: toDisplayName(atsTarget.slug.split("/")[0]),
                ...(typeof first.locationsText === "string"
                  ? { location: first.locationsText }
                  : {}),
                work_mode: inferWorkMode(
                  typeof first.title === "string" ? first.title : undefined,
                  typeof first.locationsText === "string" ? first.locationsText : undefined,
                ),
              }
            : null;
          return {
            extractedJob,
            sourceCandidate: {
              adapter: "workday",
              slug: atsTarget.slug,
              displayName: atsTarget.displayName,
              configJson: atsTarget.configJson,
              probeJobCount: count,
              alreadyRegistered,
            },
          };
        } catch {
          // Fall through to HTML parsing
        }
      }

      const htmlAnalysis = await analyzeHtmlPage(rawUrl, fetchRes, db, {
        includeJsonLdCandidate: false,
      });
      if (htmlAnalysis.parseBlockedReason && !htmlAnalysis.extractedJob) {
        return htmlAnalysis;
      }

      const probeJobCount = htmlAnalysis.extractedJob ? 1 : 0;
      return {
        extractedJob: htmlAnalysis.extractedJob,
        sourceCandidate: {
          adapter: "workday",
          slug: atsTarget.slug,
          displayName: atsTarget.displayName,
          configJson: atsTarget.configJson,
          probeJobCount,
          alreadyRegistered,
        },
      };
    }

    const probeRes = await safeFetchText(atsTarget.probeUrl, fetchFn);
    if (!probeRes.ok) {
      return {
        extractedJob: null,
        sourceCandidate: null,
        parseBlockedReason: probeRes.reason,
      };
    }

    if (probeRes.status === 401 || probeRes.status === 403 || probeRes.status === 429) {
      return {
        extractedJob: null,
        sourceCandidate: null,
        parseBlockedReason: `Akses API sumber ditolak (HTTP ${probeRes.status}).`,
      };
    }

    if (probeRes.status >= 200 && probeRes.status < 300) {
      try {
        const parsedJson = JSON.parse(probeRes.body) as unknown;
        const { extractedJob, probeJobCount, displayName } = extractAtsFromJson(
          atsTarget,
          parsedJson,
        );
        return {
          extractedJob,
          sourceCandidate: {
            adapter: atsTarget.adapter,
            slug: atsTarget.slug,
            displayName,
            configJson: atsTarget.configJson,
            probeJobCount,
            alreadyRegistered,
          },
        };
      } catch {
        // Non-JSON response from ATS endpoint; fall back to HTML page check below
      }
    }

    // Fallback: fetch submitted HTML page if ATS probe failed (e.g. 404 or non-JSON)
    const pageRes = await safeFetchText(url.toString(), fetchFn);
    if (!pageRes.ok) {
      return {
        extractedJob: null,
        sourceCandidate: null,
        parseBlockedReason: pageRes.reason,
      };
    }
    return analyzeHtmlPage(rawUrl, pageRes, db, { includeJsonLdCandidate: false });
  }

  const pageRes = await safeFetchText(url.toString(), fetchFn);
  if (!pageRes.ok) {
    return {
      extractedJob: null,
      sourceCandidate: null,
      parseBlockedReason: pageRes.reason,
    };
  }

  return analyzeHtmlPage(rawUrl, pageRes, db, { includeJsonLdCandidate: true });
}
