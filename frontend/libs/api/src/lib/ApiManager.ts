// import { bool } from "@techstark/opencv-js";
import { StorytellerApiHostStore } from "./config/StorytellerApiHostStore.js";
import { API_TARGETS } from "./enums/Api.js";
//import { fetch } from '@tauri-apps/plugin-http'
import { FetchProxy as fetch } from "@storyteller/tauri-utils";

const SESSION_STORAGE_KEY = "artcraft_signed_session";

/** The window event that says the hosted library gained an item that no other event announces. */
export const HOSTED_LIBRARY_CHANGED_EVENT = "hosted-library-changed";

/**
 * Called when a media upload has succeeded, so anything that mirrors the library (a connected
 * pod) can look for the new item without waiting for its next scheduled check. It carries no
 * data; listeners ask the library what changed.
 */
export function notifyHostedLibraryChanged(): void {
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(HOSTED_LIBRARY_CHANGED_EVENT));
  } catch {
    // a listener's failure is never an upload's failure
  }
}

/** The window event that says a hosted media file was renamed; its `detail` is `{ token }`, the renamed file's token. */
export const HOSTED_MEDIA_RENAMED_EVENT = "hosted-media-renamed";

/**
 * Called when the hosted side accepted a rename, so anything that mirrors the library (a connected
 * pod) can bring its copy's title up to date. Nothing else announces a rename.
 */
export function notifyHostedMediaRenamed(token: string): void {
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(HOSTED_MEDIA_RENAMED_EVENT, { detail: { token } }));
  } catch {
    // a listener's failure is never a rename's failure
  }
}

const isMediaUpload = (endpoint: string) => endpoint.includes("/v1/media_files/upload/");

/** Store a signed session JWT for use as a header fallback (mobile browsers block 3rd-party cookies). */
export function storeSignedSession(signedSession: string) {
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, signedSession);
  } catch { /* localStorage unavailable */ }
}

/** Clear stored session (on logout). */
export function clearSignedSession() {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch { /* localStorage unavailable */ }
}

