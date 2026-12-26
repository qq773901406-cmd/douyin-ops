import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeState} from '../workbuddy/connector/lib/workspace-model.mjs';
import {workspaceSummary,maxWorkspaceBytes,parseBackup,checkedImport,workspaceBytes,formatWorkspaceSize,readBackupFile} from '../shared/workspace-backup.mjs';

test('导入文件严格核对 UTF-8，保留真正的替换字符，拒绝无效字节和超出范围的文件',async()=>{
  const valid=normalizeState({account:'名字\uFFFD'});
  assert.deepEqual(await readBackupFile(new Blob(['\uFEFF',JSON.stringify(valid)])),valid);
  const bad=new Blob(['{"account":"',new Uint8Array([255]),'","records":[],"drafts":[]}']);
  await assert.rejects(readBackupFile(bad),/UTF-8/);
  await assert.rejects(readBackupFile({size:17*1024*1024}),/16 MB/);
  await assert.rejects(readBackupFile({size:120,arrayBuffer:async()=>{throw new Error('missing');}}),/原位置/);
});

test('工作区容量含非 ASCII 字符、回收站和旧版额外字段，适配 v1 备份与原始工作区',()=>{
  const state=normalizeState({account:'中文🏡',extra:{note:'保留'},trash:[
    {collection:'records',id:'entry',item:{id:'r',summary:'测试'.repeat(100)}}]});
  const {largest,bytes,ratio}=workspaceSummary(state);
  assert.equal(bytes,Buffer.byteLength(JSON.stringify(state)));
  assert.equal(largest.key,'trash');
  assert.equal(ratio,bytes/maxWorkspaceBytes);
  for(const data of [state,{state,format:'doufeng-workspace',version:1}])
    assert.deepEqual(parseBackup('\uFEFF'+JSON.stringify(data,null,2)),state);
  assert.equal(formatWorkspaceSize(500),'500 B');
  assert.equal(formatWorkspaceSize(1048576),'1.00 MB');
});
test('外层缩进和备份字段不计入实际写入上限，超过上限一个字节也要明确拒绝',()=>{
  const state=normalizeState({records:[{id:'one',summary:''}]});
  state.records[0].summary='a'.repeat(maxWorkspaceBytes-workspaceBytes(state));
  assert.equal(workspaceBytes(state),maxWorkspaceBytes);
  const text=JSON.stringify({state,format:'doufeng-workspace',version:1},null,2);
  assert.ok(text.length>maxWorkspaceBytes);
  assert.equal(workspaceBytes(parseBackup(text)),maxWorkspaceBytes);
  state.records[0].summary+='b';
  assert.throws(()=>checkedImport(state),{status:413});
});
test('导入不接受空文件、缺失工作区内容或形似备份的其他文档',()=>{
  for(const content of ['','{','null','[]','{}','{"format":"other","records":[],"drafts":[]}',
    '{"state":{},"format":"doufeng-workspace","version":1}',
    '{"state":{"records":[],"drafts":[]},"format":"doufeng-workspace","version":2}'])
    assert.throws(()=>parseBackup(content));
});
