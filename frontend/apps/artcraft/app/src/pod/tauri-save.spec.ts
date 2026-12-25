// AUTHORED-BY Claude Opus 5.5
import { POD_SAVE_MAX_BYTES } from "@storyteller/pod-gallery";
import { describe, expect, it, vi } from "vitest";
import { createTauriPodDiskSaver, NAME_HEADER, SAVE_COMMAND } from "./tauri-save";

describe("the app's pod file saver", () => {
  it("sends the bytes unframed with the name in a header, and maps the app's answers", async () => {
    const answers: unknown[] = ["saved", "cancelled", "surprise"];
    const call = vi.fn(async (_command: string, _body: Uint8Array, _options: { headers: Record<string, string> }) => answers.shift());
    const saver = createTauriPodDiskSaver(call);
    const bytes = Uint8Array.from([1, 2, 3]);
    expect(await saver.save({ bytes, suggestedName: "Été 50%.png" })).toBe("saved");
    expect(await saver.save({ bytes, suggestedName: "a.png" })).toBe("cancelled");
    expect(await saver.save({ bytes, suggestedName: "a.png" })).toBe("unknown");
    const [command, body, options] = call.mock.calls[0]!;
    expect(command).toBe(SAVE_COMMAND);
    // The very bytes the page read: no framed copy.
    expect(body).toBe(bytes);
    expect(Object.keys(options.headers)).toEqual([NAME_HEADER]);
    expect(options.headers[NAME_HEADER]).toBe("%C3%89t%C3%A9%2050%25.png");
    expect(decodeURIComponent(options.headers[NAME_HEADER]!)).toBe("Été 50%.png");
  });

  it("refuses a name that cannot be encoded before sending anything to the app", async () => {
    const call = vi.fn(async () => "saved");
    const saver = createTauriPodDiskSaver(call);
    expect(await saver.save({ bytes: new Uint8Array(1), suggestedName: "pic\uD800ture.png" })).toBe("refused");
    expect(call).not.toHaveBeenCalled();
  });

  it("sends nothing over the cap, and reports the app's refusals plainly", async () => {
    const call = vi.fn(async () => "saved");
    expect(await createTauriPodDiskSaver(call).save({ bytes: new Uint8Array(POD_SAVE_MAX_BYTES + 1), suggestedName: "a.bin" })).toBe("too-large");
    expect(call).not.toHaveBeenCalled();
    const refusing = (word: string) =>
      createTauriPodDiskSaver(async () => {
        throw word;
      });
    expect(await refusing("too_large").save({ bytes: new Uint8Array(1), suggestedName: "a.bin" })).toBe("too-large");
    expect(await refusing("write_failed").save({ bytes: new Uint8Array(1), suggestedName: "a.bin" })).toBe("failed");
    expect(await refusing("not_allowed").save({ bytes: new Uint8Array(1), suggestedName: "a.bin" })).toBe("refused");
    expect(await refusing("malformed").save({ bytes: new Uint8Array(1), suggestedName: "a.bin" })).toBe("refused");
    // An IPC failure is not a known write failure: the file may be in place.
    expect(await refusing("ipc down").save({ bytes: new Uint8Array(1), suggestedName: "a.bin" })).toBe("unknown");
  });
});

describe("a single folder for a selection", () => {
  it("uses the same native selection for each file, then closes it and refuses any later save", async () => {
    const id = crypto.randomUUID();
    const control = vi.fn(async (command: string, _args: object) => command === "pod_choose_save_folder_command" ? id : null);
    const send = vi.fn(async (_command: string, _bytes: Uint8Array, _options: { headers: Record<string, string> }) => "saved");
    const saver = createTauriPodDiskSaver(send, control);
    const folder = await saver.chooseFolder(2);
    if (typeof folder === "string") throw new Error("No folder");
    expect(control.mock.calls).toEqual([["pod_choose_save_folder_command", { count: 2 }]]);
    const file = { suggestedName: "L’été.png", bytes: Uint8Array.from([1, 2, 3]) };
    expect(await folder.save(file)).toBe("saved");
    expect(await folder.save(file)).toBe("saved");
    expect(send).toHaveBeenCalledTimes(2);
    for (const [command, bytes, { headers }] of send.mock.calls) {
      expect(command).toBe(SAVE_COMMAND);
      expect(bytes).toBe(file.bytes);
      expect(headers).toEqual({ [NAME_HEADER]: encodeURIComponent(file.suggestedName), "x-pod-folder": id });
    }
    await folder.close();
    expect(control).toHaveBeenLastCalledWith("pod_close_save_folder_command", { id });
    expect(await folder.save(file)).toBe("refused");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("distinguishes cancellation from failure and never uses a path returned in place of a selection", async () => {
    const send = vi.fn();
    const control = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("refused")).mockResolvedValueOnce("/folder");
    const saver = createTauriPodDiskSaver(send, control);
    expect(await saver.chooseFolder(2)).toBe("cancelled");
    expect(await saver.chooseFolder(2)).toBe("failed");
    expect(await saver.chooseFolder(2)).toBe("failed");
    expect(send).not.toHaveBeenCalled();
  });
});
