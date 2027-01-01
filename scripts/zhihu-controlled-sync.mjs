/** Existing workflow hook: shared baseline, deterministic node merges, frozen scheduled revisions. */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {syncArticleProperties} from './zhihu-article-properties.mjs';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const atom=(a,b)=>a.title===b.title&&a.text===b.text&&a.format===b.format&&a.tableOfContents===b.tableOfContents;
function acceptedColumns(article){
 return [...new Set((article.contributions??[]).filter(item=>item.state==='accepted')
  .map(item=>item.column?.url_token||item.column?.id).filter(Boolean).map(String))].sort();
}
function matchesReceiptColumns(actual,receipt,legacyColumn){
 return receipt?.columnIds ? same([...actual].sort(),[...receipt.columnIds].sort()) : actual.includes(legacyColumn);
}
function sameDraftSource(planned,source){
 return planned?.fingerprint===source.fingerprint&&planned.parentRemId===source.parentRemId&&
  planned.nodes[0].title===source.nodes[0].title&&
  ['columnParent','columnTargets','archiveBinding','tagTrigger','nestedParentRemId'].every(key=>same(planned[key],source[key]));
}
// A public draft retains its last published body until explicit promotion.
// A projection-only revision must match that frozen receipt, even if the
// author has since reorganized or edited the underlying RemNote draft.
async function verifyAutomaticRevisionSource(o,revision,readOnly){
 const {sourceSnapshot,articleMarker,isPublicationDraft,refreshSourceTagContent,readTagContent}=
  o.runtime??await import('../dist/workflows/remnote-zhihu.js');
 const receipt=o.state.receipts.find(r=>r.articleId===revision.articleId);
 if(receipt?.stage==='archived'&&!revision.promotion&&isPublicationDraft(receipt.source)&&isPublicationDraft(revision.source)){
  const projected=structuredClone(receipt.source);
  await readOnly(()=>refreshSourceTagContent(o.reader,projected));
  assert(sameDraftSource(projected,revision.source)&&same(projected.nodes,revision.source.nodes),
   'sync_source_changed_before_automatic_revision');
  const root=await readOnly(()=>o.reader.read(projected.remId));
  assert(root.remId===projected.remId&&root.remType!=='portal','sync_source_changed_before_automatic_revision');
  // The verified published tag and cleared title bind the original article
  // even after the author relocates its source. A new marker requires the
  // normal live-source guard and a fresh promotion review.
  if(!articleMarker(root.title)&&root.title===projected.nodes[0].text&&root.parentRemId){
   const shared=o.reader.sharedPublishedTagRemId??o.cfg.unified?.sharedPublishedTagRemId;
   const legacy=projected.tagTrigger?.publishedTagRemId??projected.archiveBinding?.publishedTagRemId??o.cfg.publishedTagRemId;
   const tagId=[shared,legacy].find(id=>id&&root.tags?.some(tag=>tag.tagRemId===id));
   if(tagId){
    const tag=await readOnly(()=>o.reader.read(tagId));
    const documentId=projected.columnParent?.documentRemId??projected.archiveBinding?.documentRemId??
     projected.tagTrigger?.triggerTagRemId??o.cfg.documentRemId;
    if(tag.remId===tagId&&tag.title==='已发布'&&tag.remType!=='portal'&&
     (tagId===shared||tag.parentRemId===documentId)){
     if(tagId===shared&&o.reader.editableTagContent)assert(
      await readOnly(()=>readTagContent(o.reader,tagId))==='published','sync_source_changed_before_automatic_revision');
     return;
    }
   }
  }
 }
 const fresh=await readOnly(()=>sourceSnapshot(o.reader,revision.source));
 const frozenTitle=revision.source.nodes[0].title,liveTitle=fresh.nodes[0].title;
 const archivedMarkerCleared=!revision.promotion&&Boolean(articleMarker(frozenTitle))&&!articleMarker(liveTitle);
 assert(fresh.fingerprint===revision.source.fingerprint&&fresh.parentRemId===revision.source.parentRemId&&
  (liveTitle===frozenTitle||archivedMarkerCleared),'sync_source_changed_before_automatic_revision');
}
async function recoverReviewedBaseline(o,item,planned,readOnly){
 const {sync,state,publisher,cfg}=o,draft=item.draft;
 if(!draft||draft.status==='creating')return false;
 const base=sync.drafts[item.source.remId];
 if(!base||base.draftId!==item.id||!sameDraftSource(planned,draft.source))return false;
 if(base.sourceBaseline.fingerprint===draft.source.fingerprint&&atom(base.cloudBaseline??{},draft))return false;
 // A blocked review with no issues was previously approved and invalidated
 // by controlled sync. It records a verified version, not author permission.
 const verified=draft.status==='ready'||(state.reviews??[]).some(review=>
  review.sourceRemId===draft.source.remId&&review.draftId===item.id&&review.fingerprint===draft.source.fingerprint&&
  (review.status==='approved'||review.status==='blocked'&&Array.isArray(review.issues)&&review.issues.length===0));
 if(!verified)return false;
 const cloud=await readOnly(()=>publisher.readDraft(item.id));
 if(cloud.id!==item.id||cloud.authorId!==cfg.accountId||cloud.state!=='draft'||!atom(cloud,draft))return false;
 const raw=await readOnly(()=>publisher.syncModel('read-article',{id:item.id,draft:true}));
 if(String(raw.id)!==item.id||raw.author?.id!==cfg.accountId||raw.state!=='draft'||raw.content_need_truncated||
  !atom(await publisher.syncModel('view',{article:raw}),draft))return false;
 sync.drafts[draft.source.remId]={referenceVersion:draft.referenceVersion,draftId:item.id,sourceBaseline:draft.source,
  articleBaseline:raw,cloudBaseline:cloud,seriesLabel:draft.seriesLabel,projectionPolicyVersion:base.projectionPolicyVersion};
 o.saveSync();
 return true;
}
async function recoverDraftWrite(o,item,operation,planned,readOnly){
 const {sync,publisher,cfg}=o,{source,prepared}=operation,draft=item.draft;
 const base=sync.drafts[source.remId];
 assert(draft&&base&&source.remId===draft.source.remId&&base.draftId===item.id,'sync_pending_operation_requires_review');
 assert((draft.source.fingerprint===base.sourceBaseline.fingerprint||draft.source.fingerprint===source.fingerprint)&&
  sameDraftSource(planned,source),
  'sync_pending_operation_requires_review');
 const cloud=await readOnly(()=>publisher.readDraft(item.id));
 assert(cloud.id===item.id&&cloud.authorId===cfg.accountId&&cloud.state==='draft'&&atom(cloud,prepared),'sync_pending_operation_requires_review');
 const raw=await readOnly(()=>publisher.syncModel('read-article',{id:item.id,draft:true}));
 assert(String(raw.id)===item.id&&raw.author?.id===cfg.accountId&&raw.state==='draft'&&!raw.content_need_truncated&&
  atom(await publisher.syncModel('view',{article:raw}),prepared),'sync_pending_operation_requires_review');
 const seriesLabel=operation.seriesLabel??base.seriesLabel;
 if(!prepared.referenceVersion)delete draft.referenceVersion;
 if(prepared.nestedLinksReady===undefined)delete draft.nestedLinksReady;
 Object.assign(draft,prepared,{source,seriesLabel,status:'review',reviewMode:'automatic'});o.saveState();
 sync.drafts[source.remId]={referenceVersion:prepared.referenceVersion,draftId:item.id,sourceBaseline:source,articleBaseline:raw,cloudBaseline:cloud,seriesLabel,
  projectionPolicyVersion:operation.projectionPolicyVersion??base.projectionPolicyVersion};
 delete sync.operations[item.id];o.saveSync();
}
/** Bounded retry is used only for reads, never for a native write or publication. */
export async function retrySyncRead(read,pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))){
 for(let attempt=0;attempt<2;attempt++){
  try{return await read();}
  catch(error){
   const message=error instanceof Error?error.message:'';
   const transient=/MCP request failed|MCP.*timed out|remnote_.*(?:timeout|request failed)|Zhihu client (?:failed: (?:HTTPError|ConnectionError|Timeout|ReadTimeout)|timed out)/i.test(message);
   if(!transient||attempt)throw error;
   await pause(2000);
  }
 }
}
// Bind author confirmation to this exact review, independent of the next audit slot.
export function revisionVersion(account, r){
 return createHash('sha256').update(JSON.stringify([account,r.articleId,r.previewId,r.source.fingerprint,
  r.prepared.title,r.prepared.html,r.prepared.format,r.prepared.referenceVersion,r.prepared.tableOfContents,
  r.expectedPublic.title,r.expectedPublic.content,acceptedColumns(r.expectedPublic),Boolean(r.promotion),...(r.projectionPolicyVersion?[r.projectionPolicyVersion]:[]),...(r.legacyFooter?['legacy-footer']:[])])).digest('hex');
}
export async function auditControlled(o){
 const {applyDraftDate,applyAutomaticDraftDate,snapshotArticle,refreshSourceTagContent,scanArticles,validateArticle,isPublicationDraft,eligibleArticleSource,articleMarker}=o.runtime??await import('../dist/workflows/remnote-zhihu.js');
 const {state,sync,publisher,reader,cfg,slot}=o;
 delete o.propertyTagValues;
 const projectionPolicyVersion=publisher.projectionPolicyVersion?.();
 sync.revisions??={};sync.operations??={};sync.articles??={};sync.drafts??={};
 const reports=[],propertyIssues=new Map();
 let pulled=0;
 const readOnly=read=>retrySyncRead(read,o.readPause);
 const report=(id,title,status,issue,draftId)=>reports.push({articleId:id,sourceRemId:entries.find(e=>e.id===id)?.source.remId,title,status,issues:[...(issue?[issue]:[]),...(propertyIssues.get(id)??[])],publicationSlot:slot,...(draftId?{editorUrl:`https://zhuanlan.zhihu.com/p/${draftId}/edit`}:{}),url:`https://zhuanlan.zhihu.com/p/${id}`});
 const scan=await readOnly(()=>scanArticles(reader,cfg.documentRemId,cfg.publishedTagRemId,cfg.aiGeneratedTagRemId,state));
 const plannedSources=new Map(scan.sources.map(s=>[s.remId,s]));
 const eligible=new Set(plannedSources.keys());
 const promotions=new Map(scan.promotions.map(s=>[s.remId,s]));
 const completed=new Set(state.receipts.map(r=>r.source.remId));
 const allEntries=[...state.receipts.filter(r=>(!r.legacyArchived||cfg.unified)&&['verified','archived'].includes(r.stage)).map(r=>({id:r.articleId,source:r.source,published:true,receipt:r})),
  ...(state.drafts??[]).filter(d=>d.draftId&&d.status!=='published'&&!completed.has(d.source.remId)&&d.reviewMode==='automatic'&&eligible.has(d.source.remId)).map(d=>({id:d.draftId,source:d.source,published:false,draft:d}))]
  .filter(item=>!o.promotionsOnly||(item.published&&isPublicationDraft(item.source)));
 const targeted=Boolean(o.sourceRemId||o.publicSourceRemId);
 const entries=o.sourceRemId?allEntries.filter(item=>!item.published&&item.source.remId===o.sourceRemId):
  o.publicSourceRemId?allEntries.filter(item=>item.published&&item.source.remId===o.publicSourceRemId):allEntries;
 if(targeted&&entries.length!==1)throw Error('sync_targeted_recovery_source_missing');
 const interrupted=entries.findIndex(item=>item.id===sync.auditCursor);
 if(interrupted>=0)entries.push(...entries.splice(0,interrupted+1));
 const entryIds=new Set(allEntries.map(item=>item.id));
 const partialReports=new Map((state.syncFeedback?.articles??[]).filter(row=>targeted||entryIds.has(row.articleId)).map(row=>[row.articleId,row]));
 if(!o.sourceRemId&&cfg.articlePropertyTags&&cfg.articlePropertyTags.pinWritesEnabled!==false){
  try{
   const tagged=await readOnly(()=>reader.tagged(cfg.articlePropertyTags.pinned));
   o.multiplePinTags=Boolean(tagged.truncated||tagged.hasMore||tagged.results.filter(row=>completed.has(row.remId)).length>1);
  }catch{ o.multiplePinTags=true; }
 }
 for(const item of entries){
  let title=item.source.nodes[0].text;
  // If an individual item stalls, begin the next audit with its successor.
  // Existing operation and revision recovery fences still guard this item.
  if(!targeted){sync.auditCursor=item.id;sync.auditWorkerPid=process.pid;o.saveSync();}
  try{
   const operation=sync.operations[item.id];
   if(operation?.stage==='draft-writing'&&!item.published){
    await recoverDraftWrite(o,item,operation,plannedSources.get(item.source.remId),readOnly);
    report(item.id,title,'synchronized',undefined,item.id);continue;
   }
   if(!operation&&!item.published&&await recoverReviewedBaseline(o,item,plannedSources.get(item.source.remId),readOnly)){
    report(item.id,title,'synchronized',undefined,item.id);continue;
   }
   if(o.sourceRemId)throw Error(operation?'sync_pending_operation_requires_review':
    partialReports.get(item.id)?.issues?.[0]??'sync_targeted_recovery_unverified');
   const recoveringPull=operation?.stage==='pull-verified'&&operation.decision==='remote'&&item.published&&!o.projectionOnly;
   if(operation&&!recoveringPull)throw Error('sync_pending_operation_requires_review');
   const pending=sync.revisions[item.id];
   if(['creating','writing','submitting','published'].includes(pending?.stage)){
    throw Error(pending.issue??'sync_unknown_revision_result');
   }
   // A known draft whose title was trimmed by the editor is recovered by the
   // existing draft writer, which verifies the full previous body and format.
   if(!item.published&&item.draft.status==='creating'&&item.draft.title!==item.draft.title.trim()){
    report(item.id,title,'unchanged',undefined,item.id);continue;
   }
   const waitingForFinal=item.published&&isPublicationDraft(item.source);
   let promotion=waitingForFinal&&item.receipt.stage==='archived'?promotions.get(item.source.remId):undefined;
   // External public drafts now remain in place with their verified published tag.
   // Their trigger tag has been removed, so find promotion by the original receipt.
   if(waitingForFinal&&item.receipt.stage==='archived'&&!promotion&&item.source.tagTrigger){
    const trigger=item.source.tagTrigger;
    const candidate=await readOnly(()=>snapshotArticle(reader,item.source.remId,true,cfg.aiGeneratedTagRemId,true));
    const root=candidate.nodes[0];
    if(root.remType==='document'&&articleMarker(root.title)==='%'){
     assert(candidate.parentRemId===item.source.parentRemId,'sync_promotion_source_moved');
     const shared=cfg.unified?.sharedPublishedTagRemId;
     const ids=(root.tags??[]).filter(tag=>tag.tagRemId===shared||(trigger.publishedTagRemId?tag.tagRemId===trigger.publishedTagRemId:tag.name==='已发布')).map(tag=>tag.tagRemId);
     const matches=[];
     for(const id of ids){
      const tag=await readOnly(()=>reader.read(id));
      if(tag.remId===id&&(id===shared||tag.parentRemId===trigger.triggerTagRemId)&&tag.title==='已发布'&&tag.remType!=='portal')matches.push(id);
     }
     const publishedTag=matches.includes(shared)?shared:matches.length===1?matches[0]:undefined;
     assert(publishedTag,'sync_promotion_published_tag_missing');
     candidate.tagTrigger={...trigger,publishedTagRemId:publishedTag};
     if(item.source.columnParent)candidate.columnParent=item.source.columnParent;
     if(item.source.columnTargets)candidate.columnTargets=item.source.columnTargets;
     if(item.source.archiveBinding)candidate.archiveBinding=item.source.archiveBinding;
     promotion=candidate;
    }
   }
   // %% articles remain public drafts. Re-render only the original frozen body
   // until an explicit promotion, including drafts in the historical writing bucket.
   const linksOnly=waitingForFinal&&!promotion&&Boolean(item.receipt.referenceVersion||projectionPolicyVersion);
   if(waitingForFinal&&!promotion&&!linksOnly){
    if(pending?.stage==='approved'){pending.stage='cancelled';delete pending.issue;o.saveSync();}
    continue;
   }
   let base=item.published?sync.articles[item.id]:sync.drafts[item.source.remId];
   let remote;
   try{remote=await readOnly(()=>publisher.syncModel('read-article',{id:item.id,draft:!item.published}));}
   catch(error){
    if(!item.published||error.message!=='Zhihu client failed: sync_article_not_found')throw error;
    const root=await readOnly(()=>reader.read(item.source.remId));
    if(!item.receipt.legacyArchived||root.remId!==item.source.remId||!root.remType||root.remType==='document'){
     if(sync.retiredArticles?.[item.id]){delete sync.retiredArticles[item.id];o.saveSync();}
     throw Error('sync_article_remote_missing_requires_review');
    }
    const absence=await readOnly(()=>publisher.syncModel('confirm-article-absence',{id:item.id}));
    if(!absence.absent||absence.detailStatus!==404)throw Error('sync_article_remote_missing_requires_review');
    sync.retiredArticles??={};
    sync.retiredArticles[item.id]={sourceRemId:root.remId,verifiedAt:new Date().toISOString(),inventoryCount:absence.inventoryCount};
    if(pending?.stage==='approved'){pending.stage='cancelled';delete pending.issue;}
    o.saveSync();report(item.id,title,'retired');continue;
   }
   if(sync.retiredArticles?.[item.id]){delete sync.retiredArticles[item.id];o.saveSync();}
   assert.equal(remote.state,item.published?'published':'draft');assert.equal(remote.author.id,cfg.accountId);
   if(item.published&&cfg.articlePropertyTags&&!recoveringPull){
    try{
     const result=await syncArticleProperties(o,item.receipt,remote);
     remote=result.article;
     if(result.issues.length)propertyIssues.set(item.id,result.issues);
    }catch(error){propertyIssues.set(item.id,[error instanceof Error&&/^sync_[a-z_]+$/.test(error.message)?error.message:'sync_article_properties_unconfirmed']);}
   }
   if(item.published&&item.receipt.columnIds)assert(matchesReceiptColumns(acceptedColumns(remote),item.receipt,cfg.columnId),'sync_revision_column_membership_changed');
   if(!base){
    // Bootstrap from the last verified workflow snapshot, never from an unchecked live source.
    const saved=item.published?item.receipt:item.draft;
    let baseline=remote;
    if(item.receipt?.legacyArchived){
     assert(typeof saved.html==='string'&&saved.html&&saved.source.nodes.length,'sync_legacy_baseline_missing');
     baseline={...remote,title:saved.title,content:saved.html,settings:{...remote.settings,table_of_contents:{enabled:Boolean(saved.tableOfContents)}}};
     const verified=await publisher.syncModel('view',{article:baseline});
     assert(verified.title===saved.title&&verified.text===saved.text&&verified.format===saved.format,'sync_legacy_baseline_unverified');
    }else{
     const cloud=item.published?await publisher.verify(item.id):await publisher.readDraft(item.id);
     assert.equal(cloud.title,saved.title);assert.equal(cloud.text,saved.text);assert.equal(cloud.format,saved.format);
     assert(atom(await publisher.syncModel('view',{article:remote}),saved),'sync_baseline_cloud_changed');
    }
    base={sourceBaseline:saved.source,articleBaseline:baseline,publishedSnapshot:item.published?baseline:undefined};
    if(item.published)sync.articles[item.id]=base;else sync.drafts[item.source.remId]={...base,draftId:item.id};
    o.saveSync();
   }
   let baselineArticle=base.publishedSnapshot??base.articleBaseline;
   if(!baselineArticle){
    const prepared=await publisher.prepare(base.sourceBaseline.nodes,'待发布',base.seriesLabel,base.sourceBaseline.draftCompletedOn);
    assert.equal(prepared.title,base.cloudBaseline.title);
    assert.equal(prepared.text,base.cloudBaseline.text);assert.equal(prepared.format,base.cloudBaseline.format);
    baselineArticle={id:item.id,title:prepared.title,content:prepared.html,author:{id:cfg.accountId},state:'draft'};
    base.articleBaseline=baselineArticle;o.saveSync();
   }
   const planned=plannedSources.get(item.source.remId);
   const draftMode=planned?.nestedParentRemId?isPublicationDraft(planned):undefined;
   let source=linksOnly?structuredClone(item.source):promotion??await readOnly(()=>snapshotArticle(reader,item.source.remId,Boolean(item.source.tagTrigger),cfg.aiGeneratedTagRemId,true,draftMode));
   if(linksOnly)await readOnly(()=>refreshSourceTagContent(reader,source));
   const checkRoot=current=>{
    if(!item.published||promotion)assert(eligibleArticleSource(promotion??item.source,current),'sync_document_required');
   };
   checkRoot(source);
   const route=!item.published&&planned?planned:item.source;
   if(route.tagTrigger&&!promotion)source.tagTrigger=route.tagTrigger;
   if(route.columnParent&&!promotion)source.columnParent=route.columnParent;
   if(route.columnTargets&&!promotion)source.columnTargets=route.columnTargets;
   if(route.archiveBinding)source.archiveBinding=route.archiveBinding;
   if(route.nestedParentRemId)source.nestedParentRemId=route.nestedParentRemId;
   if(promotion||linksOnly){
    await publisher.syncModel('assert-published',{before:baselineArticle,article:remote});
    assert(atom(await publisher.syncModel('view',{article:remote}),item.receipt),'sync_baseline_cloud_changed');
   }
   const draftCompletedOn=base.sourceBaseline.draftCompletedOn;
   if(!item.published||promotion)await applyDraftDate(reader,source,state,new Date(),o.saveState);
   else if(item.source.draftCompletedOn)source.draftCompletedOn=item.source.draftCompletedOn;
   let legacyFooter=Boolean(item.receipt?.legacyArchived&&item.receipt.firstPublishedAt);
   const legacyTransition=item.published&&item.receipt.legacyArchived&&!legacyFooter
    ?await publisher.syncModel('legacy-footer-transition',{before:baselineArticle,article:remote}):null;
   if(legacyTransition){baselineArticle=legacyTransition.baseline;legacyFooter=true;}
   const blogFooter=(item.published?item.receipt:item.draft)?.blogFooter;
   const metadataMode={declaration:base.sourceBaseline.nodes[0]?.declaration?.text,...(legacyFooter?{plainBody:false}:{}),...(blogFooter?{blogFooter}:{})};
   const reconciliation={...metadataMode,draftCompletedOn,allowSourceRemoval:item.published};
   let decision;
   if(recoveringPull){
    const before=operation.sourceBefore;
    assert(before?.remId===source.remId&&before.parentRemId===source.parentRemId&&!linksOnly&&!promotion,'sync_verified_pull_source_changed');
    if(operation.sourceAfter)assert(operation.sourceAfter.fingerprint===source.fingerprint,'sync_verified_pull_source_changed');
    else assert(same(before.nodes.map(n=>[n.remId,n.parentRemId,n.depth]),source.nodes.map(n=>[n.remId,n.parentRemId,n.depth])),'sync_verified_pull_source_changed');
    assert(operation.remote?.id===item.id&&operation.remote.author?.id===cfg.accountId&&operation.remote.state==='published','sync_verified_pull_public_changed');
    assert(atom(await publisher.syncModel('view',{article:operation.remote}),await publisher.syncModel('view',{article:remote}))&&same(acceptedColumns(operation.remote),acceptedColumns(remote)),'sync_verified_pull_public_changed');
    await publisher.syncModel('verify',{...metadataMode,draftCompletedOn,source,before,article:remote});
    decision={direction:'remote'};
   }else decision=linksOnly?{direction:'none'}:promotion?{direction:'local'}:await publisher.syncModel('reconcile',{...reconciliation,baselineSource:base.sourceBaseline,source,baselineArticle,article:remote});
   if(source.draftCompletedOn!==draftCompletedOn){
    if(!['none','local'].includes(decision.direction))throw Error('sync_draft_date_conflict');
    decision.direction='local';
   }
   if(decision.direction==='conflict')throw Error(decision.code);
   // Use the original verified content for retrospective draft dates, including
   // a policy-only revision of an otherwise unchanged article.
   // A blog counterpart can appear, move or disappear without any article edits.
   const footerChanged=publisher.currentBlogFooter && !same(blogFooter,await publisher.currentBlogFooter(source.nodes[0]));
   const declarationChanged=!same(base.sourceBaseline.nodes[0]?.declaration, source.nodes[0]?.declaration);
   const frozenLabelChanged=linksOnly&&!same(base.sourceBaseline.nodes.map(n=>n.writingLabel),source.nodes.map(n=>n.writingLabel));
   const policyChanged=footerChanged||declarationChanged||frozenLabelChanged||Boolean(projectionPolicyVersion&&base.projectionPolicyVersion!==projectionPolicyVersion);
   if(item.published&&!promotion&&!legacyFooter&&(['local','merge'].includes(decision.direction)||(decision.direction==='none'&&policyChanged))&&!source.draftCompletedOn){
    const original={...source,nodes:base.sourceBaseline.nodes.map(node=>({...node,createdAt:node.createdAt??source.nodes.find(current=>current.remId===node.remId)?.createdAt}))};
    const targetIds=new Set(reader.automaticDraftTime?.columnDocumentRemIds??[]);
    if(linksOnly&&(targetIds.has(source.parentRemId)||targetIds.has(source.columnParent?.documentRemId)||source.columnTargets?.some(column=>targetIds.has(column.documentRemId))||source.nodes[0]?.tags?.some(tag=>targetIds.has(tag.tagRemId)))){
     for(const node of original.nodes.filter(node=>node.createdAt===undefined)){
      try{const current=await readOnly(()=>reader.read(node.remId));if(current.remId===node.remId)node.createdAt=current.createdAt;}catch{/* Missing historical content is not timestamp evidence. */}
     }
    }
    applyAutomaticDraftDate(reader,original,state,new Date(),o.saveState);
    if(original.draftCompletedOn)source.draftCompletedOn=original.draftCompletedOn;
   }
   let policyMeta,policyPrepared;
   if((decision.direction==='none'||decision.direction==='converged'||legacyTransition&&decision.direction==='local')&&(policyChanged||legacyTransition)){
    policyMeta=await publisher.syncModel('metadata',{...metadataMode,draftCompletedOn,article:item.published?baselineArticle:remote});
    policyPrepared=await publisher.prepare(source.nodes,policyMeta.firstPublishedAt,policyMeta.seriesLabel??undefined,source.draftCompletedOn,legacyFooter);
    const cloud=await publisher.syncModel('view',{article:remote});
    if(!atom(policyPrepared,cloud))decision.direction='local';
    else if(legacyTransition||decision.direction==='converged')decision.direction='converged';
    else {base.projectionPolicyVersion=projectionPolicyVersion;o.saveSync();}
   }
   if(decision.direction==='none'&&item.published&&item.receipt.referenceVersion){
    const projection=await publisher.prepare(source.nodes);
    if(projection.referenceVersion!==item.receipt.referenceVersion)decision.direction='local';
   }
   if(decision.direction==='none'){
    const revision=sync.revisions[item.id];if(revision&&revision.stage==='approved'&&(revision.source?.fingerprint!==source.fingerprint||revision.prepared?.referenceVersion!==item.receipt?.referenceVersion||linksOnly||(projectionPolicyVersion&&revision.projectionPolicyVersion!==projectionPolicyVersion))){revision.stage='cancelled';delete revision.issue;o.saveSync();}
    report(item.id,title,'unchanged',undefined,sync.revisions[item.id]?.previewId);continue;
   }
   const meta=policyMeta??await publisher.syncModel('metadata',{...metadataMode,draftCompletedOn,article:item.published?baselineArticle:remote});
   if(decision.pullPlan){
    // Persist a recovery fence before RemNote writes. Unknown operations are never replayed.
    const bundle=o.bundle(item.id);
    sync.operations[item.id]={stage:'pulling',bundle,sourceBefore:source,remote,decision:decision.direction};o.saveSync();
    await o.apply(decision.pullPlan,bundle);
    const fresh=await snapshotArticle(reader,source.remId,Boolean(source.tagTrigger),cfg.aiGeneratedTagRemId,true,source.nestedParentRemId?isPublicationDraft(source):undefined);
    checkRoot(fresh);
    if(source.draftCompletedOn)fresh.draftCompletedOn=source.draftCompletedOn;
    if(source.columnParent)fresh.columnParent=source.columnParent;
    if(source.columnTargets)fresh.columnTargets=source.columnTargets;
    if(source.archiveBinding)fresh.archiveBinding=source.archiveBinding;
    if(source.tagTrigger)fresh.tagTrigger=source.tagTrigger;
    if(source.nestedParentRemId)fresh.nestedParentRemId=source.nestedParentRemId;
    assert(source.nodes.every(n=>fresh.nodes.some(f=>f.remId===n.remId)),'sync_original_identity_lost');
    if(decision.direction==='remote')await publisher.syncModel('verify',{...metadataMode,draftCompletedOn,source:fresh,before:source,article:remote});
    else{
     const changed=new Map(decision.pullPlan.changes.map(n=>[n.id,n]));
     for(const old of source.nodes){const actual=fresh.nodes.find(n=>n.remId===old.remId);assert(same(actual.richText,changed.get(old.remId)?.runs??old.richText),'sync_merge_readback_mismatch');assert.equal(actual.parentRemId,old.parentRemId);}
    }
    source=fresh;sync.operations[item.id].stage='pull-verified';sync.operations[item.id].sourceAfter=fresh;o.saveSync();pulled++;
   }
   title=source.nodes[0].text;
   if(decision.direction==='remote'||decision.direction==='converged'){
    const value={sourceId:source.remId,sourceBaseline:source,publishedSnapshot:item.published?remote:undefined,articleBaseline:remote,lastSyncAt:new Date().toISOString(),draftId:item.id,
     ...(decision.direction==='converged'&&policyPrepared?{projectionPolicyVersion}:{})};
    if(item.published){
     // A read of the current author-edited article must not depend on the
     // previous approved publishing version. Independently verify the same
     // canonical body, public identity, visibility and accepted columns.
     const latest=await readOnly(()=>publisher.syncModel('read-article',{id:item.id}));
     const captured=await publisher.syncModel('view',{article:remote}),actual=await publisher.syncModel('view',{article:latest});
     const columnIds=acceptedColumns(latest);
     assert(String(latest.id)===item.id&&latest.author?.id===cfg.accountId&&latest.state==='published'&&latest.is_visible!==false&&!latest.content_need_truncated&&latest.created===remote.created&&atom(actual,captured)&&matchesReceiptColumns(columnIds,item.receipt,cfg.columnId),'sync_remote_changed_before_baseline');
     const cloud={id:item.id,authorId:cfg.accountId,title:actual.title,text:actual.text,format:actual.format,tableOfContents:actual.tableOfContents,columnIds,url:`https://zhuanlan.zhihu.com/p/${item.id}`,...(Number.isInteger(latest.created)?{publishedEpoch:latest.created}:{})};
     const currentMeta=await publisher.syncModel('metadata',{...metadataMode,draftCompletedOn,article:remote});
     const bodyView=await publisher.syncModel('view',{article:{...remote,content:currentMeta.body}});
     Object.assign(item.receipt,cloud,{html:remote.content,source,bodyText:bodyView.text,firstPublishedAt:meta.firstPublishedAt,seriesLabel:meta.seriesLabel});o.saveState();
     sync.articles[item.id]=value;if(sync.revisions[item.id]&&!['completed','cancelled'].includes(sync.revisions[item.id].stage))sync.revisions[item.id].stage='cancelled';
    }
    else{
     const cloud=await publisher.readDraft(item.id);
     const prepared=await publisher.prepare(source.nodes,meta.firstPublishedAt,meta.seriesLabel??undefined,source.draftCompletedOn);
     assert(atom(cloud,prepared),'sync_remote_projection_requires_review');
     if(!prepared.referenceVersion)delete item.draft.referenceVersion;
     if(prepared.nestedLinksReady===undefined)delete item.draft.nestedLinksReady;
     Object.assign(item.draft,prepared,{source,status:'review',reviewMode:'automatic',seriesLabel:meta.seriesLabel??undefined});
     sync.drafts[source.remId]={...value,cloudBaseline:cloud,seriesLabel:meta.seriesLabel};o.saveState();
    }
    delete sync.operations[item.id];o.saveSync();report(item.id,title,'synchronized');continue;
   }
   const bodyPrepared=await publisher.prepare(source.nodes);
   const prepared=policyPrepared??await publisher.prepare(source.nodes,meta.firstPublishedAt,meta.seriesLabel??undefined,source.draftCompletedOn,legacyFooter);
   assert(bodyPrepared.referenceVersion===prepared.referenceVersion,'sync_reference_changed');
   if(item.published&&!promotion&&prepared.referenceVersion&&atom(prepared,await publisher.syncModel('view',{article:remote}))){
    if(pending?.stage==='approved')pending.stage='cancelled';
    if(projectionPolicyVersion)base.projectionPolicyVersion=projectionPolicyVersion;
    o.saveSync();report(item.id,title,'unchanged');continue;
   }
   if(item.published&&policyPrepared&&(remote.title_image&&!remote.managedIllustration||remote.comment_permission&&remote.comment_permission!=='all'||remote.creation_statement))throw Error('sync_public_settings_require_review');
   validateArticle(source,bodyPrepared,{receipts:state.receipts.filter(r=>r.source.remId!==source.remId)});
   const fresh=linksOnly?source:await snapshotArticle(reader,source.remId,Boolean(source.tagTrigger),cfg.aiGeneratedTagRemId,true,source.nestedParentRemId?isPublicationDraft(source):undefined);
   assert(fresh.fingerprint===source.fingerprint&&fresh.parentRemId===source.parentRemId,'sync_source_changed_during_review');
   checkRoot(fresh);
   if(promotion)assert(fresh.nodes[0].title===source.nodes[0].title,'sync_source_changed_during_review');
   if(!item.published){
    const cloud=await publisher.readDraft(item.id);
    const guard=await publisher.syncModel('assert-published',{before:remote,article:await publisher.syncModel('read-article',{id:item.id,draft:true})});assert(guard.unchanged);
    sync.operations[item.id]={stage:'draft-writing',source,prepared,seriesLabel:meta.seriesLabel,projectionPolicyVersion};o.saveSync();
    const saved=await publisher.writeDraft(item.id,prepared.title,prepared.html,cloud);assert(atom(saved,prepared),'sync_draft_readback_mismatch');
    if(!prepared.referenceVersion)delete item.draft.referenceVersion;
    if(prepared.nestedLinksReady===undefined)delete item.draft.nestedLinksReady;
    Object.assign(item.draft,prepared,{source,seriesLabel:meta.seriesLabel??undefined,status:'review',reviewMode:'automatic'});o.saveState();
    const raw=await publisher.syncModel('read-article',{id:item.id,draft:true});
    sync.drafts[source.remId]={referenceVersion:prepared.referenceVersion,draftId:item.id,sourceBaseline:source,articleBaseline:raw,cloudBaseline:saved,seriesLabel:meta.seriesLabel,projectionPolicyVersion};
    delete sync.operations[item.id];o.saveSync();report(item.id,title,'synchronized');
   }else{
    let revision=sync.revisions[item.id];
    if(revision&&['creating','submitting','published'].includes(revision.stage))throw Error('sync_unknown_revision_result');
    if(!revision)revision={stage:'creating',articleId:item.id};
    else if(['completed','cancelled'].includes(revision.stage))revision={stage:'preview-known',articleId:item.id,previewId:revision.previewId,preview:revision.preview};
    sync.revisions[item.id]=revision;
    if(!revision.previewId){revision.stage='creating';o.saveSync();const created=await publisher.createDraft();revision.previewId=created.id;revision.stage='preview-known';o.saveSync();}
    const cloud=await publisher.readDraft(revision.previewId);
    assert.equal(cloud.state,'draft');assert.equal(cloud.authorId,cfg.accountId);
    if(revision.preview)assert(atom(cloud,revision.preview),'sync_revision_preview_edited');
    else assert(!cloud.title&&!cloud.text,'sync_revision_preview_not_empty');
    Object.assign(revision,{stage:'writing',source,prepared,bodyText:bodyPrepared.bodyText??bodyPrepared.text,expectedPublic:remote,firstPublishedAt:meta.firstPublishedAt,seriesLabel:meta.seriesLabel,slot,promotion:Boolean(promotion),projectionPolicyVersion,legacyFooter});o.saveSync();
    const saved=atom(cloud,prepared)?cloud:await publisher.writeDraft(revision.previewId,prepared.title,prepared.html,cloud);
    assert(atom(saved,prepared),'sync_revision_readback_mismatch');
    await publisher.syncModel('assert-published',{before:remote,article:await publisher.syncModel('read-article',{id:item.id})});
    Object.assign(revision,{stage:'approved',preview:saved,checkedAt:new Date().toISOString()});
    revision.version=revisionVersion(cfg.accountId,revision);
    delete revision.issue;
    delete sync.operations[item.id];o.saveSync();report(item.id,title,'revision-approved',undefined,revision.previewId);reports.at(-1).version=revision.version;
   }
  }catch(error){
   const code=error instanceof Error&&/^[A-Za-z_]+$/.test(error.message)?error.message:
    sync.operations[item.id]||['creating','writing'].includes(sync.revisions[item.id]?.stage)?'sync_pending_operation_requires_review':'sync_'+hookFailureCode(error);
   const revision=sync.revisions[item.id];if(revision?.stage==='approved')revision.stage='blocked';
   // A conflicted source cannot retain a prior approval for a new publication.
   if(item.draft&&item.draft.status==='ready'){item.draft.status='review';item.draft.reviewMode='automatic';}
   for(const review of state.reviews??[])if(review.sourceRemId===item.source.remId&&review.status==='approved')review.status='blocked';
   report(item.id,title,'blocked',code,revision?.previewId??(!item.published?item.id:undefined));o.saveSync();o.saveState();
  }finally{
   const latest=reports.at(-1);
   if(latest?.articleId===item.id)partialReports.set(item.id,latest);
   else partialReports.delete(item.id);
   const rows=[...partialReports.values()];
   state.syncFeedback={updatedAt:new Date().toISOString(),phase:'sync-progress',articles:rows,issues:rows.filter(row=>row.issues.length).length};
   o.saveState();o.progress?.();
  }
 }
 if(!targeted){delete sync.auditCursor;delete sync.auditWorkerPid;o.saveSync();}
 const finalReports=targeted?[...partialReports.values()]:reports;
 state.syncFeedback={updatedAt:new Date().toISOString(),phase:'sync',articles:finalReports,issues:finalReports.filter(r=>r.issues.length).length};
 o.saveState();return {checked:reports.length,pulled,synchronized:reports.filter(r=>r.status==='synchronized').length,revisions:reports.filter(r=>r.status==='revision-approved').length,issues:reports.filter(r=>r.issues.length).length};
}

