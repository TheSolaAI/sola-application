/**
 * Server-safe, pure URL helpers for Solana Actions.
 *
 * No Node-only or browser-only APIs are used here, so this module can be
 * imported from API routes, tools, and client components alike.
 */

import type { BlinkLinkedAction, BlinkMetadata } from './types';

const ACTION_PREFIXES = ['solana-action:', 'blink:'];

/**
 * Normalizes a user-supplied Blink/Action URL:
 * - strips `solana-action:` / `blink:` prefixes,
 * - unwraps one level of nested `?action=<url>` (decoded exactly once),
 * - requires an http/https URL.
 *
 * Throws on anything that is not a usable http/https URL.
 */
export function normalizeActionUrl(raw: string): string {
  if (!raw || typeof raw !== 'string') {
    throw new Error('An Action URL is required.');
  }

  let candidate = raw.trim();

  for (const prefix of ACTION_PREFIXES) {
    if (candidate.toLowerCase().startsWith(prefix)) {
      candidate = candidate.slice(prefix.length).trim();
      break;
    }
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error(`Invalid Action URL: ${raw}`);
  }

  // Unwrap a nested ?action= parameter exactly once. URLSearchParams has
  // already percent-decoded the value once; we deliberately do not decode
  // again (double-decoding corrupts URLs that legitimately contain %XX).
  const nested = url.searchParams.get('action');
  if (nested) {
    let nestedUrl: URL;
    try {
      nestedUrl = new URL(nested);
    } catch {
      throw new Error(`Invalid nested Action URL: ${raw}`);
    }
    url = nestedUrl;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Action URL must use http or https: ${raw}`);
  }

  return url.toString();
}

/**
 * Resolves an action href against the metadata URL and substitutes
 * `{param}` placeholders from `params`. Parameters that are not consumed
 * by a placeholder are left for the POST body `data` field (handled by
 * the caller), per the Actions spec.
 */
export function resolveActionHref(
  href: string,
  baseUrl: string,
  params: Record<string, string> = {}
): string {
  const resolved = new URL(href, baseUrl);

  const substitutedPath = resolved.pathname.replace(
    /\{([^}]+)\}/g,
    (_match, name: string) => {
      const value = params[name];
      if (value === undefined) {
        throw new Error(`Missing required action parameter: ${name}`);
      }
      return encodeURIComponent(value);
    }
  );
  resolved.pathname = substitutedPath;

  // Substitute placeholders that appear in existing query values.
  for (const [key, value] of Array.from(resolved.searchParams.entries())) {
    if (value.includes('{')) {
      resolved.searchParams.set(
        key,
        value.replace(/\{([^}]+)\}/g, (_match, name: string) => {
          const paramValue = params[name];
          if (paramValue === undefined) {
            throw new Error(`Missing required action parameter: ${name}`);
          }
          return paramValue;
        })
      );
    }
  }

  return resolved.toString();
}

/**
 * Picks the linked action to execute: exact href match first, then
 * case-insensitive label match, then index. Returns undefined when the
 * metadata declares no linked actions (the top-level action is used).
 */
export function selectBlinkAction(
  metadata: BlinkMetadata,
  selector: { actionHref?: string; actionLabel?: string; index?: number } = {}
): BlinkLinkedAction | undefined {
  const actions = metadata.links?.actions;
  if (!actions || actions.length === 0) {
    return undefined;
  }

  if (selector.actionHref) {
    const byHref = actions.find((a) => a.href === selector.actionHref);
    if (byHref) return byHref;
  }

  if (selector.actionLabel) {
    const wanted = selector.actionLabel.trim().toLowerCase();
    const byLabel = actions.find(
      (a) => a.label.trim().toLowerCase() === wanted
    );
    if (byLabel) return byLabel;
  }

  if (
    selector.index !== undefined &&
    selector.index >= 0 &&
    selector.index < actions.length
  ) {
    return actions[selector.index];
  }

  return actions[0];
}

/** True when `href` is declared by the metadata (top-level or linked). */
export function isDeclaredActionHref(
  metadata: BlinkMetadata,
  href: string,
  metadataUrl: string
): boolean {
  try {
    if (new URL(href, metadataUrl).toString() === metadataUrl) {
      return true;
    }
  } catch {
    return false;
  }
  return (metadata.links?.actions ?? []).some((a) => a.href === href);
}
