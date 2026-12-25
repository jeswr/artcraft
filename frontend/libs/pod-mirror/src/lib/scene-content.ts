// AUTHORED-BY Claude Opus 5.6
import type { ProjectDescription } from '@jeswr/pod-media-store/documents';
import { HOSTED_MEDIA_HOSTS, isUnderStorageRoot, jsonHash } from './board-content.js';
import { plainLine } from './board-restore-content.js';
import { savedAssetIri } from './boards.js';
import type { ItemState } from './types.js';

/**
 * The pod copy of a 3D Stage scene: what is written, how ArtCraft recognises its own untouched
 * copy, and the one reader of scene JSON that comes back from a pod. Pure: no pod, no hosted call.
 */

/** Tells a scene from a mood board (`BOARD_POD_FORMAT`) in the shared project store. */
export const SCENE_POD_FORMAT = 'artcraft-scene/1';

export const MAX_SCENE_NAME = 200;

type Json = Record<string, unknown>;

export interface PodSceneInput {
  copyId: string;
  title: string;
  /** The scene file, parsed. */
  scene: Json;
  hasPart: readonly string[];
  createdAt: Date;
  savedAt: Date;
}

export interface PodSceneDocument {
  json: string;
  name: string;
  hasPart: string[];
  createdAt: Date;
  savedAt: Date;
}

/**
 * The document id of a hosted scene. Derived from its token (which is random, and cannot be read
 * back from the hash), so every computer that saves the scene writes the same document.
 */
export function sceneCopyId(token: string, copyNumber = 0): Promise<string> {
  // Keep the original id for existing scenes. The next id can be found from
  // another computer too, without a token or a pointer in either document.
  return jsonHash(JSON.stringify(copyNumber === 0 ? ['artcraft-scene', token] : ['artcraft-scene', token, copyNumber]));
}

/** Keep the distinguishing suffix even when the scene already has a long name. */
export function sceneCopyName(title: string | null, copyNumber: number): string {
  const name = sceneName(title);
  if (!copyNumber) return name;
  const suffix = copyNumber === 1 ? ' (from ArtCraft)' : ` (from ArtCraft ${copyNumber})`;
  return Array.from(name).slice(0, MAX_SCENE_NAME - suffix.length).join('').trimEnd() + suffix;
}

/** A scene's name as one plain line, never empty. */
export function sceneName(title: string | null | undefined): string {
  const line = plainLine(title ?? '').replace(/\p{Cs}/gu, '').replace(/\s+/gu, ' ').trim();
  return Array.from(line).slice(0, MAX_SCENE_NAME).join('').trim() || 'Untitled Scene';
}

/** Equal hashes: the same scene under the same name, so nothing has to be written. */
export function sceneHash(name: string, scene: unknown): Promise<string> {
  return jsonHash(JSON.stringify([name, scene]));
}

const digestOf = async (content: Json): Promise<string> =>
  jsonHash(JSON.stringify([content['copyId'], content['name'], content['createdAt'], content['savedAt'], content['hasPart'], content['scene']]));

export async function buildPodScene(input: PodSceneInput): Promise<PodSceneDocument> {
  const name = sceneName(input.title);
  const hasPart = [...new Set(input.hasPart)].sort();
  const content = { schemaVersion: SCENE_POD_FORMAT, copyId: input.copyId, name, createdAt: input.createdAt.toISOString(), savedAt: input.savedAt.toISOString(), hasPart, digest: '', scene: input.scene };
  content.digest = await digestOf(content);
  return { json: JSON.stringify(content), name, hasPart, createdAt: input.createdAt, savedAt: input.savedAt };
}

/**
 * Whether a pod document is a scene copy as some ArtCraft wrote it, on this or another computer: the
 * digest covers the JSON, and the description must still say the same. Only such a copy is replaced
 * without asking. It is a check against edits by other apps, not a signature. Statements outside the
 * store's model are not reported by it, so a change made only to those is not seen (as for boards).
 */
export async function isUntouchedScene(content: Json, description: ProjectDescription, copyId: string): Promise<boolean> {
  if (content['schemaVersion'] !== SCENE_POD_FORMAT || description.schemaVersion !== SCENE_POD_FORMAT || content['copyId'] !== copyId) return false;
  // JSON nested too deep to be written again is not something ArtCraft wrote.
  const digest = await digestOf(content).catch(() => null);
  if (digest === null || content['digest'] !== digest) return false;
  return (
    description.name === content['name'] &&
    description.dateCreated?.toISOString() === content['createdAt'] &&
    description.dateModified?.toISOString() === content['savedAt'] &&
    JSON.stringify([...(description.hasPart ?? [])].sort()) === JSON.stringify(content['hasPart'])
  );
}

