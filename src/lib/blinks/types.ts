/**
 * Solana Actions ("Blinks") types.
 *
 * Based on the Solana Actions specification:
 * - GET on an Action URL returns {@link BlinkMetadata}.
 * - POST to an action href with `{ account, data? }` returns
 *   {@link BlinkActionPostResponse}.
 */

export interface BlinkParameterOption {
  label: string;
  value: string;
  selected?: boolean;
}

export interface BlinkParameter {
  name: string;
  label?: string;
  type?:
    | 'text'
    | 'number'
    | 'email'
    | 'url'
    | 'date'
    | 'datetime-local'
    | 'checkbox'
    | 'radio'
    | 'select'
    | 'textarea';
  required?: boolean;
  options?: BlinkParameterOption[];
  min?: number | string;
  max?: number | string;
  pattern?: string;
}

export interface BlinkLinkedAction {
  label: string;
  href: string;
  parameters?: BlinkParameter[];
}

export interface BlinkMetadata {
  icon: string;
  title: string;
  description: string;
  label: string;
  disabled?: boolean;
  links?: {
    actions: BlinkLinkedAction[];
  };
  error?: ActionError;
}

export interface ActionError {
  message: string;
}

export interface BlinkActionPostResponse {
  transaction: string; // base64-encoded serialized transaction
  message?: string;
  links?: {
    next?: unknown;
  };
}

/** Data the `blinkAction` tool hands to the message component. */
export interface BlinkToolData {
  actionUrl: string;
  actionLabel?: string;
  actionHref?: string;
  params?: Record<string, string>;
  autoExecute?: boolean;
  account?: string;
  /**
   * Unique id for this tool invocation. Handsfree execution claims it
   * in persistent browser storage before running, so re-rendering a
   * persisted card (reload, revisiting the chat) cannot run it twice.
   */
  executionId?: string;
}

/** Request body for POST /api/blinks/action. */
export interface BlinkActionRequest {
  actionUrl: string;
  account?: string;
  actionHref?: string;
  actionLabel?: string;
  params?: Record<string, string>;
}

/** Response body for POST /api/blinks/action. */
export interface BlinkActionResponse {
  metadata: BlinkMetadata;
  transactionPayload?: BlinkActionPostResponse;
}
