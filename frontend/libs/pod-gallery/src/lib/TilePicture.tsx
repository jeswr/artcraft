// AUTHORED-BY Claude Opus 5.6
import type { MediaErrorCode, MediaLoader } from '@jeswr/pod-media-loader';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type PodMediaAddress, unwrapPodMediaAddress } from './address.js';
import type { PodLibrary } from './library.js';
import { PodImage, type PodImageView } from './PodMedia.js';
import { shrink, type Shrunk, shrunkSide } from './shrunk.js';
import type { PodAsset } from './types.js';

/** Reasons a thumbnail is no use while the picture itself may be: missing, or not a thumbnail at all. */
const UNUSABLE: readonly (MediaErrorCode | undefined)[] = ['not-found', 'too-large', 'unsupported-type', 'out-of-scope'];

/**
 * The picture on one grid tile: the item's thumbnail, or, for an image without a usable one, its original
 * drawn small (see `shrink`). A video, model or sound without a poster has no picture: `media` is null.
 * An original is drawn once, so an animation shows its first frame and nothing in the grid moves by it.
 */
export function PodTilePicture({
  library,
  asset,
  size,
  className,
  children,
}: {
  library: Pick<PodLibrary, 'tileLoader' | 'originalTileLoader'>;
  asset: Pick<PodAsset, 'kind' | 'content' | 'thumbnail'>;
  /** The tile's side in CSS pixels. */
  size: number;
  className?: string;
  children: (view: PodImageView) => ReactNode;
}) {
  const originals = asset.kind === 'image' ? library.originalTileLoader : undefined;
  return (
    <PodImage loader={library.tileLoader} address={asset.thumbnail} alt="" reducedMotion="respect" className={className}>
      {(view) =>
        originals && (asset.thumbnail === null || (view.status === 'error' && UNUSABLE.includes(view.errorCode))) ? (
          <SmallOriginal loader={originals} address={asset.content} side={shrunkSide(size)} className={className}>
            {children}
          </SmallOriginal>
        ) : (
          children(view)
        )
      }
    </PodImage>
  );
}

function SmallOriginal({ loader, address, side, className, children }: { loader: MediaLoader; address: PodMediaAddress; side: number; className?: string; children: (view: PodImageView) => ReactNode }) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ status: 'loading' | 'ready' | 'error'; picture?: Shrunk; code?: MediaErrorCode }>({ status: 'loading' });
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const url = unwrapPodMediaAddress(address);
  useEffect(() => {
    const abort = new AbortController();
    setResult((current) => (current.status === 'ready' ? current : { status: 'loading' })); // a resize keeps the old picture until the new one is drawn
    void shrink(loader, url, side, abort.signal).then((done) => {
      if (!abort.signal.aborted) setResult(done.ok ? { status: 'ready', picture: done.picture } : { status: 'error', code: done.code });
    });
    return () => abort.abort();
  }, [loader, url, side, attempt]);
  return (
    <>
      {children({
        status: result.status,
        errorCode: result.status === 'error' ? (result.code ?? 'failed') : undefined,
        retry,
        media: result.picture ? <SmallPicture picture={result.picture} className={className} /> : null,
        motionHidden: false,
        motionStilled: false,
        canToggleAnimation: false,
      })}
    </>
  );
}

/** The drawn picture, copied to a canvas of its own: one picture can be on screen in two galleries. Decorative: the tile has the name. */
function SmallPicture({ picture, className }: { picture: Shrunk; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const node = canvas.current;
    if (!node) return;
    node.width = picture.width;
    node.height = picture.height;
    node.getContext('2d')?.drawImage(picture, 0, 0);
  }, [picture]);
  return <canvas ref={canvas} aria-hidden="true" draggable={false} onContextMenu={(event) => event.preventDefault()} className={className} data-pod-small-original />;
}