export async function publishControlled(o){
 const {state,sync,publisher,cfg,slot,approval}=o;let updated=0;const updates=[];
 const readOnly=read=>retrySyncRead(read,o.readPause);
 if(cfg.unified){
  const selected=sync.revisions?.[approval?.id];
  assert(cfg.unified.articlesEnabled&&!cfg.retired&&selected&&selected.articleId===approval.id&&
   ['approved','published','submitting'].includes(selected.stage)&&selected.version===approval.version&&
   revisionVersion(cfg.accountId,selected)===approval.version&&slot==='manual:'+approval.version,'sync_exact_revision_required');
 }
 if(o.automaticRevision){
  const selected=sync.revisions?.[approval?.id];
  const matches=state.receipts.filter(r=>r.articleId===approval?.id);
  assert(selected&&matches.length===1&&['verified','archived'].includes(matches[0].stage)&&
   matches[0].source.remId===selected.source.remId&&selected.previewId!==selected.articleId&&
   String(selected.expectedPublic?.id)===selected.articleId&&selected.expectedPublic?.state==='published'&&
   selected.expectedPublic?.author?.id===cfg.accountId,'sync_automatic_revision_binding_missing');
 }
 sync.revisions??={};sync.updatedSlots??={};
 const primaryColumn=(revision)=>{
  const expected=acceptedColumns(revision.expectedPublic);
  if(cfg.columnId)return cfg.columnId;
  const column=revision.expectedPublic.column;
  const primary=column?.url_token||column?.id;
  if(primary&&expected.includes(String(primary)))return String(primary);
  return state.receipts.find(r=>r.articleId===revision.articleId)?.columnIds?.[0]??expected[0]??null;
 };
 const finalize=async(revision)=>{
  const expected=acceptedColumns(revision.expectedPublic);
  const primary=primaryColumn(revision);
  const verifyBody=async()=>{
   const result=await readOnly(()=>publisher.verify(revision.articleId));
   assert.equal(result.id,revision.articleId);
   assert.equal(result.authorId,cfg.accountId);
   assert(atom(result,revision.prepared),'sync_revision_public_readback_mismatch');
   assert((expected.length ? expected.includes(primary)&&result.columnIds.includes(primary) : !primary)
    &&result.columnIds.every(id=>expected.includes(id)),'sync_revision_column_membership_changed');
   return result;
  };
  let actual=await verifyBody();
  for(const targetColumn of expected.filter(id=>!actual.columnIds.includes(id))){
   revision.columnAttempts??={};
   assert(!revision.columnAttempts[targetColumn],'sync_revision_column_restore_pending');
   revision.columnAttempts[targetColumn]=new Date().toISOString();
   o.saveSync();
   await publisher.restoreRevisionColumn({articleId:revision.articleId,expectedPublic:revision.expectedPublic,
    prepared:revision.prepared,columnId:primary,targetColumn});
   actual=await verifyBody();
   assert(actual.columnIds.includes(targetColumn),'sync_revision_column_restore_pending');
  }
  const permission=revision.expectedPublic.copyright_permission;
  if(cfg.articlePropertyTags&&permission!==undefined){
   assert(['public','need_review','reserved'].includes(permission),'sync_revision_copyright_unknown');
   try{await publisher.ensurePublicationPermission(revision.articleId,revision.prepared,permission);}
   catch{throw Error('sync_revision_copyright_restore_pending');}
  }
  // The independent article endpoint can still return the exact previous
  // body after verifyBody has already seen the approved edit. Only poll that
  // known old version. Never replay an update or accept a third version.
  let raw;
  for(const delay of [0,2000,6000]){
   if(delay)await (o.readPause??(ms=>new Promise(resolve=>setTimeout(resolve,ms))))(delay);
   const latest=await readOnly(()=>publisher.syncModel('read-article',{id:revision.articleId}));
   assert(String(latest.id)===revision.articleId&&latest.author?.id===cfg.accountId&&latest.state==='published'&&
    latest.is_visible!==false&&!latest.content_need_truncated,'sync_revision_public_identity_changed');
   if(atom(await publisher.syncModel('view',{article:latest}),revision.prepared)){raw=latest;break;}
   if(latest.title!==revision.expectedPublic.title||latest.content!==revision.expectedPublic.content)break;
  }
  assert(raw,'sync_revision_changed_before_baseline');
  assert(same(acceptedColumns(raw),expected),'sync_revision_column_membership_changed');
  assert.equal(raw.created,revision.expectedPublic.created,'sync_revision_public_timestamp_changed');
  if(cfg.articlePropertyTags&&permission!==undefined)assert.equal(raw.copyright_permission,permission,'sync_revision_copyright_restore_pending');
  sync.articles[revision.articleId]={sourceBaseline:revision.source,publishedSnapshot:raw,lastSyncAt:new Date().toISOString(),projectionPolicyVersion:revision.projectionPolicyVersion};
  const receipt=state.receipts.find(r=>r.articleId===revision.articleId);assert(receipt);
  if(revision.promotion&&!receipt.promotionSlot){receipt.promotionSlot=revision.submittedSlot;receipt.stage='verified';}
  if(!revision.prepared.referenceVersion)delete receipt.referenceVersion;
  Object.assign(receipt,revision.prepared,{source:revision.source,bodyText:revision.bodyText,firstPublishedAt:revision.firstPublishedAt,seriesLabel:revision.seriesLabel});
  o.saveState();revision.stage='completed';delete revision.issue;revision.updatedAt=new Date().toISOString();
  const submission=sync.updatedSlots[revision.submittedSlot];
  if(submission?.articleId===revision.articleId){
   submission.verifiedAt=revision.updatedAt;submission.version=revision.version;submission.createdEpoch=raw.created;
   // Prefer the platform's update time when it falls within the verified submission window.
   if(Number.isInteger(raw.updated)&&raw.updated>=Math.floor(Date.parse(submission.at)/1000)&&raw.updated<=Math.ceil(Date.parse(revision.updatedAt)/1000))
    submission.updatedEpoch=raw.updated;
  }
  o.saveSync();
  updates.push({id:revision.articleId,title:revision.prepared.title,url:`https://zhuanlan.zhihu.com/p/${revision.articleId}`,kind:'update'});
 };
 const result=()=>({updated,updates,...(sync.updatedSlots[slot]?.promotion?{promotionSlotConsumed:true}:{})});
 const feedback=()=>{
  const previous=new Map((state.syncFeedback?.articles??[]).map(row=>[row.articleId,row]));
  for(const r of Object.values(sync.revisions)){
   if(r.stage==='completed'&&updates.some(u=>u.id===r.articleId)){
    previous.set(r.articleId,{articleId:r.articleId,sourceRemId:r.source.remId,title:r.prepared.title,status:'unchanged',issues:[],url:`https://zhuanlan.zhihu.com/p/${r.articleId}`});
   }else if(!['completed','cancelled'].includes(r.stage)){
    const old=previous.get(r.articleId);
    const issues=[...new Set([...(r.articleId===approval?.id?[]:old?.issues??[]),...(r.issue?[r.issue]:[])])];
    previous.set(r.articleId,{articleId:r.articleId,sourceRemId:r.source?.remId,title:r.prepared?.title??'修订稿',status:issues.length?'blocked':r.stage==='approved'?'revision-approved':r.stage,issues,version:r.version,publicationSlot:r.slot,url:`https://zhuanlan.zhihu.com/p/${r.articleId}`,editorUrl:r.previewId?`https://zhuanlan.zhihu.com/p/${r.previewId}/edit`:undefined});
   }
  }
  const articles=[...previous.values()];state.syncFeedback={updatedAt:new Date().toISOString(),phase:'update',articles,issues:articles.filter(r=>r.issues.length).length};o.saveState();
 };
 for(const r of Object.values(sync.revisions))if((!approval||approval.id===r.articleId)&&['submitting','published'].includes(r.stage)){
  try{await finalize(r);}catch(error){
   r.issue=error.message==='sync_revision_copyright_restore_pending'?error.message:Object.keys(r.columnAttempts??{}).length?'sync_revision_column_restore_pending':error.message==='sync_revision_column_membership_changed'?'sync_revision_column_membership_changed':'sync_unknown_revision_result';o.saveSync();
  }
 }
 if(!slot){feedback();return result();}
 if(sync.updatedSlots[slot]||Object.values(sync.revisions).some(r=>r.submittedSlot===slot)){feedback();return result();}
 for(const revision of Object.values(sync.revisions)){
  if(revision.stage!=='approved'||(approval?approval.id!==revision.articleId:revision.slot!==slot))continue;
  if(revision.promotion&&state.receipts.some(r=>r.slot===slot||r.promotionSlot===slot))continue;
  try{
   assert.equal(o.currentSlot(),slot,'sync_revision_window_ended');
   if(publisher.projectionPolicyVersion&&revision.projectionPolicyVersion!==publisher.projectionPolicyVersion())throw Error('sync_revision_policy_changed');
   if(revision.promotion)assert(revision.source.nodes[0]?.remType==='document'&&revision.source.nodes[0]?.remId===revision.source.remId,'sync_document_required');
   const frozen=await readOnly(()=>publisher.prepare(revision.source.nodes,revision.firstPublishedAt,revision.seriesLabel??undefined,revision.source.draftCompletedOn,revision.legacyFooter));
   if(revision.source.nodes[0]?.remType==="document"&&revision.source.nodes.some(node=>node.depth>0&&node.remType==="document"&&(!node.nestedDocumentRef||revision.prepared.nestedLinksReady!==true||frozen.nestedLinksReady!==true)))throw Error("sync_nested_document_links_pending");
   assert(atom(frozen,revision.prepared)&&frozen.referenceVersion===revision.prepared.referenceVersion,'sync_revision_frozen_changed');
   const preview=await readOnly(()=>publisher.readDraft(revision.previewId));assert(atom(preview,revision.preview),'sync_revision_preview_edited');
   const current=await readOnly(()=>publisher.syncModel('read-article',{id:revision.articleId}));
   if(cfg.articlePropertyTags&&current.copyright_permission!==revision.expectedPublic.copyright_permission)throw Error('sync_revision_copyright_changed_before_update');
   if(current.title_image&&!current.managedIllustration||current.comment_permission&&current.comment_permission!=='all'||current.creation_statement)throw Error('sync_public_settings_require_review');
   await publisher.syncModel('assert-published',{before:revision.expectedPublic,article:current});
   const primary=primaryColumn(revision),expected=acceptedColumns(revision.expectedPublic);
   assert(same(acceptedColumns(current),expected)&&(expected.length ? expected.includes(primary) : !primary),'sync_revision_column_membership_changed');
   if(o.automaticRevision)await verifyAutomaticRevisionSource(o,revision,readOnly);
   assert.equal(o.currentSlot(),slot,'sync_revision_window_ended');
   revision.stage='submitting';revision.submittedSlot=slot;sync.updatedSlots[slot]={articleId:revision.articleId,at:new Date().toISOString(),...(revision.promotion?{promotion:true}:{})};o.saveSync();
   const result=await publisher.updatePublished({articleId:revision.articleId,previewId:revision.previewId,expectedPublic:revision.expectedPublic,expectedPreview:revision.preview,title:revision.prepared.title,html:revision.prepared.html,...(cfg.columnId?{}:{columnId:primary})});
   assert.equal(result.id,revision.articleId);revision.stage='published';o.saveSync();await finalize(revision);updated++;
  }catch(error){
   const preflightFailure=revision.stage==='approved'&&/^Zhihu client (?:failed: (?:LoginError|cookie_snapshot_stale|HTTPError|ConnectionError|Timeout|ReadTimeout)|timed out)$/i.test(error.message);
   revision.issue=preflightFailure?'sync_'+hookFailureCode(error):Object.keys(revision.columnAttempts??{}).length?'sync_revision_column_restore_pending':revision.stage==='submitting'?'sync_unknown_revision_result':error instanceof Error&&/^sync_[a-z_]+$/.test(error.message)?error.message:'sync_revision_changed_before_update';
   if(revision.stage==='approved'&&!preflightFailure)revision.stage='blocked';o.saveSync();
  }
  break;
 }
 feedback();return result();
}

