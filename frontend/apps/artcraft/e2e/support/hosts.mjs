// AUTHORED-BY Claude Opus 5.6
// The names the suite answers to. All of them reach one local TLS server (front.ts): Chromium
// through --host-resolver-rules, the Solid server through host-map.cjs. Nothing leaves the computer.

/** Where Tauri serves the page on Windows and Android, and the only form Chromium can load. */
export const APP_HOST = "tauri.localhost";
/** The artist's Solid provider. A release build refuses localhost, so it needs a public-looking name. */
export const WAC_HOST = "pod.example";
/** A second provider, whose server uses the other access system (ACP). */
export const ACP_HOST = "acp-pod.example";
/** A site that is up but is no Solid provider. */
export const NOT_A_PROVIDER = "blog.example";
/** ArtCraft's own published identity document, on a host of its own as in the preview build. */
export const IDENTITY_HOST = "identity.example";
export const CLIENT_ID = `https://${IDENTITY_HOST}/artcraft-client-id.jsonld`;

export const API_HOST = "api.storyteller.ai";
export const CDN_HOST = "cdn.storyteller.ai";

export const APP_IDENTIFIER = "ai.artcraft.app";
export const REDIRECT_URI = `${APP_IDENTIFIER}:/oauth/callback`;
