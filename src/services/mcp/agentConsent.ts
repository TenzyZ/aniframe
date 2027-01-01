/**
 * Questions an agent puts to the artist before a picture or video goes beside the canvas. The
 * bytes stay with the question, so what the artist approves is exactly what is added.
 *
 * Imports no session code: the tool catalog imports this, and the session imports the catalog.
 * `AgentConsentCard` watches the session and calls `dropRevoked`.
 */
import { createStore } from '../../stores/createStore';

export interface ConsentQuestion {
  /** The same picture or video, asked again. */
  key: string;
  kind: 'picture' | 'video';
  name: string;
  folder?: string;
  thumbnail?: string;
  /** Access was turned off, or the tab of a one-time grant ended. */
  isRevoked(): boolean;
  /** Adds it from the kept bytes and returns the new item's ID. */
  accept(): string;
}

export type ConsentAnswer =
  | { state: 'allowed'; id: string }
  | { state: 'refused' }
  | { state: 'pending' }
  | { state: 'dropped' };

export const MAX_QUESTIONS = 3;
export const CONSENT_WAIT_MS = 15_000;
export const QUEUE_FULL = 'The artist already has 3 questions waiting. Try again after they answer. Nothing was added.';

export const useAgentConsentStore = createStore<{ queue: ConsentQuestion[] }>(() => ({ queue: [] }));

/** Both last until Aniframe closes, so turning access off and on cannot ask a refused thing again. */
const refused = new Set<string>();
const allowed = new Map<string, string>();
const waiters = new Map<string, Set<(answer: ConsentAnswer) => void>>();

const find = (key: string) => useAgentConsentStore.getState().queue.find((q) => q.key === key);

function settle(key: string, answer: ConsentAnswer): void {
  useAgentConsentStore.setState((s) => ({ queue: s.queue.filter((q) => q.key !== key) }));
  for (const done of waiters.get(key) ?? []) done(answer);
  waiters.delete(key);
}

/** Forgets every question whose access has ended, and the bytes it kept. */
export function dropRevoked(): void {
  for (const question of useAgentConsentStore.getState().queue) {
    if (question.isRevoked()) settle(question.key, { state: 'dropped' });
  }
}

/** What is already known about this key, or null when it has not been asked. */
export function consentFor(key: string): ConsentAnswer | null {
  dropRevoked();
  if (refused.has(key)) return { state: 'refused' };
  if (find(key)) return { state: 'pending' };
  const id = allowed.get(key);
  return id === undefined ? null : { state: 'allowed', id };
}

/** The item an answer added is gone again, so the same thing may be asked anew. */
export function forgetAllowed(key: string): void {
  allowed.delete(key);
}

/** Whether another question fits. Asked before a large file is read. */
export function hasRoomToAsk(): boolean {
  dropRevoked();
  return useAgentConsentStore.getState().queue.length < MAX_QUESTIONS;
}

export function askArtist(question: ConsentQuestion): void {
  if (find(question.key)) return;
  useAgentConsentStore.setState((s) => ({ queue: [...s.queue, question] }));
}

export function answerConsent(key: string, allow: boolean): void {
  const question = find(key);
  if (!question) return;
  if (question.isRevoked()) return settle(key, { state: 'dropped' });
  if (!allow) {
    refused.add(key);
    return settle(key, { state: 'refused' });
  }
  const id = question.accept();
  allowed.set(key, id);
  settle(key, { state: 'allowed', id });
}

/** The artist's answer, or `pending` after `ms`. */
export function waitForArtist(key: string, ms = CONSENT_WAIT_MS): Promise<ConsentAnswer> {
  if (!find(key)) return Promise.resolve(consentFor(key) ?? { state: 'dropped' });
  return new Promise((resolve) => {
    const set = waiters.get(key) ?? new Set();
    waiters.set(key, set);
    const done = (answer: ConsentAnswer) => {
      clearTimeout(timer);
      set.delete(done);
      resolve(answer);
    };
    const timer = setTimeout(() => done({ state: 'pending' }), ms);
    set.add(done);
  });
}

/** For tests: as after a fresh start. */
export function resetConsent(): void {
  for (const { key } of useAgentConsentStore.getState().queue) settle(key, { state: 'dropped' });
  refused.clear();
  allowed.clear();
}
