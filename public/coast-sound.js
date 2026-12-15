// Audio is built locally on the first explicit user gesture. No MP3s, timers
// for synchronising gameplay, or audio connections while the sound is off.
export function createSound() {
  let ctx, mixer, enabled = false, sleep;
  return {
    enable(on) {
      clearTimeout(sleep);
      if (on && !ctx) {
        const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!Audio) return false;
        try {
          ctx = new Audio({ latencyHint: 'interactive' });
          mixer = buildMixer(ctx);
        } catch {
          ctx?.close().catch(() => {});
          ctx = undefined;
          return false;
        }
      }
      if (!ctx) return false;
      enabled = Boolean(on);
      if (enabled) ctx.resume().catch(() => {});
      else sleep = setTimeout(() => {
        if (!enabled) ctx.suspend().catch(() => {});
      }, 180);
      mixer.mute(!enabled);
      return enabled;
    },
    update(state, active) { if (enabled) mixer.update(state, active); },
    event(type) { if (enabled) mixer.event(type); }
  };
}

// An uneven cross-plane V8 exhaust pattern. Bake whole two-revolution cycles
// at 3,600 rpm with small variations in ignition timing and cylinder pressure.
// Wrap the decaying pressure tails back into the start for seamless playback.
function exhaust(ctx) {
  const cycles = 31, rate = ctx.sampleRate;
  const length = Math.round(rate*cycles/30), pcm = ctx.createBuffer(2,length,rate);
  const left = pcm.getChannelData(0), right = pcm.getChannelData(1);
  const banks = [0,1,0,0,1,0,1,1], force = [1,.91,.86,.95,1,.88,.93,.87];
  const pulse = new Float32Array(Math.ceil(rate*.054));
  for (let i = 0; i < pulse.length; i++) {
    const t = i/rate, w = t*2*Math.PI;
    pulse[i] = (1-Math.exp(-4900*t))*(
      Math.sin(w*91)*Math.exp(-115*t) + .64*Math.sin(w*173)*Math.exp(-159*t)
      + .46*Math.sin(w*337)*Math.exp(-205*t) + .25*Math.sin(w*682)*Math.exp(-385*t)
      + .22*(Math.random()*2-1)*Math.exp(-690*t));
  }
  for (let i = 0; i < cycles*8; i++) {
    const bank = banks[i%8];
    const at = Math.floor(length*(i+Math.random()*.042)/(cycles*8));
    const pressure = force[i%8]*(.83+Math.random()*.24);
    for (let j = 0; j < pulse.length; j++) {
      const index = (at+j)%length, p = pulse[j]*pressure;
      left[index] += p*(bank ? .3 : 1);
      right[index] += p*(bank ? 1 : .3);
    }
  }
  for (const channel of [left,right]) {
    const avg = channel.reduce((a,x) => a+x,0)/length;
    for (let i = 0; i < length; i++) channel[i] = Math.tanh((channel[i]-avg)*.83);
  }
  return pcm;
}

