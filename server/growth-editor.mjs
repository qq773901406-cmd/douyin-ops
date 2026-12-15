// Local planning only. Variants describe openings, never an estimate of lift.
export const petSeries = Object.freeze({
  name: '下班后，猫接管了家',
  audience: '下班想放松的养猫人',
  promise: '每集用一段猫咪小剧场，把一件下班后的烦心事变成笑点',
  topics: Object.freeze(['玄关换班', '沙发争座', '纸箱搬家', '晾衣服', '熄灯前']),
});

// These are design demonstrations for an original arcade prototype. The
// previous upload and its implementation are not inputs to these scripts.
const games = [
  ['给小球加一道瞄准线',
    '拖一下，小球还没动，弹回来的路就亮了。', '球还没发出去，怎么知道它会打中哪一块？',
    ['拖动发射方向，小球前面伸出一段虚线。', '虚线碰墙后拐了个弯，指向方块。', '松手发球！小球沿着折线反弹，击中方块。'],
    '瞄准线画到第一次反弹就停，还是再多画一次？', '瞄准线该画到第几次反弹'],
  ['最后一块砖，为什么最难打',
    '只剩最后一块砖，小球却从它旁边溜过去了。', '砖越打越少，怎么反而更难瞄准了？',
    ['刚才一整排，打偏一点也能碰到砖。', '现在两边都空了，球从空当穿过去。', '试试先碰侧墙，换个角度，正好打中！'],
    '到最后一块时，你想让它变宽一点，还是保留难度？', '最后一块砖要不要变宽'],
  ['接住小球，能不能自己选方向',
    '把挡板往左挪一点，小球反而往右飞。', '同一颗球直直落下，怎么弹出三个方向？',
    ['用挡板正中间接，球直直向上弹。', '用左边接，球飞向左上角。', '挡板往左挪，让右边接球，打中右上角的砖。'],
    '你喜欢靠接球位置改方向，还是滑动挡板给球加速？', '挡板滑得快，小球也要加速吗'],
  ['连打三块砖，奖励给谁',
    '第三块砖一碎，掉下来一颗星星。', '球打出了连击，怎么还得靠挡板领奖？',
    ['小球没落回挡板，连续碰碎三块砖。', '最后一块砖掉出一颗星，往下落。', '挡板接住星星，场上多了一颗球！'],
    '接住星星，你更想多一颗球，还是让挡板变长？', '接到星星，挡板能长多少'],
  ['两颗球掉下来，先接哪颗',
    '两颗球一左一右掉下来，挡板只有一块。', '两颗球一起往下掉，左右都想接怎么办？',
    ['左边这颗更低，先移到它下方。', '球刚弹起，立刻往右滑。', '右边这颗晚到半步，刚好蹭上挡板。'],
    '多球模式要用两种颜色，还是给先落下的球加光圈？', '用颜色能看清哪颗球先落下吗'],
  ['只剩一次机会，要不要慢下来',
    '最后一颗球冲向角落，时间忽然慢了下来。', '只剩一次机会，你想让游戏帮你一把吗？',
    ['球快落到底边，挡板还在另一侧。', '试着把最后一小段下落放慢。', '挡板赶上了！球弹起后恢复原速。'],
    '慢动作该自动触发，还是留个按钮让你自己按？', '最后一次慢动作该谁来开'],
].map(([title,A,B,beats,question,sequel]) => ({
  title,A,B,beats,question,sequel,
  direction:'用原创街机弹球游戏《星光反弹》演示玩法设计。' + beats.join('') +
    '用玩家看得见的动作解释变化。不要声称接续旧视频源码、已经上线或测得效果，不写开发耗时。',
}));

export const gameSeries = Object.freeze({
  name:'下班后做个小游戏',
  audience:'喜欢玩小游戏、好奇 AI 怎么把点子变成玩法的人',
  promise:'每集用 AI 试做《星光反弹》的一处玩法，让玩家决定后续怎么改',
  topics:Object.freeze(games.map(game=>game.title)),
});

