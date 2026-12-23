// AUTHORED-BY Claude Opus 5.6
import type { PodAsset } from '@storyteller/pod-gallery';
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePodRelayAccess } from './context.js';
import type { HostedItem, HostedRelay, ImportStage, RelayErrorKind } from './types.js';

export interface UploadProgress {
  /** Items finished so far, whether they worked or not. */
  readonly done: number;
  readonly total: number;
  /** Where the item being handled now has got to. */
  readonly stage: ImportStage | null;
}

export interface UploadOutcome {
  readonly items: readonly { readonly asset: PodAsset; readonly item: HostedItem }[];
  readonly failures: readonly { readonly asset: PodAsset; readonly error: RelayErrorKind }[];
  /** How many files were sent now; the rest were in the ArtCraft library already. */
  readonly sent: number;
}

/**
 * Imports `assets` one after another through the relay, which is the only thing that can turn them
 * into hosted items. One failure does not stop the rest; a cancel does. Every upload is answered "yes"
 * here because the caller's button said it uploads: call this from such a press only.
 */
export async function importPodAssets(
  relay: HostedRelay,
  assets: readonly PodAsset[],
  { signal, onProgress }: { signal: AbortSignal; onProgress?: (progress: UploadProgress) => void },
): Promise<UploadOutcome> {
  const items: { asset: PodAsset; item: HostedItem }[] = [];
  const failures: { asset: PodAsset; error: RelayErrorKind }[] = [];
  let sent = 0;
  for (const [done, asset] of assets.entries()) {
    if (signal.aborted) {
      failures.push({ asset, error: 'aborted' });
      continue;
    }
    onProgress?.({ done, total: assets.length, stage: null });
    let uploading = false;
    const result = await relay
      .import(asset, {
        signal,
        confirm: () => true,
        onStage: (stage) => {
          if (stage === 'uploading') uploading = true;
          onProgress?.({ done, total: assets.length, stage });
        },
      })
      // The relay answers rather than throws; if it ever does throw, the items before this one still count.
      .catch(() => ({ ok: false as const, error: uploading ? ('upload-failed' as const) : ('unexpected' as const) }));
    if (result.ok) {
      items.push({ asset, item: result.value });
      if (uploading) sent++;
    } else failures.push({ asset, error: result.error });
  }
  return { items, failures, sent };
}

export interface PodUploads {
  /** False without a connected pod and a signed-in ArtCraft account: nothing that needs an upload is offered. */
  readonly available: boolean;
  /** Set while a run is going. One run at a time. */
  readonly progress: UploadProgress | null;
  /** The person pressed a button that says it uploads. Null when a run is already going. */
  run(assets: readonly PodAsset[]): Promise<UploadOutcome | null>;
  /** Asks the run to stop; its outcome says whether a file may still arrive. */
  cancel(): void;
}

/**
 * Runs uploads for a view. Unmounting (or another account) aborts the run; its outcome is then given to
 * `onAway` instead of the caller of `run`, which is told nothing, because the view that would act on it is gone.
 */
export function usePodUploads(onAway?: (outcome: UploadOutcome) => void): PodUploads {
  const access = usePodRelayAccess();
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const running = useRef<AbortController | null>(null);
  const away = useRef(onAway);
  away.current = onAway;

  useEffect(
    () => () => {
      running.current?.abort();
      running.current = null;
      setProgress(null);
    },
    [access],
  );

  const run = useCallback(
    async (assets: readonly PodAsset[]): Promise<UploadOutcome | null> => {
      if (!access || running.current || assets.length === 0) return null;
      const abort = new AbortController();
      running.current = abort;
      const mine = () => running.current === abort;
      setProgress({ done: 0, total: assets.length, stage: null });
      let outcome: UploadOutcome;
      try {
        outcome = await importPodAssets(await access.open(), assets, { signal: abort.signal, onProgress: (next) => (mine() ? setProgress(next) : undefined) });
      } catch {
        outcome = { items: [], failures: assets.map((asset) => ({ asset, error: 'unexpected' as const })), sent: 0 };
      }
      if (!mine()) {
        away.current?.(outcome);
        return null;
      }
      running.current = null;
      setProgress(null);
      return outcome;
    },
    [access],
  );
  const cancel = useCallback(() => running.current?.abort(), []);

  return { available: access !== null, progress, run, cancel };
}
