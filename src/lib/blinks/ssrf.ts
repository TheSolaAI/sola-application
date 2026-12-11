/**
 * SSRF protections for fetching Solana Action endpoints server-side.
 *
 * Server-only module (uses node:dns / node:net). Never import from client
 * components.
 *
 * Residual risk (documented honestly): DNS is validated immediately
 * before each fetch and redirects are followed manually with per-hop
 * re-validation, which narrows but does not fully eliminate the
 * DNS-rebinding TOCTOU window. Fully closing it requires IP-pinned
 * connections (custom undici dispatcher) — noted as a follow-up rather
 * than overclaimed here.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const DNS_TIMEOUT_MS = 3_000;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 256 * 1024;

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

function ipv4InCidr(ip: number, base: string, prefix: number): boolean {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ip & mask) === (baseInt & mask);
}

const PRIVATE_IPV4_RANGES: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

export function isPrivateIPv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  if (value === null) return true; // unparsable → treat as unsafe
  if (value === 0xffffffff) return true;
  return PRIVATE_IPV4_RANGES.some(([base, prefix]) =>
    ipv4InCidr(value, base, prefix)
  );
}

export function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();

  // IPv4-mapped / IPv4-compatible forms: ::ffff:a.b.c.d or ::a.b.c.d
  const mapped = lower.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) {
    return isPrivateIPv4(mapped[1]);
  }
  // Hex form of IPv4-mapped: ::ffff:xxxx:xxxx
  const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    const dotted = `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
    return isPrivateIPv4(dotted);
  }

  if (lower === '::1' || lower === '::') return true;

  // Expand the first hextet for prefix checks.
  const firstHextet = lower.split(':')[0];
  const first = firstHextet === '' ? 0 : parseInt(firstHextet, 16);
  if (Number.isNaN(first)) return true;

  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (lower.startsWith('2001:db8:')) return true; // documentation

  return false;
}

export function isPrivateIP(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateIPv4(ip);
  if (version === 6) return isPrivateIPv6(ip);
  return true; // not an IP literal → unsafe to assume
}

async function lookupAllWithTimeout(
  hostname: string
): Promise<Array<{ address: string; family: number }>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`DNS lookup timed out for ${hostname}`)),
      DNS_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Validates that a URL is safe to fetch server-side:
 * - http/https only, no embedded credentials,
 * - IP literals must be public,
 * - hostnames must resolve (all addresses) to public IPs.
 */
export async function assertSafeActionUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http/https Action URLs are allowed.');
  }
  if (url.username || url.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new Error('URL has no hostname.');
  }

  if (isIP(hostname)) {
    if (isPrivateIP(hostname)) {
      throw new Error('Action URL resolves to a non-public address.');
    }
    return url;
  }

  const addresses = await lookupAllWithTimeout(hostname);
  if (addresses.length === 0) {
    throw new Error(`Could not resolve ${hostname}.`);
  }
  for (const { address } of addresses) {
    if (isPrivateIP(address)) {
      throw new Error('Action URL resolves to a non-public address.');
    }
  }

  return url;
}

export interface SafeFetchResult {
  status: number;
  headers: Headers;
  text: string;
  finalUrl: string;
}

async function readBodyWithCap(response: Response): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Action response exceeded the size limit.');
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Fetches an Action endpoint with SSRF validation on the initial URL and
 * on every redirect hop, an overall timeout, and a response-size cap.
 */
export async function safeBlinkFetch(
  rawUrl: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<SafeFetchResult> {
  let currentUrl = await assertSafeActionUrl(rawUrl);
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(currentUrl.toString(), {
        method,
        headers: init.headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Action request timed out.');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    const isRedirect = [301, 302, 303, 307, 308].includes(response.status);
    if (!isRedirect) {
      const text = await readBodyWithCap(response);
      return {
        status: response.status,
        headers: response.headers,
        text,
        finalUrl: currentUrl.toString(),
      };
    }

    const location = response.headers.get('location');
    if (!location) {
      throw new Error('Action endpoint returned a redirect with no location.');
    }
    if (hop === MAX_REDIRECTS) {
      throw new Error('Action endpoint redirected too many times.');
    }

    const nextUrl = new URL(location, currentUrl);
    // Re-validate every hop before following it.
    currentUrl = await assertSafeActionUrl(nextUrl.toString());

    if (response.status === 303) {
      method = 'GET';
      body = undefined;
    }
  }

  throw new Error('Action endpoint redirected too many times.');
}
