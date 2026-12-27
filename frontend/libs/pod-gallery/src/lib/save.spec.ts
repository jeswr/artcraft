// AUTHORED-BY Claude Opus 5.5
import type { MediaLoader } from '@jeswr/pod-media-loader';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pkg from '../index.js';
import * as media from '../media.js';
import type { PodLibrary } from './library.js';
import { savePodOriginal, sniffForSave } from './save.js';
import { MAX_SAVE_NAME_BYTES, POD_SAVE_MAX_BYTES, type PodDiskSaver, podSaveFileName } from './saveFile.js';
import { asset, fakeLoader, fakeSource } from './testing.js';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);

afterEach(() => vi.unstubAllGlobals());

describe('the file name offered when saving a pod item', () => {
  it('drops path separators, control and bidirectional characters, so the name cannot point elsewhere or read differently', () => {
    const name = podSaveFileName('../../etc/pass\u0000wd\u202Egnp.exe\\x:y', '.png');
    expect(name).not.toMatch(/[/\\:\u0000-\u001f\u202A-\u202E]/);
    expect(name.endsWith('.png')).toBe(true);
    expect(name.startsWith('.')).toBe(false);
  });

  it('drops invisible format characters, so two names that look the same are the same', () => {
    const invisible = ['\u00AD', '\u034F', '\u115F', '\u1160', '\u180E', '\u200B', '\u200D', '\u2060', '\u2064', '\u2066', '\uFE0F', '\uFEFF', '\uFFF9', '\uFFFB', '\u{E0001}', '\u{E0041}', '\u{E007F}', '\u2028', '\u3164', '\uFFA0'];
    for (const char of invisible) expect(podSaveFileName(`pho${char}to`, '.png'), `U+${char.codePointAt(0)!.toString(16)}`).toBe('pho to.png');
  });

  it('removes a lone surrogate and preserves a valid surrogate pair in the suggested name', () => {
    const name = podSaveFileName('pic\uD800ture 🙂', '.png');
    expect(name).toBe('pic ture 🙂.png');
    expect(decodeURIComponent(encodeURIComponent(name))).toBe(name);
  });

  it('takes its extension from the sniffed type, not from the name or the declared type', () => {
    expect(podSaveFileName('holiday.exe', '.png')).toBe('holiday.png');
    expect(podSaveFileName('clip', '.mp4')).toBe('clip.mp4');
    // Nothing recognised in the bytes: a neutral extension, whatever the name claims.
    expect(podSaveFileName('report.html', undefined)).toBe('report.bin');
    expect(podSaveFileName('x', '.png/../')).toBe('x.bin');
  });

  it('gives a usable name for an empty, hidden-file, reserved or very long name', () => {
    expect(podSaveFileName(null, '.png')).toMatch(/^[^.].*\.png$/);
    expect(podSaveFileName('   ...  ', '.png')).toMatch(/^[^.\s].*\.png$/);
    expect(podSaveFileName('CON', '.png').toLowerCase()).not.toBe('con.png');
    // Windows reads the part before the first dot, and counts superscript digits.
    expect(podSaveFileName('nul.foo.jpg', '.png')).toBe('pod-item-nul.foo.png');
    expect(podSaveFileName('COM¹', '.png')).toBe('pod-item-COM¹.png');
    expect(podSaveFileName('aux .x.tar', '.png')).toBe('pod-item-aux .x.png');
    expect(podSaveFileName('console', '.png')).toBe('console.png');
    const long = podSaveFileName('a'.repeat(1000), '.png');
    expect(long.length).toBeLessThanOrEqual(MAX_SAVE_NAME_BYTES);
  });

  it('prefixes both Windows console device names', () => {
    expect(podSaveFileName('CoNiN$', '.png')).toBe('pod-item-CoNiN$.png');
    expect(podSaveFileName('conout$.photo.jpg', '.png')).toBe('pod-item-conout$.photo.png');
  });

  it('includes the Windows device-name prefix in the byte limit', () => {
    const name = podSaveFileName(`NUL.${'写'.repeat(100)}.jpg`, '.png');
    expect(new TextEncoder().encode(name).byteLength).toBeLessThanOrEqual(MAX_SAVE_NAME_BYTES);
    expect(name).toMatch(/^pod-item-NUL\.写+\.png$/u);
  });

  it('limits the name in bytes, not characters, so a long non-Latin name still fits the file system', () => {
    const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
    const cjk = podSaveFileName('写'.repeat(100), '.png');
    expect(bytes(cjk)).toBeLessThanOrEqual(MAX_SAVE_NAME_BYTES);
    expect(cjk).toMatch(/^写+\.png$/);
    // Four-byte characters are never cut in half.
    const emoji = podSaveFileName('🙂'.repeat(100), '.png');
    expect(bytes(emoji)).toBeLessThanOrEqual(MAX_SAVE_NAME_BYTES);
    expect(emoji).toMatch(/^(🙂)+\.png$/u);
  });
});

