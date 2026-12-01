// The experimental "revised" prompt. It is NOT deployed anywhere: production keeps scripts/review.mjs buildPrompt.
// The revision is a concise insertion into the existing instruction paragraph (no new review mode, no change to
// evidence or severity standards), expressed only in generic review principles.
export const ANCHOR = 'use targeted Read/Grep for relevant surrounding code or contracts.';

export const REVISION = [
  'For refactors and moves, check that observable behavior is preserved: compare old and new code (old code appears in the diff) for changed defaults, ordering, guards, state transitions, error handling and external side effects, and treat an unintended difference as a regression unless the requirements authorize it.',
  'Trace the real callers, callees, state and data contracts of changed code, in or outside the diff, far enough to establish or disprove a concrete failure rather than judging a hunk alone.',
  'For modified, removed or replaced tests, check that each still fails when the behavior it protected breaks; a loosened assertion, a vacuous check, or mocking away the behavior under test that hides a demonstrated defect is reportable under the same evidence and severity standards.',
].join(' ');

export function applyRevisedPrompt(prompt) {
  const first = prompt.indexOf(ANCHOR);
  if (first < 0 || prompt.indexOf(ANCHOR, first + 1) >= 0) throw new Error('production prompt no longer contains the unique revision anchor; update the experiment');
  const at = first + ANCHOR.length;
  return `${prompt.slice(0, at)} ${REVISION}${prompt.slice(at)}`;
}

export const promptFor = (variant, production) => {
  if (variant === 'production') return production;
  if (variant === 'revised') return applyRevisedPrompt(production);
  throw new Error(`unknown prompt variant ${variant}`);
};