export async function seedControlled(o){
 o.sync.articles??={};o.sync.drafts??={};let seeded=0;
 const values=[...o.state.receipts.filter(r=>!r.legacyArchived&&r.articleId&&['verified','archived'].includes(r.stage)).map(r=>({saved:r,id:r.articleId,published:true})),...(o.state.drafts??[]).filter(d=>d.draftId&&d.status==='ready').map(d=>({saved:d,id:d.draftId,published:false}))]
  .filter(item=>!o.sourceRemId||(!item.published&&item.saved.source.remId===o.sourceRemId&&item.saved.reviewMode==='automatic'));
 if(o.sourceRemId&&values.length!==1)throw Error('sync_targeted_seed_source_missing');
 for(const item of values){
  const key=item.published?item.id:item.saved.source.remId,collection=item.published?o.sync.articles:o.sync.drafts;
  if(o.sync.operations?.[item.id]){if(o.sourceRemId)throw Error('sync_pending_operation_requires_review');continue;}
  // A normal audit can refresh a draft's links even without a RemNote edit.
  // Only advance after both editor and independent readback match that exact draft.
  const existing=collection[key];
  const sameDate=existing?.sourceBaseline?.draftCompletedOn===item.saved.source.draftCompletedOn;
  const sameDeclaration=same(existing?.sourceBaseline?.nodes[0]?.declaration,item.saved.source.nodes[0]?.declaration);
  if(!o.sourceRemId&&existing&&(item.published||(sameDate&&sameDeclaration&&existing.sourceBaseline?.fingerprint===item.saved.source.fingerprint&&
    atom(existing.cloudBaseline??{},item.saved)&&existing.referenceVersion===item.saved.referenceVersion&&
    (!item.saved.referenceVersion||existing.draftId===item.id))))continue;
  const actual=item.published?await o.publisher.verify(item.id):await o.publisher.readDraft(item.id);
  if(!item.published&&(actual.id!==item.id||actual.authorId!==o.cfg.accountId||actual.state!=='draft')){
   if(o.sourceRemId)throw Error('sync_targeted_seed_identity_changed');continue;
  }
  if(!atom(actual,item.saved)){if(o.sourceRemId)throw Error('sync_targeted_seed_readback_mismatch');continue;}
  const raw=await o.publisher.syncModel('read-article',{id:item.id,draft:!item.published});
  if(!item.published&&(String(raw.id)!==item.id||raw.author?.id!==o.cfg.accountId||raw.state!=='draft'||raw.content_need_truncated)){
   if(o.sourceRemId)throw Error('sync_targeted_seed_identity_changed');continue;
  }
  if(!atom(await o.publisher.syncModel('view',{article:raw}),item.saved)){if(o.sourceRemId)throw Error('sync_targeted_seed_readback_mismatch');continue;}
  collection[key]={referenceVersion:item.saved.referenceVersion,sourceBaseline:item.saved.source,articleBaseline:raw,publishedSnapshot:item.published?raw:undefined,draftId:item.id,cloudBaseline:actual,seriesLabel:item.saved.seriesLabel};seeded++;
 }
 o.saveSync();return {seeded};
}

