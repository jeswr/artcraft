// AUTHORED-BY Claude Opus 5.5
import { documentUrl, FRAGMENTS } from '@jeswr/solid-creative-assets';
import type { PodMediaRef } from './board-content.js';

/**
 * Design phase 3, step 3 (restore): the pod reference a restored picture or video keeps on this
 * computer (`podRef`), read back with the closed shapes the copier writes (`PodMediaRef`). Syntax
 * only: whether an asset lies under the pod's storage root is checked where the root is known
 * (`partitionBoardMedia`, `parsePodBoardContent`). Pure; nothing here touches the pod.
 */

const STATUSES = new Set(['pending', 'failed', 'not-queued']);
/** The reasons the copier writes for `not-copied` (`not-media` is never written for a picture). */
const NOT_COPIED_REASONS = new Set(['not-uploaded', 'skipped', 'deleted', 'unusable-record']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The asset IRI when `value` is exactly the `#it` IRI of a usable description URL: http(s), no
 * credentials, no query, normalised. Undefined otherwise.
 */
export function readAssetIri(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048 || !value.endsWith('#it')) return undefined;
  const document = value.slice(0, -3);
  try {
    const url = new URL(document);
    if (url.search !== '' || url.username !== '' || url.password !== '' || (url.protocol !== 'https:' && url.protocol !== 'http:')) return undefined;
  } catch {
    return undefined;
  }
  try {
    return `${documentUrl(document)}#${FRAGMENTS.asset}` === value ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads a pod reference: `{ asset }`, `{ status: 'pending' | 'failed' | 'not-queued' }` or
 * `{ status: 'not-copied', reason }` with a reason the copier writes, and nothing else (no extra
 * key). Returns a fresh object, or undefined for any other value.
 */
export function readPodMediaRef(value: unknown): PodMediaRef | undefined {
  if (!isPlainRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === 'asset') {
    const asset = readAssetIri(value['asset']);
    return asset === undefined ? undefined : { asset };
  }
  const status = value['status'];
  if (keys.length === 1 && keys[0] === 'status' && typeof status === 'string' && STATUSES.has(status)) {
    return { status: status as 'pending' | 'failed' | 'not-queued' };
  }
  const reason = value['reason'];
  if (keys.length === 2 && status === 'not-copied' && typeof reason === 'string' && NOT_COPIED_REASONS.has(reason)) {
    return { status: 'not-copied', reason: reason as 'not-uploaded' | 'skipped' | 'deleted' | 'unusable-record' };
  }
  return undefined;
}

const MAX_DEPTH = 32;

/**
 * JSON text with every object's keys sorted, to compare two JSON values by content. Throws a
 * `RangeError` past 32 levels: it is meant for validated board documents, whose shape is fixed.
 */
export function canonicalJson(value: unknown): string {
  const write = (v: unknown, depth: number): string => {
    if (depth > MAX_DEPTH) throw new RangeError('too deep');
    if (Array.isArray(v)) return `[${v.map((x) => write(x === undefined ? null : x, depth + 1)).join(',')}]`;
    if (v !== null && typeof v === 'object') {
      const entries = Object.keys(v)
        .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${write((v as Record<string, unknown>)[k], depth + 1)}`);
      return `{${entries.join(',')}}`;
    }
    return JSON.stringify(v) ?? 'null';
  };
  return write(value, 0);
}
