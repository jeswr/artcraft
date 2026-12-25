import { describe, expect, it } from 'vitest';
import { ERROR_TEXT, noticeFor, UNSUPPORTED_TEXT } from './messages.js';
import type { PodSessionState } from './state.js';

describe('noticeFor', () => {
  const connected: PodSessionState = { kind: 'connected', webId: 'https://pod.example/me#i' };

  it('announces a connection once', () => {
    expect(noticeFor({ kind: 'signing-in', issuer: 'https://login.example' }, connected)).toMatchObject({ level: 'success' });
    // Reopening ArtCraft reconnects without a word.
    expect(noticeFor(null, connected)).toBeNull();
    expect(noticeFor({ kind: 'disconnected' }, connected)).toBeNull();
    expect(noticeFor(connected, { ...connected })).toBeNull();
  });

  it('announces a finished disconnect', () => {
    const notice = noticeFor({ kind: 'leaving', step: 'clearing' }, { kind: 'disconnected', outcome: 'disconnected' });
    expect(notice?.level).toBe('success');
    expect(notice?.message).toMatch(/^Disconnected/);
  });

  it('says plainly when the provider could not be told', () => {
    const notice = noticeFor(null, { kind: 'signed-out-locally' });
    expect(notice?.level).toBe('error');
    expect(notice?.message).toMatch(/could not be told/);
  });

  it('leaves to Settings what follows at once from a press there', () => {
    expect(noticeFor({ kind: 'disconnected' }, { kind: 'error', error: 'invalid-issuer' })).toBeNull();
  });

  it('announces an error the person may not be looking at, in its own sentence', () => {
    for (const error of ['session-ended', 'sign-in-failed', 'wipe-failed', 'request-failed'] as const) {
      const text = ERROR_TEXT[error];
      expect(noticeFor(null, { kind: 'error', error })).toEqual({ level: 'error', message: text });
    }
  });

  it('does not tell the person to try again where the app will refuse until it restarts (webview R9-3)', () => {
    for (const kind of ['connect-declined-earlier', 'connect-limit'] as const) {
      expect(ERROR_TEXT[kind]).not.toMatch(/try again/i);
      expect(ERROR_TEXT[kind]).toMatch(/quit and reopen ArtCraft/i);
    }
    expect(ERROR_TEXT['connect-declined-earlier']).toMatch(/You pressed Cancel/);
  });

  it('stays quiet for steps the person is already looking at', () => {
    expect(noticeFor(null, { kind: 'disconnected' })).toBeNull();
    expect(noticeFor(null, { kind: 'disconnected', outcome: 'declined' })).toBeNull();
    expect(noticeFor(null, { kind: 'connecting', issuer: 'https://login.example' })).toBeNull();
    expect(noticeFor(null, { kind: 'leaving', step: 'revoking' })).toBeNull();
    expect(noticeFor(null, { kind: 'unsupported', reason: 'web-locks-missing' })).toBeNull();
    expect(Object.keys(UNSUPPORTED_TEXT)).toHaveLength(6);
  });
});
