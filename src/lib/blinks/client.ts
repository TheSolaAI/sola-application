/**
 * Server-side Solana Actions client built on the SSRF-safe fetch.
 *
 * Server-only module (imports ./ssrf). Never import from client
 * components; the browser talks to /api/blinks/action instead.
 */

import { safeBlinkFetch } from './ssrf';
import type {
  ActionError,
  BlinkActionPostResponse,
  BlinkMetadata,
} from './types';

export const ACTION_HEADERS: Record<string, string> = {
  Accept: 'application/json',
  'Content-Type': 'application/json',
  'X-Action-Version': '2.1.3',
  'X-Blockchain-Ids': 'solana:mainnet',
};

const METADATA_CACHE_TTL_MS = 60_000;
// Hard bound so many distinct Action URLs cannot grow the process
// memory without limit; expired entries are purged and the oldest
// entries evicted past this size.
const METADATA_CACHE_MAX_ENTRIES = 256;
const metadataCache = new Map<
  string,
  { expiresAt: number; metadata: BlinkMetadata }
>();

export class BlinkActionError extends Error {
  status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = 'BlinkActionError';
    this.status = status;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function extractActionError(payload: unknown): ActionError | undefined {
  if (
    payload &&
    typeof payload === 'object' &&
    'message' in payload &&
    typeof (payload as { message: unknown }).message === 'string'
  ) {
    return { message: (payload as { message: string }).message };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isBlinkParameter(value: unknown): boolean {
  if (!isRecord(value) || typeof value.name !== 'string') return false;
  if (
    !isOptionalString(value.label) ||
    !isOptionalString(value.type) ||
    !isOptionalString(value.pattern) ||
    (value.required !== undefined && typeof value.required !== 'boolean')
  ) {
    return false;
  }
  for (const bound of [value.min, value.max]) {
    if (
      bound !== undefined &&
      typeof bound !== 'number' &&
      typeof bound !== 'string'
    ) {
      return false;
    }
  }
  if (value.options !== undefined) {
    if (!Array.isArray(value.options)) return false;
    for (const option of value.options) {
      if (
        !isRecord(option) ||
        typeof option.label !== 'string' ||
        typeof option.value !== 'string' ||
        (option.selected !== undefined && typeof option.selected !== 'boolean')
      ) {
        return false;
      }
    }
  }
  return true;
}

function isBlinkLinkedAction(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.label === 'string' &&
    typeof value.href === 'string' &&
    (value.parameters === undefined ||
      (Array.isArray(value.parameters) &&
        value.parameters.every(isBlinkParameter)))
  );
}

/**
 * Validates the whole metadata shape the card dereferences — including
 * nested links.actions and their parameters — so a malformed endpoint
 * produces a clean metadata error instead of crashing the card on
 * .find/.every/.map.
 */
function isBlinkMetadata(payload: unknown): payload is BlinkMetadata {
  if (!isRecord(payload)) return false;
  if (
    typeof payload.icon !== 'string' ||
    typeof payload.title !== 'string' ||
    typeof payload.description !== 'string' ||
    typeof payload.label !== 'string' ||
    (payload.disabled !== undefined && typeof payload.disabled !== 'boolean')
  ) {
    return false;
  }
  if (payload.links !== undefined) {
    if (
      !isRecord(payload.links) ||
      !Array.isArray(payload.links.actions) ||
      !payload.links.actions.every(isBlinkLinkedAction)
    ) {
      return false;
    }
  }
  if (
    payload.error !== undefined &&
    (!isRecord(payload.error) || typeof payload.error.message !== 'string')
  ) {
    return false;
  }
  return true;
}

function cacheMetadata(actionUrl: string, metadata: BlinkMetadata): void {
  const now = Date.now();
  for (const [key, entry] of metadataCache) {
    if (entry.expiresAt <= now) metadataCache.delete(key);
  }
  // Delete first so a refresh counts as the newest entry.
  metadataCache.delete(actionUrl);
  metadataCache.set(actionUrl, {
    expiresAt: now + METADATA_CACHE_TTL_MS,
    metadata,
  });
  while (metadataCache.size > METADATA_CACHE_MAX_ENTRIES) {
    const oldest = metadataCache.keys().next().value;
    if (oldest === undefined) break;
    metadataCache.delete(oldest);
  }
}

/**
 * Fetches Action metadata (GET) with a short, size-bounded in-memory
 * cache so a single user interaction does not fetch metadata twice.
 *
 * `fresh` bypasses the cache read: execution must check `disabled`
 * against current metadata, never against a cached enabled copy from
 * before the creator disabled the Action.
 */
export async function fetchBlinkMetadata(
  actionUrl: string,
  options: { fresh?: boolean } = {}
): Promise<BlinkMetadata> {
  if (!options.fresh) {
    const cached = metadataCache.get(actionUrl);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.metadata;
    }
    if (cached) metadataCache.delete(actionUrl);
  }

  const result = await safeBlinkFetch(actionUrl, {
    method: 'GET',
    headers: ACTION_HEADERS,
  });
  const payload = parseJson(result.text);

  if (result.status < 200 || result.status >= 300) {
    const actionError = extractActionError(payload);
    throw new BlinkActionError(
      actionError?.message ?? `Action endpoint returned HTTP ${result.status}.`,
      result.status
    );
  }

  if (!isBlinkMetadata(payload)) {
    const actionError = extractActionError(payload);
    throw new BlinkActionError(
      actionError?.message ?? 'Action endpoint returned invalid metadata.',
      502
    );
  }

  if (payload.error) {
    throw new BlinkActionError(payload.error.message, 502);
  }

  cacheMetadata(actionUrl, payload);
  return payload;
}

/**
 * Executes an action (POST { account, data? }) and returns the
 * transaction payload. Throws BlinkActionError on ActionError responses
 * or non-2xx statuses.
 */
export async function postBlinkAction(
  actionHref: string,
  account: string,
  data?: Record<string, string>
): Promise<BlinkActionPostResponse> {
  const body: { account: string; data?: Record<string, string> } = {
    account,
  };
  if (data && Object.keys(data).length > 0) {
    body.data = data;
  }

  const result = await safeBlinkFetch(actionHref, {
    method: 'POST',
    headers: ACTION_HEADERS,
    body: JSON.stringify(body),
  });
  const payload = parseJson(result.text);

  if (result.status < 200 || result.status >= 300) {
    const actionError = extractActionError(payload);
    throw new BlinkActionError(
      actionError?.message ?? `Action endpoint returned HTTP ${result.status}.`,
      result.status
    );
  }

  const candidate = payload as Partial<BlinkActionPostResponse> | undefined;
  if (!candidate || typeof candidate.transaction !== 'string') {
    const actionError = extractActionError(payload);
    throw new BlinkActionError(
      actionError?.message ?? 'Action endpoint did not return a transaction.',
      502
    );
  }

  return candidate as BlinkActionPostResponse;
}
