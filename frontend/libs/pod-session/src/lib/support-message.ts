// AUTHORED-BY Claude Opus 5.6
import type { StorageUnknownReason } from './state.js';

const FOUND_NO_STORAGE =
  'Hello, I sign in to my Solid pod with an app called ArtCraft. Signing in works, but the app cannot find my storage, because my profile does not name it. ' +
  'Could you add my storage address to my profile, as http://www.w3.org/ns/pim/space#storage? Thank you.';

/**
 * What the person can send to the people who run their pod when no storage was found, by the reason. It names
 * no address of theirs. Null where support cannot help: the server only did not answer.
 */
export function storageSupportMessage(reason: StorageUnknownReason): string | null {
  switch (reason) {
    case 'discovery-failed':
      return null;
    case 'storage-ineligible':
      return (
        'Hello, I sign in to my Solid pod with an app called ArtCraft. Signing in works, but the app does not accept the storage address that my profile names (http://www.w3.org/ns/pim/space#storage). ' +
        'It needs an https:// address that is really my storage. Could you check it? Thank you.'
      );
    default:
      return FOUND_NO_STORAGE;
  }
}
