// Synthetic records for tests under a new, empty runtime directory only.
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { hashFile } from '../../lib/fs-utils.mjs';

export async function indexWorkflow(f) {
  const { dir, manifest } = f, originalRunId = manifest.originalRunId, store = join(dir, 'jimeng-workflow');
  await mkdir(store, { recursive:true });
  const save = (path, data) => writeFile(path, JSON.stringify(data));
  const index = { version:1, policyVersion:4, activeRunId:originalRunId, automationId:'offline',
    runbook:join(store,'RUNBOOK.md'), recipe:join(store,'recipe.json'), policy:join(store,'policy.json'),
    state:join(store,'state.json'), publicationManifest:join(store,'manifest.json') };
  const state = { originalRunId, updatedAt:new Date().toISOString(), automationId:index.automationId, continuationPolicyVersion:4,
    continuationPolicyPath:index.policy, publicationManifest:index.publicationManifest };
  const policy = { originalRunId, automationId:index.automationId, version:4, maxOwnBrowserWindows:1,
    durationPerShotSeconds:5, aspectRatio:'9:16', resolution:'720p', model:'Seedance 2.0 Fast', provider:'jimeng-web',
    credits:{source:'free-gifts-only',purchaseAllowed:false}, generateAdditionalVideos:false,
    idempotency:{ persistUniqueIntentBeforeClick:true, compareInputHashAndPromptBeforeSubmission:true,
      downloadOrAssemblyFailureDoesNotRegenerate:true, neverResubmitStatuses:['submitted','queued','running','uncertain'] },
    publicationAuthorizedByThisChange:true,
    publication:{ manifest:index.publicationManifest, scope:'same-completed-video-once', accountId:manifest.accountId,
      visibility:'public', contentDeclaration:'ai-generated', scheduleMode:'when-ready', maxPerDay:1,
      enableOnlyAfterVerifiedCompleteAsset:true, keepLegacyDailyGenerationDisabled:true,
      neverResubmitStatuses:['running','submitting','submitted','published','uncertain'] } };
  const recipe = { originalRunId, title:manifest.title, firstFrames:[], completedOriginalShots:manifest.sources.slice(0,2),
    originalPlan:{shots:manifest.sources.map(row=>({prompt:'Unique prompt '+row.shot}))},
    publicationManifest:index.publicationManifest, jimengShots:[], assemblyInput:join(store,'assembly-input.json') };
  const assembly = { output:manifest.asset, duration:20, fit:'contain', clips:manifest.sources.map(row=>row.path) };
  for (const { shot, sha256, download } of manifest.sources) {
    const path = join(store, 'frame-' + shot + '.png');
    if (f.renderFrame) await f.renderFrame(manifest.sources[shot-1], path);
    else await writeFile(path, 'Test fixture for shot ' + shot);
    const frame = { path, sha256:await hashFile(path) };
    recipe.firstFrames.push(frame);
    if (shot <= 2) continue;
    const plan = { originalRunId, shot, model:policy.model, provider:policy.provider, input:path, inputSha256:frame.sha256,
      prompt:'Unique prompt ' + shot, durationSeconds:5, aspectRatio:policy.aspectRatio, resolution:policy.resolution,
      quantity:1, mode:'首尾帧' };
    recipe.jimengShots.push(plan);
    const lastContinuationIntent = join(store,shot===3?'shot-3-fast-intent.json':'shot-4-intent.json');
    const lastContinuationResult = join(store,'result-' + shot + '.json');
    const intentId = 'original-' + shot;
    await save(lastContinuationIntent, { ...plan, intentId });
    await save(lastContinuationResult, { originalRunId, intentId, shot, status:'completed', accepted:true, outputSha256:download?.sha256 ?? sha256 });
    state['shot'+shot] = { shot, model:plan.model, lastContinuationIntent, lastContinuationResult, status:'completed', outputRetrieved:true };
  }
  await Promise.all([save(join(store,'index.json'),index), save(index.state,state), save(index.recipe,recipe),
    save(index.policy,policy), save(index.publicationManifest,manifest), save(recipe.assemblyInput,assembly),
    writeFile(index.runbook,'Synthetic isolated workflow '+originalRunId)]);
  return { index, state, policy, recipe, assembly, save };
}
