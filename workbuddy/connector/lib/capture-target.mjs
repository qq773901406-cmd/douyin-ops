// Shared by the local forms, connector and browser reader. Validating an
// address never navigates, resolves DNS or creates a capture job.
const invalid = (message, code = 'INVALID_URL') => Object.assign(new Error(message), { status: 400, code });
const publicHosts = new Set(['www.douyin.com', 'douyin.com']);
export const captureHints = Object.freeze({
  currentVideo: '请填写单条作品地址，例如 https://www.douyin.com/video/作品编号',
  creatorMetrics: '请填写创作者中心的作品管理页 https://creator.douyin.com/creator-micro/content/manage',
  account: '请填写抖音账号主页 https://www.douyin.com/user/用户标识，或创作者中心首页。'
});

export function captureTarget(value, extractor) {
  let url;
  try {
    if (typeof value === 'string' && value.length <= 4096 && !/\p{Cc}/u.test(value)) url = new URL(value);
  } catch {}
  const creator = url?.hostname === 'creator.douyin.com';
  if (!url || (!creator && !publicHosts.has(url.hostname)) || url.protocol !== 'https:' ||
      url.port || url.username || url.password || url.href.length > 4096)
    throw invalid('回采任务需要不含登录信息和自定义端口的抖音 HTTPS 地址。');
  if (typeof extractor !== 'string' || !Object.hasOwn(captureHints, extractor)) throw invalid('不支持该回采类型。', 'INVALID_INPUT');
  const modal = url.searchParams.getAll('modal_id');
  if (extractor === 'currentVideo') {
    const id = !creator && url.pathname.match(/^\/video\/(\d{1,32})\/?$/)?.[1];
    if (!id) throw invalid(captureHints.currentVideo, 'INVALID_WORK_URL');
    if (modal.length > 1 || modal.length && modal[0] !== id)
      throw invalid('页面播放器与指定作品编号不同或编号重复。', 'WORK_MISMATCH');
  } else if (extractor === 'creatorMetrics') {
    if (!creator || !/^\/creator-micro\/content\/manage\/?$/.test(url.pathname) || modal.length)
      throw invalid(captureHints.creatorMetrics);
  } else {
    const profile = creator ? /^\/creator-micro\/home\/?$/.test(url.pathname)
      : /^\/user\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname);
    if (!profile || modal.length) throw invalid(captureHints.account);
  }
  return url;
}