export function buildMixer(ctx,now=()=>ctx.currentTime) {
  const smooth = (param,value,tau = .045) => param.setTargetAtTime(value,now(),tau);
  function gain(out,value = 0) {
    const node = ctx.createGain();
    node.gain.value = value;
    node.connect(out);
    return node;
  }
  function filter(out,type,hz,q) {
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = hz;
    f.Q.value = q;
    f.connect(out);
    return f;
  }
  function sample(buffer,out) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.connect(out);
    return src;
  }
  const master = gain(ctx.destination);
  const bus = ctx.createDynamicsCompressor();
  bus.threshold.value = -14;
  bus.knee.value = 12;
  bus.ratio.value = 5;
  bus.attack.value = .003;
  bus.release.value = .14;
  bus.connect(master);
  const drive = gain(filter(bus,'highpass',33,.3));
  const motor = exhaust(ctx);
  const noise = ctx.createBuffer(2,Math.round(ctx.sampleRate*2.7),ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = noise.getChannelData(ch);
    for (let i = 0; i < data.length; i++) data[i] = Math.random()*2-1;
  }
  const power = gain(drive), throat = filter(power,'lowpass',1450,.2);
  const resonance = filter(throat,'peaking',157,1.05);
  resonance.gain.value = 2.4;
  const engine = sample(motor,resonance);
  engine.playbackRate.value = .26;
  engine.start();
  function texture(hz,q,type = 'bandpass') {
    const volume = gain(drive), f = filter(volume,type,hz,q);
    sample(noise,f).start(0,Math.random()*2);
    return (level,frequency) => {
      smooth(volume.gain,level,.055);
      smooth(f.frequency,frequency,.04);
    };
  }
  const wind = texture(540,.3,'lowpass'), jet = texture(1530,.8);
  const rubber = texture(620,1.6), squeal = texture(940,19);
  const spool = ctx.createOscillator(), whistle = gain(drive);
  spool.connect(whistle);
  spool.start();

  // Shared transient envelope. Stop every short-lived source in audio time,
  // including delayed notes, so paused rendering never leaves a voice sounding.
  function cue(kind,start,end,duration,volume,delay = 0,pan = 0,attack = .009) {
    const t = now() + delay, tail = t+duration;
    const env = gain(bus);
    let input = env, voice, pitch;
    if (pan && ctx.createStereoPanner) {
      input = ctx.createStereoPanner();
      input.pan.setValueAtTime(pan,t);
      input.pan.linearRampToValueAtTime(-pan,tail);
      input.connect(env);
    }
    if (kind === 'air') {
      const band = filter(input,'bandpass',start,.93);
      voice = sample(noise,band);
      pitch = band.frequency;
    } else if (kind === 'car') {
      voice = sample(motor,filter(input,'lowpass',1150,.3));
      pitch = voice.playbackRate;
    } else {
      voice = ctx.createOscillator();
      voice.type = kind;
      voice.connect(input);
      pitch = voice.frequency;
    }
    pitch.setValueAtTime(start,t);
    pitch.exponentialRampToValueAtTime(end,tail);
    env.gain.setValueAtTime(0,t);
    env.gain.linearRampToValueAtTime(volume,t+attack);
    env.gain.exponentialRampToValueAtTime(.0001,tail);
    voice.start(t);
    voice.stop(tail+.008);
  }

  const limits = [18,30,44,59,75,94];
  let gear = 0, lastSpeed = 0, lastTime = -1, shiftAt = -1, passSide = 1;
  function update(p,active) {
    smooth(drive.gain,active ? .82 : 0,active ? .09 : .036);
    if (!active) { lastTime = -1; return; }
    const speed = p.v, slip = Math.abs(p.drift), nitro = p.boost;
    const dt = p.time-lastTime, reset = lastTime < 0 || dt < 0 || dt > .4;
    const accel = reset || dt < .001 ? 0 : (speed-lastSpeed)/dt;
    lastTime = p.time;
    lastSpeed = speed;
    const prev = gear;
    if (reset) { gear = 0; shiftAt = -1; }
    while (gear < limits.length-1 && speed > limits[gear]) gear++;
    while (gear > 0 && speed < limits[gear-1]*.82) gear--;
    if (!reset && prev !== gear) {
      shiftAt = p.time;
      cue('air',480,118,.16,.31);
      cue('sine',132,56,.105,.081);
    }
    // Brief ignition cut during the gear change, then reopen the exhaust.
    const cut = Math.max(0,1-(p.time-shiftAt)/.158);
    const load = p.brake && slip < .1 ? .04 : Math.min(1,Math.max(.18,.47+accel*.049+slip*.6));
    const rpm = Math.min(7260,925+speed/limits[gear]*5620+slip*920+nitro*280);
    const flutter = Math.sin(p.time*29)*.004 + Math.sin(p.time*11)*.007;
    smooth(engine.playbackRate,rpm/3600*(1+flutter),cut > 0 ? .043 : .071);
    smooth(throat.frequency,460+load*1530+nitro*495,.055);
    smooth(power.gain,(.24+load*.2+nitro*.035)*(1-.64*cut),.025);
    wind(.33*(speed/89)**1.65,260+speed*15);
    jet(nitro*.29,1430+speed*11);
    smooth(whistle.gain,nitro*.017);
    smooth(spool.frequency,450+nitro*465+speed*3,.091);
    rubber(slip*.48,390+speed*5.6);
    squeal(slip*.71,740+speed*4+Math.sin(p.time*27)*68+Math.sin(p.time*14)*57);
    const closest = p.cars?.find(c => Math.abs(c.s-p.s)<3);
    if (closest) passSide = closest.x < p.x ? -1 : 1;
  }
  function event(type) {
    switch (type) {
      case 'tick': cue('sine',493,493,.22,.12); break;
      case 'go':
        cue('sine',986,986,.51,.14);
        cue('triangle',493,493,.39,.086);
        break;
      case 'wall':
      case 'bump': {
        const level = type === 'wall' ? 1 : .65;
        cue('sine',136,41,.29,.34*level);
        cue('air',1300,185,.37,.88*level);
        cue('air',510,110,.28,.58*level,.06);
        break;
      }
      case 'pass':
      case 'close': {
        const level = type === 'close' ? 1 : .68;
        cue('car',1.54,.72,.53,.28*level,0,passSide*.74,.135);
        cue('air',1520,362,.51,.55*level,0,passSide*.8,.16);
        if (type === 'close') cue('sine',624,937,.18,.077,.1);
        break;
      }
      case 'finish':
        [392,494,587,784,988].forEach((f,i) => cue('triangle',f,f,.79,.124,i*.087));
        cue('sine',196,196,1.24,.15);
        break;
    }
  }
  return { event, update, mute(off) { smooth(master.gain,off ? 0 : .69,.021); } };
}
