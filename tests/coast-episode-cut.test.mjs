import test from 'node:test';
import assert from 'node:assert/strict';
import * as race from '../public/coast-race.js';
import {episodeVideo,trial,episodeShot,choiceShot,edit} from '../server/coast-episode-cut.mjs';
import {coastEpisode,coastFilmData,coastView,coastComparison,coastSeries} from '../server/coast-series.mjs';

test('main episodes use a real time start and a contiguous bridge loop on every playable track',()=>{
  assert.deepEqual(episodeVideo,{width:1080,height:1920,fps:60,frames:900});
  for(const map of ['coast','rain','desert'])for(const mode of ['race','sprint','drift']){
    race.selectTrack(map);
    const attempt=trial(race,mode);
    const reference=race.grid();
    let firstTick;
    const frames=Array.from({length:900},(_,i)=>episodeShot(i,attempt,map));
    for(let i=0;i<frames.length;i++){
      const f=frames[i],prev=frames[i-1];
      assert.ok(Number.isFinite(f.metres)&&f.metres>=0&&f.metres<=race.LENGTH);
      assert.ok(f.pan>=0&&f.pan<=1);
      if(prev&&prev.section===f.section)assert.ok(f.metres>prev.metres,'moving '+map+' '+mode+' '+i);
      if(f.section==='start'){
        assert.equal(f.elapsed,(i-edit.start)/60);
        assert.ok(Math.abs(reference.s-f.metres)<.000001);
        for(let tick=0;tick<2;tick++){
          race.step(reference,race.driver(reference,mode),1/120);
          if(reference.position===1&&firstTick===undefined)firstTick=reference.time;
        }
      }
    }
    assert.equal(firstTick,attempt.firstAt);
    assert.ok(firstTick>0&&firstTick<=5);
    assert.deepEqual(attempt.passes.slice(0,5).map(p=>p.position),[5,4,3,2,1]);
    assert.ok(Math.abs(frames[0].metres-frames.at(-1).metres-.91)<1e-6);
    assert.equal(frames.at(-1).rise,frames[0].rise);
    assert.ok(frames[edit.start].rise>frames[0].rise);
    assert.equal(frames.at(-1).camera,frames[0].camera);
    assert.equal(frames[edit.ballot-1].metres,race.LENGTH);
    while(!reference.finished)race.step(reference,race.driver(reference,mode),1/120);
    assert.equal(reference.time,attempt.time);
    assert.deepEqual(attempt.result,race.challenge(mode,reference));
    if(mode==='drift')assert.equal(Math.floor(reference.bestDrift),attempt.result.score);
    if(mode==='sprint')assert.equal(reference.bestDrift,0);
  }
  assert.throws(()=>episodeShot(900,{},'coast'),RangeError);
});

test('all season paths use the closed ballot and never expose private IDs to the recorder',()=>{
  const season=history=>{
    const profile={account:'private-account',enabled:true,series:coastSeries,coast:{history,selected:true}};
    const view=coastView({runs:[]},profile);
    view.runId='private-id';
    const episode=coastEpisode(view,'private-id');
    const plan=coastFilmData(episode);
    assert.ok(!JSON.stringify(plan).includes('private-'));
    assert.deepEqual(plan.coast.setup,view.setup);
    assert.deepEqual(plan.setups,view.episode===4?[]:coastComparison(view).setups);
    for(const change of [c=>{c.setup.map='incorrect';},c=>{c.options.push('other');},
      c=>{c.question='other';},c=>{c.history.push({});},c=>{c.kind='other';}]){
      const copy=structuredClone(episode);
      change(copy.coast);
      assert.throws(()=>coastFilmData(copy),/核对/);
    }
    if(history.length){
      for(const counts of [[1,1],[0,-1],[2,0.2],[Number.MAX_SAFE_INTEGER,2],[0],null,
        [...history[0].counts].reverse()]){
        const copy=structuredClone(episode);
        copy.coast.history[0].counts=counts;
        assert.throws(()=>coastFilmData(copy),/核对/);
      }
    }
    return 1+view.options.reduce((total,winner,i)=>total+season([...history,{
      winner,counts:i?[1,2]:[2,1],episode:view.episode,options:view.options,kind:view.kind,
      runId:'private-previous',workId:'private-work'
    }]),0);
  };
  assert.equal(season([]),15);
});

test('both voting options get the same screen time and distance, with no shared frames for different game modes',()=>{
  for(const map of ['coast','rain','desert'])for(const episode of [1,2,3]){
    let metres=0;
    for(let i=edit.ballot;i<episodeVideo.frames;i++){
      const [a,b]=[0,1].map(lane=>choiceShot(i,lane,episode,map));
      assert.equal(a.metres,b.metres);
      assert.ok(a.metres>metres&&a.metres<race.LENGTH);
      assert.equal(a.width,b.width);
      assert.equal(a.height,b.height);
      if(episode===3)assert.notEqual(a.camera,b.camera);
      metres=a.metres;
    }
  }
});
