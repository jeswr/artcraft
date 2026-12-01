/**
 * The relay itself. Only the app's relay runtime imports this: it reads raw pod addresses, which UI
 * libraries must not see (`relay-boundary.spec.ts` in pod-gallery fails if one imports it).
 */
export { createHostedRelay, PREVIEW_NAME_LENGTH } from './lib/relay.js';
