import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { AutopilotService } from '../server/autopilot-service.mjs';

const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(48, 1)]);
export const video = Buffer.concat([Buffer.from([0,0,0,24]), Buffer.from('ftypisom'), Buffer.alloc(48, 2)]);

export async function desk(t,options={}) {
  const temp = await realpath(tmpdir()), root = await mkdtemp(join(temp, 'df-coast-revision-'));
  const workspace = new JsonStore(join(root, 'work.json'), {account:'本地试验',drafts:[],trash:[],metrics:[]});
  const renders = [], dir = id => join(root, 'autopilot', 'media', id);
  const ap = new AutopilotService(root, {
    ...options, workspace, originals:{snapshot:async()=>({posts:[]})},
    plan:()=>({insights:[],candidates:[]}),
    renderRace:async ({runId})=>{
      renders.push(runId);
      await mkdir(dir(runId), {recursive:true});
      await writeFile(join(dir(runId),'poster.png'), png, {flag:'wx'});
      await writeFile(join(dir(runId),'video.mp4'), video, {flag:'wx'});
    }
  });
  t.after(async ()=>{
    await ap.stop();
    const path = await realpath(root);
    assert.equal(dirname(path),temp);
    assert.match(basename(path),/^df-coast-revision-/);
    await rm(path,{recursive:true,force:true});
  });
  const produce = async (input={})=>{
    await ap.run(input,(await ap.snapshot()).revision);
    await ap.inFlight?.done;
    return ap.snapshot();
  };
  await ap.growth({action:'coast-start'},(await ap.snapshot()).revision);
  const first = (await produce()).runs[0];
  assert.equal(first.status,'review',first.error);
  assert.deepEqual(renders,[first.id]);
  const source = (await ap.store.read()).value.runs[0];
  return {root,workspace,ap,first,source,produce,dir,renders};
}
