// AUTHORED-BY Claude Opus 5.6
import type { NotCopiedItem } from '@storyteller/pod-mirror';
import { useEffect, useId, useState } from 'react';
import { describeNotCopiedItem } from './messages.js';
import { usePodMirrorView } from './view.js';

/**
 * "See which", then the items that are not in the pod, each with its name and why. `count` is how many
 * there are, so an open list reads them again when that changes. Renders nothing for none.
 */
export function PodNotCopiedList({ count }: { count: number }) {
  const view = usePodMirrorView();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<readonly NotCopiedItem[] | null>(null);
  const list = useId();
  const read = view?.notCopied;

  useEffect(() => {
    if (!open || !read || count === 0) return;
    let current = true;
    read().then(
      (found) => current && setItems(found),
      () => current && setItems([]),
    );
    return () => {
      current = false;
    };
  }, [open, read, count]);

  if (!read || count === 0) return null;
  const more = items ? count - items.length : 0;
  return (
    <div className="flex flex-col gap-1.5 text-xs" data-testid="pod-not-copied">
      <button type="button" aria-expanded={open} aria-controls={list} className="w-fit text-status-link underline underline-offset-2" onClick={() => setOpen(!open)}>
        {open ? 'Hide the list' : 'See which'}
      </button>
      <div id={list} hidden={!open}>
        {open && items === null && <p role="status">Looking them up…</p>}
        {open && items !== null && (
          <ul tabIndex={0} aria-label="Not in your pod" className="flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-[3px] border border-ui-panel-border p-2">
            {items.map(({ token, name, createdAt, state }) => (
              <li key={token} className="flex flex-col">
                <span className="truncate text-base-fg">{name ?? (createdAt ? `Made on ${new Date(createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : 'Name not known')}</span>
                <span className="text-base-fg/70">{sentence(describeNotCopiedItem(state))}</span>
              </li>
            ))}
            {more > 0 && <li className="text-base-fg/70">{items.length > 0 ? `And ${more} more.` : 'The list could not be read. Close it and try again.'}</li>}
          </ul>
        )}
      </div>
    </div>
  );
}

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
