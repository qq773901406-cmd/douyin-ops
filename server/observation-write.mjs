// A rename may have succeeded before a later file-handle/lock operation
// reported an error. This is only for already observed, local results. Never
// infer permission to start an action from a read-back or replay the callback.
export async function saveObservationResult(store, change, verify) {
  let planned;
  try {
    return await store.update(async value => {
      const result = await change(value);
      planned = { value, result };
      return result;
    });
  } catch (failure) {
    if (!planned || typeof store.read !== 'function') throw failure;
    let saved, expected;
    try {
      saved = await store.read();
      expected = JSON.stringify(planned.value, null, 2);
    } catch { throw failure; }
    // Use the complete on-disk document. Matching only the sequence or the
    // observation timestamp would also accept a different concurrent write.
    if (typeof saved?.raw !== 'string' || saved.raw !== expected) throw failure;
    await verify?.();
    return { ...saved, result: planned.result };
  }
}