/** The ArtCraft ids of the models, pictures and animations a (read or saved) scene uses, each once. */
export function sceneMediaTokens(scene: Json): string[] {
  const tokens = new Set<string>();
  for (const object of list(scene['scene'])) if (isRecord(object) && isMediaToken(object['media_file_token'])) tokens.add(object['media_file_token']);
  const timeline = scene['timeline'];
  for (const lane of list(isRecord(timeline) ? timeline['clipLanes'] : undefined)) {
    const source = isRecord(lane) && isRecord(lane['strip']) ? lane['strip']['sourceMediaId'] : undefined;
    if (isMediaToken(source)) tokens.add(source);
  }
  return [...tokens];
}

/** The pod copies, saved by the asset mirror, of what the scene uses. */
export function sceneParts(scene: Json, stateOf: (token: string) => ItemState | undefined, storageRoot: string): string[] {
  const parts = new Set<string>();
  for (const token of sceneMediaTokens(scene)) {
    const state = stateOf(token);
    const iri = state?.kind === 'saved' ? savedAssetIri(state.descriptionUrl) : undefined;
    if (iri !== undefined && isUnderStorageRoot(iri, storageRoot)) parts.add(iri);
  }
  return [...parts];
}

// ---- reading ----------------------------------------------------------------------------------

/** Far above any real scene; a scene of 2 MB cannot hold much more anyway. */
const LIMITS = { objects: 2000, lights: 100, baseLights: 8, cameras: 64, tracks: 2000, keyframes: 20_000, bones: 2000, boneDepth: 128, userKeys: 64, text: 1000, prompt: 50_000 };

const ASPECT_RATIOS = new Set(['horizontal_16_9', 'vertical_9_16', 'SQUARE_1_1', 'horizontal_3_2', 'vertical_2_3']);
/** What the scene engine can build without a file (`Scene.instantiate`). */
const SHAPES = new Set(['Box', 'Cone', 'Cylinder', 'Sphere', 'Donut', 'Water', 'PointLight']);
const MEDIA_TOKEN = /^m_[A-Za-z0-9]{1,128}$/;
const PICTURE = 'Image::';
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PodScene {
  name: string;
  /** A new scene built from allowed fields only: safe to give to the scene loader. */
  scene: Json;
  /** Objects left out: a picture address outside ArtCraft's media hosts, or an object that is not valid. */
  leftOut: LeftOut;
}

/** What of a pod scene is not opened. `settings`: parts of its animation, cameras or poses. */
export interface LeftOut {
  elsewhere: number;
  invalid: number;
  settings: number;
}

/**
 * Reads scene JSON from a pod as hostile input. Returns null unless it is a scene of this format.
 * The result is rebuilt field by field, because the scene loader trusts what it gets: it would load
 * any address behind an `Image::` token, object name or shape key, and three.js's ObjectLoader any
 * address in a bone pose.
 */
export function readPodScene(content: unknown): PodScene | null {
  if (!isRecord(content) || content['schemaVersion'] !== SCENE_POD_FORMAT || typeof content['name'] !== 'string') return null;
  const raw = content['scene'];
  if (!isRecord(raw) || !Array.isArray(raw['scene']) || raw['scene'].length > LIMITS.objects) return null;
  const version = raw['version'];
  if (!finite(version) || version < 0 || version > 1000) return null;

  const leftOut: LeftOut = { elsewhere: 0, invalid: 0, settings: 0 };
  const objects: Json[] = [];
  let lights = 0;
  let baseLights = 0;
  for (const entry of raw['scene'] as unknown[]) {
    const object = readObject(entry, leftOut);
    if (typeof object === 'string') {
      leftOut[object]++;
      continue;
    }
    const isLight = (object['user_data'] as Json)['shapeKey'] === 'PointLight' || (object['media_file_token'] === 'Parim' && object['object_name'] === 'PointLight');
    if ((isLight && ++lights > LIMITS.lights) || (object['media_file_token'] === 'DirectionalLight' && ++baseLights > LIMITS.baseLights)) {
      leftOut.invalid++;
      continue;
    }
    objects.push(object);
  }

  const scene: Json = { version, scene: objects, skybox: text(raw['skybox']) ?? 'm_0', timeline: readTimeline(raw['timeline'], leftOut) };
  const prompt = raw['positivePrompt'];
  if (typeof prompt === 'string') scene['positivePrompt'] = prompt.slice(0, LIMITS.prompt);
  if (typeof raw['cameraAspectRatio'] === 'string' && ASPECT_RATIOS.has(raw['cameraAspectRatio'])) scene['cameraAspectRatio'] = raw['cameraAspectRatio'];
  const view = isRecord(raw['camera_data']) ? raw['camera_data'] : {};
  const position = vector(view['position']);
  const rotation = euler(view['rotation']);
  // `Euler.copy` reads the underscored fields.
  if (position && rotation) scene['camera_data'] = { position, rotation: { _x: rotation.x, _y: rotation.y, _z: rotation.z, _order: 'XYZ', ...rotation } };
  const given = list(raw['cameras']);
  const cameras = given.slice(0, LIMITS.cameras).map(readCamera).filter((camera): camera is Json => camera !== null);
  leftOut.settings += given.length - cameras.length;
  if (cameras.length > 0) {
    scene['cameras'] = cameras;
    if (cameras.some((camera) => camera['id'] === raw['selectedCameraId'])) scene['selectedCameraId'] = raw['selectedCameraId'];
  }
  return { name: sceneName(content['name']), scene, leftOut };
}

