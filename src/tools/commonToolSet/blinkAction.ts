import { z } from 'zod';
import { Tool } from 'ai';
import { ToolContext, ToolResult } from '@/types/tool';
import { normalizeActionUrl } from '@/lib/blinks/url';
import type { BlinkToolData } from '@/lib/blinks/types';

export function createBlinkActionTool(context: ToolContext) {
  const Parameters = z.object({
    actionUrl: z
      .string()
      .describe(
        'The Solana Blink / Action URL provided by the user (https URL, or solana-action: / blink: prefixed).'
      ),
    actionLabel: z
      .string()
      .optional()
      .describe(
        'Label of the linked action to run, when the Blink offers several actions.'
      ),
    actionHref: z
      .string()
      .optional()
      .describe(
        'Exact href of the linked action to run, when known. Prefer actionLabel when unsure.'
      ),
    params: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Parameter values extracted from the user message, keyed by parameter name.'
      ),
    autoExecute: z
      .boolean()
      .optional()
      .describe(
        'Set true ONLY when the user explicitly asks for handsfree / voice execution. Defaults to false (manual confirm in the UI).'
      ),
  });

  const blinkActionTool: Tool<typeof Parameters, ToolResult> = {
    id: 'common.blinkAction' as const,
    description:
      'Open a Solana Blink (Blockchain Action) in a custom interactive card. Use when the user provides a Blink/Action URL or asks to run one. The card loads the Action metadata, collects any parameters, and lets the user review and sign — or executes handsfree when autoExecute is set on an explicit handsfree request.',
    parameters: Parameters,

    execute: async (params) => {
      try {
        if (!params.actionUrl) {
          return {
            success: false,
            error: 'Please provide a valid Blink / Action URL.',
            data: undefined,
          };
        }

        let actionUrl: string;
        try {
          actionUrl = normalizeActionUrl(params.actionUrl);
        } catch (error) {
          return {
            success: false,
            error:
              error instanceof Error
                ? error.message
                : 'Invalid Blink / Action URL.',
            data: undefined,
          };
        }

        const autoExecute = params.autoExecute ?? false;

        if (autoExecute && !context.publicKey) {
          return {
            success: false,
            error:
              'Handsfree Blink execution needs a connected wallet. Please connect your wallet first, then ask again.',
            data: undefined,
          };
        }

        // The tool never POSTs the action server-side: signing must happen
        // in the wallet, so the component owns the single execution path.
        const data: BlinkToolData = {
          actionUrl,
          actionLabel: params.actionLabel,
          actionHref: params.actionHref,
          params: params.params,
          autoExecute,
          account: context.publicKey,
          executionId: crypto.randomUUID(),
        };

        return {
          success: true,
          data,
          error: undefined,
        };
      } catch (error) {
        console.error('Error preparing Blink action:', error);
        return {
          success: false,
          error: `Error preparing Blink action for ${params.actionUrl}`,
          data: undefined,
        };
      }
    },
  };

  return blinkActionTool;
}
