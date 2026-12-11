import { NextRequest } from 'next/server';
import { PublicKey } from '@solana/web3.js';
import { z } from 'zod';
import {
  BlinkActionError,
  fetchBlinkMetadata,
  postBlinkAction,
} from '@/lib/blinks/client';
import {
  isDeclaredActionHref,
  normalizeActionUrl,
  resolveActionRequest,
  selectBlinkAction,
} from '@/lib/blinks/url';
import type { BlinkActionResponse } from '@/lib/blinks/types';

const RequestSchema = z.object({
  actionUrl: z.string().min(1),
  account: z.string().min(1).optional(),
  actionHref: z.string().min(1).optional(),
  actionLabel: z.string().min(1).optional(),
  params: z.record(z.string(), z.string()).optional(),
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ message }, status);
}

/**
 * POST /api/blinks/action
 *
 * Without `account`: returns Action metadata only.
 * With `account`: validates the selected action against the metadata,
 * rejects disabled Actions, and returns the transaction payload.
 */
export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.json().catch(() => undefined);
    const parsed = RequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return errorResponse('Invalid request body.', 400);
    }
    const { account, actionHref, actionLabel, params } = parsed.data;

    let actionUrl: string;
    try {
      actionUrl = normalizeActionUrl(parsed.data.actionUrl);
    } catch (error) {
      return errorResponse(
        error instanceof Error ? error.message : 'Invalid Action URL.',
        400
      );
    }

    if (account) {
      try {
        // Throws on malformed base58 / wrong length.
        new PublicKey(account);
      } catch {
        return errorResponse('Invalid Solana account address.', 400);
      }
    }

    // Execution (account present) must see current metadata so a
    // just-disabled Action cannot run off a cached enabled copy.
    const metadata = await fetchBlinkMetadata(actionUrl, {
      fresh: !!account,
    });

    if (!account) {
      const response: BlinkActionResponse = { metadata };
      return jsonResponse(response);
    }

    if (metadata.disabled) {
      return errorResponse('This Blink is currently disabled.', 400);
    }

    // Resolve which action to execute. When the caller passes an href it
    // must be one the metadata declares; otherwise fall back to label /
    // first linked action / the top-level action.
    let targetHref: string;
    if (actionHref) {
      if (!isDeclaredActionHref(metadata, actionHref, actionUrl)) {
        return errorResponse(
          'The requested action is not declared by this Blink.',
          400
        );
      }
      targetHref = actionHref;
    } else {
      const selected = selectBlinkAction(metadata, { actionLabel });
      if (
        actionLabel &&
        !selected &&
        metadata.label.trim().toLowerCase() !== actionLabel.trim().toLowerCase()
      ) {
        // An explicit label that matches nothing must not silently
        // execute the first (or top-level) action instead.
        return errorResponse(
          'The requested action is not declared by this Blink.',
          400
        );
      }
      targetHref = selected?.href ?? actionUrl;
    }

    const { href: resolvedHref, remainingParams } = resolveActionRequest(
      targetHref,
      actionUrl,
      params ?? {}
    );

    const transactionPayload = await postBlinkAction(
      resolvedHref,
      account,
      // Values consumed by href placeholders are not posted again.
      remainingParams
    );

    const response: BlinkActionResponse = { metadata, transactionPayload };
    return jsonResponse(response);
  } catch (error: unknown) {
    if (error instanceof BlinkActionError) {
      return errorResponse(error.message, error.status);
    }
    console.error('Error handling Blink action:', error);
    const message =
      error instanceof Error ? error.message : 'Error handling Blink action';
    return errorResponse(message, 500);
  }
}
