import test from 'node:test';
import assert from 'node:assert/strict';
import { gameSeries, offlineEpisode, petSeries, planEpisode, reviewEpisode } from '../server/growth-editor.mjs';
import { editedContent } from '../server/autopilot-brain.mjs';
import { validatePublishText } from '../shared/automation-model.mjs';

const planned = (index, preferredVariant) => planEpisode({series:petSeries, index, preferredVariant});
const length = value => [...value].length;

test('game prototype has six connected scripts with fixed action and comparison openings', () => {
  const plan=(index,preferredVariant)=>planEpisode({series:gameSeries,index,preferredVariant});
  assert.deepEqual([0,1,2].map(i=>plan(i).title),['给小球加一道瞄准线','最后一块砖，为什么最难打','接住小球，能不能自己选方向']);
  for (let i=0;i<6;i++) {
    const a=plan(i,'A'),b=plan(i,'B');
    assert.equal(a.nextTitle,plan(i+1).title);
    assert.match(a.brief,/星光反弹/);
    assert.notEqual(a.hook,b.hook); assert.match(b.hook,/？$/);
    assert.deepEqual(offlineEpisode({episode:a}).beats,offlineEpisode({episode:b}).beats);
    for (const episode of [a,b]){
      const content=offlineEpisode({episode});
      assert.equal(content.method,'rules');
      assert.deepEqual(reviewEpisode({episode,content}),[]);
      const {title,caption,hook,beats,tags,cta}=content;
      assert.match(caption,/《星光反弹》/); assert.match(cta,/还是.+？$/);
      assert(caption.includes(episode.nextTitle));
      assert(!/工时|小时|播放量|涨粉|源码|猫咪|已上线/.test(caption));
      validatePublishText(title,caption);
      assert.doesNotThrow(()=>editedContent({title,caption,hook,beats,tags,cta},episode));
    }
  }
  const first=offlineEpisode({episode:plan(0)});
  assert.match(first.beats[0],/拖动.*虚线/); assert.match(first.beats[1],/碰墙.*方块/);
  assert.match(first.beats[2],/松手.*折线.*击中方块/);
});

test('game scripts match by both series name and configured topic, even when reordered', () => {
  const otherName=planEpisode({series:{...gameSeries,name:'其他系列'}});
  const otherTopic=planEpisode({series:{...gameSeries,topics:['小游戏入门']}});
  for (const episode of [otherName,otherTopic]) assert.equal(offlineEpisode({episode}),null);
  const reversed=planEpisode({series:{...gameSeries,topics:[...gameSeries.topics].reverse()}});
  assert.equal(offlineEpisode({episode:reversed}).title,gameSeries.topics.at(-1));
  const tampered={...planEpisode({series:gameSeries}),seriesName:'其他系列'};
  assert.equal(offlineEpisode({episode:tampered}),null);
  assert.equal(offlineEpisode({episode:planned(0)}).title,'橘猫收走了我的工牌');
});

test('pet series plays through 15 distinct stories and continues with in-series model prompts', () => {
  const titles = new Set(), captions = new Set();
  for (let i = 0; i < 35; i++) {
    const episode = planned(i);
    assert.equal(episode.episode,i + 1);
    assert.equal(episode.variant,i % 2 === 0 ? 'A':'B');
    assert.equal(episode.nextTitle,planned(i + 1).title);
    assert(!titles.has(episode.title));
    titles.add(episode.title);
    assert.match(episode.title,/橘猫/);
    assert(length(episode.title) <= 20);
    for (const field of [petSeries.name,petSeries.audience,petSeries.promise,episode.hook,episode.question,episode.nextTitle])
      assert(episode.brief.includes(field));
    const content = offlineEpisode({episode});
    if (i >= 15) {
      assert.equal(content,null);
      continue;
    }
    assert.equal(content.method,'rules');
    assert.equal(content.model,'');
    assert.match(content.caption,/虚构/);
    assert(content.caption.startsWith(episode.hook));
    assert(content.caption.includes(episode.nextTitle));
    assert.equal(content.cta,episode.question);
    assert(!captions.has(content.caption));
    captions.add(content.caption);
    assert.deepEqual(reviewEpisode({episode,content}),[]);
    validatePublishText(content.title,content.caption);
    const {title,caption,hook,beats,tags,cta} = content;
    assert.doesNotThrow(()=>editedContent({title,caption,hook,beats,tags,cta},episode));
  }
  assert.equal(captions.size,15);
});