function readObject(entry: unknown, leftOut: LeftOut): Json | 'elsewhere' | 'invalid' {
  if (!isRecord(entry)) return 'invalid';
  const token = entry['media_file_token'];
  const position = vector(entry['position']);
  const rotation = vector(entry['rotation']);
  const scale = vector(entry['scale']);
  const uuid = text(entry['object_uuid']);
  if (typeof token !== 'string' || !position || !rotation || !scale || !uuid) return 'invalid';
  if (token.startsWith(PICTURE)) {
    if (!isHostedPicture(token)) return 'elsewhere';
  } else if (token !== 'Parim' && token !== 'DirectionalLight' && !isMediaToken(token) && !/^Point::[A-Za-z0-9-]{1,128}$/.test(token)) {
    return 'invalid';
  }
  const userData = readUserData(entry['user_data'], token);
  const name = safeName(entry['object_name']);
  // Without a shape key the loader builds the shape its name says.
  if (token === 'Parim' && 'shapeKey' in userData && !SHAPES.has(userData['shapeKey'] as string)) return 'invalid';
  const object: Json = { version: finite(entry['version']) ? entry['version'] : 1, position, rotation, scale, object_name: name, object_uuid: uuid, object_user_data_name: safeName(entry['object_user_data_name'] ?? name), media_file_token: token, user_data: userData };
  for (const key of ['color', 'media_file_type', 'metalness', 'shininess', 'specular', 'locked', 'visible']) {
    const value = plainValue(entry[key]);
    if (value !== undefined) object[key] = value;
  }
  const rig = readRig(entry['rigData']);
  if (rig) object['rigData'] = rig;
  else if (isRecord(entry['rigData'])) leftOut.settings++;
  return object;
}

/** Single values under ordinary keys; `media_id` is always the object's own token. */
function readUserData(value: unknown, token: string): Json {
  const out: Json = {};
  for (const [key, entry] of Object.entries(isRecord(value) ? value : {}).slice(0, LIMITS.userKeys)) {
    if (!/^\w{1,64}$/.test(key) || UNSAFE_KEYS.has(key)) continue;
    const plain = plainValue(entry);
    if (plain !== undefined) out[key] = plain;
  }
  out['media_id'] = token;
  return out;
}

/** The bone tree with its transforms only: names, geometry, images and everything else is dropped. */
function readRig(value: unknown): Json | undefined {
  const root = isRecord(value) ? value['object'] : undefined;
  let count = 0;
  const bone = (node: unknown, depth: number): Json | null => {
    if (!isRecord(node) || depth > LIMITS.boneDepth || ++count > LIMITS.bones) return null;
    const matrix = node['matrix'];
    if (!Array.isArray(matrix) || matrix.length !== 16 || !matrix.every(finite)) return null;
    // Children are matched by position, so one bad child spoils the pose.
    const children = list(node['children']).map((child) => bone(child, depth + 1));
    if (children.includes(null)) return null;
    return { uuid: text(node['uuid']) ?? '', type: 'Bone', name: safeName(node['name']), layers: 1, matrix: [...matrix], children };
  };
  const object = root === undefined ? null : bone(root, 0);
  return object ? { metadata: { version: 4.6, type: 'Object' }, object } : undefined;
}

function readCamera(value: unknown): Json | null {
  if (!isRecord(value)) return null;
  const id = text(value['id']);
  const position = vector(value['position']);
  const rotation = euler(value['rotation']);
  const lookAt = vector(value['lookAt']);
  const focalLength = value['focalLength'];
  if (!id || !position || !rotation || !finite(focalLength) || focalLength <= 0) return null;
  return { id, label: safeName(value['label']), focalLength, position, rotation, ...(lookAt ? { lookAt } : {}) };
}

