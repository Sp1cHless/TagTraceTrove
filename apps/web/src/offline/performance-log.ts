// Session only. Never capture request bodies, URLs, entry IDs or error messages.
type Operation = 'snapshot' | 'entry' | 'projection' | 'gallery' | 'queryApi' | 'detailApi' | 'probeApi' | 'otherApi';
type Sample = { operation: Operation; startedAt: number; outcome: string; totalMs: number;
  phasesMs: Record<string, number>; pages: number; lastPhase: string };
const recent: Sample[] = [];
export function recordSample(sample: Sample) {
  recent.push(sample);
  if (recent.length > 100) recent.shift();
}
const ms = (duration: number) => Math.round(duration * 10) / 10;

export function performanceReport() {
  const samples = recent.slice();
  const groups = new Map(samples.map(row => [row.operation + '/' + row.outcome, row] as const));
  const summary = [...groups.values()].map(({ operation, outcome }) => {
    const times = samples.filter(row => row.operation === operation && row.outcome === outcome)
      .map(row => row.totalMs).sort((a,b) => a-b);
    const percentile = (p: number) => times[Math.ceil(times.length * p) - 1]!;
    return { operation, outcome, count: times.length, p50Ms: percentile(.5), p95Ms: percentile(.95),
      maxMs: percentile(1), over1s: times.filter(t => t > 1000).length };
  });
  return { summary, samples };
}

export function startTrace(operation: Operation, initial: string) {
  const startedAt = Date.now();
  const start = performance.now();
  let last = start;
  let phase = initial;
  let pages = 0;
  const durations: Record<string, number> = {};
  function step(next: string) {
    const now = performance.now();
    durations[phase] = (durations[phase] ?? 0) + now - last;
    last = now;
    phase = next;
  }
  return {
    step,
    page() { pages++; step('blockRequest'); },
    finish(outcome: string) {
      const lastPhase = phase;
      step('end');
      const phasesMs = Object.fromEntries(Object.entries(durations).map(([key, value]) => [key, ms(value)]));
      recordSample({ operation, startedAt, outcome, totalMs: ms(last - start), phasesMs, pages, lastPhase });
    },
  };
}
export type PerformanceTrace = ReturnType<typeof startTrace>;
