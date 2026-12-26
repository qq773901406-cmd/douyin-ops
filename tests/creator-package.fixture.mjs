import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { AutomationService } from '../server/automation-service.mjs';
import { createOriginalPosts } from '../server/original-posts.mjs';
import { serveCreatorPackage } from '../server/douyin-creator-package.mjs';
import { desk } from './coast-desk.fixture.mjs';

export async function setup(t){
  const outside=t.mock.fn(()=>assert.fail('must not request credentials, fetch, publish or approve'));
  t.mock.method(globalThis,'fetch',outside);
  const f=await desk(t),{ap,workspace,first,root}=f;
  ap.originals=createOriginalPosts({runtimeDir:root});
  const queue=ap.automation=new AutomationService(root);
  queue.workspace=workspace;
  queue.editions=ap.store;
  queue.publisher={publish:outside};
  queue.openApi={check:outside,status:outside};
  queue.approve=outside;
  t.after(()=>{queue.stop();assert.equal(outside.mock.callCount(),0);});
  const config={folder:join(root,'pending-media'),publishChannel:'openapi',openApiAccountKey:'',
    openApiWorkspace:(await workspace.read()).value.account,accountId:'account-id-not-for-export'};
  await mkdir(config.folder);
  await queue.store.update(s=>{Object.assign(s.config,config);});
  await ap.review({decision:'accept',id:first.id},(await ap.store.read()).revision);
  await ap.handoff({action:'queue',id:first.id},(await ap.store.read()).revision);
  const state=await queue.store.read(), item=state.value.items[0];
  const get=async (opts={},notesOnly=false)=>{
    let headers,code;
    const data=[],res=new Writable({write(chunk,encoding,cb){data.push(Buffer.from(chunk));cb();}});
    res.writeHead=(status,values)=>{code=status;headers=values;};
    const req={headers:{'sec-fetch-site':'same-origin','x-doufeng-package':'1',
      'if-match':(await queue.store.read()).revision,...opts}};
    await serveCreatorPackage(ap,req,res,item.id,{notesOnly});
    return {code,headers,body:Buffer.concat(data)};
  };
  return {...f,queue,item,get,state};
}