// One conflict, three storyboard lines and a payoff per episode. Both openings
// lead into the same story so the planned comparison only changes the opening.
const stories = [
  ['玄关换班', '橘猫收走了我的工牌',
    '我刚把工牌搁上鞋柜，一只爪子就按住了它。', '我都到家了，怎么还得打一次卡？',
    ['我往左抽，爪子往左挪。', '我小声说了一句“下班了”。', '它松开工牌，把脑袋递了过来。'], '你家猫迎接你，用头蹭还是用爪拦？'],
  ['沙发争座', '橘猫把沙发租给了我',
    '我拍了拍沙发，想让猫给我腾个座。', '家里最长的沙发，怎么只剩半个座？',
    ['它挪了一点，刚好够我坐下。', '我刚坐稳，它就爬上了我的腿。', '原来我租的是座，它租的是我。'], '你家沙发最好的位置归谁？'],
  ['纸箱搬家', '橘猫搬家只走了两步',
    '拆完快递，猫就叼着玩具鼠搬进了纸箱。', '新窝和旧窝只隔两步，猫选了哪边？',
    ['它先把玩具一件件运进纸箱。', '又回到空荡荡的猫窝踩了两脚。', '它睡旧房子，新房子给玩具住。'], '你家猫的纸箱里藏过什么？'],
  ['晾衣服', '橘猫给白衬衫签了名',
    '刚收进来的白衬衫，袖口多了一根橘毛。', '白衬衫在阳台晒了一天，怎么变橘了？',
    ['我捏走那根毛，举起来检查。', '它踮脚，认真地蹭了一下另一边。', '这回两只袖口都有签名了。'], '你穿哪件衣服最容易带走猫毛？'],
  ['熄灯前', '橘猫比我先读完了书',
    '我刚翻到第二页，猫尾巴就盖住了最后一行。', '每晚只读一页，为什么书签还会动？',
    ['我把书往左挪，它也往左挪。', '我合上书，尾巴终于挪开了。', '它把下巴放在封面上，散会。'], '你家猫用什么动作催你睡觉？'],
  ['玄关换班', '橘猫只还了我一只拖鞋',
    '回到家，我的左脚穿上拖鞋，右脚还在等。', '拖鞋明明成双，为什么只能穿一只？',
    ['我问猫，另一只呢？', '它从鞋柜边懒洋洋地站起来。', '找到了，刚才是它的枕头。'], '你家猫最爱枕哪样东西？'],
  ['沙发争座', '橘猫给我留了个热座',
    '我去倒杯水，回头就看见猫坐在我的凹坑里。', '沙发空着一大半，它为什么偏挑我这块？',
    ['我挪到旁边，它没动。', '我起身去拿毯子，它跟着挪了一格。', '明白了，我负责预热。'], '你离开座位多久，猫就会接班？'],
  ['纸箱搬家', '橘猫在纸箱里开了扇窗',
    '箱子侧面有个手提孔，里面亮起一只眼睛。', '是谁在纸箱里偷偷看我吃晚饭？',
    ['我往左探头，眼睛不见了。', '我蹲到另一边，孔里伸出一只爪。', '轻轻一点，我的鼻尖签收了。'], '拆完快递，你家谁先检查纸箱？'],
  ['晾衣服', '橘猫和我的叠衣比赛',
    '我叠好一条毛巾，猫在上面坐了下来。', '叠了半天毛巾，怎么总少一条？',
    ['我把第二条叠好放在旁边。', '它起身，换到第二条上。', '今晚的流水线，我折它压。'], '你家猫喜欢坐刚收的衣服还是毯子？'],
  ['熄灯前', '橘猫拿走了最后一句晚安',
    '我说了声晚安，床尾传来一声喵。', '说好最后一句，怎么又聊了起来？',
    ['我也学它，轻轻喵了一声。', '黑暗里，它又回了一声。', '我闭嘴。行，最后一句让你说。'], '你和猫最长的一次对话有几轮？'],
  ['玄关换班', '橘猫的迎宾路线改了',
    '今天开门，猫没来蹭我，直接转身走了。', '猫不来迎接我了，怎么还一步三回头？',
    ['我跟着它一路走到客厅。', '它在玩具球旁边郑重地坐下。', '欢迎仪式取消，直接开球。'], '你家猫会把你带到哪里去？'],
  ['沙发争座', '橘猫的遥控器只有一颗键',
    '我伸手去够遥控器，手背上多了一只爪。', '电视还没打开，谁先按下了暂停？',
    ['我停下来给它挠了挠下巴。', '手刚伸回去，爪子又落下来。', '电视没看成，呼噜声倒是立体的。'], '你家猫最爱在什么时候拦住你？'],
  ['纸箱搬家', '橘猫给纸箱换了个用途',
    '昨晚还睡在纸箱里的猫，今天一直绕着它走。', '昨天还抢着住，怎么今天又不进去了？',
    ['我把纸箱挪回它最爱的窗边。', '它慢悠悠地走过来，往旁边一躺。', '一颗脑袋刚好搁在箱沿上。'], '你家猫把纸箱用成了什么？'],
  ['晾衣服', '橘猫发现了一朵小乌云',
    '我在窗边收衣服，猫盯上了地上的影子。', '今天明明是晴天，猫在追哪朵云？',
    ['我收走衬衫，影子少了一块。', '再收走毛巾，地上只剩一小团黑。', '它回头看了一眼，哦，是自己的尾巴。'], '你家猫还追过哪些影子？'],
  ['熄灯前', '橘猫把夜灯调暗了',
    '我还没伸手关灯，书页上已经暗了一半。', '没碰开关，灯光怎么有了两只耳朵？',
    ['猫坐在灯前，我往旁边探了探。', '墙上的两只尖耳朵也转了过来。', '我挥挥手，和影子一起道了晚安。'], '睡前你家猫喜欢待在哪个角落？'],
].map(([topic, title, A, B, beats, question]) => ({topic, title, A, B, beats, question}));

