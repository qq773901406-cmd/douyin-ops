// Public, browser-safe catalog for the installed official douyin-open-cli 1.0.6.
const I64 = '9223372036854775807';
const field = (name, flag, label, type = 'text', extra = {}) => ({ name, flag, label, type, ...extra });
const text = (name, flag, label, extra = {}) => field(name, flag, label, 'text', extra);
const int = (name, flag, label, extra = {}) => field(name, flag, label, 'integer', extra);
const i64 = (name, flag, label, extra = {}) => field(name, flag, label, 'int64', { min: '0', max: I64, ...extra });
const select = (name, flag, label, options, extra = {}) => field(name, flag, label, 'select', { options: options.map(([value, label]) => ({ value, label })), ...extra });
const file = (name, flag, label, kind, extra = {}) => field(name, flag, label, 'file', { kind, required: true, help: `本机绝对路径；支持${({ video: ' MP4、MOV、M4V', image: ' JPG、JPEG、PNG、WEBP', audio: ' M4A、MP3、WAV', zip: ' ZIP' })[kind]}。`, ...extra });
const count = (value = 20, max = 30) => int('count', '--count', '每页条数', { default: value, min: 1, max });
const cursor = () => i64('cursor', '--cursor', '下一页游标', { default: '0', advanced: true, help: '首次查询用 0；后续使用上一页真实返回值。每次只查询一页。' });
const extra = () => text('extra', '--extra', '业务扩展信息', { advanced: true, maxLength: 4096, help: '仅填写平台明确提供的扩展值，可留空。' });
const timeFields = (unit = '毫秒', max = I64, { zeroMeansNow = true } = {}) => [
  i64('minTime', '--min-time', `开始时间（Unix ${unit}）`, { max, advanced: true, help: '留空时不额外指定时间下界。' }),
  i64('maxTime', '--max-time', `结束时间或翻页游标（Unix ${unit}）`, { min: zeroMeansNow ? '0' : '1', max, advanced: true, help: `${zeroMeansNow ? '留空或 0 使用当前时间' : '留空使用当前时间，显式时间必须大于 0'}；翻页填写上次返回的游标。` })
];
const timePage = (options = {}) => [count(), ...timeFields('毫秒', I64, options), extra()];
const videoId = () => i64('videoId', '--video-id', '作品 ID', { required: true, min: '1', help: '填写已查询到或明确提供的作品 ID，不是上传后的媒体 ID。' });
const commentId = () => i64('commentId', '--comment-id', '父评论 ID', { required: true, min: '1' });
const commentPage = () => [int('pageSize', '--page-size', '每页条数', { default: 20, min: 1, max: 50 }), i64('pageToken', '--page-token', '下一页游标', { default: '0', advanced: true })];
const searchPage = () => [text('keyword', '--keyword', '关键词', { required: true, maxLength: 1000 }), count(5, 2147483647), cursor(), text('searchId', '--search-id', '搜索会话标识', { advanced: true, help: '翻页时填写第一页返回的搜索标识。' })];
const sort = () => select('sortType', '--sort-type', '排序方式', [['0', '综合排序'], ['1', '点赞最多'], ['2', '最新发布']], { default: '0' });
const window = () => select('publishTime', '--publish-time', '发布时间', [['0', '不限'], ['1', '一天内'], ['7', '七天内'], ['180', '半年内']], { default: '0' });
const scene = () => select('bizId', '--biz-id', '生效场景', [['comment', '作品评论区'], ['format', 'AI 聊天'], ['im_doppe_single_chat', '私聊']], { required: true });
const runtime = () => select('runtime', '--is-douyin-cli-external-biz-id', '运行方式', [['internal', '官方托管'], ['external', '自己写代码定制']], { required: true, help: '自己写代码定制需先上传并成功部署代码。' });
const profile = (required = true) => field('profile', '--profile', '分身人设', 'textarea', { required, maxLength: 20000, help: required ? '填写本次确认的完整人设。' : '留空时按已发布视频异步生成，通常需要几分钟。' });
const action = (id, category, label, description, fields = [], options = {}) => ({ id, category, label, description, write: false, command: id.split('.'), fields, confirmationFlag: null, ...options });
const write = (id, category, label, description, fields = [], options = {}) => action(id, category, label, description, fields, { write: true, confirmationFlag: '--yes', ...options });
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };

