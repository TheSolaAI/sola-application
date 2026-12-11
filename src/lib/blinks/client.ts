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

function isBlinkMetadata(payload: unknown): payload is BlinkMetadata {
  if (!payload || typeof payload !== 'object') return false;
  const candidate = payload as Record<string, unknown>;
  return (
    typeof candidate.icon === 'string' &&
    typeof candidate.title === 'string' &&
    typeof candidate.description === 'string' &&
    typeof candidate.label === 'string'
  );
}

/**
 * Fetches Action metadata (GET) with a short in-memory cache so a single
 * user interaction does not fetch metadata twice.
 */
export async function fetchBlinkMetadata(
  actionUrl: string
): Promise<BlinkMetadata> {
  const cached = metadataCache.get(actionUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.metadata;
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

  metadataCache.set(actionUrl, {
    expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
    metadata: payload,
  });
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
