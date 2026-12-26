// Time the challenge against an uncut 120 Hz run, including AI rivals.
// A recording samples this exact run at the requested metre on each shot.
export const episodeVideo=Object.freeze({width:1080,height:1920,fps:60,frames:900});
export const edit=Object.freeze({start:90,closeup:408,corner:477,finish:582,ballot:688});
export function trial({grid,step,driver,challenge},mode){
  const race=grid(),path=[race.s];
  const passes=[];
  let bestAt=0,drift=0,firstAt;
  while(!race.finished&&race.time<90){
    const rank=race.position;
    step(race,driver(race,mode),1/120);
    path.push(race.s);
    if(race.position<rank)passes.push({time:race.time,position:race.position});
    if(race.position===1&&firstAt===undefined)firstAt=race.time;
    if(race.bestDrift>drift){bestAt=race.time;drift=race.bestDrift;}
  }
  if(!race.finished)throw new Error('本次试驾未能冲线。');
  function metres(time){
    if(time>=race.time)return race.s;
    const tick=Math.max(0,time)*120,n=Math.floor(tick);
    const weight=(tick-n)/(n===path.length-2?race.time*120-n:1);
    return path[n]+(path[n+1]-path[n])*weight;
  }
  return {passes,firstAt,bestAt,drift,metres,time:race.time,position:race.position,result:challenge(mode,race)};
}

export function episodeShot(frame,run,map){
  const {fps,width,height,frames}=episodeVideo,{start,closeup,corner,finish,ballot}=edit;
  if(!Number.isInteger(frame)||frame<0||frame>=frames)throw new RangeError('帧号超出实机录制范围。');
  const base={fps,width,height};
  if(frame<start||frame>=ballot){
    // The two ends are consecutive frames of one pass over the bridge.
    const offset=frame<start?frame:frame-frames;
    const rise=offset<0?.103:.103*(1+Math.cos(Math.PI*offset/start))*.5;
    return {...base,section:frame<start?'intro':'choice',camera:map==='desert'?11:5,rise,
      pan:(offset+frames-ballot)/(frames-ballot+start),metres:1055+offset*.91};
  }
  if(frame<closeup){
    const elapsed=(frame-start)/fps;
    return {...base,section:'start',elapsed,metres:run.metres(elapsed),
      camera:elapsed<1.55?7:0,rise:elapsed<1.55?.15:.032,pan:Math.min(1,elapsed/1.55)};
  }
  if(frame<corner){
    const pan=(frame-closeup)/(corner-closeup);
    return {...base,section:'car',camera:6,pan,metres:run.metres(6.55+pan*1.1)};
  }
  if(frame<finish){
    const pan=(frame-corner)/(finish-corner);
    const at=run.bestAt||run.time*.74;
    return {...base,section:'corner',camera:0,pan,metres:run.metres(at-1.42+pan*1.63)};
  }
  const pan=(frame-finish)/(ballot-1-finish);
  return {...base,section:'finish',camera:1,pan,metres:run.metres(run.time-1.77*(1-pan))};
}

// Keep both previews playable and at equal distance, even for the mode
// ballot where braking changes the speed through the same corner.
export function choiceShot(frame,index,episode,map){
  const pan=(frame-edit.ballot)/(episodeVideo.frames-edit.ballot);
  const drift=episode===3&&index===1;
  const start=episode===1?1270:episode===2?364:map==='desert'?1210:1478;
  return {fps:60,width:414,height:225,pan,camera:episode===1?0:episode===2?6:drift?8:1,metres:start+pan*165};
}
