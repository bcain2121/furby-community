import { z } from 'zod';

export const EXECUTION_PHASE_LIMITS = Object.freeze({
  load: 30_000,
  bind: 30_000,
  hook: 30_000,
  tool: 180_000,
  model: 300_000,
  shutdown: 10_000,
});
export type ExecutionPhase = keyof typeof EXECUTION_PHASE_LIMITS;
export type ExecutionPhaseLimits = Partial<Record<ExecutionPhase, number>>;
const operation = z.enum(['hook', 'tool', 'model']);
export const executionPhaseSchema = z.discriminatedUnion('kind', [
  z
    .object({
      jobId: z.uuid(),
      kind: z.literal('lifecycle'),
      phase: z.enum(['bind', 'running', 'shutdown', 'finished']),
    })
    .strict(),
  z
    .object({
      jobId: z.uuid(),
      kind: z.literal('begin'),
      sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      phase: operation,
    })
    .strict(),
  z
    .object({
      jobId: z.uuid(),
      kind: z.literal('finish'),
      sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
]);
export type ExecutionPhaseRequest = z.infer<typeof executionPhaseSchema>;
type Clock = { phase: ExecutionPhase; remaining: number; started: number; timer?: NodeJS.Timeout };

/** Parent-owned wall clocks. Child progress cannot renew an operation or an absolute run deadline. */
export class ExecutionPhases {
  private state: 'load' | 'bind' | 'running' | 'shutdown' | 'finished' = 'load';
  private lifecycle?: Clock;
  private readonly active = new Map<number, Clock>();
  private permissionWaits = 0;
  private readonly limits: Record<ExecutionPhase, number>;
  private sequence = 0;
  private ended = false;
  failure?: Error;
  constructor(
    private readonly jobId: string,
    limits: ExecutionPhaseLimits,
    private readonly expired: (error: Error) => void,
  ) {
    this.limits = { ...EXECUTION_PHASE_LIMITS, ...limits };
    for (const value of Object.values(this.limits))
      if (!Number.isInteger(value) || value < 10 || value > 3_600_000)
        throw Error('Execution phase deadlines must be 10 through 3600000 milliseconds');
    this.lifecycle = this.timer('load');
  }
  private timer(phase: ExecutionPhase) {
    const clock: Clock = { phase, remaining: this.limits[phase], started: 0 };
    this.start(clock);
    return clock;
  }
  private start(clock: Clock) {
    if (this.ended || this.failure || this.permissionWaits) return;
    clock.started = performance.now();
    clock.timer = setTimeout(
      () => {
        if (this.ended || this.failure) return;
        this.failure = Error(
          'The isolated execution ' +
            clock.phase +
            ' exceeded its deadline; inspect retained history and receipts before retrying',
        );
        this.expired(this.failure);
      },
      Math.max(0, clock.remaining),
    );
    clock.timer.unref();
  }
  private clocks() {
    return [...(this.lifecycle ? [this.lifecycle] : []), ...this.active.values()];
  }
  /** Only a parent-owned native permission check may suspend callback time; it never renews it. */
  async permission<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.permissionWaits++) {
      for (const clock of this.clocks()) {
        if (!clock.timer) continue;
        clearTimeout(clock.timer);
        clock.timer = undefined;
        clock.remaining -= performance.now() - clock.started;
      }
    }
    try {
      return await operation();
    } finally {
      if (!--this.permissionWaits) for (const clock of this.clocks()) this.start(clock);
    }
  }
  request(raw: unknown) {
    const input = executionPhaseSchema.parse(raw);
    if (this.ended || this.failure || input.jobId !== this.jobId)
      throw Error('This execution phase no longer owns an active job');
    if (input.kind === 'lifecycle') {
      const next = input.phase;
      if (!(
        (this.state === 'load' && next === 'bind') ||
        (this.state === 'bind' && next === 'running') ||
        (['load', 'bind', 'running'].includes(this.state) && next === 'shutdown') ||
        (this.state === 'shutdown' && next === 'finished' && !this.active.size)
      ))
        throw Error('The execution lifecycle cannot be renewed or reordered');
      clearTimeout(this.lifecycle?.timer);
      this.state = next;
      this.lifecycle = next === 'bind' || next === 'shutdown' ? this.timer(next) : undefined;
    } else if (input.kind === 'begin') {
      if (
        this.state === 'finished' ||
        input.sequence !== this.sequence + 1 ||
        this.active.size >= 32
      )
        throw Error('The execution operation identity is stale or its limit was reached');
      this.sequence = input.sequence;
      this.active.set(input.sequence, this.timer(input.phase));
    } else {
      const timer = this.active.get(input.sequence);
      if (!timer) throw Error('This execution operation already ended or was never admitted');
      clearTimeout(timer.timer);
      this.active.delete(input.sequence);
    }
    return { accepted: true as const };
  }
  assertFinished() {
    if (this.failure) throw this.failure;
    if (this.ended || this.state !== 'finished' || this.active.size)
      throw Error('The native execution phases did not finish');
  }
  close() {
    this.ended = true;
    clearTimeout(this.lifecycle?.timer);
    for (const timer of this.active.values()) clearTimeout(timer.timer);
    this.active.clear();
  }
}