const list = value => Array.isArray(value) ? value : [];
const line = (value, max = 80) => typeof value === 'string'
  ? [...value.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim()].slice(0, max).join('') : '';
const key = value => line(value, 1500).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const catPattern = /猫咪|养猫|橘猫|小猫|猫主子|喵星人|猫接管|猫奴|猫的|猫$/;
const storyTopics = /^(?:橘猫|小猫|猫咪?|喵星人)(?:日常|陪伴|治愈|下班|小剧场)?$/;

// A short first-person action and a question are alternative entry points to
// the same exercise. These are assignments for the writer, not finished copy.
const frames = [
  ['第一步怎么选', '拿出手边已有的东西，只做第一步。', '一定要等准备齐了，才能开始吗？', '用一个具体场景示范最小的第一步，说明做到哪里就够了。', '最容易让你停在第一步的是什么？'],
  ['试着少做一步', '先把最费时间的那一步单独拎出来。', '如果只能省掉一步，你会选哪步？', '举一个省略前后的例子，明确何时不能省。', '你试过省掉哪一步，后来又加回去了？'],
  ['同样的事，换个地方', '把刚才的做法搬到一个更小的空间里。', '地方只剩一半，原来的办法还管用吗？', '让同一个人换个环境，保留一个动作，替换另一个动作。', '换到你平常的地方，哪一步最难照搬？'],
  ['最容易忽略的细节', '先停一下，看看最不起眼的地方。', '忙到最后才发现，漏了哪一步？', '演示一处常见疏漏和修正动作，给一个肉眼能确认的检查点。', '哪个小细节最常让你返工？'],
  ['两种办法怎么挑', '把两种做法摆到一起，先看手头的条件。', '别人用得顺手，你就一定合适吗？', '给出两个具体选项，分别说明适合谁及代价。', '你更在意省时间还是省空间？'],
  ['留给明天的准备', '趁还没收尾，把明天最先要用的东西留出来。', '明早只剩几分钟，今晚能先做什么？', '用今晚和明早两个片段展示一个准备动作，避免编造节省的时间。', '哪件小事你愿意提前一晚做？'],
  ['第一次不顺怎么办', '把刚才卡住的地方单独重来一次。', '第一遍没成，要不要全部推倒重来？', '假设一个容易失手的情境，演示只修一处的过程。', '你哪次重来只改了一个地方？'],
  ['怎样才算做完了', '给自己定一个看得见的终点。', '都做到这里了，为什么还舍不得停？', '通过一个前后变化给出具体收尾条件，说明何时值得继续。', '哪个信号会让你觉得可以收工了？'],
];
const storyAngles = [
  ['谁先让步', '我退了一小步，猫马上跟了一小步。', '明明谁都没动嘴，怎么就谈妥了？', '谁先让步，谁又悄悄占了便宜？'],
  ['认错了', '我刚要夸它懂事，它却转身走了。', '猫真的是在等我吗？', '你误会过猫的哪个小动作？'],
  ['临时搭档', '我刚做好一半，猫就跑来接班。', '家里多了个帮手，为什么反而更忙了？', '你家猫最爱帮哪种倒忙？'],
  ['迟到的礼物', '我在脚边发现了一件忘了很久的小东西。', '猫藏了这么久，怎么今天突然还了？', '你家猫曾经找回过什么？'],
  ['悄悄学会了', '我又做了一遍，这次它抢在我前头。', '这一招，是谁教会它的？', '你家猫也会模仿你吗？'],
  ['多出来的声音', '我停下来，那阵小小的响声也停了。', '屋里只有我和猫，哪来的第三个脚步声？', '你听声音就能猜到猫在做什么吗？'],
  ['换个位置', '我只挪动了一件东西，猫立刻抬起了头。', '只挪了半步，怎么就被发现了？', '你家猫对哪样东西的位置最在意？'],
  ['今晚不赶时间', '我坐了下来，猫也慢慢把爪子收了回去。', '如果今晚不加班，它会怎么安排我？', '你和猫最喜欢一起消磨哪段时间？'],
];

