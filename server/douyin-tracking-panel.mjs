// Keep the evidence ledger available through the normal API. The workbench
// needs only the latest review, seven sample days, and the last scheduled run.
// Select fields explicitly so browser IDs and full page text stay off the UI.
const metricKeys = ['plays', 'likes', 'mComments', 'shares', 'saves', 'followers', 'completion', 'retention', 'conversion'];
const pick = (row, keys) => Object.fromEntries(keys.filter(key => row?.[key] !== undefined).map(key => [key, row[key]]));

export function trackingPanel(snapshot, targets) {
  const latest = snapshot.automaticRuns.reduce((prior, run) => !prior || prior.day < run.day ? run : prior, null);
  const current = new Map(targets.map(row => [row.ref, row]));
  return {
    view: 'panel', revision: snapshot.revision, config: snapshot.config, scheduler: snapshot.scheduler,
    automaticRuns: latest ? [pick(latest, ['day', 'status', 'startedAt', 'targetCount', 'message'])] : [],
    targets: targets.map(row => pick(row, ['ref', 'kind', 'status', 'title', 'accountId', 'submitStartedAt', 'boundWorkId', 'boundUrl', 'bindingIssue'])),
    records: snapshot.records.map(row => {
      const { ref } = row.target, target = current.get(ref);
      const base = { target: { ref }, ...pick(row, ['sequence', 'projectedSequence', 'projectionError']) };
      if (!target || target.bindingIssue || row.observation.workId !== target.boundWorkId || row.observation.accountId !== target.accountId) return base;
      return { ...base,
        ...(row.binding ? { binding: { source: row.binding.source } } : {}),
        observation: { ...pick(row.observation, ['accountId', 'workId', 'reviewState', 'observedAt']),
          metrics: pick(row.observation.metrics, metricKeys) },
        samples: row.samples.slice().sort((a, b) => b.day.localeCompare(a.day)).slice(0, 7)
          .map(sample => ({ day: sample.day, observedAt: sample.observedAt, metrics: pick(sample.metrics, metricKeys),
            metricObservedAt: pick(sample.metricObservedAt, metricKeys) })),
      };
    }),
  };
}
