import { PollCheckpoint } from './poll-checkpoint.mjs';

// Remember only a negative scheduling decision and its time limit. Never
// return queued items or claims from this cache. A write, clock rollback,
// restart or crossed deadline forces an authoritative read. Limit the
// shortcut even on disks with unreliable modification timestamps.
const services = new WeakMap();
export async function idleSchedule(service, clock = Date.now) {
  const timer = service.timer;
  if (!timer || !service.store?.path) return null;
  let cycle = services.get(service);
  if (cycle?.timer !== timer || cycle.store !== service.store) {
    cycle = { timer, store: service.store, checkpoints: new PollCheckpoint({ maxAgeMs: 150000 }) };
    services.set(service, cycle);
  }
  const probe = await cycle.checkpoints.check([service.store.path]);
  const at = clock();
  if (timer !== service.timer || service.stopping || service.busy) return { skip: true };
  if (probe.value && at >= probe.value.at && at < probe.value.until) return { skip: true };
  return {
    async defer(until = Infinity) {
      if (Number.isFinite(at) && until > at && timer === service.timer && !service.stopping)
        await probe.remember({ at, until });
    }
  };
}