function episodeRecord(row) {
  if (!row || ['failed','cancelled','interrupted','rejected'].includes(row.status)) return null;
  if (row.growth?.episode?.seriesName) return row.growth.episode;
  if (row.growth?.seriesName) return row.growth;
  if (row.episode?.seriesName) return row.episode;
  return row;
}

function outline(topic, cycle, isCat, position, seriesName) {
  const game = seriesName === gameSeries.name && games.find(item=>item.title===topic);
  if (game && !cycle) return game;
  if (game && cycle===1) return {title:game.sequel,A:game.A,B:game.question,question:game.question,
    direction:'继续原创街机弹球游戏《星光反弹》。用同一关卡对比两种设计，讲清各自的取舍，向玩家征求意见。'};
  const matches = !isCat ? [] : storyTopics.test(topic) ? stories : stories.filter(story => story.topic === topic);
  if (cycle < matches.length) return matches[cycle];
  if (matches.length) {
    const [suffix,A,B,question] = storyAngles[(cycle - matches.length + position) % storyAngles.length];
    return {title:'橘猫的' + topic + '，' + suffix, A, B, question,
      direction:'写虚构的猫咪小剧场，以「' + topic + '」为场景，用一个看得见的小动作解释「' + suffix + '」。'};
  }
  const [suffix,A,B,direction,question] = frames[(cycle + position) % frames.length];
  const short = [...topic].length > 10 ? line(topic,5) + '…' + [...topic].slice(-4).join('') : topic;
  const title = short + '，' + suffix;
  return {title, A:line(topic, 16) + '，' + A, B:line(topic, 16) + '，' + B, direction, question};
}

/**
 * index counts generated installments. It is deliberately independent of the
 * wall clock. A paused day must not break the previous installment's preview.
 */
export function planEpisode({series = {}, history = [], preferredVariant, index} = {}) {
  const topics = [...new Set(list(series?.topics).map(value => line(value, 60)).filter(Boolean))];
  const isCat = [series?.name, series?.audience, series?.promise, ...topics].some(value => catPattern.test(line(value)));
  const seriesName = line(series?.name, 36) || (isCat ? petSeries.name : '每天理顺一件小事');
  const audience = line(series?.audience, 100) || (isCat ? petSeries.audience : '想把日常琐事做得更轻松的人');
  const promise = line(series?.promise, 120) || (isCat ? petSeries.promise : '每集用一个日常例子，讲清一个能马上试的小办法');
  if (!topics.length) topics.push(...(isCat ? petSeries.topics : series?.name ? [seriesName] : ['玄关找钥匙','整理办公桌','收拾通勤包','准备第二天的早餐']));
  const prior = list(history).map(episodeRecord).filter(row => row?.seriesName === seriesName && Number.isSafeInteger(row.episode) && row.episode > 0);
  const cursor = Number.isSafeInteger(index) && index >= 0 ? index : prior.reduce((max,row) => Math.max(max,row.episode),0);
  const take = i => outline(topics[i % topics.length], Math.floor(i / topics.length), isCat, i % topics.length, seriesName);
  const current = take(cursor), nextTitle = take(cursor + 1).title;
  // Swap A/B on each pass through an even number of topics, so each topic
  // eventually receives both openings rather than always the same treatment.
  const offset = topics.length % 2 ? 0 : Math.floor(cursor / topics.length);
  const variant = ['A','B'].includes(preferredVariant) ? preferredVariant : (cursor + offset) % 2 ? 'B' : 'A';
  const episode = cursor + 1, hook = current[variant], question = current.question;
  const start = variant === 'A' ? '第一句就让读者看见动作' : '第一句用反差提问，结尾前给出答案';
  const direction = current.direction || '写虚构的猫咪小剧场。' + current.beats.join('');
  const angle = start + '。' + direction;
  const brief = [
    '给' + audience + '写《' + seriesName + '》第' + episode + '集。' + promise + '。',
    '围绕「' + topics[cursor % topics.length] + '」展开。' + angle,
    '开场参考「' + hook + '」本集讲完一个具体故事或例子，别把答案留到下集。',
    '用「' + question + '」邀请读者讲真实经历。正文末尾预告下集《' + nextTitle + '》，让读者知道再来能看到什么。',
    '不要索要关注、点赞或转发，不虚构成绩、数据和亲身体验。',
  ].join('\n');
  return {title:current.title, angle, brief, variant, seriesName, episode, hook, nextTitle, promise, question, audience};
}

