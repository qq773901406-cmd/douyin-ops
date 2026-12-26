// Losing the acknowledgement of an execution claim must never start work.
// If the exact transaction reached disk and this process still holds the
// publisher lease, close that untouched claim instead of leaving it running.
// Keep the original failure visible even when cleanup succeeds.
export async function claimPublication(store, claim, { revision, verify, interrupt }) {
  let planned;
  try {
    return await store.update(async state => {
      const target = await claim(state);
      if (target) planned = { state, target };
      return target;
    }, revision);
  } catch (failure) {
    if (!planned) throw failure;
    let saved;
    try { saved = await store.read(); } catch { throw failure; }
    if (!saved?.revision || typeof saved.raw !== 'string' || saved.raw !== JSON.stringify(planned.state, null, 2))
      throw failure;
    await store.update(async state => {
      await verify();
      interrupt(state, planned.target);
    }, saved.revision);
    throw failure;
  }
}
