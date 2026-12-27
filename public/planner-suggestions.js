import { draftPublishCopy, draftTopics } from '../shared/automation-model.mjs';

// Match a few subjects explicitly. Only fixed expressions are inserted. Paths,
// free-form production notes and local project identifiers never enter copy.
function theme(text) {
  const orange = /橘猫|橘喵|大橘|orange[ _-]*(?:cat|tabby)/iu.test(text);
  const ragdoll = /布偶猫|ragdoll/iu.test(text) || orange && text.includes('布偶');
  const pair = /双猫|两只猫|两只小猫|猫咪双人|two[ _-]*cats/iu.test(text) || orange && ragdoll;
  const cat = pair || orange || ragdoll || /猫咪|小猫|喵星人|猫猫|萌猫|猫爪|\b(?:cats?|kittens?)\b/iu.test(text);
  const dog = /狗狗|小狗|柴犬|柯基|金毛|汪星人|修勾|\b(?:dogs?|pupp(?:y|ies))\b/iu.test(text);
  const dance = !/(不|没|不会|没有)跳舞/u.test(text) && /跳舞|舞步|起舞|舞蹈|蹦迪|尬舞|摇摆|dance|dancing/iu.test(text);
  if (cat || dog) {
    const name = cat && dog ? '猫猫和狗狗' : pair ? orange && ragdoll ? '橘猫和布偶猫' : '两只小猫'
      : orange ? '橘猫' : ragdoll ? '布偶猫' : cat ? '小猫' : '小狗';
    const topics = [orange && '橘猫', ragdoll && '布偶猫', cat && '猫咪', dog && '狗狗', dance && '萌宠跳舞', '萌宠'];
    if (dance) return { title:name + '的舞步', topics, lines:pair || cat && dog
      ? ['第一遍看左边，第二遍看右边。你觉得谁更踩点？','今天的舞台交给它俩。你先学会了谁的动作？','两位小舞者，你给谁投一票？']
      : ['盯着小爪子看，你能跟上这段舞步吗？','今天的领舞是' + name + '，跟着一起摇一摇。','这段舞你最想学哪一步？'] };
    if (/睡觉|睡着|打盹|犯困/u.test(text)) return {title:name + '的瞌睡时间',topics,
      lines:['嘘，小家伙要睡了。','看着看着，连我也开始犯困了。']};
    if (/歪头|歪脑袋/u.test(text)) return {title:name + '歪头的瞬间',topics,
      lines:['看到歪头的那一刻，你是不是也跟着歪了一下？','这个角度，是在好奇什么呢？']};
    return {title:name + '的日常',topics,lines:['给这一幕配句台词，你会写什么？','你最喜欢' + name + '的哪个小动作？']};
  }
  if (/日落|夕阳|晚霞/u.test(text)) return { title:'傍晚的天空', topics:['天空','风景'],
    lines:['留几秒钟，看看傍晚的颜色。','你那边的天空，今天是什么颜色？'] };
  if (/美食|做饭|下厨|食谱|家常菜|烘焙/u.test(text)) return { title:'今天吃点什么', topics:['美食','日常'],
    lines:['如果是你，会配什么一起吃？','这道菜，你会想先尝哪一口？'] };
  if (/旅行|旅途|风光|沿途风景/u.test(text)) return { title:'路上的风景', topics:['旅行','风景'],
    lines:['如果有时间慢慢逛，你会在哪一幕停下来？','把沿途的风景留在这里。'] };
  if (/教程|操作步骤|使用技巧|入门指南/u.test(text)) return { title:'跟着步骤试一试', topics:['教程','实用技巧'],
    lines:['哪一步需要再讲细一点？','跟着画面一步一步试试。'] };
  if (/日常|日记|vlog|生活记录/iu.test(text)) return { title:'日常片段', topics:['生活记录','日常'],
    lines:['把这一小段日常存下来。','今天想记住的，是这一刻。'] };
  if (dance) return { title:'跟着节拍跳舞', topics:['舞蹈','跳舞'],lines:['这一段，你最想学哪一步？','跟着节拍动一动。'] };
}

// Return a patch for empty fields only. No date, approval or queue state.
export function suggestVideoCopy(draft, variant = 0) {
  if (!draft || draft.format !== '视频' || draft.sourceProductId || draft.sourceProductIds?.length ||
      draft.sourceProductionId || draft.sourceEditionId || draft.handoffManifestId) return {};
  const title = String(draft.pubTitle || '').trim(), body = String(draft.caption || '').trim();
  const tags = draftTopics(draft);
  const text = [title,tags,body].join(' ').replace(/(?:https?:\/\/|[a-z]:[\\/]|www\.)\S+/giu,' ').replace(/[_-]/gu,' ');
  const choice = theme(text);
  if (!choice) return {};
  const patch = {};
  if (!title) patch.pubTitle = choice.title;
  if (!body) patch.caption = choice.lines[variant % choice.lines.length];
  if (!tags) {
    const hashtags = choice.topics.filter(Boolean).map(topic => '#' + topic).join(' ');
    const caption = body.replace(/\r\n?/gu,'\n');
    const combined = draftPublishCopy({caption,hashtags});
    const extra = combined.caption.slice(caption.length).trim();
    if (extra && combined.captionLength <= 1000) patch.hashtags = extra;
  }
  return patch;
}

export function untouchedCopy(draft, change) {
  if (!change) return {};
  return Object.fromEntries(Object.keys(change.applied).filter(key => draft[key] === change.applied[key])
    .map(key => [key,change.before[key]]));
}
