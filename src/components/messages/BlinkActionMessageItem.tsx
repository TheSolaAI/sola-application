'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Transaction, VersionedTransaction } from '@solana/web3.js';
import {
  LuCheck,
  LuExternalLink,
  LuLoader,
  LuRefreshCw,
  LuX,
  LuZap,
} from 'react-icons/lu';
import { toast } from 'sonner';
import { BaseStatusMessageItem } from './base/BaseStatusMessageItem';
import { useWalletHandler } from '@/store/WalletHandler';
import type {
  BlinkActionResponse,
  BlinkLinkedAction,
  BlinkMetadata,
  BlinkParameter,
  BlinkToolData,
} from '@/lib/blinks/types';

type Phase =
  | 'loading-metadata'
  | 'ready'
  | 'preparing'
  | 'signing'
  | 'sending'
  | 'confirming'
  | 'success'
  | 'error';

interface BlinkActionMessageItemProps {
  props: BlinkToolData;
}

const CONFIRM_POLL_INTERVAL_MS = 2_000;
const CONFIRM_MAX_POLLS = 30;

async function postJson<T>(
  url: string,
  body: unknown,
  timeoutMs = 15_000
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      const message =
        data &&
        typeof data === 'object' &&
        'message' in data &&
        typeof (data as { message: unknown }).message === 'string'
          ? (data as { message: string }).message
          : `Request failed (HTTP ${response.status})`;
      throw new Error(message);
    }
    return data as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Request timed out. Please try again.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function deserializeTransaction(
  base64: string
): Transaction | VersionedTransaction {
  const buffer = Buffer.from(base64, 'base64');
  try {
    return VersionedTransaction.deserialize(buffer);
  } catch {
    return Transaction.from(buffer);
  }
}

/**
 * Validates values against the constraints the Action declares —
 * required, pattern, numeric bounds, date bounds and declared options.
 * The button does not submit through a form, so the browser never
 * enforces these on its own. Returns an error message, or null.
 */
function paramValidationError(
  action: BlinkLinkedAction | undefined,
  values: Record<string, string>
): string | null {
  for (const param of action?.parameters ?? []) {
    const label = param.label ?? param.name;
    const value = values[param.name] ?? '';
    if (value.trim() === '') {
      if (param.required) return `Please fill in "${label}" first.`;
      continue;
    }
    if (
      (param.type === 'select' || param.type === 'radio') &&
      param.options &&
      param.options.length > 0 &&
      !param.options.some((option) => option.value === value)
    ) {
      return `"${label}" is not one of the declared options.`;
    }
    if (param.type === 'number') {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) return `"${label}" must be a number.`;
      if (param.min !== undefined && numeric < Number(param.min)) {
        return `"${label}" must be at least ${param.min}.`;
      }
      if (param.max !== undefined && numeric > Number(param.max)) {
        return `"${label}" must be at most ${param.max}.`;
      }
    }
    if (param.type === 'date' || param.type === 'datetime-local') {
      if (param.min !== undefined && value < String(param.min)) {
        return `"${label}" must not be before ${param.min}.`;
      }
      if (param.max !== undefined && value > String(param.max)) {
        return `"${label}" must not be after ${param.max}.`;
      }
    }
    if (param.pattern) {
      let pattern: RegExp | undefined;
      try {
        // HTML pattern semantics: the whole value must match.
        pattern = new RegExp(`^(?:${param.pattern})$`);
      } catch {
        pattern = undefined; // invalid declared pattern: browsers ignore it too
      }
      if (pattern && !pattern.test(value)) {
        return `"${label}" does not match the required format.`;
      }
    }
  }
  return null;
}

/**
 * Claims a handsfree execution in persistent browser storage before it
 * runs. A persisted card re-rendered after reload or when revisiting
 * the chat finds the claim and does not submit the action again.
 * Returns false when already claimed or storage is unavailable (in
 * which case handsfree must not run at all).
 */