test('changing the opening leaves title, story, follow-up and feedback question unchanged', () => {
  for (let i=0;i<15;i++) {
    const a=planned(i,'A'), b=planned(i,'B');
    assert.equal(a.variant,'A'); assert.equal(b.variant,'B');
    assert.notEqual(a.hook,b.hook); assert.match(b.hook,/？$/);
    for (const name of ['title','nextTitle','question','seriesName','promise','episode']) assert.equal(a[name],b[name]);
    const one=offlineEpisode({episode:a}), two=offlineEpisode({episode:b});
    assert.deepEqual(one.beats,two.beats);
    assert.equal(one.caption.slice(a.hook.length),two.caption.slice(b.hook.length));
    assert.deepEqual(reviewEpisode({episode:b,content:two}),[]);
    one.beats[0]='mutated';
    assert.deepEqual(offlineEpisode({episode:a}).beats,two.beats);
  }
});

test('history follows the last episode in this series across idle days, without double counting retries', () => {
  const history = [planned(0),{episode:planned(1)},{growth:planned(2)},{growth:{episode:planned(3)}},
    {growth:{episode:planned(3)}},...['failed','cancelled','rejected','interrupted'].map(status=>({status,episode:planned(11)})),
    {episode:{...planned(12),seriesName:'别的栏目'}},null];
  const before=structuredClone(history);
  const options={series:petSeries,history};
  assert.deepEqual(planEpisode({...options,now:0}),planned(4));
  assert.deepEqual(planEpisode({...options,now:86400000*100}),planned(4));
  assert.deepEqual(planEpisode({...options,index:1}),planned(1));
  assert.deepEqual(history,before);
});

test('custom columns keep the audience, deliverable and subject, with both openings for even topic counts', () => {
  const series = {name:'带娃走两步',audience:'周末带娃的家长',promise:'每集解决一个出门的小麻烦',topics:['出门找袜子','整理背包','  整理背包 ','']};
  const original=structuredClone(series);
  const items=Array.from({length:12},(_,index)=>planEpisode({series,index}));
  assert.deepEqual(items.slice(0,4).map(item=>item.variant),['A','B','B','A']);
  for (let i=0;i<items.length;i++) {
    const current=items[i];
    assert(current.title.includes(series.topics[i%2]));
    assert.equal(current.audience,series.audience);
    assert(current.brief.includes(series.audience) && current.brief.includes(series.promise));
    assert.equal(offlineEpisode({episode:current}),null);
    if (i) assert.equal(current.title,items[i-1].nextTitle);
  }
  assert.deepEqual(series,original);
});

test('empty profile has a practical assignment, cat-only profile supports local stories, malformed input is bounded', () => {
  const starter=planEpisode();
  assert(starter.title.includes('钥匙')); assert.notEqual(starter.nextTitle,starter.title);
  assert.equal(offlineEpisode({episode:starter}),null);
  assert.equal(offlineEpisode(),null);
  assert(offlineEpisode({episode:planEpisode({series:{topics:['猫咪日常']}})}));
  assert.equal(offlineEpisode({episode:{...planned(0),seriesName:'https://example.org/'}}),null);
  const result=planEpisode({series:{name:'\n'.repeat(50),topics:[null,17,'🪴'.repeat(100)]},index:-1,history:null});
  assert(length(result.title)<=20); assert.equal(result.episode,1);assert(!result.title.includes('�'));
});

test('review calls out slow openings, incomplete promise, generic teaser, engagement bait and unsupported guarantees', () => {
  const episode=planned(0);
  const content={hook:'大家好，欢迎来到今天的栏目。',caption:'保证三天涨粉，关注才能解锁。下集再揭晓。',beats:['一','一','一'],cta:'点赞关注'};
  const notes=reviewEpisode({episode,content}).join(' ');
  for (const phrase of ['开场','兑现','持续关注','诱导互动','核实','集数','问题',episode.nextTitle]) assert(notes.includes(phrase));
  assert(reviewEpisode().length);
  const valid=offlineEpisode({episode});
  const noPreview={...valid,caption:valid.caption.replace(episode.nextTitle,'待定')};
  assert(reviewEpisode({content:noPreview,episode}).some(item=>item.includes('预告')));
  assert(!reviewEpisode({content:{...valid,caption:valid.caption+' 平时关注猫咪的状态。'},episode}).some(item=>item.includes('诱导')));
});
