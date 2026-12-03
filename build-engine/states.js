/**
 * build-engine/states.js — build state machine.
 */
export const BUILD_STATES = Object.freeze([
  'queued',
  'analyzing',
  'compiling',
  'transforming',
  'packaging',
  'signing',
  'uploading',
  'deploying',
  'completed',
  'failed',
]);

export const TERMINAL_STATES = Object.freeze(['completed', 'failed', 'cancelled']);

/** @type {Record<string, string[]>} */
export const ALLOWED_TRANSITIONS = Object.freeze({
  queued: ['analyzing', 'failed', 'cancelled'],
  analyzing: ['compiling', 'failed', 'cancelled'],
  compiling: ['transforming', 'failed', 'cancelled'],
  transforming: ['packaging', 'failed', 'cancelled'],
  packaging: ['signing', 'failed', 'cancelled'],
  signing: ['uploading', 'failed', 'cancelled'],
  uploading: ['deploying', 'completed', 'failed', 'cancelled'],
  deploying: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
});

/** @param {string} from @param {string} to */
export function canTransition(from, to) {
  if (from === to) return true;
  return (ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

/** @param {string} state */
export function isTerminal(state) {
  return TERMINAL_STATES.includes(state);
}

/** @param {string} state */
export function stateIndex(state) {
  const index = BUILD_STATES.indexOf(state);
  return index === -1 ? 0 : index;
}
