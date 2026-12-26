import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DouyinOpenCli } from '../server/douyin-open-cli.mjs';
import { readCoastVotes } from '../server/coast-votes.mjs';

const workId = '9223372036854775807', options = ['雨夜山城', '沙漠拉力'];
const stamp = '2026-12-15T03:01:00.000Z';
const owner = createHash('sha256').update(JSON.stringify('account-one')).digest('hex').slice(0, 24);
const video = { VideoId: workId, Title: '落日海岸', CreateTime: 1797300000 };
const videos = { Videos: [video], HasMore: false };
const row = (CommentId, Uid, Text) => ({ CommentId, User: { Uid }, Text });
const empty = { Comments: [], HasMore: false, Total: 0 };
function fixture({ who = ['account-one'], works = [videos], comments = [empty] } = {}) {
  const calls = [];
  let authIndex = 0, workIndex = 0, page = 0;
  const cli = new DouyinOpenCli({
    binary: resolve('mock-not-installed.exe'), env: {}, now: () => Date.parse(stamp), available: async () => true,
    run: async (_, args) => {
      calls.push(args);
      if (args[0] === '--version') return { exitCode: 0, stdout: 'douyin-open-cli version 1.0.6' };
      const data = args[0] === 'auth' ? { logged_in: true, open_id: who[authIndex++] ?? who.at(-1) } :
        args[0] === 'video' ? works[workIndex++] : comments[page++];
      const json = typeof data === 'string' ? data : JSON.stringify(data);
      return { exitCode: 0, stdout: `{"ok":true,"data":{"err_no":0,"data":${json}}}` };
    }
  });
  return { cli, calls, read: input => readCoastVotes(cli, { workId, options, ...input }) };
}

test('an owner-only, in-review or deleted post is rejected before reading comments',async()=>{
  for (const flag of [{PrivateStatus:1},{IsInReview:true},{IsDelete:1},{IsPublic:false}]) {
    const f=fixture({works:[{...videos,Videos:[{...video,...flag}]}]});
    await assert.rejects(f.read(),/不可公开/);
    assert.ok(!f.calls.some(args=>args[0]==='comment'));
  }
});

test('coast votes verify the work, preserve int64 IDs and cursors, and return only aggregates', async () => {
  const f = fixture({
    works: [{ Videos: [{...video, VideoId:'999'}], HasMore: true, Cursor: '9007199254740993' }, videos],
    comments: [
      '{"Comments":[{"CommentId":9223372036854775806,"Text":"A","User":{"Uid":9007199254740992}},'+
      '{"CommentId":9223372036854775807,"Text":"2","User":{"Uid":9007199254740993}}],"HasMore":true,"Cursor":9007199254740993,"Total":4}',
      { comment_list: [
        { cid: '9223372036854775806', user: { uid: '9007199254740992' }, text:'A' },
        { cid: 5, text: '我选择Ａ：雨夜山城！', user: { sec_uid: 'private-user' } },
        { CommentInfo: { CommentId: 6, Text:'private-message' }, UserInfo: { OpenUid:'private-user' } }
      ], has_more: 0, total: 4 }
    ]
  });
  const result = await f.read({expectedOwner: owner});
  assert.deepEqual(result, {owner, counts: [2,1], total: 3, duplicates: 1, ignored: 1, complete: true,
    checkedAt: stamp, title: video.Title, createdAt: String(video.CreateTime)});
  assert.deepEqual(f.calls[3], ['video','list','--count','30','--max-time','9007199254740993','--output','json']);
  for(const [i,token] of ['0','9007199254740993'].entries()) {
    assert.deepEqual(f.calls[4+i], ['comment','list','--video-id',workId,'--page-size','50','--page-token',token,'--output','json']);
  }
  assert.equal(f.calls.at(-1)[0], 'auth');
});

