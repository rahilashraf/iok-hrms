/** Time source. Injected so tests can control time (rate-limit windows, expiry, audit). */
export abstract class Clock {
  abstract now(): Date;

  nowMs(): number {
    return this.now().getTime();
  }
}

export class SystemClock extends Clock {
  now(): Date {
    return new Date();
  }
}

/** Test clock: starts at a fixed instant and only moves when told to. */
export class ManualClock extends Clock {
  private current: number;

  constructor(start: Date | number = Date.UTC(2026, 10, 3, 12, 0, 0)) {
    super();
    this.current = typeof start === 'number' ? start : start.getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current += ms;
  }
}