describe('the type a saved file is named after', () => {
  const bytes = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
  // Version 7400, then the first node record, which is always this one.
  const FBX = bytes('Kaydara FBX Binary  \0\x1a\0\xe8\x1c\0\0\x3f\0\0\0\x01\0\0\0\x05\0\0\0\x12FBXHeaderExtension');
  const OBJ = bytes('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');

  it('names 3D files by their signature', () => {
    expect(sniffForSave(bytes('ply\nformat binary_little_endian 1.0\n'), 40)?.extension).toBe('.ply');
    expect(sniffForSave(bytes('ply\r\nformat ascii 1.0\r\n'), 40)?.extension).toBe('.ply');
    expect(sniffForSave(FBX, FBX.length)?.extension).toBe('.fbx');
    expect(sniffForSave(PNG, PNG.length)?.extension).toBe('.png');
    expect(sniffForSave(bytes('plywood'), 7)).toBeUndefined();
  });

  it('names a format without a signature only when the pod file has its extension and the bytes agree', () => {
    expect(sniffForSave(OBJ, OBJ.length, 'obj')?.extension).toBe('.obj');
    expect(sniffForSave(OBJ, OBJ.length)).toBeUndefined();
    expect(sniffForSave(bytes('<html><body>v 0 0 0</body></html>'), 33, 'obj')).toBeUndefined();
    // The extension never overrides what the bytes are.
    expect(sniffForSave(PNG, PNG.length, 'obj')?.extension).toBe('.png');
    expect(sniffForSave(bytes('{"asset":{"version":"2.0"}}'), 30, 'gltf')).toBeUndefined();
  });
});

