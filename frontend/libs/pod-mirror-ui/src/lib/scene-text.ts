// AUTHORED-BY Claude Opus 5.6
import type { LeftOut, OpenSceneFailure, SceneCopyFailure, SceneMirrorSummary, SceneProblem } from '@storyteller/pod-mirror';
import { describePause, noAnswerText } from './messages.js';

/** Why opening could not run: the session has ended (`sign-in`) or the code that reads could not load (`code`). */
export type PodScenesUnavailable = { ok: false; reason: 'sign-in' | 'code' };

export const SCENES_ON_POD_TEXT = {
  menu: 'Open from my pod…',
  heading: 'Open a scene from your pod',
  loading: 'Reading your scenes…',
  empty: 'No 3D scenes on your pod yet.',
  replaces: 'Opening a scene replaces what is on the stage. Save your current scene first if you want to keep it.',
  open: 'Open',
  opening: 'Opening…',
  openAnyway: 'Open anyway',
  back: 'Back',
  notConnected: 'Sign in to your pod to see your scenes.',
  connect: {
    text: 'Scenes you save to your pod open here, on any computer. A pod is online storage that belongs to you. Connect yours to see them.',
    action: 'Connect a pod',
    waiting: 'Connecting to your pod…',
  },
  openSettings: 'Open Settings',
  signIn: 'Sign in',
  anotherAddress: 'Use another address',
  tryAgain: 'Try again',
  refresh: 'Refresh',
  close: 'Close',
  how: 'How this works',
  howDetail:
    'A scene opens as a new, unsaved scene. Saving it adds a new scene to ArtCraft and to your pod; the one you opened stays as it is. Your pod holds the scene itself. Its models, pictures and animations load from ArtCraft.',
  keeps: 'The copy on your pod keeps everything.',
  notApplied: 'ArtCraft could not build this scene, and what was on the stage is gone. The copy on your pod was not changed.',
  failures: {
    forbidden: 'Your pod did not let ArtCraft read your scenes.',
    failed: 'ArtCraft could not read this from your pod.',
    gone: 'This scene is no longer on your pod.',
    pending: 'This scene is still being saved. Try again in a minute.',
    invalid: "This scene's pod copy did not pass ArtCraft's checks, so it was not opened.",
    'sign-in': 'Sign in to your pod to see your scenes.',
    code: 'Part of ArtCraft did not load. Restart ArtCraft and try again.',
  } satisfies Record<Exclude<OpenSceneFailure | PodScenesUnavailable['reason'], 'offline'>, string>,
} as const;

/** Why the scenes, or one of them, could not be read. */
export const sceneFailureText = (reason: OpenSceneFailure | PodScenesUnavailable['reason']): string => (reason === 'offline' ? noAnswerText() : SCENES_ON_POD_TEXT.failures[reason]);

/** `n` and the noun, singular for one. */
export const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What an opened scene will lack, one sentence each; empty when it is whole. `missing`: null when it could not be checked. */
export function sceneLosses({ missing, leftOut }: { missing: number | null; leftOut: LeftOut }): string[] {
  const lines: string[] = [];
  if (missing === null) lines.push('ArtCraft could not check whether you can still load its models, pictures and animations. Any that do not load will be missing.');
  else if (missing > 0) lines.push(`${count(missing, 'model, picture or animation is', 'models, pictures or animations are')} not available to this ArtCraft account and will be missing.`);
  if (leftOut.elsewhere > 0) lines.push(`${count(leftOut.elsewhere, 'picture is', 'pictures are')} from another website and will be left out.`);
  if (leftOut.invalid > 0) lines.push(`${count(leftOut.invalid, 'object', 'objects')} could not be read and will be left out.`);
  if (leftOut.settings > 0) lines.push('Parts of its animation, cameras or poses could not be read and will be left out.');
  return lines;
}

/** The choice between two versions of a scene. The one in ArtCraft is never changed by it. */
export const SCENE_VERSIONS_TEXT = {
  question: (name: string, podName?: string) => {
    const versions = podName ? `“${name}” in ArtCraft differs from “${podName}” in your pod.` : `“${name}” is different in ArtCraft and in your pod.`;
    return `${versions} “Keep both” saves the ArtCraft version as a separate scene in your pod.`;
  },
  occupied: (name: string) => `Another file is in the way of “${name}”. “Keep both” saves the scene separately and leaves that file alone.`,
  both: 'Keep both',
  replace: 'Keep the one from ArtCraft',
  leave: 'Keep the one in my pod',
  title: 'Keep the one from ArtCraft?',
  consequence: (name: string, podName?: string) => `“${name}” from ArtCraft will replace “${podName ?? name}” in your pod. You cannot undo this.`,
  leaveTitle: 'Keep the one in your pod?',
  leaveConsequence: (name: string, podName?: string) =>
    `ArtCraft keeps its version of “${name}” and your pod keeps ${podName ? `“${podName}”` : 'its own'}. If you change it again, ArtCraft asks again. To open the one in your pod, choose “Open from my pod…” in the 3D Stage.`,
  cancel: 'Cancel',
} as const;

