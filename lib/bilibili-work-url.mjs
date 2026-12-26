// One public identifier for the submission ledger, visible DOM and replay.
// Never follow an arbitrary redirect or preserve share parameters in a receipt.
export function bilibiliWorkURL(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'www.bilibili.com' || url.port || url.username || url.password) return null;
  const bvid = url.pathname.match(/^\/video\/(BV[A-Za-z0-9]{10})\/?$/)?.[1];
  const query = url.searchParams.getAll('bvid');
  if (!bvid || query.length > 1 || query.length === 1 && query[0] !== bvid) return null;
  return { bvid, url: `https://www.bilibili.com/video/${bvid}/` };
}
