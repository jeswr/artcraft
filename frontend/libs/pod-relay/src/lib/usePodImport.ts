import { type PodAsset, podAssetKey } from '@storyteller/pod-gallery';
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePodRelayAccess } from './context.js';
import type { HostedRelay, ImportPreview, ImportStage, RelayErrorKind } from './types.js';

export type PodImportState =
  | { status: 'idle' }
  | { status: 'working'; stage: Exclude<ImportStage, 'confirming'> }
  /** Waiting for the person's yes or no: nothing has been uploaded. */
  | { status: 'confirming'; preview: ImportPreview }
  | { status: 'done' }
  | { status: 'error'; error: RelayErrorKind };

export interface PodImport {
  /** False without a connected pod and a signed-in ArtCraft account: the action is not offered. */
  readonly available: boolean;
  /** This item is already in the ArtCraft library. */
  readonly imported: boolean;
  readonly state: PodImportState;
  /** The person's click on "Add to ArtCraft library". */
  start(): void;
  /** The person's answer to the confirmation. */
  answer(yes: boolean): void;
  /** Ends an import in progress (before or during the upload request). */
  cancel(): void;
}

/**
 * Drives one item's import for the viewer: the relay is opened on first use, the answer to the
 * confirmation is the person's alone, and an import is aborted when the viewer closes or the item
 * changes. `onImported` runs after a successful import that sent something new.
 */
export function usePodImport(asset: PodAsset, onImported?: () => void): PodImport {
  const access = usePodRelayAccess();
  const key = podAssetKey(asset.ref);
  const [state, setState] = useState<PodImportState>({ status: 'idle' });
  const [imported, setImported] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const pending = useRef<((yes: boolean) => void) | null>(null);
  const assetRef = useRef(asset);
  assetRef.current = asset;
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;

  const end = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
    pending.current?.(false);
    pending.current = null;
  }, []);

  // A different item (or account) starts clean: whatever was running for the old one stops.
  useEffect(() => {
    setState({ status: 'idle' });
    setImported(false);
    if (!access) return;
    let cancelled = false;
    void access
      .open()
      .then((relay) => relay.imported(assetRef.current))
      .then((value) => {
        if (!cancelled) setImported(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      end();
    };
  }, [access, key, end]);

  const start = useCallback(() => {
    if (!access || abort.current) return;
    const controller = new AbortController();
    abort.current = controller;
    setState({ status: 'working', stage: 'reading' });
    let confirmed = false;
    void (async () => {
      let relay: HostedRelay;
      try {
        relay = await access.open();
      } catch {
        if (abort.current === controller) {
          abort.current = null;
          setState({ status: 'error', error: 'not-signed-in' });
        }
        return;
      }
      const result = await relay.import(assetRef.current, {
        signal: controller.signal,
        confirm: (preview) =>
          new Promise<boolean>((resolve) => {
            confirmed = true;
            pending.current = (yes) => {
              pending.current = null;
              setState({ status: 'working', stage: 'uploading' });
              resolve(yes);
            };
            setState({ status: 'confirming', preview });
          }),
        onStage: (stage) => {
          if (stage !== 'confirming') setState((current) => (current.status === 'confirming' ? current : { status: 'working', stage }));
        },
      });
      if (abort.current !== controller) return; // ended by the viewer closing or another item
      abort.current = null;
      pending.current = null;
      if (result.ok) {
        setImported(true);
        setState({ status: 'done' });
        if (confirmed) onImportedRef.current?.();
      } else {
        setState({ status: 'error', error: result.error });
      }
    })();
  }, [access]);

  const answer = useCallback((yes: boolean) => pending.current?.(yes), []);
  const cancel = useCallback(() => {
    end();
    setState({ status: 'error', error: 'aborted' });
  }, [end]);

  return { available: access !== null, imported, state, start, answer, cancel };
}
