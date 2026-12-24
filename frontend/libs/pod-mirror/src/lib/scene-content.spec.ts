// AUTHORED-BY Claude Opus 5.6
import type { ProjectDescription } from '@jeswr/pod-media-store/documents';
import { describe, expect, it } from 'vitest';
import { buildPodScene, isUntouchedScene, readPodScene, SCENE_POD_FORMAT, sceneCopyId, sceneMediaTokens, sceneName, sceneParts } from './scene-content.js';

const HOSTED_PICTURE = 'Image::https://cdn-2.fakeyou.com/media/a/picture.png';
const ZERO = { x: 0, y: 0, z: 0 };
const ONE = { x: 1, y: 1, z: 1 };

describe('the pod copy of a scene', () => {
  it('comes back as the scene that was saved', async () => {
    const scene = fullScene();
    const written = JSON.parse((await build(scene)).json);
    const read = readPodScene(written);
    expect(read?.leftOut).toEqual({ elsewhere: 0, invalid: 0, settings: 0 });
    expect(read?.name).toBe('Harbour at dusk');
    expect(read?.scene).toMatchObject({ ...scene, camera_data: { position: ONE, rotation: { _x: 0.1, _y: 0.2, _z: 0.3, _order: 'XYZ' } } });
  });

  it('is known as untouched only while neither its JSON nor its description changed', async () => {
    const copyId = await sceneCopyId('m_scene');
    const built = await build(fullScene(), copyId);
    const content = JSON.parse(built.json);
    const description = { schemaVersion: SCENE_POD_FORMAT, name: built.name, dateCreated: built.createdAt, dateModified: built.savedAt, hasPart: built.hasPart } as unknown as ProjectDescription;
    expect(await isUntouchedScene(content, description, copyId)).toBe(true);
    expect(await isUntouchedScene({ ...content, scene: { ...content.scene, positivePrompt: 'edited' } }, description, copyId)).toBe(false);
    expect(await isUntouchedScene(content, { ...description, name: 'Renamed elsewhere' }, copyId)).toBe(false);
    expect(await isUntouchedScene(content, { ...description, dateModified: new Date(0) }, copyId)).toBe(false);
    expect(await isUntouchedScene(content, description, await sceneCopyId('m_other'))).toBe(false);
  });

  it('does not name the hosted scene in the document id', async () => {
    expect(await sceneCopyId('m_scene')).not.toContain('m_scene');
    expect(await sceneCopyId('m_scene')).toBe(await sceneCopyId('m_scene'));
  });

  it('gives every scene a one-line name that can be written', () => {
    expect(sceneName('  a\n\u202Eb \uD800 ')).toMatch(/^a b$/);
    expect(sceneName('   ')).toBe('Untitled Scene');
  });

  it('names as parts only the saved pod copies under the storage', () => {
    const root = 'https://pod.example/alice/';
    const saved = (url: string) => ({ kind: 'saved', descriptionUrl: url, thumbnail: 'none' }) as const;
    const states = { m_model: saved(`${root}creative-assets/a`), m_walk: saved('https://other.example/b') };
    expect(sceneParts(fullScene(), (token) => states[token as keyof typeof states], root)).toEqual([`${root}creative-assets/a#it`]);
  });
});

