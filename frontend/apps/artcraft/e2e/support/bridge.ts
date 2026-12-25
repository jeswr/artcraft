// AUTHORED-BY Claude Opus 5.6

/** What the shell's initialization script tells a window. Twin of `crates/lib/pod_mode/src/host_script.rs`. */
export interface WindowFacts {
  podMode: Record<string, unknown>;
  identifier: string;
  /** Which window this is: a rebuilt one starts with empty session storage, a reloaded one does not. */
  generation: string;
}

/**
 * Runs in the page before any of its scripts, as Tauri's own initialization script does. It is sent
 * as text, so it uses nothing from outside itself.
 */
export function installBridge({ podMode, identifier, generation }: WindowFacts): void {
  // The app's own page only, not a sign-in page or a frame.
  if (window !== window.top) return;
  type Internals = Record<string, unknown>;
  const w = window as unknown as Internals & { __e2eInvoke(command: string, args: string): Promise<{ ok: boolean; value: unknown }> };

  const MARK = "e2e.window";
  if (sessionStorage.getItem(MARK) !== generation) {
    sessionStorage.clear();
    sessionStorage.setItem(MARK, generation);
  }

  const fixed = (name: string, value: unknown) => Object.defineProperty(window, name, { value, writable: false, configurable: false, enumerable: false });
  Object.freeze(podMode.storageOrigins);
  fixed("__ARTCRAFT_POD_MODE__", Object.freeze(podMode));
  fixed("__ARTCRAFT_APP_IDENTIFIER__", identifier);

  let next = 1;
  const callbacks = new Map<number, (data: unknown) => void>();
  const listeners = new Map<string, Map<number, number>>();
  const bodies = new Map<number, string>();
  const emit = (event: string, payload: unknown) => {
    for (const [id, handler] of listeners.get(event) ?? []) callbacks.get(handler)?.({ event, id, payload });
  };
  const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const base64Of = (bytes: Uint8Array) => {
    let text = "";
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  };

  const invoke = async (command: string, args: Record<string, unknown> | Uint8Array = {}, options?: { headers?: Record<string, string> }) => {
    const given = args as Record<string, unknown>;
    switch (command) {
      case "plugin:event|listen": {
        const id = next++;
        const { event, handler } = given as unknown as { event: string; handler: number };
        if (!listeners.has(event)) listeners.set(event, new Map());
        listeners.get(event)?.set(id, handler);
        return id;
      }
      case "plugin:event|unlisten":
        return null;
      case "plugin:event|emit":
        emit(String(given.event), given.payload);
        return null;
      case "plugin:http|fetch_read_body": {
        const { rid, streamChannel } = given as unknown as { rid: number; streamChannel: { id: number } };
        const send = (index: number, data: object) => callbacks.get(streamChannel.id)?.({ index, ...data });
        const body = bytesOf(bodies.get(rid) ?? "");
        bodies.delete(rid);
        // Each message ends with a byte that says whether it is the last.
        send(0, { message: [...body, 0] });
        send(1, { message: [1] });
        send(2, { end: true });
        return null;
      }
    }
    const sent = args instanceof Uint8Array ? { bytes: base64Of(args), headers: options?.headers } : args;
    const text = JSON.stringify(sent, (_, value: unknown) => (value instanceof Uint8Array ? { base64: base64Of(value) } : value));
    const answer = await w.__e2eInvoke(command, text);
    if (!answer.ok) throw answer.value;
    if (command === "plugin:http|fetch_send") {
      const { body, ...head } = answer.value as { body: string; rid: number };
      bodies.set(head.rid, body);
      return head;
    }
    return answer.value;
  };

  w.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    plugins: {},
    invoke,
    transformCallback(callback: ((data: unknown) => void) | undefined, once = false) {
      const id = next++;
      callbacks.set(id, (data) => {
        if (once) callbacks.delete(id);
        callback?.(data);
      });
      return id;
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
    convertFileSrc: (path: string, protocol = "asset") => `https://${protocol}.localhost/${encodeURIComponent(path)}`,
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (event: string, id: number) => listeners.get(event)?.delete(id) };
  fixed("__e2eEmit", emit);
}
