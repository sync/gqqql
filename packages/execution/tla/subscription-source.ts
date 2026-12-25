/*
 * LLP 0011. Split source opening starts with a pending resolver.
 * Publication and the start of disposal are synchronous effects.
 * Neither resolver settlement nor completion of return() is assumed.
 */
let source: 'pending' | 'ready' | 'failed' = 'pending';
let aborted = false;
let abortWon = false;
let listening = true;
let result: 'pending' | 'cancelled' | 'handed' | 'error' = 'pending';
let returns = 0;
let pulls = 0;
let disposing = false;

export const abort = () => {
  if (aborted) return;
  aborted = true;
  abortWon = source === 'pending';
  if (source === 'pending') {
    listening = false;
    result = 'cancelled';
  }
};

export const resolve = () => {
  if (source !== 'pending') return;
  source = 'ready';
  if (aborted) {
    returns += 1;
    disposing = true;
  } else {
    listening = false;
    result = 'handed';
  }
};

export const reject = () => {
  if (source !== 'pending') return;
  source = 'failed';
  if (!aborted) {
    listening = false;
    result = 'error';
  }
};

export const cleanupSettles = () => {
  if (!disposing) return;
  disposing = false;
};

/** @terminating */
export const finished = () => aborted && source !== 'pending' && !disposing;

/* @ref LLP 0023#split-source-ownership */
export const setupOutcome = () =>
  result === (abortWon ? 'cancelled' : source === 'ready' ? 'handed' : source === 'failed' ? 'error' : 'pending');

/* @ref LLP 0023#split-source-ownership */
export const watcherLifetime = () => listening === (!aborted && source === 'pending');

/* @ref LLP 0023#split-source-ownership */
export const lateDisposal = () => returns === (abortWon && source === 'ready' ? 1 : 0);

/* @ref LLP 0023#split-source-ownership */
export const noSetupPull = () => pulls === 0;