function claimHandsfreeExecution(executionId: string): boolean {
  try {
    const key = `blink-handsfree:${executionId}`;
    if (window.localStorage.getItem(key)) return false;
    window.localStorage.setItem(key, new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}

export const BlinkActionMessageItem: FC<BlinkActionMessageItemProps> = ({
  props,
}) => {
  const currentWallet = useWalletHandler((state) => state.currentWallet);

  const [phase, setPhase] = useState<Phase>('loading-metadata');
  const [metadata, setMetadata] = useState<BlinkMetadata | null>(null);
  const [selectedHref, setSelectedHref] = useState<string | undefined>(
    props.actionHref
  );
  const [paramValues, setParamValues] = useState<Record<string, string>>(
    props.params ?? {}
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [preparedAccount, setPreparedAccount] = useState<string | null>(null);
  const [preparedTransaction, setPreparedTransaction] = useState<string | null>(
    null
  );

  const requestIdRef = useRef(0);
  const autoRanRef = useRef(false);
  const inFlightRef = useRef(false);

  const linkedActions = useMemo(
    () => metadata?.links?.actions ?? [],
    [metadata]
  );

  const selectedAction: BlinkLinkedAction | undefined = useMemo(() => {
    if (linkedActions.length === 0) return undefined;
    // An explicitly requested href/label that matches nothing selects
    // nothing: falling back to the first action could submit a
    // different action than the one that was asked for.
    if (selectedHref) {
      return linkedActions.find((a) => a.href === selectedHref);
    }
    if (props.actionLabel) {
      const wanted = props.actionLabel.trim().toLowerCase();
      return linkedActions.find((a) => a.label.trim().toLowerCase() === wanted);
    }
    return linkedActions[0];
  }, [linkedActions, selectedHref, props.actionLabel]);

  const explicitSelectionMissing =
    !!metadata &&
    !selectedAction &&
    ((!!selectedHref && selectedHref !== props.actionUrl) ||
      (!!props.actionLabel &&
        !selectedHref &&
        metadata.label.trim().toLowerCase() !==
          props.actionLabel.trim().toLowerCase()));

  // Declared defaults: an option marked `selected` fills in any
  // parameter neither the tool nor the user has set (an explicit empty
  // value from the user still wins).
  const effectiveParamValues = useMemo(() => {
    const values = { ...paramValues };
    for (const param of selectedAction?.parameters ?? []) {
      if (!(param.name in values)) {
        const declared = param.options?.find((option) => option.selected);
        if (declared) values[param.name] = declared.value;
      }
    }
    return values;
  }, [paramValues, selectedAction]);

  const loadBlinkMetadata = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setPhase('loading-metadata');
    setErrorMessage(null);
    try {
      const data = await postJson<BlinkActionResponse>('/api/blinks/action', {
        actionUrl: props.actionUrl,
      });
      if (requestId !== requestIdRef.current) return;
      setMetadata(data.metadata);
      setPhase('ready');
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      setErrorMessage(
        error instanceof Error ? error.message : 'Failed to load this Blink.'
      );
      setPhase('error');
    }
  }, [props.actionUrl]);

  useEffect(() => {
    loadBlinkMetadata();
  }, [loadBlinkMetadata]);

  const confirmBlinkTransaction = useCallback(
    async (txSignature: string, requestId: number): Promise<boolean> => {
      setPhase('confirming');
      for (let attempt = 0; attempt < CONFIRM_MAX_POLLS; attempt++) {
        if (requestId !== requestIdRef.current) return false;
        try {
          const data = await postJson<{
            status: string;
            transaction: { meta?: { err?: unknown } } | null;
            error?: boolean;
          }>('/api/wallet/getTransaction', { signature: txSignature });
          if (requestId !== requestIdRef.current) return false;
          if (data.transaction) {
            if (data.transaction.meta?.err) {
              // Definitively failed: drop the signature and prepared
              // payload so Retry prepares a fresh transaction instead
              // of re-checking this one forever.
              setSignature(null);
              setPreparedTransaction(null);
              setPreparedAccount(null);
              setErrorMessage('Transaction failed on-chain.');
              setPhase('error');
              return false;
            }
            if (!data.transaction.meta || data.error) {
              // Present but unverified: never report success. The
              // signature is kept so Retry re-checks this transaction
              // rather than sending another one.
              setErrorMessage(
                'The transaction could not be verified. Check it on Solscan before retrying.'
              );
              setPhase('error');
              return false;
            }
            setPhase('success');
            toast.success('Blink action confirmed on-chain');
            return true;
          }
          // transaction === null → not confirmed yet, keep polling.
        } catch {
          // Transient RPC/API errors should not abort confirmation.
        }
        await new Promise((resolve) =>
          setTimeout(resolve, CONFIRM_POLL_INTERVAL_MS)
        );
      }
      if (requestId !== requestIdRef.current) return false;
      setErrorMessage(
        'Confirmation timed out. Check the transaction on Solscan before retrying.'
      );
      setPhase('error');
      return false;
    },
    []
  );

  const signAndSendBlinkTransaction = useCallback(
    async (
      serializedTransaction: string,
      account: string,
      requestId: number
    ): Promise<boolean> => {
      // Re-check the wallet immediately before signing: the transaction was
      // prepared for `account`, and signing with a different wallet would
      // silently produce an invalid or wrong-account transaction.
      const wallet = useWalletHandler.getState().currentWallet;
      if (!wallet) {
        setErrorMessage('No wallet connected.');
        setPhase('error');
        return false;
      }
      if (wallet.address !== account) {
        // Discard the payload prepared for the old wallet, otherwise
        // every retry with the newly selected wallet hits this same
        // mismatch. Retry now prepares a fresh action for that wallet.
        setPreparedTransaction(null);
        setPreparedAccount(null);
        setErrorMessage(
          'The connected wallet changed since this Blink was prepared. Review and try again.'
        );
        setPhase('error');
        return false;
      }

      setPhase('signing');
      const transaction = deserializeTransaction(serializedTransaction);
      const signedTransaction = await wallet.signTransaction(transaction);
      if (requestId !== requestIdRef.current) return false;

      // The wallet may have been switched while the signing request
      // was pending; do not send from the previously selected account.
      if (useWalletHandler.getState().currentWallet?.address !== account) {
        setPreparedTransaction(null);
        setPreparedAccount(null);
        setErrorMessage(
          'The connected wallet changed while signing. Nothing was sent — review and try again.'
        );
        setPhase('error');
        return false;
      }

      setPhase('sending');
      const rawTransaction = signedTransaction.serialize();
      const responseData = await postJson<{
        status: string;
        txid?: string;
        message?: string;
      }>('/api/wallet/sendTransaction', {
        serializedTransaction: Buffer.from(rawTransaction).toString('base64'),
        // Preflight stays on: a transaction that is guaranteed to
        // fail is rejected by simulation instead of being included
        // on-chain at the user's expense.
        options: { skipPreflight: false, maxRetries: 10 },
      });
      if (requestId !== requestIdRef.current) return false;

      if (responseData.status !== 'success' || !responseData.txid) {
        throw new Error(responseData.message ?? 'Transaction failed to send.');
      }

      setSignature(responseData.txid);
      return confirmBlinkTransaction(responseData.txid, requestId);
    },
    [confirmBlinkTransaction]
  );

  const initiateBlinkAction = useCallback(
    async (
      action: BlinkLinkedAction | undefined,
      values: Record<string, string>
    ) => {
      if (inFlightRef.current) return;
      if (!metadata) return;
      if (metadata.disabled) {
        toast.error('This Blink is currently disabled.');
        return;
      }

      const wallet = useWalletHandler.getState().currentWallet;
      if (!wallet) {
        toast.error('Connect your wallet to run this Blink.');
        return;
      }

      if (explicitSelectionMissing) {
        toast.error(
          'The requested action is not offered by this Blink — pick one of its actions first.'
        );
        return;
      }
      const validationError = paramValidationError(action, values);
      if (validationError) {
        toast.error(validationError);
        return;
      }

      const requestId = ++requestIdRef.current;
      inFlightRef.current = true;
      // Clear stale payload/signature from any previous attempt.
      setPreparedTransaction(null);
      setPreparedAccount(null);
      setSignature(null);
      setErrorMessage(null);
      setPhase('preparing');

      try {
        const data = await postJson<BlinkActionResponse>('/api/blinks/action', {
          actionUrl: props.actionUrl,
          account: wallet.address,
          actionHref: action?.href,
          params: values,
        });
        if (requestId !== requestIdRef.current) return;

        const transaction = data.transactionPayload?.transaction;
        if (!transaction) {
          throw new Error('The Blink did not return a transaction.');
        }

        setPreparedTransaction(transaction);
        setPreparedAccount(wallet.address);
        await signAndSendBlinkTransaction(
          transaction,
          wallet.address,
          requestId
        );
      } catch (error) {
        if (requestId !== requestIdRef.current) return;
        setErrorMessage(
          error instanceof Error ? error.message : 'Blink action failed.'
        );
        setPhase('error');
      } finally {
        inFlightRef.current = false;
      }
    },
    [
      metadata,
      props.actionUrl,
      explicitSelectionMissing,
      signAndSendBlinkTransaction,
    ]
  );

  /**
   * Retry without double-paying:
   * - if a signature exists, re-check its status instead of sending again;
   * - else if a prepared transaction exists, sign/send that same payload;
   * - else prepare a fresh one.
   */
  const retryBlinkAction = useCallback(async () => {
    if (inFlightRef.current) return;
    if (!signature && !(preparedTransaction && preparedAccount)) {
      await initiateBlinkAction(selectedAction, effectiveParamValues);
      return;
    }
    const requestId = ++requestIdRef.current;
    inFlightRef.current = true;
    setErrorMessage(null);
    try {
      if (signature) {
        await confirmBlinkTransaction(signature, requestId);
      } else if (preparedTransaction && preparedAccount) {
        await signAndSendBlinkTransaction(
          preparedTransaction,
          preparedAccount,
          requestId
        );
      }
    } catch (error) {
      if (requestId !== requestIdRef.current) return;
      setErrorMessage(
        error instanceof Error ? error.message : 'Blink action failed.'
      );
      setPhase('error');
      // Stop here. A send request that errored may still have been
      // accepted by the RPC, so falling through to a fresh transaction
      // could execute (and charge for) the action a second time. The
      // prepared payload / signature stay in place, and the next Retry
      // re-uses exactly that transaction.
    } finally {
      inFlightRef.current = false;
    }
  }, [
    signature,
    preparedTransaction,
    preparedAccount,
    confirmBlinkTransaction,
    signAndSendBlinkTransaction,
    initiateBlinkAction,
    selectedAction,
    effectiveParamValues,
  ]);

  // Handsfree auto-execute: run once, only when everything checks out.
  useEffect(() => {
    if (!props.autoExecute || autoRanRef.current) return;
    if (phase !== 'ready' || !metadata) return;

    autoRanRef.current = true;

    if (metadata.disabled) {
      toast.error('This Blink is disabled and cannot run handsfree.');
      return;
    }
    const wallet = useWalletHandler.getState().currentWallet;
    if (!wallet) {
      toast.error(
        'Handsfree needs a connected wallet — review and confirm manually instead.'
      );
      return;
    }
    if (props.account && wallet.address !== props.account) {
      toast.error(
        'Connected wallet differs from the one this Blink was prepared for — review manually.'
      );
      return;
    }
    if (explicitSelectionMissing) {
      toast.error(
        'The requested action is not offered by this Blink — review manually.'
      );
      return;
    }
    const validationError = paramValidationError(
      selectedAction,
      effectiveParamValues
    );
    if (validationError) {
      toast.error(`${validationError} Confirm manually instead.`);
      return;
    }
    // No execution id (a card persisted before ids existed) or an id
    // that was already claimed: never auto-run. Manual confirm remains
    // available, so a reload cannot submit the action a second time.
    if (!props.executionId || !claimHandsfreeExecution(props.executionId)) {
      return;
    }

    initiateBlinkAction(selectedAction, effectiveParamValues);
  }, [
    props.autoExecute,
    props.account,
    props.executionId,
    phase,
    metadata,
    selectedAction,
    effectiveParamValues,
    explicitSelectionMissing,
    initiateBlinkAction,
  ]);

  const busy =
    phase === 'preparing' ||
    phase === 'signing' ||
    phase === 'sending' ||
    phase === 'confirming';

  const status: 'success' | 'error' | 'pending' | 'default' =
    phase === 'success'
      ? 'success'
      : phase === 'error'
        ? 'error'
        : busy || phase === 'loading-metadata'
          ? 'pending'
          : 'default';

  const statusText =
    phase === 'loading-metadata'
      ? 'Loading'
      : phase === 'preparing'
        ? 'Preparing'
        : phase === 'signing'
          ? 'Awaiting signature'
          : phase === 'sending'
            ? 'Sending'
            : phase === 'confirming'
              ? 'Confirming'
              : phase === 'success'
                ? 'Confirmed'
                : phase === 'error'
                  ? 'Failed'
                  : metadata?.disabled
                    ? 'Disabled'
                    : 'Ready';

  const statusIcon =
    phase === 'success' ? (
      <LuCheck className="text-green-500" size={24} />
    ) : phase === 'error' ? (
      <LuX className="text-red-500" size={24} />
    ) : busy || phase === 'loading-metadata' ? (
      <LuLoader className="text-primary animate-spin" size={24} />
    ) : (
      <LuZap className="text-primary" size={24} />
    );

  const renderParameterInput = (param: BlinkParameter) => {
    const value = effectiveParamValues[param.name] ?? '';
    const setValue = (next: string) =>
      setParamValues((prev) => ({ ...prev, [param.name]: next }));
    const inputClassName =
      'w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-textColor outline-none focus:border-primary';

    switch (param.type) {
      case 'select':
        return (
          <select
            className={inputClassName}
            value={value}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
          >
            <option value="">Select…</option>
            {(param.options ?? []).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        );
      case 'radio':
        return (
          <div className="flex flex-col gap-1">
            {(param.options ?? []).map((option) => (
              <label
                key={option.value}
                className="flex items-center gap-2 text-sm text-textColor"
              >
                <input
                  type="radio"
                  name={`blink-param-${param.name}`}
                  value={option.value}
                  checked={value === option.value}
                  disabled={busy}
                  onChange={(e) => setValue(e.target.value)}
                />
                {option.label}
              </label>
            ))}
          </div>
        );
      case 'checkbox':
        return (
          <label className="flex items-center gap-2 text-sm text-textColor">
            <input
              type="checkbox"
              checked={value === 'true'}
              disabled={busy}
              onChange={(e) => setValue(e.target.checked ? 'true' : 'false')}
            />
            {param.label ?? param.name}
          </label>
        );
      case 'textarea':
        return (
          <textarea
            className={inputClassName}
            value={value}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
          />
        );
      case 'number':
        return (
          <input
            type="number"
            className={inputClassName}
            value={value}
            min={param.min}
            max={param.max}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
          />
        );
      case 'date':
      case 'datetime-local':
        return (
          <input
            type={param.type}
            className={inputClassName}
            value={value}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
          />
        );
      default:
        return (
          <input
            type="text"
            className={inputClassName}
            value={value}
            pattern={param.pattern}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
          />
        );
    }
  };

  const footer = (
    <div className="flex justify-between items-center">
      <div className="text-xs text-secText">
        {phase === 'success'
          ? 'Blink action confirmed on the Solana blockchain'
          : phase === 'error'
            ? 'Something went wrong — review and retry safely'
            : 'Review the details, then confirm with your wallet'}
      </div>
      {signature && (
        <a
          href={`https://solscan.io/tx/${signature}`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:text-primary/80 transition text-sm flex items-center"
        >
          Explorer
          <LuExternalLink className="ml-1" size={14} />
        </a>
      )}
    </div>
  );

  return (
    <BaseStatusMessageItem
      title={metadata?.title ?? 'Solana Blink'}
      status={status}
      statusText={statusText}
      icon={statusIcon}
      footer={footer}
    >
      {phase === 'loading-metadata' && (
        <div className="flex items-center gap-2 text-sm text-secText">
          <LuLoader className="animate-spin" size={16} />
          Loading Blink…
        </div>
      )}

      {metadata && (
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-3">
            {metadata.icon && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={metadata.icon}
                alt=""
                className="w-12 h-12 rounded-lg object-cover flex-shrink-0"
              />
            )}
            <div>
              <p className="text-textColor font-semibold">{metadata.title}</p>
              <p className="text-sm text-secText mt-1">
                {metadata.description}
              </p>
            </div>
          </div>

          {metadata.disabled && (
            <p className="text-sm text-yellow-500">
              This Blink is currently disabled by its creator.
            </p>
          )}

          {!metadata.disabled &&
            (linkedActions.length > 1 || explicitSelectionMissing) &&
            linkedActions.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {linkedActions.map((action) => (
                  <button
                    key={action.href}
                    disabled={busy}
                    onClick={() => setSelectedHref(action.href)}
                    className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${
                      selectedAction?.href === action.href
                        ? 'bg-primary text-white'
                        : 'bg-background text-textColor hover:bg-surface'
                    }`}
                  >
                    {action.label}
                  </button>
                ))}
              </div>
            )}

          {!metadata.disabled &&
            (selectedAction?.parameters ?? []).map((param) => (
              <div key={param.name} className="flex flex-col gap-1">
                {param.type !== 'checkbox' && (
                  <label className="text-xs text-secText">
                    {param.label ?? param.name}
                    {param.required ? ' *' : ''}
                  </label>
                )}
                {renderParameterInput(param)}
              </div>
            ))}

          {explicitSelectionMissing && (
            <p className="text-sm text-yellow-500">
              The requested action is not offered by this Blink. Pick one of its
              actions above to continue.
            </p>
          )}

          {errorMessage && (
            <p className="text-sm text-red-500">{errorMessage}</p>
          )}

          {!metadata.disabled && phase !== 'success' && (
            <div className="flex gap-2">
              {phase === 'error' ? (
                <button
                  disabled={busy}
                  onClick={retryBlinkAction}
                  className="flex items-center gap-2 bg-primary text-white px-4 py-2 rounded-lg text-sm disabled:opacity-50"
                >
                  <LuRefreshCw size={14} />
                  Retry
                </button>
              ) : (
                <button
                  disabled={busy || !currentWallet || explicitSelectionMissing}
                  onClick={() =>
                    initiateBlinkAction(selectedAction, effectiveParamValues)
                  }
                  className="flex items-center gap-2 bg-primary text-white px-4 py-2 rounded-lg text-sm disabled:opacity-50"
                >
                  {busy ? (
                    <LuLoader className="animate-spin" size={14} />
                  ) : (
                    <LuZap size={14} />
                  )}
                  {selectedAction?.label ?? metadata.label}
                </button>
              )}
              {!currentWallet && (
                <span className="text-xs text-secText self-center">
                  Connect a wallet to continue
                </span>
              )}
            </div>
          )}

          {phase === 'success' && signature && (
            <p className="text-sm text-green-500 flex items-center gap-1">
              <LuCheck size={14} /> Confirmed on-chain
            </p>
          )}
        </div>
      )}

      {!metadata && phase === 'error' && (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-red-500">
            {errorMessage ?? 'Failed to load this Blink.'}
          </p>
          <button
            onClick={loadBlinkMetadata}
            className="flex items-center gap-2 bg-primary text-white px-4 py-2 rounded-lg text-sm w-fit"
          >
            <LuRefreshCw size={14} />
            Try again
          </button>
        </div>
      )}
    </BaseStatusMessageItem>
  );
};
