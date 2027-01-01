import {describe,it,expect} from 'vitest';
import {auditControlled,publishControlled,seedControlled,hookFailureCode,retrySyncRead} from './zhihu-controlled-sync.mjs';
import * as runtime from '../src/workflows/remnote-zhihu.ts';
import {articleFeedback} from '../src/workflows/remnote-zhihu-review.ts';
const {snapshotArticle}=runtime;

async function fixture(){
 const clone=v=>structuredClone(v),slot='2026-01-03T17:30+08:00';
 const nodes=new Map([
  ['doc',{remId:'doc',title:'Publication Document',remType:'document'}],
  ['done',{remId:'done',title:'已发布',parentRemId:'doc'}],
  ['root',{remId:'root',remType:'document',title:'Original title',parentRemId:'done'}],
  ['body',{remId:'body',title:'Original independently checked body.',parentRemId:'root'}]
 ]);
 const reader={read:async id=>clone(nodes.get(id)),richText:async id=>[{text:nodes.get(id).title}],children:async id=>({children:[...nodes.values()].filter(n=>n.parentRemId===id).map(clone),hasMore:false})};
 const baseline=await snapshotArticle(reader,'root');
 const preparedByHtml=new Map(),drafts=new Map(),calls={create:0,write:0,update:0,apply:0,savedSync:[]};
 const prepare=async(ns,stamp,series)=>{const text=ns.slice(1).map(n=>n.text).join('|')+(stamp?`|${series}|${stamp}`:'');const result={title:ns[0].text,text,html:`<p>${text}</p>`,format:JSON.stringify({text}),tableOfContents:false};preparedByHtml.set(result.html,result);return clone(result);};
 let publicCloud=await prepare(baseline.nodes,'2026.01.02 12:00','第3 篇 | day 2');
 const remote={id:'123',title:publicCloud.title,content:publicCloud.html,state:'published',author:{id:'owner'},contributions:[{state:'accepted',column:{id:'col'}}]};
 const state={receipts:[{source:baseline,articleId:'123',title:publicCloud.title,text:publicCloud.text,format:publicCloud.format,tableOfContents:false,stage:'archived',slot:'initial',columnId:'col'}]};
 const sync={articles:{'123':{sourceBaseline:clone(baseline),publishedSnapshot:clone(remote)}},drafts:{}};
 const publisher={prepare,
  syncModel:async(action,args)=>{
   if(action==='read-article')return clone(remote);
   if(action==='view')return {...clone(preparedByHtml.get(args.article.content)??publicCloud),id:args.article.id,state:args.article.state,authorId:'owner'};
   if(action==='reconcile')return clone(o.decision);
   if(action==='metadata')return {firstPublishedAt:'2026.01.02 12:00',seriesLabel:'第3 篇 | day 2'};
   if(action==='legacy-footer-transition')return null;
   if(action==='assert-published'){if(args.before.content!==args.article.content)throw Error('sync_published_changed_during_planning');return {unchanged:true};}
   if(action==='verify')return {verified:true};
   throw Error(action);
  },
  createDraft:async()=>{expect(Object.values(sync.revisions).some(r=>r.stage==='creating')).toBe(true);calls.create++;const id=String(900+calls.create);drafts.set(id,{id,title:'',text:'',format:'empty',tableOfContents:false,authorId:'owner',state:'draft',editorUrl:`https://example.org/${id}`});return {id};},
  readDraft:async id=>clone(drafts.get(id)),
  writeDraft:async(id,title,html,expected)=>{calls.write++;expect(drafts.get(id)).toEqual(expected);const p=preparedByHtml.get(html);const saved={...p,id,authorId:'owner',state:'draft',editorUrl:`https://example.org/${id}`};drafts.set(id,saved);return clone(saved);},
  updatePublished:async args=>{expect(sync.revisions['123'].stage).toBe('submitting');expect(args.articleId).toBe('123');calls.update++;publicCloud=clone(preparedByHtml.get(args.html));remote.title=args.title;remote.content=args.html;return {id:'123'};},
  verify:async id=>({...clone(publicCloud),id,authorId:'owner',columnIds:remote.contributions.map(c=>c.column.id),url:`https://zhuanlan.zhihu.com/p/${id}`})
 };
 const o={runtime,state,sync,reader,publisher,slot,cfg:{documentRemId:'doc',accountId:'owner',columnId:'col'},decision:{direction:'local'},
  saveSync:()=>calls.savedSync.push(clone(sync)),saveState:()=>{},currentSlot:()=>slot,bundle:id=>`isolated-${id}`,apply:async()=>{calls.apply++;throw Error('sync_native_write_requires_review');},nodes,calls,drafts,remote};
 nodes.get('body').title='A revised independently checked body.';
 return o;
}

