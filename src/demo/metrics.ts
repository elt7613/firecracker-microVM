import { connect } from "node:net";

export interface CounterEvent {
  boot_id: string;
  pid: number;
  counter: number;
  time: string;
}

export interface TimedEvent { receivedAt: number; event: CounterEvent; }

export interface DemoReport {
  eventsBefore: number;
  eventsAfter: number;
  longestGapMs: number;
  bootIdContinuous: boolean;
  pidContinuous: boolean;
  counterContinuous: boolean;
  passed: boolean;
}

export function analyse(before: TimedEvent[], after: TimedEvent[]): DemoReport {
  const all = [...before, ...after];
  let longestGapMs = 0;
  for (let i = 1; i < all.length; i++) {
    longestGapMs = Math.max(longestGapMs, all[i].receivedAt - all[i - 1].receivedAt);
  }

  const last = before.at(-1)?.event;
  const first = after[0]?.event;

  const bootIdContinuous = !!last && !!first && last.boot_id === first.boot_id;
  const pidContinuous = !!last && !!first && last.pid === first.pid;
  const counterContinuous = !!last && !!first && first.counter >= last.counter;

  return {
    eventsBefore: before.length,
    eventsAfter: after.length,
    longestGapMs,
    bootIdContinuous,
    pidContinuous,
    counterContinuous,
    passed: bootIdContinuous && pidContinuous && counterContinuous
      && before.length > 0 && after.length > 0,
  };
}

/**
 * ONE connection for the whole demo. It is never reopened - a reconnecting
 * client would invalidate the result, which the task README calls out
 * explicitly as not counting.
 */
export function openStream(hostPort: number, host = "127.0.0.1") {
  const events: TimedEvent[] = [];
  let closed = false;
  const sock = connect(hostPort, host);
  let buf = "";

  sock.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try { events.push({ receivedAt: Date.now(), event: JSON.parse(line) as CounterEvent }); }
      catch { /* ignore a partial frame */ }
    }
  });
  sock.on("close", () => { closed = true; });

  return {
    events,
    get connectionClosed() { return closed; },
    snapshot: () => [...events],
    close: () => sock.destroy(),
  };
}