describe('saving a pod item to the computer', () => {
  it('reads through the save loader and hands the bytes, with a name from the sniffed type, to the app', async () => {
    const t = setup(PNG);
    const result = await savePodOriginal(t.library, asset(1, { name: 'Sunset.jpg', declaredType: 'video/mp4' }), t.saver);
    expect(result).toEqual({ ok: true, outcome: 'saved' });
    const file = t.save.mock.calls[0]![0];
    expect(file.suggestedName).toBe('Sunset.png');
    expect(Array.from(file.bytes)).toEqual(Array.from(PNG));
    // Only bytes and a name: no URL or path reaches the app.
    expect(Object.keys(file).sort()).toEqual(['bytes', 'suggestedName']);
    expect(t.loader.acquire).toHaveBeenCalledWith('https://pod.example/lib/2026/06/b1.png', expect.objectContaining({ inert: true }));
  });

  it('treats the person closing the save dialog as a cancel, not an error', async () => {
    const t = setup(PNG, 'cancelled');
    expect(await savePodOriginal(t.library, asset(1), t.saver)).toEqual({ ok: true, outcome: 'cancelled' });
  });

  it('refuses a file over the cap without handing anything to the app', async () => {
    const t = setup(PNG);
    t.loader.acquire.mockResolvedValueOnce({ ok: false, error: { code: 'too-large', message: 'too-large' } } as never);
    expect(await savePodOriginal(t.library, asset(1), t.saver)).toEqual({ ok: false, error: 'too-large' });
    const big = setup(new Uint8Array(POD_SAVE_MAX_BYTES + 1));
    expect(await savePodOriginal(big.library, asset(1), big.saver)).toEqual({ ok: false, error: 'too-large' });
    const app = setup(PNG, 'too-large');
    expect(await savePodOriginal(app.library, asset(1), app.saver)).toEqual({ ok: false, error: 'too-large' });
    expect(t.save).not.toHaveBeenCalled();
    expect(big.save).not.toHaveBeenCalled();
  });

  it('says to sign in again, and saves nothing, when the session ended during the read', async () => {
    const refused = setup(PNG, 'saved', true);
    refused.loader.acquire.mockResolvedValueOnce({ ok: false, error: { code: 'forbidden', message: 'forbidden' } } as never);
    expect(await savePodOriginal(refused.library, asset(1), refused.saver)).toEqual({ ok: false, error: 'sign-in' });
    // Even a read the loader finished is not trusted to be the whole file once the session has ended.
    const finished = setup(PNG, 'saved', true);
    expect(await savePodOriginal(finished.library, asset(1), finished.saver)).toEqual({ ok: false, error: 'sign-in' });
    expect(refused.save).not.toHaveBeenCalled();
    expect(finished.save).not.toHaveBeenCalled();
  });

  it('does not start reading when the session ended during the folder choice, or write after a late sign-out', async () => {
    const gone = setup(PNG, 'saved', true);
    expect(await savePodOriginal(gone.library, asset(1), gone.saver)).toEqual({ ok: false, error: 'sign-in' });
    expect(gone.loader.acquire).not.toHaveBeenCalled();

    const late = setup(PNG);
    let ended = false;
    vi.stubGlobal('fetch', async () => ({
      blob: async () => ({
        size: PNG.length,
        arrayBuffer: async () => {
          ended = true;
          return PNG.buffer;
        },
      }),
    }));
    const library = { ...late.library, sessionEnded: () => ended };
    expect(await savePodOriginal(library, asset(1), late.saver)).toEqual({ ok: false, error: 'sign-in' });
    expect(late.save).not.toHaveBeenCalled();
  });

  it('reports an unexpected read failure so the next file can still be saved', async () => {
    const t = setup(PNG);
    t.loader.acquire.mockRejectedValueOnce(new Error('read failed'));
    expect(await savePodOriginal(t.library, asset(1), t.saver)).toEqual({ ok: false, error: 'failed' });
    expect(t.save).not.toHaveBeenCalled();
  });

  it('reports a failed write as such, and offers nothing for a library without a save loader', async () => {
    const t = setup(PNG);
    t.save.mockResolvedValueOnce('failed');
    expect(await savePodOriginal(t.library, asset(1), t.saver)).toEqual({ ok: false, error: 'write-failed' });
    t.save.mockResolvedValueOnce('refused');
    expect(await savePodOriginal(t.library, asset(1), t.saver)).toEqual({ ok: false, error: 'unavailable' });
    // No clear answer: the file may be in place, so this is not reported as nothing saved.
    t.save.mockResolvedValueOnce('unknown');
    expect(await savePodOriginal(t.library, asset(1), t.saver)).toEqual({ ok: false, error: 'write-unconfirmed' });
    t.save.mockRejectedValueOnce(new Error('ipc'));
    expect(await savePodOriginal(t.library, asset(1), t.saver)).toEqual({ ok: false, error: 'write-unconfirmed' });
    const { saveLoader: _none, ...without } = t.library;
    expect(await savePodOriginal(without, asset(1), t.saver)).toEqual({ ok: false, error: 'unavailable' });
  });

  it('takes a pod item, never a string: a hosted URL cannot be passed', () => {
    const t = setup(PNG);
    const run = () => {
      // @ts-expect-error a hosted URL string is not a pod item
      void savePodOriginal(t.library, 'https://cdn.example/media/abc.png', t.saver);
      // @ts-expect-error nor is an object whose content is a URL string
      void savePodOriginal(t.library, { ...asset(1), content: 'https://cdn.example/media/abc.png' }, t.saver);
    };
    expect(run).toBeTypeOf('function');
  });

  it('adds no raw-URL accessor to either entry point', () => {
    for (const entry of [Object.keys(pkg), Object.keys(media)]) {
      expect(entry).not.toContain('unwrapPodMediaAddress');
      expect(entry).not.toContain('podAssetDescriptionUrl');
      expect(entry).not.toContain('readPodOriginal');
    }
  });
});

function setup(bytes: Uint8Array<ArrayBuffer>, answer: Awaited<ReturnType<PodDiskSaver['save']>> = 'saved', ended = false) {
  // jsdom's Blob lacks arrayBuffer(), which the saver uses to read the original.
  vi.stubGlobal('fetch', async () => ({ blob: async () => new NodeBlob([bytes]) }));
  const loader = fakeLoader();
  const save = vi.fn<PodDiskSaver['save']>(async () => answer);
  const library: PodLibrary = { source: fakeSource([]), tileLoader: fakeLoader(), viewerLoader: fakeLoader(), saveLoader: loader as MediaLoader, sessionEnded: () => ended };
  return { loader, save, saver: { save } as PodDiskSaver, library };
}