/** Get the stored session token, if any. */
export function getSignedSession(): string | null {
  try {
    return localStorage.getItem(SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Build headers with session fallback for mobile browsers. */
export function buildSessionHeaders(base: Record<string, string>): Record<string, string> {
  const session = getSignedSession();
  if (session) {
    return { ...base, session };
  }
  return base;
}

type NonNullableObject<T extends object> = NonNullable<T>;

export interface ApiResponse<T, P = undefined> {
  success: boolean;
  errorMessage?: string;
  data?: T;
  pagination?: P;
}

/**
 * Thrown on non-2xx responses. Carries the HTTP status and, when the server
 * returned the standard `{ success, error_code, message }` error envelope,
 * the human-readable `message` so callers can surface it to the user.
 *
 * The `message` string keeps the legacy `HTTP error! status: N` prefix so
 * existing callers that regex the status out of `err.message` keep working.
 */
export class HttpApiError extends Error {
  readonly status: number;
  readonly serverMessage?: string;

  constructor(status: number, serverMessage?: string) {
    super(
      serverMessage
        ? `HTTP error! status: ${status} - ${serverMessage}`
        : `HTTP error! status: ${status}`,
    );
    this.name = "HttpApiError";
    this.status = status;
    this.serverMessage = serverMessage;
  }
}

export class ApiManager {
  ApiTargets: Record<string, string> = {};

  constructor() {
    this.ApiTargets = {
      GoggleApi: API_TARGETS.GOOGLE_API,
      FunnelApi: API_TARGETS.FUNNEL_API,
      CdnApi: API_TARGETS.CDN_API,
      GravatarApi: API_TARGETS.GRAVATAR_API,
    };
  }

  protected getApiSchemeAndHost(): string {
    return StorytellerApiHostStore.getInstance().getApiSchemeAndHost();
  }

  public async fetch<B, T>(
    endpoint: string,
    {
      method,
      query,
      body,
      signal,
    }: {
      method: string;
      query?: Record<string, string | boolean | number | undefined>;
      body?: B;
      /** Aborts the request, for a caller that stops waiting. */
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const queryInString =
      query &&
      Object.entries(query).reduce(
        (allOptions, [key, value]) => {
          if (!value) {
            return allOptions;
          }
          allOptions[key] = value.toString();
          return allOptions;
        },
        {} as Record<string, string>,
      );

    const endpointWithQueries = queryInString
      ? endpoint + "?" + new URLSearchParams(queryInString)
      : endpoint;

    const bodyInString = JSON.stringify(body);

    const response = await fetch(endpointWithQueries, {
      method,
      headers: buildSessionHeaders({
        Accept: "application/json",
        "Content-Type": "application/json",
      }),
      credentials: "include",
      body: bodyInString,
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      let serverMessage: string | undefined;
      try {
        const errorBody = await response.json();
        if (
          errorBody &&
          typeof errorBody.message === "string" &&
          errorBody.message.length > 0
        ) {
          serverMessage = errorBody.message;
        }
      } catch {
        // Non-JSON error body; fall back to the bare status.
      }
      throw new HttpApiError(response.status, serverMessage);
    }

    return response.json();
  }

  public async fetchMultipartFormData<T>(
    endpoint: string,
    {
      method,
      body,
      signal,
    }: {
      method: string;
      body: FormData;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const response = await fetch(endpoint, {
      method,
      headers: buildSessionHeaders({
        Accept: "application/json",
      }),
      credentials: "include",
      body: body,
      ...(signal ? { signal } : {}),
    });
    if (response.ok && isMediaUpload(endpoint)) notifyHostedLibraryChanged();
    return response.json();
  }

  protected get<T>({
    endpoint,
    query,
    signal,
  }: {
    endpoint: string;
    query?: Record<string, string | boolean | number | undefined>;
    signal?: AbortSignal;
  }): Promise<T> {
    return this.fetch<null, T>(endpoint, { method: "GET", query, ...(signal ? { signal } : {}) });
  }

  protected post<B, T>({
    endpoint,
    query,
    body,
  }: {
    endpoint: string;
    query?: Record<string, string | boolean | number | undefined>;
    body?: B;
  }): Promise<T> {
    return this.fetch<B, T>(endpoint, {
      method: "POST",
      query,
      body,
    });
  }

  protected put<B, T>({
    endpoint,
    query,
    body,
  }: {
    endpoint: string;
    query?: Record<string, string | boolean | number | undefined>;
    body?: B;
  }): Promise<T> {
    return this.fetch<B, T>(endpoint, {
      method: "PUT",
      query,
      body,
    });
  }

  protected delete<B, T>({
    endpoint,
    query,
    body,
  }: {
    endpoint: string;
    query?: Record<string, string | boolean | number | undefined>;
    body?: B;
  }): Promise<T> {
    return this.fetch<B, T>(endpoint, {
      method: "DELETE",
      query,
      body,
    });
  }

  protected async postFormVideo<T>({
    endpoint,
    formRecord,
    uuid,
    blob,
    blobFileName,
  }: {
    endpoint: string;
    formRecord: Record<string, string>;
    uuid: string;
    blob?: Blob | File;
    blobFileName?: string;
  }): Promise<T> {
    const formData = new FormData();
    formData.append("uuid_idempotency_token", uuid);
    Object.entries(formRecord).forEach(([key, value]) => {
      formData.append(key, value);
    });

    if (blob && blobFileName) {
      formData.append("video", blob, blobFileName);
    } else if (blob) {
      formData.append("video", blob);
    }

    return this.fetchMultipartFormData<T>(endpoint, {
      method: "POST",
      body: formData,
    });
  }

  protected async postForm<T>({
    endpoint,
    formRecord,
    uuid,
    blob,
    blobFileName,
    signal,
  }: {
    endpoint: string;
    formRecord: Record<string, string>;
    uuid: string;
    blob?: Blob | File;
    blobFileName?: string;
    signal?: AbortSignal;
  }): Promise<T> {
    const formData = new FormData();
    formData.append("uuid_idempotency_token", uuid);
    Object.entries(formRecord).forEach(([key, value]) => {
      formData.append(key, value);
    });

    if (blob && blobFileName) {
      formData.append("file", blob, blobFileName);
    } else if (blob) {
      formData.append("file", blob);
    }

    return this.fetchMultipartFormData<T>(endpoint, {
      method: "POST",
      body: formData,
      ...(signal ? { signal } : {}),
    });
  }

  protected camelToSnakeCase(str: string) {
    return str.replace(/([a-z0])([A-Z])/g, "$1_$2").toLowerCase();
  }

  protected parseQueryValues(
    params: Record<string, string | string[] | boolean | number | undefined>,
  ): Record<string, string> {
    return Object.entries(params).reduce(
      (allParams, [key, value]) => {
        if (!value) {
          return allParams;
        }
        const snakeKey = this.camelToSnakeCase(key);
        if (Array.isArray(value)) {
          return { ...allParams, [snakeKey]: value.join(",") };
        }
        return { ...allParams, [snakeKey]: value.toString() };
      },
      {} as Record<string, string>,
    );
  }

  protected parseBodyValues<T extends object, B extends object>(
    params: NonNullableObject<T>,
  ): B {
    return Object.entries(params).reduce((allParams, [key, value]) => {
      if (!value) {
        return allParams;
      }
      const snakeKey = this.camelToSnakeCase(key);
      if (Array.isArray(value)) {
        return { ...allParams, [snakeKey]: value };
      }
      return { ...allParams, [snakeKey]: value };
    }, {} as B);
  }
}