/** Null for a scene without a timeline: the loader then starts an empty one. */
function readTimeline(value: unknown, leftOut: LeftOut): Json | null {
  if (!isRecord(value)) return null;
  const { duration, fps } = value;
  if (!Array.isArray(value['tracks']) || !finite(duration) || duration <= 0 || duration > 86_400 || !finite(fps) || fps <= 0 || fps > 1000) {
    leftOut.settings++;
    return null;
  }
  let keyframes = 0;
  const tracks: Json[] = [];
  for (const track of (value['tracks'] as unknown[]).slice(0, LIMITS.tracks)) {
    const objectUuid = isRecord(track) ? text(track['objectUuid']) : undefined;
    if (!isRecord(track) || !objectUuid) continue;
    const frames: Json[] = [];
    for (const frame of list(track['keyframes'])) {
      const transform = isRecord(frame) && isRecord(frame['transform']) ? frame['transform'] : {};
      const position = vector(transform['position']);
      const rotation = vector(transform['rotation']);
      const scale = vector(transform['scale']);
      if (!isRecord(frame) || !position || !rotation || !scale || !text(frame['id']) || !finite(frame['time']) || frame['time'] < 0 || ++keyframes > LIMITS.keyframes) continue;
      frames.push({ id: frame['id'], time: frame['time'], transform: { position, rotation, scale }, easing: easing(frame['easing']) ?? { p1x: 0.42, p1y: 0, p2x: 0.58, p2y: 1 } });
    }
    leftOut.settings += list(track['keyframes']).length - frames.length;
    tracks.push({ objectUuid, keyframes: frames });
  }
  const clipLanes: Json[] = [];
  for (const lane of list(value['clipLanes']).slice(0, LIMITS.tracks)) {
    const strip = isRecord(lane) ? lane['strip'] : undefined;
    if (!isRecord(lane) || !isRecord(strip) || !text(lane['id']) || !text(lane['objectUuid']) || !text(strip['id'])) continue;
    const source = strip['sourceMediaId'];
    const baked = strip['bakedClipIndex'];
    if (source !== '' && !isMediaToken(source)) continue;
    if (!finite(strip['startTime']) || !finite(strip['duration']) || strip['duration'] < 0) continue;
    const transition = easing(strip['transitionEasing']);
    clipLanes.push({
      id: lane['id'],
      objectUuid: lane['objectUuid'],
      strip: {
        id: strip['id'],
        sourceMediaId: source,
        ...(Number.isInteger(baked) && (baked as number) >= 0 && (baked as number) < 10_000 ? { bakedClipIndex: baked } : {}),
        name: safeName(strip['name']),
        startTime: strip['startTime'],
        duration: strip['duration'],
        loop: strip['loop'] === true,
        ...(strip['autoDuration'] === true ? { autoDuration: true } : {}),
        ...(transition ? { transitionEasing: transition } : {}),
      },
    });
  }
  leftOut.settings += value['tracks'].length - tracks.length + list(value['clipLanes']).length - clipLanes.length;
  return { duration, fps, tracks, clipLanes };
}

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isMediaToken = (value: unknown): value is string => typeof value === 'string' && MEDIA_TOKEN.test(value);
/** A string of ordinary length that holds no address the scene loader would follow. */
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' && value.length <= LIMITS.text && !value.includes('::') ? value : undefined);

function plainValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'boolean' || finite(value)) return value;
  return typeof value === 'string' && value.length <= LIMITS.text && !value.includes(PICTURE) ? value : undefined;
}

/** A name for display. The engine reads one that holds `Image::` as an address, so that is taken out. */
function safeName(value: unknown): string {
  const name = typeof value === 'string' ? plainLine(value).slice(0, LIMITS.text) : '';
  return name.includes(PICTURE) ? 'Picture' : name;
}

/** An `Image::` token whose address is on ArtCraft's own media hosts. */
function isHostedPicture(token: string): boolean {
  const address = token.slice(PICTURE.length);
  if (address.length > 2048 || address.includes(PICTURE)) return false;
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '' && PICTURE_HOSTS.has(url.hostname) && url.href === address;
  } catch {
    return false;
  }
}
const PICTURE_HOSTS = new Set(HOSTED_MEDIA_HOSTS.filter((host) => !/^(?:api|upload|studio)\./.test(host)));

type Vector = { x: number; y: number; z: number };

function vector(value: unknown): Vector | undefined {
  if (!isRecord(value)) return undefined;
  const { x, y, z } = value;
  return finite(x) && finite(y) && finite(z) ? { x, y, z } : undefined;
}

/** A rotation: `{x, y, z}`, or as `JSON.stringify` writes a three.js Euler (`_x`, `_y`, `_z`, always `XYZ` here). */
function euler(value: unknown): Vector | undefined {
  return isRecord(value) && '_x' in value ? vector({ x: value['_x'], y: value['_y'], z: value['_z'] }) : vector(value);
}

function easing(value: unknown): Json | undefined {
  if (!isRecord(value)) return undefined;
  const { p1x, p1y, p2x, p2y } = value;
  return finite(p1x) && finite(p1y) && finite(p2x) && finite(p2y) ? { p1x, p1y, p2x, p2y } : undefined;
}