async function main(){
 const {ArticleRemNoteMcp,ZhihuPublisher,configureArticleWritingLabels}=await import('../dist/workflows/remnote-zhihu-cli.js');
 const {publicationSlot}=await import('../dist/workflows/remnote-zhihu.js');
 const [action,configFile,parentPid,argument]=process.argv.slice(2);assert(['audit','audit-public','recover-draft','publish','seed','publish-revision','publish-auto-revision'].includes(action)&&path.isAbsolute(configFile));
 const home=path.dirname(configFile),read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
 assert.equal(read(path.join(home,'run.lock')).pid,Number(parentPid));process.kill(Number(parentPid),0);
 const cfg=read(configFile),stateFile=path.join(home,'state.json'),syncFile=path.join(home,'sync-state.json');
 const state=read(stateFile),sync=fs.existsSync(syncFile)?read(syncFile):{version:2,articles:{},drafts:{}};sync.version=2;
 const atomic=(file,value)=>{const temp=file+`.${process.pid}.tmp`;const fd=fs.openSync(temp,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(temp,file);};
 const automaticRevision=action==='publish-auto-revision';
 const exact=action==='publish-revision'||automaticRevision?/^([1-9]\d*):([a-f0-9]{64})$/u.exec(argument):null;
 if(action==='publish-revision'||automaticRevision)assert(exact&&cfg.unified&&cfg.controlledSync,'sync_exact_revision_required');
 const approval=exact?{id:exact[1],version:exact[2]}:undefined;
 const recoveringDraft=action==='recover-draft';
 if(recoveringDraft)assert(argument&&cfg.controlledSync,'sync_targeted_recovery_source_missing');
 const auditingPublic=action==='audit-public';
 if(auditingPublic)assert(argument&&cfg.controlledSync,'sync_targeted_recovery_source_missing');
 const slot=approval?'manual:'+approval.version:recoveringDraft?state.reviews?.filter(r=>r.sourceRemId===argument).sort((a,b)=>b.checkedAt.localeCompare(a.checkedAt))[0]?.slot:auditingPublic?publicationSlot(new Date()):argument;
 const publisher=new ZhihuPublisher(cfg,action==='audit'||auditingPublic?'upload':'cache'),reader=new ArticleRemNoteMcp();
 if(cfg.retired||cfg.unified&&(!cfg.unified.articlesEnabled||action==='publish'))throw Error('sync_disabled');
 reader.secondary=cfg.unified?.secondary;
 reader.sharedPublishedTagRemId=cfg.unified?.sharedPublishedTagRemId;
 await configureArticleWritingLabels(reader,cfg);
reader.declarationTagRemIds=cfg.declarationTagRemIds;
reader.editableTagContent=cfg.editableTagContent;
 reader.automaticDraftTime=cfg.automaticDraftTime;
 publisher.referenceState=state;
 if(action==='audit'||auditingPublic)publisher.referenceReader=reader;
 const options={cfg,state,sync,publisher,reader,slot,approval,automaticRevision,sourceRemId:action==='seed'||recoveringDraft?argument:undefined,publicSourceRemId:auditingPublic?argument:undefined,promotionsOnly:!cfg.controlledSync,saveState:()=>atomic(stateFile,state),saveSync:()=>atomic(syncFile,sync),
  progress:()=>process.stderr.write('controlled_sync_progress\n'),
  currentSlot:()=>approval?slot:publicationSlot(new Date()),
  bundle:id=>{const dir=path.join(home,'sync-runs',`${Date.now()}-${id}`);fs.mkdirSync(dir,{recursive:true});return dir;},
  apply:async(plan,bundle)=>{atomic(path.join(bundle,'pull-plan.json'),[plan]);const {applySyncPlan}=await import('./zhihu_sync_apply.mjs');try{await applySyncPlan(configFile,bundle,Number(parentPid),()=>{});}catch{throw Error('sync_native_write_requires_review');}}
 };
 try{if(action==='audit'||recoveringDraft||auditingPublic||automaticRevision){await reader.connect(cfg.mcpUrl,cfg.knowledgeBaseId);if(cfg.unified)await reader.discoverColumns(publisher);}const result=action==='audit'||recoveringDraft||auditingPublic?await auditControlled(options):(action==='publish'||approval)?await publishControlled(options):await seedControlled(options);console.log(JSON.stringify(result));}
 finally{await reader.close();}
}
export function hookFailureCode(error){
 const message=error instanceof Error?error.message:'';
 const safeCode=/^Zhihu client failed: sync_([a-z_]{1,80})$/u.exec(message);
 if(safeCode)return safeCode[1];
 if(/knowledge base/i.test(message))return 'remnote_knowledge_base_changed';
 if(/RemNote|MCP|remnote_/i.test(message))return /timeout|timed out/i.test(message)?'remnote_timeout':'remnote_unavailable';
 if(/^Zhihu client failed: (?:LoginError|cookie_snapshot_stale|zhihu_account_changed|account_changed)$/i.test(message))return 'zhihu_login_required';
 if(/^Zhihu client (?:failed: (?:HTTPError|ConnectionError|Timeout|ReadTimeout)|timed out)/i.test(message))return 'zhihu_read_failed';
 if(/^sync_[a-z_]{1,80}$/.test(message))return message;
 return 'hook_failed';
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error('controlled_sync_failed:'+hookFailureCode(error));process.exitCode=1;});
