// AUTHORED-BY Claude Opus 5.6
/** Where a sign-in to the pod stands: what is happening, in words, and the click it needs from the person. */
export interface PodSignInStep {
  status: string;
  action?: PodStepAction | null;
}

interface PodStepAction {
  label: string;
  press(): void;
  /** It opens something else (Settings), so the dialog closes first. */
  leaves?: boolean;
}

/** What "Open from my pod" shows while no pod is connected. */
export type PodNotConnected = { connect(): void } | 'connecting' | PodSignInStep;

/** The step under way, or null where there is none to show. */
export function stepOf(state: PodNotConnected | null, waiting: string): PodSignInStep | null {
  if (state === null) return null;
  if (state === 'connecting') return { status: waiting };
  return 'status' in state ? state : null;
}

/** The person's click on the step's button. The button may go with it, so the keyboard moves to the step's words. */
export function pressStep(action: PodStepAction | null | undefined, leaveFor: (next: () => void) => void, words: HTMLElement | null): void {
  if (!action) return;
  if (action.leaves) return leaveFor(action.press);
  words?.focus();
  action.press();
}
