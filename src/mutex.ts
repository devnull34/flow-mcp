// One Flow tab, many callers: queued jobs, flow_assets, a character build, Studio's own polling. Two of them driving the
// page at once click under each other, so everything that touches the tab goes through one of these.
export class BusyError extends Error {
  readonly code = "BUSY";
  constructor(readonly running_tool: string) {
    super(`BUSY: ${running_tool} is using the Flow tab. Nothing was done. Wait for it to finish (flow_wait for a job), then call again.`);
  }
}

export class NamedMutex {
  private holder?: string;
  private waiting: { name: string; go: () => void }[] = [];

  get free(): boolean {
    return this.holder === undefined;
  }

  get running(): string | undefined {
    return this.holder;
  }

  // Waits its turn, first come first served.
  async run<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.free) this.holder = name;
    else await new Promise<void>((go) => this.waiting.push({ name, go }));
    try {
      return await fn();
    } finally {
      // Handed straight to the next in line, so a tryRun can never slip in between.
      const next = this.waiting.shift();
      this.holder = next?.name;
      next?.go();
    }
  }

  // Runs now or throws BusyError.
  async tryRun<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.holder !== undefined) throw new BusyError(this.holder);
    return this.run(name, fn);
  }
}
