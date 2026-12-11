/**
 * SSRF protections for fetching Solana Action endpoints server-side.
 *
 * Server-only module (uses node:dns / node:net). Never import from client
 * components.
 *
 * DNS rebinding: each hop is resolved and validated once, and the
 * outbound connection is then pinned to those exact addresses through a
 * custom `lookup` for node:http(s). The URL hostname is left untouched,
 * so TLS SNI / certificate verification and the HTTP Host header still
 * use the original hostname — the connection can never be re-resolved
 * to a different (e.g. internal) address than the one that was checked.
 */

import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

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

interface SafeTarget {
  url: URL;
  /** Validated public addresses the connection must be pinned to. */
  addresses: Array<{ address: string; family: number }>;
}

/**
 * Validates that a URL is safe to fetch server-side:
 * - http/https only, no embedded credentials,
 * - IP literals must be public,
 * - hostnames must resolve (all addresses) to public IPs.
 *
 * Returns the validated addresses alongside the URL so the caller can
 * pin the connection to them instead of letting the HTTP client
 * re-resolve the hostname (DNS rebinding).
 */
async function resolveSafeActionUrl(rawUrl: string): Promise<SafeTarget> {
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

  const literalFamily = isIP(hostname);
  if (literalFamily) {
    if (isPrivateIP(hostname)) {
      throw new Error('Action URL resolves to a non-public address.');
    }
    return { url, addresses: [{ address: hostname, family: literalFamily }] };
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

  return { url, addresses };
}

export async function assertSafeActionUrl(rawUrl: string): Promise<URL> {
  return (await resolveSafeActionUrl(rawUrl)).url;
}

/**
 * A dns.lookup replacement that only ever hands back the addresses that
 * were validated for this hop, so the socket connects to a checked
 * public IP even if the attacker's DNS answers change afterwards.
 */
function pinnedLookup(addresses: SafeTarget['addresses']): LookupFunction {
  return (_hostname, options, callback) => {
    const usable = options.family
      ? addresses.filter((a) => a.family === options.family)
      : addresses;
    if (usable.length === 0) {
      const error = new Error(
        'No validated address for the requested family.'
      ) as NodeJS.ErrnoException;
      error.code = 'ENOTFOUND';
      callback(error, options.all ? [] : '', undefined);
      return;
    }
    if (options.all) {
      callback(null, usable, undefined);
    } else {
      callback(null, usable[0].address, usable[0].family);
    }
  };
}

export interface SafeFetchResult {
  status: number;
  headers: Headers;
  text: string;
  finalUrl: string;
}

function toHeaders(response: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

async function readBodyWithCap(response: IncomingMessage): Promise<string> {
  const encoding = (response.headers['content-encoding'] ?? '')
    .toLowerCase()
    .trim();
  const stream =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? response.pipe(createGunzip())
      : encoding === 'deflate'
        ? response.pipe(createInflate())
        : encoding === 'br'
          ? response.pipe(createBrotliDecompress())
          : response;

  const chunks: Buffer[] = [];
  let total = 0;
  // The cap applies to the decoded body, so a small compressed payload
  // cannot expand past the limit.
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      response.destroy();
      throw new Error('Action response exceeded the size limit.');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function requestPinned(
  target: SafeTarget,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  signal: AbortSignal
): Promise<IncomingMessage> {
  const request = target.url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      target.url,
      {
        method,
        headers,
        // Pin the socket to the validated addresses. The URL (and thus
        // TLS servername / certificate check and Host header) keeps the
        // original hostname.
        lookup: pinnedLookup(target.addresses),
        signal,
      },
      resolve
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Fetches an Action endpoint with SSRF validation on the initial URL and
 * on every redirect hop, connections pinned to the validated addresses,
 * a timeout that also covers reading the body, and a response-size cap.
 */
export async function safeBlinkFetch(
  rawUrl: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<SafeFetchResult> {
  let target = await resolveSafeActionUrl(rawUrl);
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  let headers: Record<string, string> = { ...(init.headers ?? {}) };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    // The timer stays armed until the body has been consumed (or the
    // redirect body discarded), so a stalled or slow-drip body cannot
    // hold the request open past the timeout.
    try {
      const sendBody = method === 'GET' || method === 'HEAD' ? undefined : body;
      const requestHeaders = { ...headers };
      if (sendBody !== undefined) {
        requestHeaders['Content-Length'] = String(Buffer.byteLength(sendBody));
      }
      const response = await requestPinned(
        target,
        method,
        requestHeaders,
        sendBody,
        controller.signal
      );
      const status = response.statusCode ?? 0;

      if (![301, 302, 303, 307, 308].includes(status)) {
        const text = await readBodyWithCap(response);
        return {
          status,
          headers: toHeaders(response),
          text,
          finalUrl: target.url.toString(),
        };
      }

      const location = response.headers.location;
      // Release the redirect response before issuing the next request.
      response.destroy();
      if (!location) {
        throw new Error(
          'Action endpoint returned a redirect with no location.'
        );
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('Action endpoint redirected too many times.');
      }

      const nextUrl = new URL(location, target.url);
      // Re-validate (and re-pin) every hop before following it.
      target = await resolveSafeActionUrl(nextUrl.toString());

      // 303 always, and 301/302 for POST (per fetch/browser behaviour),
      // downgrade to GET: never replay the account/parameter body to a
      // redirect target the caller did not choose. 307/308 preserve the
      // method and body by definition.
      if (
        status === 303 ||
        ((status === 301 || status === 302) && method === 'POST')
      ) {
        method = 'GET';
        body = undefined;
        headers = Object.fromEntries(
          Object.entries(headers).filter(
            ([name]) =>
              !['content-type', 'content-length'].includes(name.toLowerCase())
          )
        );
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error('Action request timed out.');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new Error('Action endpoint redirected too many times.');
}
