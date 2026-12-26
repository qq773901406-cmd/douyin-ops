// Fail the writer after the real atomic replacement succeeds. Only one
// primary write can lose its response, never a backup or the next update.
export function loseReceipt(store, matches, afterWrite) {
  const original = store.atomicWrite.bind(store);
  let affected = 0;
  store.atomicWrite = async (path, raw, verify) => {
    await original(path, raw, verify);
    if (!affected && path === store.path && matches(JSON.parse(raw))) {
      ++affected;
      await afterWrite?.(path, raw);
      throw new Error('模拟写入成功后确认丢失');
    }
  };
  return () => affected;
}