test('votes require explicit one-sided comments from distinct identifiable authors and ignore replies', async () => {
  const invalid = ['不要A','A/B','雨夜山城还是沙漠拉力','B站','11','不支持雨夜山城','A 沙漠拉力','A?','我选A和B'];
  const comments = [
    row(1, 10, '1'), row(2, 10, '支持雨夜山城'), row(3, 10, 'B'),
    row(4, 11, '沙漠拉力'), row(5, 11, '我投B一票'), row(6, 12, '2'), row(7, 13, 'a'),
    {...row(8, 14, 'B'), ReplyId:'123'}, {...row(9, 15, 'A'), reply_to_reply_id:1},
    row(10, 0, 'A'), { CommentId:11, Text:'A', User: { Nickname:'no stable id' } },
    ...invalid.map((body,i)=>row(12+i, 20+i, body))
  ];
  const result = await fixture({comments:[{Comments: comments, HasMore:false}]}).read();
  assert.deepEqual(result.counts, [1,2]);
  assert.equal(result.duplicates, 2);
  assert.equal(result.ignored + result.total + result.duplicates, comments.length);
});

test('an empty poll is complete but missing records and capped pagination cannot settle a vote', async () => {
  const actual = await fixture().read();
  assert.equal(actual.complete,true);
  assert.equal(actual.total,0);
  const partial = await fixture({comments:[{...empty,Total:9}]}).read();
  assert.equal(partial.complete,false);
  for (const missing of [{FilterReason:{1:'hidden'}}, {CommentIds:[1,2]}]) {
    const tally = await fixture({comments:[{...empty, ...missing}]}).read();
    assert.equal(tally.complete,false);
  }
  const pages = Array.from({length:20}, (_,i)=>({ Comments: [row(i+1,i+1,'B')], Cursor:i+1, HasMore:true }));
  const capped = await fixture({comments:pages}).read();
  assert.deepEqual(capped.counts,[0,20]);
  assert.equal(capped.complete,false);
});

test('no comments on unverified works, mismatched owners, or unauthorized accounts', async () => {
  for(const f of [
    fixture({who:['']}),
    fixture({who:['other']}),
    fixture({works:[{ Videos:[{...video,VideoId:'1234'}], HasMore:false }]}),
    fixture({works:[{ Videos:[], HasMore:true, Cursor:42 },{ Videos:[], HasMore:true, Cursor:42 }]})
  ]){
    await assert.rejects(f.read({expectedOwner:owner}));
    assert(!f.calls.some(args=>args[0]==='comment'));
  }
  await assert.rejects(fixture({who:['account-one','changed']}).read(),/账号发生变化/);
});

test('invalid, mixed-work, repeated cursor and unstable pages never produce final counts', async () => {
  const full = { Comments:[row(1,8,'A')], HasMore:true, Cursor:99 };
  for(const pages of [
    [{Comments:[],HasMore:true,Cursor:1}], [{Comments:[]}], [{Comments:null,HasMore:false}],
    [{Comments:[{...row(1,8,'A'),ItemId:333}],HasMore:false}],
    [{Comments:[{Text:'A'}],HasMore:false}], [{...full,Cursor:'0'}],
    [full,full], [full,{Comments:[row(1,9,'B')],HasMore:false}],
    [{...full,Total:2},{Comments:[row(2,9,'B')],HasMore:false,Total:3}]
  ]) await assert.rejects(fixture({comments:pages}).read());
});

test('coast reader refuses rounded IDs, arbitrary flags and all comment writes before invocation', async () => {
  const f = fixture();
  for(const id of [0,Number(workId),'0','01','-2','9223372036854775808','7 --yes']) await assert.rejects(f.read({workId:id}));
  await assert.rejects(f.read({options:['A','a']}));
  for(const item of [{videoId:workId,pageToken:0},{videoId:workId,data:{}},{videoId:workId,pageToken:'1 --debug-unsafe'}]) {
    await assert.rejects(f.cli.comments(item), {code:'INVALID_INPUT'});
  }
  const valid = ['comment','list','--video-id',workId,'--page-size','50','--page-token','0','--output','json'];
  for(const args of [['comment','create','--yes'],['comment','reply','--yes'],[...valid,'--yes'],[...valid,'--data','{}'],
    ['comment','list','--video-id '+workId,...valid.slice(4)],valid.with(7,'1 --yes'),valid.with(5,'500')]) {
    await assert.rejects(f.cli.invoke(args),{code:'CLI_COMMAND_DENIED'});
  }
  assert.deepEqual(f.calls,[]);
});
