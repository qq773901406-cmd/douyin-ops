// Several projections in a single read-only view use the same ledger.
// Keep the reader local to that view. Actions, media access, a final workspace
// check and every subsequent refresh must always consult the stores afresh.
export function deskReader() {
  const pending = new WeakMap();
  return (source, method = 'read') => {
    if (!source) return Promise.resolve(undefined);
    let methods = pending.get(source);
    if (!methods) pending.set(source, methods = new Map());
    if (!methods.has(method)) methods.set(method, Promise.resolve().then(() => source[method]()));
    return methods.get(method);
  };
}