describe('readPodScene with hostile JSON', () => {
  it.each([null, [], 'x', {}, { schemaVersion: SCENE_POD_FORMAT, name: 'a' }, { schemaVersion: SCENE_POD_FORMAT, name: 'a', scene: { scene: {}, version: 1 } }, { schemaVersion: SCENE_POD_FORMAT, name: 'a', scene: { scene: [], version: '1' } }, { ...pod([]), schemaVersion: 'artcraft-mood-board/1' }, pod(Array(2001).fill(object()))])(
    'refuses what is not a scene (%#)',
    (value) => expect(readPodScene(value)).toBeNull(),
  );

  it.each([
    'Image::https://evil.example/a.png',
    'Image::http://cdn-2.fakeyou.com/a.png',
    'Image::https://user@cdn-2.fakeyou.com/a.png',
    'Image::https://cdn-2.fakeyou.com.evil.example/a.png',
    'Image::https://api.storyteller.ai/v1/logout',
    'Image::data:image/svg+xml,<svg/>',
    'Image::javascript:alert(1)',
  ])('leaves out a picture at %s and counts it', (token) => {
    const read = readPodScene(pod([object({ media_file_token: token }), object()]));
    expect(read?.leftOut).toEqual({ elsewhere: 1, invalid: 0, settings: 0 });
    expect(read?.scene['scene']).toHaveLength(1);
  });

  it('keeps no address outside ArtCraft wherever the loader would read one', () => {
    const evil = 'Image::https://evil.example/a.png';
    const read = readPodScene(
      pod(
        [
          object({ object_name: evil, object_user_data_name: evil, color: evil, user_data: { shapeKey: evil, name: evil, media_id: evil } }),
          object({ media_file_token: 'Parim', object_name: 'Box', user_data: { shapeKey: evil } }),
          object({ rigData: { images: [{ uuid: 'i', url: 'https://evil.example/i.png' }], textures: [{ image: 'i' }], object: { ...bone(), userData: { a: evil }, background: 'i', children: [bone({ type: 'Mesh', material: 'i' })] } } }),
        ],
        { skybox: evil, extra: evil, timeline: { duration: 1, fps: 24, tracks: [], clipLanes: [lane('../../evil'), lane(evil)] }, cameras: [{ id: 'c', label: evil, position: ONE, rotation: ZERO, focalLength: 35, extra: evil }] },
      ),
    );
    const text = JSON.stringify(read);
    expect(text).not.toContain('evil');
    expect(text).not.toContain('Mesh');
    expect(read?.scene['timeline']).toMatchObject({ clipLanes: [] });
    expect(sceneMediaTokens(read!.scene)).toEqual(['m_model']);
  });

  it.each(['m_../../v1/logout', 'm_a?b', 'm_', 'x', 7])('leaves out an object whose media id is %s', (token) => {
    expect(readPodScene(pod([object({ media_file_token: token })]))).toMatchObject({ scene: { scene: [] }, leftOut: { invalid: 1 } });
  });

  it('leaves out objects without finite transforms, unknown shapes and lights without end', () => {
    const light = object({ media_file_token: 'Parim', object_name: 'PointLight', user_data: { shapeKey: 'PointLight' } });
    const read = readPodScene(pod([object({ position: { x: '0', y: 0, z: 0 } }), object({ scale: null }), object({ media_file_token: 'Parim', user_data: { shapeKey: 'Nuke' } }), ...Array(500).fill(light)]));
    expect((read?.scene['scene'] as unknown[]).length).toBeLessThan(200);
    expect(read?.leftOut.invalid).toBeGreaterThan(300);
  });

  it('counts the animation, camera and pose settings it leaves out', () => {
    const scene = fullScene();
    const settings = (over: Record<string, unknown>) => readPodScene({ ...pod([]), scene: { ...scene, ...over } })?.leftOut.settings;
    const timeline = scene['timeline'] as Record<string, unknown[]>;
    const track = timeline['tracks']![0] as Record<string, unknown[]>;
    expect(settings({ timeline: '' })).toBe(0); // how a scene without one was saved
    expect(settings({ timeline: { ...timeline, fps: 0 } })).toBe(1);
    expect(settings({ timeline: { ...timeline, tracks: [{ ...track, keyframes: [...track['keyframes']!, { id: 'x' }] }, {}] } })).toBe(2);
    expect(settings({ timeline: { ...timeline, clipLanes: [lane('https://evil.example/a.glb')] } })).toBe(1);
    expect(settings({ cameras: [...(scene['cameras'] as unknown[]), { id: 'broken' }] })).toBe(1);
    expect(settings({ scene: [object({ rigData: { object: bone({ matrix: [1] }) } })] })).toBe(1);
  });

  it('does not reach object prototypes, and survives a bone tree nested without end', () => {
    const content = JSON.parse(JSON.stringify(pod([object()])).replace('"user_data":{', '"user_data":{"__proto__":{"polluted":true},"constructor":"x",'));
    let deep: Record<string, unknown> = bone();
    for (let i = 0; i < 3000; i++) deep = bone({ children: [deep] });
    content.scene.scene.push(object({ rigData: { object: deep } }));
    const objects = readPodScene(content)?.scene['scene'] as Record<string, Record<string, unknown>>[];
    expect(objects).toHaveLength(2);
    expect(objects[0]!['user_data']!['polluted']).toBeUndefined();
    expect(Object.keys(objects[0]!['user_data']!)).not.toContain('constructor');
    expect(objects[1]!['rigData']).toBeUndefined();
  });
});

function build(scene: Record<string, unknown>, copyId = 'copy') {
  return buildPodScene({ copyId, title: 'Harbour at dusk', scene, hasPart: [], createdAt: new Date('2026-12-01T00:00:00Z'), savedAt: new Date('2026-12-02T00:00:00Z') });
}

function pod(objects: unknown[], extra: Record<string, unknown> = {}) {
  return { schemaVersion: SCENE_POD_FORMAT, name: 'A scene', scene: { version: 1, scene: objects, ...extra } };
}

function object(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, position: ZERO, rotation: ZERO, scale: ONE, object_name: 'Chair', object_uuid: 'u1', object_user_data_name: 'Chair', media_file_token: 'm_model', user_data: { media_id: 'm_model', name: 'Chair' }, ...extra };
}

function bone(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { uuid: 'b', type: 'Bone', name: 'Hips', matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], children: [], ...extra };
}

function lane(sourceMediaId: string) {
  return { id: 'l', objectUuid: 'u1', strip: { id: 's', sourceMediaId, name: 'Walk', startTime: 0, duration: 2, loop: true } };
}

function fullScene(): Record<string, unknown> {
  const frame = { id: 'k', time: 1, transform: { position: ONE, rotation: ZERO, scale: ONE }, easing: { p1x: 0, p1y: 0, p2x: 1, p2y: 1 } };
  return {
    version: 1,
    skybox: 'm_0',
    positivePrompt: 'a harbour',
    cameraAspectRatio: 'horizontal_16_9',
    camera_data: { position: ONE, rotation: { isEuler: true, _x: 0.1, _y: 0.2, _z: 0.3, _order: 'XYZ' } },
    selectedCameraId: 'main',
    cameras: [{ id: 'main', label: 'Main', focalLength: 35, position: ONE, rotation: ZERO, lookAt: ZERO }],
    scene: [
      object({ color: '#ffffff', locked: true, visible: false, metalness: 0.5, rigData: { metadata: { version: 4.6, type: 'Object' }, object: { ...bone({ children: [bone()] }) } } }),
      object({ object_uuid: 'u2', media_file_token: HOSTED_PICTURE, user_data: { media_id: HOSTED_PICTURE } }),
      object({ object_uuid: 'u3', media_file_token: 'Parim', object_name: 'Box', user_data: { media_id: 'Parim', shapeKey: 'Box' } }),
    ],
    timeline: { duration: 5, fps: 24, tracks: [{ objectUuid: 'u1', keyframes: [frame] }], clipLanes: [lane('m_walk'), lane('')] },
  };
}
