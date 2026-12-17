// Client-side link metadata — no proxy, no network beyond the favicon <img>.

// Bare display host: strips the scheme and a leading "www.".
export const hostnameOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

// A restored (inert) link's address as the views print it. The address is
// kept as the pod held it, but a bidirectional override or another invisible
// format or control character would reorder or hide part of what is printed
// (final review at a881cf5, finding 4), so each is shown as a visible
// [U+XXXX] escape instead.
const INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
export const shownAddress = (text: string): string =>
  text.replace(
    INVISIBLE,
    (c) =>
      `[U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`,
  );

// The site's own favicon, served from its origin (no third-party proxy). Falls
// back to a link glyph at the render site when the <img> errors.
export const faviconOf = (url: string): string | null => {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}/favicon.ico`;
  } catch {
    return null;
  }
};
