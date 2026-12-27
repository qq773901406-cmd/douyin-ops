import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { localInput } from './local-edit.mjs';

const run=promisify(execFile);
const limit=14400;

// Container duration includes audio-only heads and tails. Inspect presentation
// timestamps, not decode order (B pictures can arrive out of order). The
// upload is still usable in a browser when a local encoder isn't available.
export function pictureTiming(report) {
  const base=/^#tb 0:\s*(\d+)\/(\d+)\s*$/mu.exec(report);
  const num=Number(base?.[1]),den=Number(base?.[2]);
  if (!Number.isSafeInteger(num) || num<=0 || !Number.isSafeInteger(den) || den<=0) return;
  const pts=new Set();
  let start=Infinity,last=-Infinity,duration;
  for (const line of report.split(/\r?\n/u)) {
    if (!line || line.startsWith('#')) continue;
    const packet=/^0,\s*-?\d+,\s*(-?\d+),\s*(-?\d+),/u.exec(line);
    if (!packet) return;
    const value=Number(packet[1]);
    if (!Number.isSafeInteger(value) || value<0 || pts.has(value) || pts.size>=limit) return;
    pts.add(value);
    if (value>last) { last=value;duration=Number(packet[2]); }
    start=Math.min(start,value);
  }
  if (!pts.size || !(duration>0) || !Number.isSafeInteger(duration)) return;
  const toUs=ticks=>Math.round((ticks*num/den)*1e6);
  const videoStartUs=toUs(start),videoDurationUs=toUs(last-start+duration);
  if (!Number.isSafeInteger(videoStartUs) || !Number.isSafeInteger(videoDurationUs) ||
      videoStartUs>120000000 || videoDurationUs<=0 || videoDurationUs>120000000) return;
  return {videoStartUs,videoDurationUs};
}

let active=0;
export async function inspectPictureTiming(path,signal) {
  if (active>=2) return;
  active++;
  try {
    const binary=await mediaEncoder({signal});
    const {stdout}=await run(binary,['-nostdin','-hide_banner','-loglevel','error','-xerror',
      ...localInput,'-i',path,'-map','0:V:0','-an','-sn','-dn','-c:v','copy',
      '-frames:v',String(limit+1),'-f','framecrc','pipe:1'],
      {windowsHide:true,signal,timeout:12000,maxBuffer:2*1024*1024});
    return pictureTiming(stdout);
  } catch {
    return;
  } finally { active--; }
}
