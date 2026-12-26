// A timer belongs to exactly one start/stop cycle. In particular, a stopped
// initializer cannot install a timer after its successor has started.
const cycles = new WeakMap();

export async function startScheduler(service, { intervalMs, initialize, tick, onError }) {
  if (service.timer) return;
  const prior = cycles.get(service);
  if (prior?.starting && !prior.cancelled) return prior.starting;
  if (prior?.cancelled && (service.busy || prior.polling))
    throw Object.assign(new Error('上一次调度仍在收尾，请稍后再启动。'), { status: 409 });

  const cycle = { cancelled: false, polling: null };
  cycles.set(service, cycle);
  service.stopping = false;
  const active = () => !cycle.cancelled && !service.stopping && cycles.get(service) === cycle;
  const poll = async () => {
    if (!active() || cycle.polling || service.busy) return;
    let release;
    cycle.polling = new Promise(resolve => { release = resolve; });
    try { await tick(); }
    catch (error) { if (active()) onError(error); }
    finally { cycle.polling = null; release(); }
  };
  const start = async () => {
    // Explicit restart while an older recovery still owns a file lease.
    if (prior?.starting) await prior.starting.catch(() => {});
    if (!active()) return;
    await initialize(active);
    if (!active()) return;
    // Startup never performs a business tick or opens a browser.
    service.timer = setInterval(poll, intervalMs);
    service.timer.unref?.();
  };
  cycle.starting = start();
  try { await cycle.starting; }
  finally { cycle.starting = null; }
}

export function stopScheduler(service) {
  const cycle = cycles.get(service);
  if (cycle) cycle.cancelled = true;
  service.stopping = true;
  clearInterval(service.timer);
  service.timer = null;
  // Stop is immediate. A caller that will reuse the service can also await the
  // initializer and timer callback, including read-only polls with busy=false.
  // Any initialization failure still goes to the original start() caller.
  return Promise.allSettled([cycle?.starting, cycle?.polling]).then(() => {});
}

// Queue and daily recovery share the same publication lease. Starting both
// in parallel can make one treat this very process as a second publisher.
export async function startPublishingSchedulers({ automation, dailyProduction, douyinTracking }, stopping, log = console.error) {
  for (const [service, field, name] of [
    [automation, 'lastError', '自动发布'], [dailyProduction, 'error', '每日生产'], [douyinTracking, 'error', '抖音回采'],
  ]) {
    if (stopping()) return;
    try { await service.start(); }
    catch (error) {
      service[field] = error.message;
      log(`${name}调度未启动，${error.message}`);
    }
  }
}