describe('controlled article sync ownership and recovery',()=>{
 async function interruptedDraft(){
  const o=await fixture();
  o.nodes.get('root').parentRemId='doc';o.nodes.get('root').title='%Original title';
  const [source]=(await runtime.scanArticles(o.reader,'doc')).sources;
  const previous={...source,fingerprint:'previous'};
  const prepared=await o.publisher.prepare(source.nodes);
  const cloud={...prepared,id:'123',authorId:'owner',state:'draft'};
  o.state.receipts=[];
  o.state.drafts=[{source:previous,draftId:'123',reviewMode:'automatic',status:'review'}];
  o.sync.drafts.root={draftId:'123',sourceBaseline:previous};
  o.sync.operations={'123':{stage:'draft-writing',source,prepared}};
  Object.assign(o.remote,{state:'draft',title:prepared.title,content:prepared.html});
  o.drafts.set('123',cloud);
  return o;
 }
 it('reconciles a completed draft write with two matching reads and preserves the same draft',async()=>{
  const o=await interruptedDraft();o.sourceRemId='root';
  o.state.syncFeedback={articles:[{articleId:'other',sourceRemId:'other',status:'blocked',issues:['other_issue']}]};
  expect(await auditControlled(o)).toMatchObject({checked:1,synchronized:1,issues:0});
  expect(o.state.drafts[0]).toMatchObject({draftId:'123',status:'review',source:o.sync.drafts.root.sourceBaseline});
  expect(o.sync.operations['123']).toBeUndefined();
  expect(o.state.syncFeedback.articles.map(row=>row.articleId)).toEqual(['other','123']);
  expect(o.calls).toMatchObject({create:0,write:0,update:0,apply:0});
 });
 it('retains an interrupted draft write when its source or either platform read has changed',async()=>{
  for(const change of [
   o=>{o.nodes.get('body').title='Newer author change';},
   o=>{o.drafts.get('123').text='Different content';},
   o=>{o.remote.author.id='different-owner';},
  ]){
   const o=await interruptedDraft();change(o);
   expect(await auditControlled(o)).toMatchObject({checked:1,synchronized:0,issues:1});
   expect(o.sync.operations['123'].stage).toBe('draft-writing');
   expect(o.state.drafts[0].source.fingerprint).toBe('previous');
   expect(o.calls).toMatchObject({create:0,write:0,update:0,apply:0});
  }
 });
 async function staleReviewedBaseline(){
  const o=await interruptedDraft(),operation=o.sync.operations['123'];
  delete o.sync.operations['123'];
  Object.assign(o.state.drafts[0],operation.prepared,{source:operation.source});
  o.state.reviews=[{sourceRemId:'root',draftId:'123',fingerprint:operation.source.fingerprint,status:'blocked',issues:[]}];
  o.state.syncFeedback={articles:[
   {articleId:'other',sourceRemId:'other',status:'blocked',issues:['other_issue']},
   {articleId:'123',sourceRemId:'root',status:'blocked',issues:['sync_writing_label_remote_edit_requires_review']},
  ]};
  o.sourceRemId='root';
  return o;
 }
 it('repairs a stale baseline from an independently verified prior review without approving or rewriting the draft',async()=>{
  const o=await staleReviewedBaseline();
  expect(await auditControlled(o)).toMatchObject({checked:1,synchronized:1,issues:0});
  expect(o.sync.drafts.root.sourceBaseline).toEqual(o.state.drafts[0].source);
  expect(o.state.drafts[0].status).toBe('review');
  expect(o.state.reviews[0].status).toBe('blocked');
  expect(o.state.syncFeedback.articles[0].issues).toEqual(['other_issue']);
  expect(o.calls).toMatchObject({create:0,write:0,update:0,apply:0});
 });
 it('preserves the stale baseline when review evidence, source, draft identity or independent readback differs',async()=>{
  for(const change of [
   o=>{o.state.reviews[0].issues=['Unverified review'];},
   o=>{o.nodes.get('body').title='New source';},
   o=>{o.drafts.get('123').text='Author edit';},
   o=>{o.remote.author.id='different-owner';},
   o=>{o.remote.content='<p>Different editor readback</p>';},
  ]){
   const o=await staleReviewedBaseline();change(o);
   // The fake view falls back to the previous public atom for unknown HTML.
   expect(await auditControlled(o)).toMatchObject({checked:1,synchronized:0,issues:1});
   expect(o.sync.drafts.root.sourceBaseline.fingerprint).toBe('previous');
   expect(o.state.syncFeedback.articles.find(row=>row.articleId==='123').issues).toEqual(['sync_writing_label_remote_edit_requires_review']);
   expect(o.calls).toMatchObject({create:0,write:0,update:0,apply:0});
  }
 });
 it('does not skip normal baseline seeding when a verified draft source changed with the same references',async()=>{
  const o=await staleReviewedBaseline();delete o.sourceRemId;
  o.state.drafts[0].status='ready';
  o.sync.drafts.root.cloudBaseline=structuredClone(o.drafts.get('123'));
  expect(await seedControlled(o)).toEqual({seeded:1});
  expect(o.sync.drafts.root.sourceBaseline).toEqual(o.state.drafts[0].source);
 });
 it('audits only the selected published source and preserves feedback for other articles',async()=>{
  const o=await fixture();o.publicSourceRemId='root';o.decision={direction:'none'};
  o.state.syncFeedback={articles:[{articleId:'other',sourceRemId:'other',status:'blocked',issues:['other_issue']}]};
  expect(await auditControlled(o)).toMatchObject({checked:1,issues:0});
  expect(o.state.syncFeedback.articles.map(row=>row.articleId)).toEqual(['other','123']);
  expect(o.calls).toMatchObject({create:0,write:0,update:0,apply:0});
 });
 it('checks the live RemNote source before an automatic update and never submits a stale snapshot',async()=>{
  const o=await fixture();o.cfg.unified={articlesEnabled:true};
  await auditControlled(o);const row=o.sync.revisions['123'];
  o.approval={id:'123',version:row.version};o.slot='manual:'+row.version;o.currentSlot=()=>o.slot;o.automaticRevision=true;
  o.nodes.get('body').title='Changed after the revision was prepared.';
  expect((await publishControlled(o)).updated).toBe(0);
  expect(o.calls.update).toBe(0);expect(row.issue).toBe('sync_source_changed_before_automatic_revision');
  await auditControlled(o);const fresh=o.sync.revisions['123'];
  o.approval.version=fresh.version;o.slot='manual:'+fresh.version;
  expect((await publishControlled(o)).updated).toBe(1);
  expect(o.calls.update).toBe(1);expect(o.state.syncFeedback.articles[0].status).toBe('unchanged');
 });
 it('accepts the normal archive marker removal while checking an already published revision',async()=>{
  const o=await fixture();o.cfg.unified={articlesEnabled:true};
  o.nodes.get('root').title='%Original title';
  await auditControlled(o);const row=o.sync.revisions['123'];
  o.approval={id:'123',version:row.version};o.slot='manual:'+row.version;o.currentSlot=()=>o.slot;o.automaticRevision=true;
  o.nodes.get('root').title='Original title';
  expect((await publishControlled(o)).updated).toBe(1);expect(o.calls.update).toBe(1);
 });
 it('refreshes a known preview for a writing label without publishing or writing source notes',async()=>{
  const o=await fixture();
  expect((await auditControlled(o)).issues).toBe(0);
  const previous=structuredClone(o.sync.revisions['123']);
  const label=String.raw`\color{#24669b}{\text{题外话}}`;
  Object.assign(o.nodes.get('body'),{remType:'text',tags:[{name:'题外话',tagRemId:'bound'}]});
  o.reader.writingPalette=new Map([['bound',label]]);
  const prepare=o.publisher.prepare;
  o.publisher.prepare=(nodes,...args)=>prepare(nodes.map(n=>n.writingLabel?{...n,text:n.writingLabel+' '+n.text}:n),...args);
  expect((await auditControlled(o)).issues).toBe(0);
  const revised=o.sync.revisions['123'];
  expect(revised.articleId).toBe('123');
  expect(revised.previewId).toBe(previous.previewId);
  expect(revised.version).not.toBe(previous.version);
  expect(revised.prepared.html).toContain(label);
  expect(revised.source.nodes[1].text).toBe(previous.source.nodes[1].text);
  expect(o.calls).toMatchObject({create:1,write:2,apply:0,update:0});
 });

 it('reconsiders an unchanged historical article when the output policy changes',async()=>{
  const o=await fixture();
  o.reader.automaticDraftTime={columnDocumentRemIds:['doc']};
  o.state.receipts[0].source.columnTargets=[{documentRemId:'doc',id:'col',title:'Publication Document'}];
  o.nodes.get('root').createdAt=Date.parse('2025-11-21T08:00:00Z');
  o.nodes.get('body').createdAt=Date.parse('2025-11-21T08:42:00Z');
  o.nodes.get('body').title='Original independently checked body.';
  const prepare=o.publisher.prepare;
  o.publisher.prepare=async(rows,stamp,series,date)=>prepare(rows,date??stamp,series);
  o.publisher.projectionPolicyVersion=()=> 'new-policy';
  o.decision={direction:'none'};
  o.progress=()=>{
   expect(o.sync.auditCursor).toBe('123');
   expect(o.sync.auditWorkerPid).toBe(process.pid);
   expect(o.state.syncFeedback.phase).toBe('sync-progress');
   expect(o.state.syncFeedback.articles[0].version).toBe(o.sync.revisions['123'].version);
  };
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.sync.auditCursor).toBeUndefined();
  expect(o.sync.auditWorkerPid).toBeUndefined();
  expect(o.state.syncFeedback.phase).toBe('sync');
  expect(o.calls.create).toBe(1);
  expect(o.sync.revisions['123'].source.draftCompletedOn).toBe('2025.11.21 16:42');
  expect(o.sync.revisions['123'].prepared.text).toContain('2025.11.21 16:42');
  expect(o.state.receipts[0].source.draftCompletedOn).toBeUndefined();
  expect(o.calls.update).toBe(0);
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.calls.create).toBe(1);
  expect(o.calls.write).toBe(1);
 });
 it('updates an existing review even when only the date changes and keeps the date out of the source',async()=>{
  const o=await fixture();
  o.cfg.publishedTagRemId='done';
  o.reader.secondary={documentRemId:'short',publishedTagRemId:'archived'};
  o.reader.tagged=async()=>({results:[]});o.reader.updateTags=async()=>{};
  o.nodes.set('short',{remId:'short',title:'Short',remType:'document'});
  o.nodes.set('archived',{remId:'archived',title:'已发布',parentRemId:'short'});
  Object.assign(o.nodes.get('root'),{title:'%Original title',parentRemId:'doc'});
  const [source]=(await runtime.scanArticles(o.reader,'doc','done')).sources;
  o.nodes.set('date',{remId:'date',title:'26.11.21',parentRemId:'root'});
  o.reader.dateTrash=async()=>'trash';
  o.reader.move=async(id,parent,expected)=>{expect(o.nodes.get(id).parentRemId).toBe(expected);o.nodes.get(id).parentRemId=parent;};
  o.state.receipts=[];o.state.drafts=[{source,draftId:'123',reviewMode:'automatic',status:'ready'}];
  o.remote.state='draft';o.drafts.set('123',{id:'123',state:'draft'});
  o.sync.drafts.root={sourceBaseline:source,articleBaseline:o.remote};
  o.decision={direction:'none'};
  const prepare=o.publisher.prepare;
  o.publisher.prepare=async(rows,stamp,series,date)=>prepare(rows,date);
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.calls.write).toBe(1);
  expect(o.nodes.get('date').parentRemId).toBe('trash');
  expect(o.state.drafts[0].text).toContain('2026.11.21');
  expect(o.sync.drafts.root.sourceBaseline.fingerprint).toBe(source.fingerprint);
  expect(o.sync.drafts.root.sourceBaseline.draftCompletedOn).toBe('2026.11.21');
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.calls.write).toBe(1);
 });
 it('keeps the physical short root binding while synchronizing an automatic draft',async()=>{
  const o=await fixture();
  o.cfg.publishedTagRemId='done';
  o.reader.secondary={documentRemId:'short',publishedTagRemId:'archived'};
  o.reader.columnDocuments=[{documentRemId:'short',id:'col',title:'Short'}];
  o.reader.tagged=async()=>({results:[]});o.reader.updateTags=async()=>{};
  o.nodes.set('short',{remId:'short',title:'Short',remType:'document'});
  o.nodes.set('archived',{remId:'archived',title:'已发布',parentRemId:'short'});
  Object.assign(o.nodes.get('root'),{title:'%Original title',remType:'text',parentRemId:'short'});
  const [source]=(await runtime.scanArticles(o.reader,'doc','done')).sources;
  o.state.receipts=[];o.state.drafts=[{source,draftId:'123',reviewMode:'automatic',status:'ready'}];
  o.remote.state='draft';o.drafts.set('123',{id:'123',state:'draft'});
  o.sync.drafts.root={sourceBaseline:source,articleBaseline:o.remote};
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.calls.write).toBe(1);expect(o.calls.update).toBe(0);
  expect(o.state.drafts[0].source.archiveBinding).toEqual(o.reader.secondary);
 });
 it('retries a transient read only once and does not retry login or semantic failures',async()=>{
  let calls=0,pauses=0;const pause=async()=>{pauses++;};
  expect(await retrySyncRead(async()=>{if(calls++===0)throw Error('Zhihu client failed: HTTPError');return 'current';},pause)).toBe('current');
  expect(calls).toBe(2);expect(pauses).toBe(1);
  for(const message of ['Zhihu client failed: LoginError','sync_same_node_conflict']){
   calls=0;await expect(retrySyncRead(async()=>{calls++;throw Error(message);},pause)).rejects.toThrow(message);expect(calls).toBe(1);
  }
 });
 it('recovers a transient full source scan without any mutation',async()=>{
  const o=await fixture();o.readPause=async()=>{};o.decision={direction:'none'};const read=o.reader.read;let calls=0;
  o.reader.read=async id=>{if(id==='doc'&&calls++===0)throw Error('remnote_read_note: MCP request failed');return read(id);};
  expect((await auditControlled(o)).issues).toBe(0);expect(calls).toBe(2);expect(o.calls.create).toBe(0);expect(o.calls.apply).toBe(0);
 });
 it('retries article and source reads but never repeats an uncertain draft write',async()=>{
  const o=await fixture();o.readPause=async()=>{};const model=o.publisher.syncModel,read=o.reader.read;let gets=0,native=0;
  o.publisher.syncModel=async(action,args)=>{if(action==='read-article'&&gets++===0)throw Error('Zhihu client failed: HTTPError');return model(action,args);};
  o.reader.read=async id=>{if(id==='body'&&native++===0)throw Error('remnote_read_note: MCP request failed');return read(id);};
  o.publisher.writeDraft=async()=>{o.calls.write++;throw Error('Zhihu client failed: HTTPError');};
  expect((await auditControlled(o)).issues).toBe(1);expect(o.calls.write).toBe(1);expect(o.sync.revisions['123'].stage).toBe('writing');
  await auditControlled(o);expect(o.calls.write).toBe(1);expect(o.state.syncFeedback.articles[0].issues).toEqual(['sync_unknown_revision_result']);
 });
 it('retires a verified missing historical non-document without republishing it',async()=>{
  const o=await fixture();o.cfg.unified={articlesEnabled:true};o.state.receipts[0].legacyArchived=true;
  o.nodes.get('root').remType='text';
  const model=o.publisher.syncModel;
  o.publisher.syncModel=async(action,args)=>{
   if(action==='read-article')throw Error('Zhihu client failed: sync_article_not_found');
   if(action==='confirm-article-absence')return {absent:true,detailStatus:404,inventoryCount:22};
   return model(action,args);
  };
  expect(await auditControlled(o)).toMatchObject({checked:1,issues:0});
  expect(o.state.syncFeedback.articles[0].status).toBe('retired');
  expect(o.sync.retiredArticles['123']).toMatchObject({sourceRemId:'root',inventoryCount:22});
  expect(o.calls.create).toBe(0);expect(o.calls.apply).toBe(0);
  o.nodes.get('root').remType='document';
  expect((await auditControlled(o)).issues).toBe(1);
  expect(o.state.syncFeedback.articles[0].issues).toEqual(['sync_article_remote_missing_requires_review']);
 });
 it('allows a fresh approval attempt after a login denial before revision submission',async()=>{
  const o=await fixture();await auditControlled(o);
  const read=o.publisher.readDraft;
  o.publisher.readDraft=async()=>{throw Error('Zhihu client failed: LoginError');};
  expect((await publishControlled(o)).updated).toBe(0);
  expect(o.sync.revisions['123']).toMatchObject({stage:'approved',issue:'sync_zhihu_login_required'});
  expect(o.sync.revisions['123'].submittedSlot).toBeUndefined();expect(o.calls.update).toBe(0);
  o.publisher.readDraft=read;
  expect((await publishControlled(o)).updated).toBe(1);expect(o.calls.update).toBe(1);
 });
 it('classifies a failed RemNote hook without exposing an upstream response or credential',()=>{
  expect(hookFailureCode(Error('remnote_read_note: MCP request timed out'))).toBe('remnote_timeout');
  expect(hookFailureCode(Error('RemNote knowledge base changed'))).toBe('remnote_knowledge_base_changed');
  expect(hookFailureCode(Error('HTTP response body credential-value'))).toBe('hook_failed');
  expect(hookFailureCode(Error('some_private_value'))).toBe('hook_failed');
 });
 it('does not scan a stale ready record again after its source already has a publication receipt',async()=>{
  const o=await fixture();o.nodes.get('root').parentRemId='doc';o.nodes.get('root').title='%Original title';
  o.state.drafts=[{source:o.state.receipts[0].source,draftId:'123',status:'ready',reviewMode:'automatic'}];
  const result=await auditControlled(o);expect(result.checked).toBe(1);expect(result.issues).toBe(0);
 });
 it('keeps an external source tag route in the frozen revision snapshot',async()=>{
  const o=await fixture();const route={triggerTagRemId:'doc',publishedTagRemId:'done'};o.state.receipts[0].source.tagTrigger=route;
  await auditControlled(o);expect(o.sync.revisions['123'].source.tagTrigger).toEqual(route);
 });
 it('stages a revision under a separate preview identity and reuses it on another audit',async()=>{
  const o=await fixture();await auditControlled(o);const r=o.sync.revisions['123'];
  expect(r.stage).toBe('approved');expect(r.previewId).not.toBe('123');expect(r.firstPublishedAt).toBe('2026.01.02 12:00');expect(r.seriesLabel).toBe('第3 篇 | day 2');
  expect(o.calls.update).toBe(0);expect(o.sync.articles['123'].sourceBaseline.fingerprint).not.toBe(r.source.fingerprint);
  await auditControlled(o);expect(o.calls.create).toBe(1);expect(o.calls.write).toBe(1);
 });
 it.each([true,false])('refreshes a reference when the target publishes without editing the original (draft %s)',async draft=>{
  const o=await fixture(),receipt=o.state.receipts[0];
  o.cfg.unified={articlesEnabled:true};
  receipt.referenceVersion='pending';
  if(draft)receipt.source.nodes[0].publicationDraft=true;
  o.decision={direction:'none'};
  const prepare=o.publisher.prepare;
  let version='linked';
  o.publisher.prepare=async(nodes,...args)=>{
   const copy=structuredClone(nodes);
   if(draft)expect(copy[1].text).toBe('Original independently checked body.');
   copy[1].text='Now linking to the second article';
   return {...await prepare(copy,...args),referenceVersion:version};
  };
  expect(await auditControlled(o)).toMatchObject({revisions:1,issues:0});
  const r=o.sync.revisions['123'];
  expect(r.promotion).toBe(false);
  expect(o.state.syncFeedback.articles[0].version).toBe(r.version);
  expect(r.version).toMatch(/^[a-f0-9]{64}$/);
  await auditControlled(o);
  expect(o.calls.create).toBe(1);expect(o.calls.write).toBe(1);expect(o.calls.update).toBe(0);
  await expect(publishControlled(o)).rejects.toThrow('sync_exact_revision_required');
  o.approval={id:'123',version:r.version};o.slot='manual:'+r.version;o.currentSlot=()=>o.slot;
  await expect(publishControlled({...o,approval:{...o.approval,id:'456'}})).rejects.toThrow('sync_exact_revision_required');
  await expect(publishControlled({...o,approval:{id:'123',version:'stale'}})).rejects.toThrow('sync_exact_revision_required');
  version='another-target';
  expect((await publishControlled(o)).updated).toBe(0);expect(o.calls.update).toBe(0);
  version='linked';await auditControlled(o);
  expect((await publishControlled(o)).updated).toBe(1);
  expect(receipt.articleId).toBe('123');expect(receipt.referenceVersion).toBe('linked');
  expect((await auditControlled(o)).revisions).toBe(0);
  expect(o.calls.update).toBe(1);
 });
 async function frozenProjection(){
  const o=await fixture();
  o.cfg.unified={articlesEnabled:true,sharedPublishedTagRemId:'done'};
  o.cfg.publishedTagRemId='done';o.reader.sharedPublishedTagRemId='done';
  o.reader.tagged=async()=>({results:[]});
  o.reader.updateTags=async()=>{throw Error('must not write source tags');};
  Object.assign(o.nodes.get('root'),{title:'%%Original title',parentRemId:'doc'});
  o.nodes.get('body').title='Original independently checked body.';
  const source=await snapshotArticle(o.reader,'root'),receipt=o.state.receipts[0];
  receipt.source=source;receipt.referenceVersion='pending';
  o.sync.articles['123'].sourceBaseline=structuredClone(source);
  o.nodes.set('working',{remId:'working',title:'Working outline',parentRemId:'doc',remType:'text'});
  Object.assign(o.nodes.get('root'),{title:'Original title',parentRemId:'working',tags:[{tagRemId:'done',name:'已发布'}]});
  o.nodes.get('body').title='Author is still revising the draft.';
  const prepare=o.publisher.prepare;
  o.publisher.prepare=async(nodes,...args)=>{
   const copy=structuredClone(nodes);copy[1].text+=' [linked]';
   return {...await prepare(copy,...args),referenceVersion:'linked'};
  };
  expect(await auditControlled(o)).toMatchObject({revisions:1,issues:0});
  const revision=o.sync.revisions['123'];
  o.approval={id:'123',version:revision.version};o.slot='manual:'+revision.version;o.currentSlot=()=>o.slot;o.automaticRevision=true;
  return o;
 }
 it('updates a frozen public draft projection after the tagged source is relocated and edited',async()=>{
  const o=await frozenProjection();
  expect((await publishControlled(o)).updated).toBe(1);
  expect(o.state.receipts[0].text).toContain('Original independently checked body. [linked]');
  expect(o.state.receipts[0].text).not.toContain('Author is still revising');
  expect(o.calls).toMatchObject({update:1,apply:0,create:1,write:1});
 });
 it('keeps a frozen projection fenced when promotion, tag identity, or original published snapshot changes',async()=>{
  for(const changed of [
   o=>{o.nodes.get('root').title='%Original title';},
   o=>{o.nodes.get('root').tags=[];},
   o=>{o.nodes.get('done').title='Another tag';},
   o=>{o.nodes.get('root').title='Different title';},
   o=>{o.state.receipts[0].source.nodes[1].text='Changed frozen receipt';},
  ]){
   const o=await frozenProjection();changed(o);
   expect((await publishControlled(o)).updated).toBe(0);
   expect(o.sync.revisions['123'].issue).toBe('sync_source_changed_before_automatic_revision');
   expect(o.calls).toMatchObject({update:0,apply:0});
  }
 });
 it('updates the original article only in its approved slot without a RemNote reader',async()=>{
  const o=await fixture();o.remote.created=1700000000;
  const update=o.publisher.updatePublished;
  o.publisher.updatePublished=async args=>{const result=await update(args);o.remote.updated=Math.floor(Date.now()/1000);return result;};
  await auditControlled(o);
  o.reader=new Proxy({},{get:()=>{throw Error('RemNote must not be used during publication');}});
  expect((await publishControlled(o)).updated).toBe(1);expect(o.calls.update).toBe(1);
  expect(o.sync.revisions['123'].stage).toBe('completed');expect(o.state.receipts[0].articleId).toBe('123');expect(o.state.receipts[0].slot).toBe('initial');
  expect(o.sync.updatedSlots[o.slot]).toMatchObject({articleId:'123',verifiedAt:o.sync.revisions['123'].updatedAt,version:o.sync.revisions['123'].version,createdEpoch:o.remote.created,updatedEpoch:o.remote.updated});
  expect(o.calls.savedSync.at(-1).updatedSlots[o.slot]).toEqual(o.sync.updatedSlots[o.slot]);
  expect(o.sync.articles['123'].sourceBaseline.fingerprint).toBe(o.sync.revisions['123'].source.fingerprint);
  expect((await publishControlled(o)).updated).toBe(0);expect(o.calls.update).toBe(1);
 });
 it('rejects an old non-Document promotion even when the slot and preview are valid',async()=>{
  const o=await fixture();await auditControlled(o);
  const revision=o.sync.revisions['123'];revision.promotion=true;revision.source.nodes[0].remType='text';
  expect((await publishControlled(o)).updated).toBe(0);
  expect(revision.issue).toBe('sync_document_required');expect(o.calls.update).toBe(0);
 });
 it('promotes a marked writing draft on the original URL and fences the slot until archive',async()=>{
  const o=await fixture();const receipt=o.state.receipts[0];
  receipt.source.nodes[0].publicationDraft=true;
  receipt.title+=' (draft)';o.remote.title=receipt.title;
  o.sync.articles['123'].publishedSnapshot.title=receipt.title;
  const model=o.publisher.syncModel;
  o.publisher.syncModel=async(action,args)=>action==='view'?{...await model(action,args),title:args.article.title}:model(action,args);
  o.nodes.set('writing',{remId:'writing',title:'撰写中',parentRemId:'doc'});
  o.nodes.get('root').parentRemId='writing';
  expect((await auditControlled(o)).revisions).toBe(0);
  o.nodes.get('root').title='%Original title';
  expect((await auditControlled(o)).revisions).toBe(1);
  expect(o.sync.revisions['123']).toMatchObject({promotion:true,prepared:{title:'Original title'}});
  o.nodes.get('root').title='Original title';
  await auditControlled(o);expect(o.sync.revisions['123'].stage).toBe('cancelled');
  expect((await publishControlled(o)).updated).toBe(0);
  o.nodes.get('root').title='%Original title';
  expect(await auditControlled(o)).toMatchObject({revisions:1,issues:0});
  expect(o.state.syncFeedback.articles[0]).toMatchObject({status:'revision-approved'});
  expect(await publishControlled(o)).toMatchObject({updated:1,promotionSlotConsumed:true});
  expect(receipt).toMatchObject({articleId:'123',title:'Original title',stage:'verified',promotionSlot:o.slot});
  expect(o.nodes.get('root').parentRemId).toBe('writing');
  o.reader.move=async()=>{throw Error('published source must stay in place');};
  o.reader.updateTags=async(id,add,remove)=>{const root=o.nodes.get(id);root.tags=(root.tags??[]).filter(tag=>!remove.includes(tag.tagRemId));for(const tagRemId of add)root.tags.push({tagRemId,name:o.nodes.get(tagRemId).title});};
  o.reader.updateTitle=async(id,title)=>{o.nodes.get(id).title=title;};
  await runtime.archiveArticle(o.reader,'doc',receipt);
  expect(o.nodes.get('root')).toMatchObject({title:'Original title',parentRemId:'writing',tags:[{tagRemId:'done',name:'已发布'}]});
  expect((await publishControlled(o)).updated).toBe(0);expect(o.calls.update).toBe(1);
 });
 it('promotes an external draft from its published tag and original receipt without restoring its trigger or moving it',async()=>{
  const o=await fixture(),receipt=o.state.receipts[0];
  o.cfg.publishedTagRemId='done';
  o.reader.tagged=async()=>({results:[]});
  o.reader.updateTags=async(id,add,remove)=>{const root=o.nodes.get(id);root.tags=(root.tags??[]).filter(tag=>!remove.includes(tag.tagRemId));for(const tagRemId of add)root.tags.push({tagRemId,name:o.nodes.get(tagRemId).title});};
  o.reader.updateTitle=async(id,title)=>{o.nodes.get(id).title=title;};
  o.reader.move=async()=>{throw Error('published source must stay in place');};
  o.nodes.set('external',{remId:'external',title:'Independent location',remType:'document'});
  Object.assign(o.nodes.get('root'),{parentRemId:'external',tags:[{tagRemId:'done',name:'已发布'}]});
  receipt.source.parentRemId='external';
  receipt.source.tagTrigger={triggerTagRemId:'doc',publishedTagRemId:'done'};
  receipt.source.nodes[0].publicationDraft=true;
  receipt.title+=' (draft)';o.remote.title=receipt.title;
  o.sync.articles['123'].publishedSnapshot.title=receipt.title;
  const model=o.publisher.syncModel;
  o.publisher.syncModel=async(action,args)=>action==='view'?{...await model(action,args),title:args.article.title}:model(action,args);
  expect((await auditControlled(o)).revisions).toBe(0);
  o.nodes.get('root').title='%Original title';
  expect(await auditControlled(o)).toMatchObject({revisions:1,issues:0});
  expect(o.sync.revisions['123'].source.tagTrigger).toEqual(receipt.source.tagTrigger);
  expect(await publishControlled(o)).toMatchObject({updated:1,promotionSlotConsumed:true});
  await runtime.archiveArticle(o.reader,'doc',receipt,'done');
  expect(o.nodes.get('root')).toMatchObject({parentRemId:'external',title:'Original title',tags:[{tagRemId:'done',name:'已发布'}]});
 });
 it.each([[],['col','secondary']].map(ids=>({ids})))('keeps the article queue column set $ids during revision',async({ids})=>{
  const o=await fixture();delete o.cfg.columnId;
  o.state.receipts[0].columnIds=ids;o.state.receipts[0].columnId=ids[0]??'';
  o.remote.contributions.splice(0,Infinity,...ids.map(id=>({state:'accepted',column:{id}})));
  const update=o.publisher.updatePublished;
  o.publisher.updatePublished=async args=>{expect(args.columnId).toBe(ids[0]??null);return update(args);};
  expect((await auditControlled(o)).revisions).toBe(1);
  expect((await publishControlled(o)).updated).toBe(1);
  expect(o.state.receipts[0].columnIds).toEqual(ids);
 });
 it('does not repeat an unknown publication result even at a later slot',async()=>{
  const o=await fixture();await auditControlled(o);o.publisher.updatePublished=async()=>{o.calls.update++;throw Error('timeout');};
  await publishControlled(o);expect(o.sync.revisions['123'].stage).toBe('submitting');expect(o.state.syncFeedback.issues).toBe(1);
  expect(o.sync.updatedSlots[o.slot].verifiedAt).toBeUndefined();
  await publishControlled(o);o.slot='2026-01-03T22:30+08:00';await publishControlled(o);expect(o.calls.update).toBe(1);
 });
 it('restores only an original column missing after a verified revision',async()=>{
  const o=await fixture();const secondary={state:'accepted',column:{id:'secondary'}};
  o.remote.contributions.push(secondary);
  const update=o.publisher.updatePublished;let restores=0;
  o.publisher.updatePublished=async args=>{const result=await update(args);o.remote.contributions.pop();return result;};
  o.publisher.restoreRevisionColumn=async ({articleId,targetColumn})=>{
   expect(articleId).toBe('123');expect(targetColumn).toBe('secondary');
   expect(o.sync.revisions['123'].columnAttempts.secondary).toBeTruthy();
   restores++;o.remote.contributions.push(secondary);return {id:articleId};
  };
  await auditControlled(o);expect((await publishControlled(o)).updated).toBe(1);
  expect(restores).toBe(1);expect(o.calls.update).toBe(1);expect(o.sync.revisions['123'].stage).toBe('completed');
 });
 it('recovers a delayed column result by readback without repeating either mutation',async()=>{
  const o=await fixture();const secondary={state:'accepted',column:{id:'secondary'}};
  o.remote.contributions.push(secondary);
  const update=o.publisher.updatePublished;let restores=0;
  o.publisher.updatePublished=async args=>{const result=await update(args);o.remote.contributions.pop();return result;};
  o.publisher.restoreRevisionColumn=async ()=>{restores++;throw Error('timeout');};
  await auditControlled(o);expect((await publishControlled(o)).updated).toBe(0);
  await publishControlled(o);expect(restores).toBe(1);
  expect(o.sync.revisions['123'].issue).toBe('sync_revision_column_restore_pending');
  o.remote.contributions.push(secondary);
  await publishControlled(o);expect(o.sync.revisions['123'].stage).toBe('completed');
  expect(o.calls.update).toBe(1);expect(restores).toBe(1);
 });
 it('blocks an intervening author change to column membership before submitting',async()=>{
  const o=await fixture();o.remote.contributions.push({state:'accepted',column:{id:'secondary'}});
  await auditControlled(o);o.remote.contributions.pop();
  expect((await publishControlled(o)).updated).toBe(0);expect(o.calls.update).toBe(0);
  expect(o.sync.revisions['123'].issue).toBe('sync_revision_column_membership_changed');
 });
 it('restores the reviewed reposting permission after the editor resets it, with safe recovery',async()=>{
  const o=await fixture();o.remote.copyright_permission='public';
  await auditControlled(o);o.cfg.articlePropertyTags={};
  const update=o.publisher.updatePublished;let attempts=0;
  o.publisher.updatePublished=async args=>{const result=await update(args);o.remote.copyright_permission='need_review';return result;};
  o.publisher.ensurePublicationPermission=async (id,expected,permission)=>{
   expect(id).toBe('123');expect(expected.title).toBe(o.remote.title);expect(permission).toBe('public');
   if(++attempts===1)throw Error('temporary failure');
   o.remote.copyright_permission=permission;
  };
  expect((await publishControlled(o)).updated).toBe(0);
  expect(o.sync.revisions['123'].stage).toBe('published');
  expect(o.sync.revisions['123'].issue).toBe('sync_revision_copyright_restore_pending');
  await publishControlled(o);expect(o.calls.update).toBe(1);expect(attempts).toBe(2);
  expect(o.sync.revisions['123'].stage).toBe('completed');
  expect(o.sync.articles['123'].publishedSnapshot.copyright_permission).toBe('public');
 });
 it('blocks publication after an intervening author change to reposting permission',async()=>{
  const o=await fixture();o.remote.copyright_permission='public';
  await auditControlled(o);o.cfg.articlePropertyTags={};o.remote.copyright_permission='reserved';
  await publishControlled(o);expect(o.calls.update).toBe(0);
  expect(o.sync.revisions['123'].issue).toBe('sync_revision_copyright_changed_before_update');
 });
 it('waits out a stale original after a confirmed edit without writing the article again',async()=>{
  const o=await fixture(),original=structuredClone(o.remote),delays=[];
  await auditControlled(o);
  const model=o.publisher.syncModel;let reads=0;
  o.readPause=async ms=>delays.push(ms);
  o.publisher.syncModel=async(action,args)=>{
   if(action==='read-article'&&o.calls.update&&++reads<=2)return original;
   return model(action,args);
  };
  expect((await publishControlled(o)).updated).toBe(1);
  expect(delays).toEqual([2000,6000]);expect(reads).toBe(3);expect(o.calls.update).toBe(1);
  expect(o.sync.articles['123'].publishedSnapshot.content).toBe(o.remote.content);
  expect(o.sync.revisions['123'].stage).toBe('completed');
 });
 it('keeps the existing baseline if the new version never arrives or a third version appears',async()=>{
  for(const edited of [true,false]){
   const o=await fixture(),original=structuredClone(o.remote),delays=[];
   await auditControlled(o);
   const model=o.publisher.syncModel;
   o.readPause=async ms=>delays.push(ms);
   o.publisher.syncModel=async(action,args)=>{
    if(action==='read-article'&&o.calls.update)return edited?{...original,title:'Another edit'}:original;
    return model(action,args);
   };
   expect((await publishControlled(o)).updated).toBe(0);
   expect(delays).toEqual(edited?[]:[2000,6000]);expect(o.calls.update).toBe(1);
   expect(o.sync.articles['123'].publishedSnapshot).toEqual(original);
   expect(o.sync.revisions['123']).toMatchObject({stage:'published',issue:'sync_revision_changed_before_baseline'});
  }
 });
 it('adopts a verified successful timeout result without resubmitting and clears its issue',async()=>{
  const o=await fixture();await auditControlled(o);const real=o.publisher.updatePublished;
  o.publisher.updatePublished=async args=>{await real(args);throw Error('timeout after successful submission');};
  await publishControlled(o);expect(o.sync.revisions['123'].stage).toBe('submitting');
  await publishControlled(o);expect(o.calls.update).toBe(1);expect(o.sync.revisions['123'].stage).toBe('completed');expect(o.state.syncFeedback.issues).toBe(0);
 });
 it('keeps an author-edited preview and blocks the revision',async()=>{
  const o=await fixture();await auditControlled(o);o.drafts.get(o.sync.revisions['123'].previewId).text='An author edited this preview.';
  await publishControlled(o);expect(o.calls.update).toBe(0);expect(o.sync.revisions['123'].stage).toBe('blocked');expect(o.state.syncFeedback.issues).toBe(1);
 });
 it('does not update outside the reviewed slot or after a frozen-renderer mismatch',async()=>{
  const o=await fixture();await auditControlled(o);o.slot='2026-01-03T22:30+08:00';await publishControlled(o);expect(o.calls.update).toBe(0);
  o.slot=o.sync.revisions['123'].slot;o.publisher.prepare=async()=>({title:'changed',text:'changed',format:'changed',tableOfContents:false});
  await publishControlled(o);expect(o.calls.update).toBe(0);expect(o.state.syncFeedback.issues).toBe(1);
 });
 it('retains both ends on same-node conflicts without creating a preview',async()=>{
  const o=await fixture();o.decision={direction:'conflict',code:'sync_same_node_conflict',nodeIds:['body']};
  await auditControlled(o);expect(o.calls.create).toBe(0);expect(o.calls.apply).toBe(0);expect(o.state.syncFeedback.articles[0].issues).toEqual(['sync_same_node_conflict']);
  await publishControlled(o);expect(o.state.syncFeedback.issues).toBe(1);
 });
 it('fences native writes before execution and never silently retries a partial operation',async()=>{
  const o=await fixture();o.decision={direction:'remote',pullPlan:{changes:[]}};
  await auditControlled(o);expect(o.sync.operations['123'].stage).toBe('pulling');expect(o.calls.apply).toBe(1);
  await auditControlled(o);expect(o.calls.apply).toBe(1);expect(o.state.syncFeedback.articles[0].issues).toEqual(['sync_pending_operation_requires_review']);
 });
 it('records an author-edited public body after a verified native pull without consulting the old approved body',async()=>{
  const o=await fixture();
  const revised=await o.publisher.prepare((await snapshotArticle(o.reader,'root')).nodes,'2026.01.02 12:00','第3 篇 | day 2');
  o.remote.content=revised.html;
  o.nodes.get('body').title='Original independently checked body.';
  o.decision={direction:'remote',pullPlan:{changes:[{id:'body',runs:[{text:'A revised independently checked body.'}]}]}};
  o.apply=async()=>{o.calls.apply++;o.nodes.get('body').title='A revised independently checked body.';};
  o.publisher.verify=async()=>{throw Error('previous approved version no longer matches');};
  o.sync.revisions={'123':{stage:'completed',version:'previous-approved-version'}};
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.state.receipts[0].text).toBe(revised.text);
  expect(o.sync.articles['123'].sourceBaseline.nodes[1].text).toBe('A revised independently checked body.');
  expect(o.sync.revisions['123']).toEqual({stage:'completed',version:'previous-approved-version'});
  expect(o.sync.operations['123']).toBeUndefined();
  expect(o.calls).toMatchObject({apply:1,create:0,write:0,update:0});
 });
 it('finishes a verified pull by independently reading both ends and never replays the native write',async()=>{
  const o=await fixture();
  const sourceAfter=await snapshotArticle(o.reader,'root');
  const revised=await o.publisher.prepare(sourceAfter.nodes,'2026.01.02 12:00','第3 篇 | day 2');
  o.remote.content=revised.html;
  const operation={stage:'pull-verified',decision:'remote',sourceBefore:o.sync.articles['123'].sourceBaseline,remote:structuredClone(o.remote),bundle:'existing-journal'};
  o.sync.operations={'123':operation};
  const original=o.publisher.syncModel;
  o.publisher.syncModel=async(action,args)=>{
   if(action==='reconcile')throw Error('must not replan a verified pull');
   if(action==='verify')expect(args.source.fingerprint).toBe(sourceAfter.fingerprint);
   const result=await original(action,args);
   return action==='view'?{...result,title:args.article.title}:result;
  };
  o.publisher.verify=async()=>{throw Error('previous approved version no longer matches');};
  o.remote.title='A later public title';
  expect((await auditControlled(o)).issues).toBe(1);
  expect(o.sync.operations['123']).toEqual(operation);
  o.remote.title=revised.title;
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.state.receipts[0].text).toBe(revised.text);
  expect(o.sync.operations['123']).toBeUndefined();
  expect(o.state.syncFeedback.articles[0].status).toBe('synchronized');
  expect(o.calls).toMatchObject({apply:0,create:0,write:0,update:0});
 });
 it('cancels an obsolete staged revision when the local change is withdrawn before review',async()=>{
  const o=await fixture();await auditControlled(o);o.decision={direction:'none'};o.nodes.get('body').title='Original independently checked body.';
  await auditControlled(o);expect(o.sync.revisions['123'].stage).toBe('cancelled');await publishControlled(o);expect(o.calls.update).toBe(0);
 });
 it('leaves the known whitespace-trimmed creation to the dedicated draft recovery guard',async()=>{
  const o=await fixture();
  Object.assign(o.nodes.get('root'),{title:'%Original title ',parentRemId:'doc'});
  const [source]=(await runtime.scanArticles(o.reader,'doc')).sources;
  o.state.receipts=[];o.state.drafts=[{source,draftId:'123',title:'Original title ',reviewMode:'automatic',status:'creating'}];
  o.publisher.syncModel=async()=>{throw Error('controlled sync must not bootstrap an incomplete draft');};
  expect((await auditControlled(o)).issues).toBe(0);
  expect(o.state.drafts[0].status).toBe('creating');expect(o.calls.create).toBe(0);expect(o.calls.write).toBe(0);
 });
 it('does not bootstrap a common baseline from a cloud draft with unchecked author edits',async()=>{
  const o=await fixture();await auditControlled(o);const r=o.sync.revisions['123'],d=o.drafts.get(r.previewId);
  o.state.receipts=[];o.state.drafts=[{...r.prepared,draftId:r.previewId,status:'ready',source:r.source}];d.text='Unchecked edit';
  expect((await seedControlled(o)).seeded).toBe(0);expect(Object.keys(o.sync.drafts)).toHaveLength(0);
 });
 it('seeds only the exact ready draft and preserves unrelated baselines',async()=>{
  const o=await fixture();await auditControlled(o);const r=o.sync.revisions['123'],d=o.drafts.get(r.previewId);
  o.state.drafts=[{...r.prepared,draftId:r.previewId,status:'ready',reviewMode:'automatic',source:r.source}];
  const other=structuredClone(o.sync.articles);o.sourceRemId=r.source.remId;
  o.publisher.syncModel=async(action,args)=>{
   if(action==='read-article'){expect(args.id).toBe(r.previewId);return {id:r.previewId,author:{id:'owner'},state:'draft'};}
   if(action==='view')return structuredClone(d);
   throw Error(action);
  };
  expect(await seedControlled(o)).toEqual({seeded:1});
  expect(o.sync.drafts[o.sourceRemId].draftId).toBe(r.previewId);
  expect(o.sync.articles).toEqual(other);
  d.text='Author edit';
  await expect(seedControlled(o)).rejects.toThrow('sync_targeted_seed_readback_mismatch');
 });
 it('keeps an outstanding source archive separate from a verified public revision',async()=>{
  const o=await fixture();o.state.receipts[0].stage='verified';await auditControlled(o);await publishControlled(o);
  expect(o.calls.update).toBe(1);expect(o.state.receipts[0].stage).toBe('verified');
 });
 it('consumes the update slot durably even if a later audit replaces the revision record',async()=>{
  const o=await fixture();await auditControlled(o);await publishControlled(o);
  o.nodes.get('body').title='A further independently checked revision.';await auditControlled(o);await publishControlled(o);
  expect(o.calls.create).toBe(1);expect(o.calls.update).toBe(1);expect(o.sync.updatedSlots[o.slot].articleId).toBe('123');
 });
 it('verifies the remote atom while retaining a different local edit in the merged preview',async()=>{
  const o=await fixture();o.nodes.get('root').title='A local title edit';o.nodes.get('body').title='Original independently checked body.';
  const runs=[{text:'A remote independently checked body.'}];o.decision={direction:'merged',pullPlan:{changes:[{id:'body',runs}]}};
  o.apply=async()=>{o.calls.apply++;o.nodes.get('body').title=runs[0].text;};
  await auditControlled(o);const revision=o.sync.revisions['123'];
  expect(revision.stage).toBe('approved');expect(revision.prepared.title).toBe('A local title edit');expect(revision.prepared.text).toContain(runs[0].text);
  expect(o.sync.operations['123']).toBeUndefined();expect(o.calls.update).toBe(0);
 });
 it('blocks only the conflicting article while staging another mapped revision',async()=>{
  const o=await fixture();o.nodes.set('root2',{remId:'root2',title:'Second article',parentRemId:'done'});o.nodes.set('body2',{remId:'body2',title:'Another independently checked body.',parentRemId:'root2'});
  const baseline=await snapshotArticle(o.reader,'root2');const prepared=await o.publisher.prepare(baseline.nodes,'2026.01.02 12:00','第4 篇 | day 2');
  const remote={...o.remote,id:'456',title:prepared.title,content:prepared.html};
  o.state.receipts.push({...o.state.receipts[0],articleId:'456',source:baseline,...prepared});o.sync.articles['456']={sourceBaseline:baseline,publishedSnapshot:remote};o.nodes.get('body2').title='Another revised independently checked body.';
  const original=o.publisher.syncModel;o.publisher.syncModel=async(action,args)=>{
   if(action==='read-article'&&args.id==='456')return structuredClone(remote);
   if(action==='reconcile'&&args.source.remId==='root')return {direction:'conflict',code:'sync_same_node_conflict'};
   return original(action,args);
  };
  const result=await auditControlled(o);expect(result.issues).toBe(1);expect(o.sync.revisions['123']).toBeUndefined();expect(o.sync.revisions['456'].stage).toBe('approved');
 });
 it('returns a single human-readable conflict through the existing feedback shape',()=>{
  const state={receipts:[],reviews:[{sourceRemId:'r',title:'Title',slot:'2026-01-03T17:30+08:00',checkedAt:'2026-01-03T07:30:00Z',status:'blocked',issues:['duplicate report']}],syncFeedback:{updatedAt:'2026-01-03T07:30:00Z',articles:[{articleId:'123',sourceRemId:'r',title:'Title',status:'blocked',issues:['sync_same_node_conflict']}],issues:1}};
  const feedback=articleFeedback(state,new Date('2026-01-03T07:30:00Z'),'audit');expect(feedback.issues).toBe(1);expect(feedback.articles).toHaveLength(1);expect(feedback.articles[0].issues[0]).toContain('同一个节点');
 });
});
