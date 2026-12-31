import { Store, type Job } from './store.ts';

export type ProviderResult = { output: string } | { error: string; retryable: boolean };
export type Provider = (job: Job) => Promise<ProviderResult>;

// Deterministic adapter: never sends data to an AI service or publishes content.
export const mockProvider: Provider = async job => {
  if (job.scenario === 'permanent') return { error: 'Provider rejected input', retryable: false };
  if (job.scenario === 'transient' && job.attempts === 1) return { error: 'Simulated provider unavailable', retryable: true };
  return { output: JSON.stringify({ headline: 'Campaign draft', summary: job.prompt, tags: ['demo','mock-provider'] }) };
};
export async function tick(store: Store, provider = mockProvider) {
  store.recover();
  const job = store.claim();
  if (!job) return false;
  let result: ProviderResult;
  try {
    result = await provider(job);
    if ('output' in result) {
      const parsed = JSON.parse(result.output);
      if (!parsed || typeof parsed.headline !== 'string' || typeof parsed.summary !== 'string' ||
          !Array.isArray(parsed.tags) || !parsed.tags.every((tag: unknown) => typeof tag === 'string')) {
        result = { error: 'Invalid structured output', retryable: false };
      }
    }
  } catch {
    result = { error: 'Provider threw an error or returned malformed JSON', retryable: true };
  }
  store.finish(job,result);
  return true;
}