/** Give same-title rows a stable order across refreshes. Show only the dates,
 * never the token used to break ties when two saves have the same timestamp. */
export function sceneDistinctions(problems: readonly SceneProblem[]) {
  const groups = new Map<string, SceneProblem[]>();
  const distinctions = new Map<SceneProblem, { ordinal: string; dates: string }>();
  for (const problem of problems) {
    const group = groups.get(problem.name) ?? [];
    group.push(problem);
    groups.set(problem.name, group);
  }
  const date = (time: number) => new Date(time).toLocaleString();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => (b.hostedSavedAt ?? 0) - (a.hostedSavedAt ?? 0) || a.token.localeCompare(b.token));
    group.forEach((problem, i) => {
      const ordinal = `Scene ${i + 1} of ${group.length}`;
      const dates = [
        problem.hostedSavedAt && `Saved in ArtCraft ${date(problem.hostedSavedAt)}`,
        problem.podSavedAt && `Saved in your pod ${date(problem.podSavedAt)}`,
      ].filter(Boolean).join(' · ');
      distinctions.set(problem, { ordinal, dates });
    });
  }
  return distinctions;
}

const PROBLEMS: Record<SceneCopyFailure, string> = {
  conflict: 'Your pod holds a different version. Open Settings to keep both or choose one',
  'too-large': 'It is larger than 2 MB, the most ArtCraft copies for a scene',
  'unreadable-scene': 'ArtCraft could not read the scene file',
  'missing-file': 'ArtCraft lists it, but its file could not be found yet. ArtCraft keeps checking',
  'file-unreachable': 'Its file could not be downloaded from ArtCraft. ArtCraft keeps trying',
  'unreadable-copy': 'Your pod has something in its place that ArtCraft cannot read',
  'copy-changed': 'The copy in your pod changed. Retry to check again',
  removed: 'This scene is no longer in ArtCraft',
  'both-unverified': 'ArtCraft could not verify both versions in your pod. Check the copies in the 3D Stage and choose again in Settings',
  forbidden: 'Your pod refused the write',
  'pod-full': 'Your pod is full. Free some space, then retry',
  'too-large-for-pod': 'Your pod refused it for its size',
  store: 'Your pod could not save it',
};

/** Why a scene is not on the pod as it is in ArtCraft. */
export const sceneProblemText = (reason: SceneCopyFailure): string => PROBLEMS[reason];

/** The notice after a save: what happened on the pod. The hosted save has its own. */
export function sceneSavedNotice({ name, problem, keptBoth, keptPod }: { name: string; problem: SceneCopyFailure | null; keptBoth?: true; keptPod?: true }): { level: 'success' | 'error'; message: string } {
  if (problem === 'removed') return { level: 'error', message: `“${name}” is no longer in ArtCraft.` };
  if (problem) return { level: 'error', message: `“${name}” — ${sceneProblemText(problem)}.` };
  if (keptBoth) return { level: 'success', message: `Both versions are in your pod. Open “${name}” from the 3D Stage.` };
  if (keptPod) return { level: 'success', message: `You kept the pod version of “${name}”.` };
  return { level: 'success', message: `“${name}” is also on your pod.` };
}

/** How copying scenes is going, or null when there is nothing to say. */
export function describeScenes({ paused, recheckable, saved, waiting, older, checkingName, listingIncomplete }: SceneMirrorSummary): string | null {
  const parts = [
    // Any other pause is the whole library's, and the line above says why.
    recheckable && paused !== null && describePause(paused),
    listingIncomplete && (checkingName
      ? `ArtCraft could not check all copies of “${checkingName}”. It will try again.`
      : 'ArtCraft could not check all your 3D scenes. It will try again.'),
    waiting > 0 && `${count(waiting, '3D scene is', '3D scenes are')} waiting to be saved to your pod.`,
    saved > 0 && `${count(saved, '3D scene', '3D scenes')} saved to your pod.`,
    older > 0 && `${count(older, '3D scene', '3D scenes')} from before you connected ${older === 1 ? 'is' : 'are'} not on your pod. Copying your library adds ${older === 1 ? 'it' : 'them'}.`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : null;
}