/** Handwritten fiction is only available for the matching story outlines. */
export function offlineEpisode({episode} = {}) {
  const game = episode?.seriesName === gameSeries.name && games.find(item=>item.title===episode.title);
  const story = game || stories.find(item => item.title === episode?.title);
  if (!story || !['A','B'].includes(episode.variant) || !Number.isSafeInteger(episode.episode) || episode.episode < 1) return null;
  const hook = story[episode.variant], beats = [...story.beats];
  const series = line(episode.seriesName,36), next = line(episode.nextTitle,24);
  if (!series || !next || /(?:https?:|www\.|file:|javascript:|data:)/i.test(series + next)) return null;
  const preview = '下集《' + next + '》';
  if (game) {
    const caption = [hook,'《星光反弹》· 玩法演示\n' + beats.join('\n'),story.question,'《' + series + '》第' + episode.episode + '集\n' + preview].join('\n\n');
    return {title:story.title, caption, hook, beats, cta:story.question,
      tags:['AI做游戏','星光反弹','打砖块','小游戏开发'],method:'rules',model:'',
      notice:'本地原创街机玩法演示脚本，未调用模型。请核对演示画面与玩法是否一致。'};
  }
  const caption = [hook, beats.join('\n'), story.question, '《' + series + '》第' + episode.episode + '集 · 虚构小剧场\n' + preview].join('\n\n');
  // Series media has its own teaser block. Keep the question separate from it.
  return {title:story.title, caption, hook, beats, cta:story.question,
    tags:['橘猫','猫咪小剧场','下班日常'], method:'rules', model:'', notice:'本地原创小剧场模板，情节虚构，未调用模型。请核对下集预告与排期。'};
}

/** Editorial guidance only. No invented follow scores or reach estimates. */
export function reviewEpisode({content = {}, episode = {}} = {}) {
  const flags = [];
  const caption = line(content?.caption,1000), hook = line(content?.hook,96), cta = line(content?.cta,96);
  const beats = list(content?.beats).map(item => line(item,32)).filter(Boolean);
  const copy = [content?.title,hook,caption,...beats,cta].join(' ');
  const opening = episode?.variant === 'B' ? '用一个有反差的问题开头，并在本集给出答案。' : '把具体人物和动作放进第一句话。';
  if (!hook || [...hook].length > 42 || /^(大家好|哈[喽啰]|欢迎(大家|来到)|今天(给大家|我们|来分享)|你知道吗)/.test(hook) || /^(大家好|欢迎来到)/.test(caption)) {
    flags.push('开场偏慢。' + opening);
  } else if (episode?.variant === 'B' && !/[?？]/.test(hook)) flags.push('计划测试提问开场。' + opening);
  if (new Set(beats.map(key)).size < 3 || [...caption].length < 30 || /下[集期]再(告诉|揭晓|公布)/.test(caption))
    flags.push('先兑现本集承诺。补齐情境、变化和结果，让第一次看到的人也能看懂结局。');
  const next = key(episode?.nextTitle);
  if (!next || !key(caption).includes(next) || !/(下[集期篇]|下一[集期篇]|下回)/.test(caption))
    flags.push('补一个持续关注的理由。正文末尾预告' + (next ? '下集《' + line(episode.nextTitle,32) + '》。' : '下一集具体要解决的问题。'));
  if (episode?.seriesName && (!key(caption).includes(key(episode.seriesName)) ||
    (Number.isSafeInteger(episode.episode) && !new RegExp('(?:第\\s*0*' + episode.episode + '\\s*[集期篇]|#0*' + episode.episode + '(?!\\d))').test(caption))))
    flags.push('正文标明《' + line(episode.seriesName,36) + '》和集数，方便读者找到同系列内容。');
  if (!/[?？]/.test(cta) && !/你[^？?。]{1,28}[？?]/.test(caption.slice(-120)))
    flags.push('用一个能分享亲身经历的问题收尾。' + line(episode?.question,60));
  if (/互粉|回粉|求关注|求赞|点个关注|关注不迷路|点赞关注|关注点赞|关注.{0,6}(解锁|抽奖|领取|才[能可])|点赞.{0,6}(才|解锁)|评论区.{0,4}(扣|打)[一1]|不(?:点赞|关注)就/.test(copy))
    flags.push('删掉诱导互动的条件，让观众从本集收获和下集内容判断是否关注。');
  if (/全网第[一1]|百分之百|100[%％]|保证.{0,6}(涨粉|有效|成功)|必[火爆]|[一二三四五六七八九十\d]+天涨粉/.test(copy))
    flags.push('核实效果和数据来源，删掉无法证明的排名或保证。');
  return flags;
}
