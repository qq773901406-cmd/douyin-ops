import assert from 'node:assert/strict';
import test from 'node:test';
import { draftPublishCopy, queueTitle, draftTopics } from '../shared/automation-model.mjs';
import { draftHandoff } from '../server/draft-handoff.mjs';
import { editDraft } from '../public/planner-model.js';

test('草稿预览和导入队列都按完整字符缩短标题，不截断组合表情或音标',()=>{
  for (const emoji of ['🐈‍⬛','🇨🇳','🖐🏽','♥️','é','👨‍👩‍👧‍👦']) {
    const prefix='橘'.repeat(29), title=prefix+emoji+'尾';
    assert.equal(queueTitle(title),prefix);
    assert.equal(draftPublishCopy({title}).title,prefix);
    assert.equal(queueTitle(emoji+'尾'),emoji+'尾');
  }
  assert.equal(queueTitle('  橘猫\r\n举爪  '),'橘猫 举爪');
  assert.equal(queueTitle('猫'.repeat(29)+'🐈尾'),'猫'.repeat(29)+'🐈');
});

test('只补入未出现的完整话题，保留原文、换行和手动清空的结果',()=>{
  const caption=(body,tags)=>draftPublishCopy({caption:body,hashtags:tags,topics:'#旧标签'}).caption;
  assert.equal(caption('正文 #猫咪',' #猫 '),'正文 #猫咪\n\n#猫');
  assert.equal(caption('正文 #猫咪！#猫',' #猫 #跳舞 #跳舞 #猫咪 '),'正文 #猫咪！#猫\n\n#跳舞');
  assert.equal(caption('猫咪＃CAT，下午好。',' #cat，#猫 #ＣＡＴ '),'猫咪＃CAT，下午好。\n\n#猫');
  assert.equal(caption('正文\r\n看这里 #A#B','＃a #b #C'),'正文\n看这里 #A#B\n\n#C');
  assert.equal(caption('来源 https://example.com/#猫','#猫'),'来源 https://example.com/#猫\n\n#猫');
  assert.equal(caption('正文','补充描述 #猫 #猫'),'正文\n\n补充描述 #猫 #猫');
  assert.equal(caption('正文',''),'正文');
  assert.equal(caption('','#宠物 #宠物'),'#宠物');
  assert.equal(draftTopics({hashtags:'',topics:'旧主题',tags:['旧标签']}),'');
});

test('数组标签来自历史草稿时，预览、编辑表单和真实交接共享同一份文案',()=>{
  for (const key of ['topics','tags','hashtags']) {
    const draft={id:'work',platform:'douyin',format:'视频',title:'抱头',caption:'把帽子戴好 #布偶',
      [key]:['橘猫',' #布偶 ',null,'#橘猫','猫咪跳舞'],asset:'cats.mp4'};
    const editor=editDraft(draft), handoff=draftHandoff({drafts:[draft],metrics:[]},draft);
    assert.equal(editor.hashtags,'#橘猫 #布偶 #橘猫 #猫咪跳舞');
    const expected=draftPublishCopy(draft);
    assert.equal(expected.caption,'把帽子戴好 #布偶\n\n#橘猫 #猫咪跳舞');
    assert.deepEqual(draftPublishCopy(editor),expected);
    assert.deepEqual(draftPublishCopy(handoff),expected);
  }
});