export const DOUYIN_CLI_CATEGORIES = freeze([
  { id: 'user', label: '账号与关系', description: '扫码授权、个人资料、关注关系及收藏点赞。' },
  { id: 'video', label: '作品与投稿', description: '查询作品、提取文案、上传素材和正式投稿。' },
  { id: 'search', label: '内容搜索', description: '综合、视频、图文、用户及以图搜索。' },
  { id: 'comment', label: '评论互动', description: '查询评论与回复，确认内容后发送。' },
  { id: 'history', label: '观看与互动记录', description: '按范围查询当前授权账号的个人记录。' },
  { id: 'avatar', label: 'AI 分身 · 官方托管', description: '创建分身、设置人设和音色、管理生效场景。' },
  { id: 'high-code-avatar', label: 'AI 分身 · 自己写代码', description: '取得代码模板、上传 ZIP、发布和查询部署进度。' },
  { id: 'system', label: '工具与帮助', description: '官方命令帮助、版本和更新。' }
]);

const actions = [
  action('auth.login', 'user', '扫码授权', '使用现有账号面板完成二维码授权。', [], { existingPanel: true }),
  action('auth.status', 'user', '授权状态', '使用现有账号面板查看登录与权限状态。', [], { existingPanel: true }),
  write('auth.logout', 'user', '退出授权账号', '清除本机 CLI 登录状态；需要重新扫码才能继续查询。', [], { confirmationFlag: null }),
  action('user.profile', 'user', '个人资料', '查询当前授权账号的昵称、抖音号及头像。', [extra()]),
  action('user.likes', 'user', '点赞作品', '查询当前账号点赞的作品，每次一页。', timePage()),
  action('user.favorites', 'user', '收藏作品', '查询当前账号收藏的作品，每次一页。', timePage(), { notes: ['时间单位以当前官方接口实际返回为准，翻页请原样使用返回游标。'] }),
  action('user.mutuals', 'user', '互关列表', '查询当前账号互相关注的用户。', [count(5, 100000000), i64('offset', '--offset', '下一页偏移量', { default: '0', advanced: true })]),
  action('user.following', 'user', '关注列表', '查询当前账号关注的用户，不订阅通知。', [i64('count', '--count', '每页条数', { default: '5', min: '1' }), ...timeFields('秒', '9223372036854775806'), extra()]),
  action('user.follower-count', 'user', '粉丝数量', '查询当前粉丝总数，不提供历史趋势。'),
  action('video.list', 'video', '我的作品', '查询当前账号的作品，每次一页。', timePage({ zeroMeansNow: false })),
  action('video.get', 'video', '作品详情', '使用真实作品 ID 查询详细信息。', [videoId()]),
  action('video.text', 'video', '提取作品文案', '通过官方接口读取作品文本。', [videoId()]),
  action('video.parse', 'video', '解析作品文案（别名）', '与“提取作品文案”调用相同能力，不是本地解析。', [videoId()], { aliasOf: 'video.text' }),
  write('video.upload', 'video', '上传视频素材', '上传后取得媒体 ID，上传成功不代表已投稿。', [file('file', '--file', '视频文件', 'video'), int('retries', '--retries', '传输前重试次数', { default: 2, min: 0, max: 3, advanced: true })]),
  write('video.upload-image', 'video', '上传封面图片', '上传图片取得封面 ID，供已上传视频投稿使用。', [file('file', '--file', '封面图片', 'image', { maxBytes: 300 * 1024 * 1024 })]),
  write('video.publish', 'video', '提交视频投稿', '准备完整方案并确认账号、素材和文案后投稿。', [
    file('file', '--file', '视频文件（与媒体 ID 二选一）', 'video', { required: false }),
    text('videoId', '--video-id', '已上传的媒体 ID', { maxLength: 4096, help: '使用上传返回的加密媒体 ID；与视频文件二选一。' }),
    field('title', '--title', '最终完整文案', 'textarea', { required: true, maxLength: 1000 }),
    select('privateStatus', null, '可见范围', [['0', '全部人'], ['1', '仅自己'], ['2', '好友']], { advanced: true, help: '自定义可见范围需使用已上传的媒体 ID；留空时由官方接口默认处理。' }),
    text('coverImageId', null, '自定义封面 ID', { advanced: true, help: '只接受上传封面返回的 image_id；需使用已上传媒体 ID。' }),
    field('coverTime', null, '封面帧时间（秒）', 'number', { min: 0, max: 86400, advanced: true }),
    select('downloadType', null, '允许下载', [['0', '允许'], ['1', '不允许']], { advanced: true }),
    int('retries', '--retries', '传输前重试次数', { min: 0, max: 3, advanced: true })
  ], { notes: ['投稿受理不等于审核通过或公开可见；结果不确定时先查询作品，不自动重复提交。', '自定义封面或可见范围时，先单独上传视频，再使用媒体 ID 投稿。'] }),
  action('search.all', 'search', '综合搜索', '按关键词查询综合结果，每次一页。', [...searchPage(), sort(), window(), select('duration', '--duration', '视频时长', [['', '不限'], ['0', '一分钟内'], ['1~5', '一至五分钟'], ['5~10000', '五分钟以上']], { default: '' })]),
  action('search.video', 'search', '搜索视频', '按关键词查询视频，每次一页。', [...searchPage(), sort(), window()]),
  action('search.image-text', 'search', '搜索图文', '固定查询图文作品，每次一页。', [...searchPage(), sort()]),
  action('search.users', 'search', '搜索用户', '按关键词搜索用户，每次一页。', [...searchPage(), text('filter', '--filter', '平台筛选表达式', { advanced: true, maxLength: 4096, help: '仅填写平台已定义的筛选值，留空即可。' })]),
  action('search.vision', 'search', '以图搜索', '上传选定图片进行搜索；需要真实移动设备信息。', [file('image', '--image', '查询图片', 'image', { maxBytes: 5 * 1024 * 1024 }), field('deviceContext', '--device-context', '真实移动设备信息（JSON）', 'json', { required: true, advanced: true, schema: 'vision-device', help: '仅接受官方公开的移动设备字段，不接受账号、票据或任意请求参数。请使用真实设备信息。' })], { transmitsFile: true, notes: ['图片会发送到官方搜索接口。此功能需要真实移动设备信息，不能用虚构值或电脑设备信息代替。'] }),
  action('comment.list', 'comment', '作品评论', '查询指定作品的一级评论。', [videoId(), ...commentPage()]),
  action('comment.reply-list', 'comment', '评论回复列表', '查询指定父评论的回复。', [videoId(), commentId(), ...commentPage()]),
  write('comment.create', 'comment', '发表评论', '核实作品和最终正文后提交一级评论。', [videoId(), field('text', '--text', '最终评论正文', 'textarea', { required: true, maxLength: 10000 })]),
  write('comment.reply', 'comment', '回复评论', '核实作品、父评论和最终正文后提交回复。', [videoId(), commentId(), field('text', '--text', '最终回复正文', 'textarea', { required: true, maxLength: 10000 })]),
  action('history.video', 'history', '视频观看记录', '查询当前账号的视频观看历史，每次一页。', timePage()),
  action('history.live', 'history', '直播观看记录', '查询当前账号的直播观看历史，每次一页。', [count(20, 20), cursor()]),
  ...['comment', 'search'].map(kind => action(`history.${kind}`, 'history', kind === 'comment' ? '评论历史' : '搜索历史', kind === 'comment' ? '查询指定时间范围内的评论记录。' : '查询指定时间范围内的搜索词。', [count(20, 2147483647), i64('startTime', '--start-time', kind === 'search' ? '开始时间（Unix 秒）' : '开始时间（官方原值）', { required: true }), i64('endTime', '--end-time', kind === 'search' ? '结束时间（Unix 秒）' : '结束时间（官方原值）', { required: true })], { notes: kind === 'comment' ? ['官方尚未确认此接口时间单位，请使用已核实的接口时间值，不要自行假定秒或毫秒。'] : ['只读取指定范围，不自动导出完整历史。'] })),
  write('avatar.create', 'avatar', '创建 AI 分身', '先核对当前账号是否已有分身；不填人设时按作品异步生成。', [profile(false)], { notes: ['创建分身需要几分钟，请稍等。已有分身时应直接复用。', '创建确认不能替代法律协议同意。'] }),
  write('avatar.agreement.confirm', 'avatar', '同意分身服务协议', '阅读服务端返回的协议后，单独确认当前账号同意。', [text('agreementUrl', null, '本次服务端返回的协议链接', { required: true, format: 'https-url', maxLength: 16384, localOnly: true }), field('agreementRead', null, '我已打开并阅读上述协议', 'boolean', { required: true, localOnly: true }), field('agreed', '--agreed', '我明确同意本次展示的法律协议', 'boolean', { required: true })], { requiresAgreement: true, notes: ['先打开当前账号创建回执中的平台协议，确认阅读后填入该链接；准备方案不会自动获取或同意协议。'] }),
  action('avatar.biz.list', 'avatar', '已开通场景', '查看评论、AI 聊天、私聊及各自的运行方式。'),
  write('avatar.biz.activate', 'avatar', '开通场景', '选择要开通的场景及运行方式。', [scene(), runtime(), field('disableAvatarEntry', '--disable-avatar-entry', '隐藏 AI 聊天入口', 'boolean', { advanced: true, help: '仅用于 AI 聊天场景。' })]),
  write('avatar.biz.runtime.update', 'avatar', '切换场景运行方式', '切换已开通场景的运行方式，保留其开通状态。', [scene(), runtime()]),
  write('avatar.biz.close', 'avatar', '关闭场景', '停止所选场景的分身自动响应。', [scene()]),
  action('avatar.profile.get', 'avatar', '查看分身人设', '查看官方托管场景使用的在线人设。'),
  write('avatar.profile.update', 'avatar', '修改分身人设', '更新官方托管场景的人设，不改动自建代码。', [profile()]),
  action('avatar.voice.config', 'avatar', '获取录音文案', '获取创建音色需要朗读的文案。'),
  write('avatar.voice.create', 'avatar', '创建或替换音色', '上传本人授权的录音并异步生成音色。', [file('audioFile', '--audio-data', '录音文件', 'audio', { maxBytes: 8 * 1024 * 1024 }), select('audioFormat', '--audio-format', '录音真实格式', [['m4a', 'M4A'], ['mp3', 'MP3'], ['wav', 'WAV']], { required: true }), field('audioText', '--audio-text', '本次实际朗读的文案', 'textarea', { maxLength: 20000 })], { notes: ['录音格式须与文件一致；成功受理后通过音色状态查询进度。'] }),
  action('avatar.voice.query', 'avatar', '音色生成状态', '查询音色是否已生成，不自动试听或重复创建。'),
  action('avatar.voice.preview', 'avatar', '试听分身音色', '按你的请求生成试听音频，需已有可用音色。', [field('input', '--input', '试听文案', 'textarea', { maxLength: 500, help: '留空使用官方默认文案。' })]),
  action('high-code-avatar.get', 'high-code-avatar', '模板与已发布代码', '获取官方模板、已有代码包及最近发布信息。'),
  write('high-code-avatar.code.upload', 'high-code-avatar', '上传自建代码包', '上传构建完成的 ZIP，不执行包内代码，不自动发布。', [file('file', '--file', '代码 ZIP 文件', 'zip', { maxBytes: 20 * 1024 * 1024 })]),
  write('high-code-avatar.publish.start', 'high-code-avatar', '发布自建代码', '使用上传或查询返回的真实代码包地址发起部署。', [text('codeArtifactUrl', '--code-artifact-url', '代码包地址', { required: true, maxLength: 16384, format: 'https-url', sensitive: true, help: '粘贴官方上传或查询返回的完整有效地址。' })], { notes: ['发起成功仅代表受理；部署完成后再切换场景到自建代码。'] }),
  action('high-code-avatar.publish.status', 'high-code-avatar', '查询部署进度', '查询当前账号最近一次发布的部署状态。'),
  action('self.check', 'system', '检查工具更新', '检查官方 CLI 更新，不安装。', [], { command: ['self', 'update'], fixedArgs: ['--check'], jsonOutput: false, requiresAuth: false }),
  write('self.update', 'system', '更新官方 CLI', '安装官方工具的最新版本。', [], { confirmationFlag: null, unsupportedOn: ['win32'], unsupportedReason: '官方 CLI 暂不支持在 Windows 内自更新，请使用官方安装脚本更新。', jsonOutput: false, requiresAuth: false }),
  action('version', 'system', '查看工具版本', '显示当前实际安装的官方 CLI 版本。', [], { command: ['--version'], jsonOutput: false, requiresAuth: false }),
  action('help', 'system', '官方命令帮助', '查看固定命令目录中的官方帮助。', [], { command: ['--help'], jsonOutput: false, requiresAuth: false })
];
actions.find(item => item.id === 'help').fields = [select('topic', null, '帮助主题', [['', '全部命令'], ...actions.filter(item => !['help', 'version', 'self.check'].includes(item.id)).map(item => [item.id, item.label])], { default: '' })];
export const DOUYIN_CLI_ACTIONS = freeze(actions);
const actionMap = new Map(DOUYIN_CLI_ACTIONS.map(item => [item.id, item]));
export const getDouyinCliAction = id => typeof id === 'string' ? actionMap.get(id) : undefined;
