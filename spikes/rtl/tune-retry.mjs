import { describeError } from './probe.mjs';

export async function tuneWithRetry(tune, recordFailure, delay = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 1; ; attempt++) {
    try {
      return { actualHz: await tune(), attempts: attempt };
    } catch (error) {
      const text = describeError(error);
      const retryable = error === -9 || error?.code === -9 || /(?:\b(?:error(?: code)?|code)\s*[:=]?\s*|^)-9\b|NetworkError.*controlTransferOut.*transfer error/i.test(text);
      const retrying = retryable && attempt <= 3;
      recordFailure({ attempt, error: text, retrying });
      if (!retrying) throw error;
      await delay(150);
    }
  }
}
