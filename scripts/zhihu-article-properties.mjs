/** Three-way synchronization of public article settings and exact RemNote tags. */
import assert from 'node:assert/strict';

const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const columnsOf=article=>[...new Set((article.contributions??[])
 .filter(item=>item.state==='accepted')
 .map(item=>String(item.column?.url_token||item.column?.id||'')).filter(Boolean))].sort();
const settingsOf=article=>({
 permission:article.copyright_permission,
 pinned:({topped:true,untopped:false})[article.activity_topping_info?.state]??null,
 columns:columnsOf(article),
});

function resolve(local,remote,previous,initial){
 if(previous===undefined)return initial;
 if(local===remote)return local;
 if(local===previous)return remote;
 if(remote===previous)return local;
 throw Error('sync_article_property_conflict');
}

async function propertyTagValues(o, bindings){
 const permissions=Object.entries(bindings.permission);
 if(!o.cfg.editableTagContent)return permissions;
 const {readTagContent}=o.runtime??await import('../dist/workflows/remnote-zhihu.js');
 const values=await Promise.all(permissions.map(async([,id])=>[await readTagContent(o.reader,id),id]));
 assert(equal(values.map(([value])=>value).sort(),['need_review','public','reserved']),'sync_tag_content_invalid');
 assert.equal(await readTagContent(o.reader,bindings.pinned),'pinned','sync_tag_content_invalid');
 const shared=o.cfg.unified?.sharedPublishedTagRemId;
 if(shared)assert.equal(await readTagContent(o.reader,shared),'published','sync_tag_content_invalid');
 return values;
}

async function physicalColumn(reader,root,columns,legacyArchived){
 const direct=columns.find(column=>column.documentRemId===root.parentRemId);
 if(direct||!columns.length||!legacyArchived||!root.parentRemId)return direct;
 // Historical articles may still live in the column's former archive bucket.
 const bucket=await reader.read(root.parentRemId);
 assert.equal(bucket.remId,root.parentRemId,'sync_article_tag_identity_changed');
 if(bucket.remType!=='portal'&&['已发布','撰写中'].includes(bucket.title))
  return columns.find(column=>column.documentRemId===bucket.parentRemId);
}

export async function syncArticleProperties(o,receipt,article){
 const {cfg,reader,publisher,sync}=o;
 const bindings=cfg.articlePropertyTags;
 if(!bindings)return {article,issues:[]};
 assert.equal(String(article.id),receipt.articleId);
 assert.equal(article.author?.id,cfg.accountId);
 assert.equal(article.state,'published');
 assert(reader.updateTags,'sync_article_tags_unavailable');
 const sourceId=receipt.source.remId;
 const root=await reader.read(sourceId);
 assert.equal(root.remId,sourceId,'sync_article_tag_identity_changed');
 const existing=new Set((root.tags??[]).map(tag=>tag.tagRemId));
 const permissions=await (o.propertyTagValues??=propertyTagValues(o,bindings));
 const selected=permissions.filter(([,id])=>existing.has(id));
 assert(selected.length<=1,'sync_article_copyright_tags_conflict');
 let current=settingsOf(article);
 assert(permissions.some(([value])=>value===current.permission),'sync_article_copyright_state_unknown');
 sync.properties??={};
 const previous=sync.properties[receipt.articleId];
 const localPermission=selected[0]?.[0]??'public';
 const desiredPermission=resolve(localPermission,current.permission,previous?.permission,localPermission);
 const pinTag=existing.has(bindings.pinned);
 let desiredPin=current.pinned===null?null:resolve(pinTag,current.pinned,previous?.pinned??undefined,pinTag||current.pinned);
 const issues=[];
 if(pinTag&&desiredPin===null)issues.push('sync_article_pin_state_unknown');
 const columnBindings=reader.columnDocuments??[];
 const physical=await physicalColumn(reader,root,columnBindings,receipt.legacyArchived);
 const priorColumns=previous?.columns??{};
 const desiredColumns={};
 for(const column of columnBindings){
  const local=existing.has(column.documentRemId)||physical?.id===column.id;
  const remote=current.columns.includes(column.id);
  desiredColumns[column.id]=physical?.id===column.id
   ?true:resolve(local,remote,priorColumns[column.id],local||remote);
 }
 const changes=[];
 if(desiredPermission!==current.permission)changes.push({field:'permission',value:desiredPermission});
 for(const [column,value] of Object.entries(desiredColumns))
  if(current.columns.includes(column)!==value)changes.push({field:'column',column,value});
 for(const change of changes){
  current=await publisher.syncModel('change-property',{id:receipt.articleId,change,expected:current});
 }
 let pinAttempted=false,pinDeferred=false;
 if(desiredPin!==null&&desiredPin!==current.pinned){
  if(bindings.pinWritesEnabled===false)pinDeferred=true;
  else if(desiredPin&&o.multiplePinTags)issues.push('sync_article_multiple_pin_tags');
  else{
   pinAttempted=true;
   try{
    current=await publisher.syncModel('change-property',{id:receipt.articleId,change:{field:'pinned',value:desiredPin},expected:current});
   }catch(error){
    const actual=await publisher.syncModel('read-article',{id:receipt.articleId});
    current=settingsOf(actual);
    if(current.pinned!==desiredPin)issues.push(error instanceof Error&&error.message.includes('sync_article_pin_forbidden')
     ?'sync_article_pin_forbidden':'sync_article_pin_unconfirmed');
   }
  }
 }
 const fresh=changes.length||pinAttempted?await publisher.syncModel('read-article',{id:receipt.articleId}):article;
 assert(equal(settingsOf(fresh),current),'sync_article_property_readback_mismatch');
 const desiredTags=new Set([permissions.find(([value])=>value===desiredPermission)[1]]);
 if(issues.length||pinDeferred)desiredPin=null;
 if(desiredPin===true)desiredTags.add(bindings.pinned);
 for(const column of columnBindings)if(desiredColumns[column.id]&&physical?.id!==column.id)desiredTags.add(column.documentRemId);
 const ownedTags=new Set([...permissions.map(([,id])=>id),...columnBindings.map(column=>column.documentRemId)]);
 const shared=cfg.unified?.sharedPublishedTagRemId;
 if(shared&&receipt.stage==='archived'){
  const marker=await reader.read(shared);
  assert(marker.remId===shared&&marker.title==='已发布'&&marker.remType!=='portal','sync_published_tag_identity_changed');
  const knownContainers=new Set([cfg.documentRemId,cfg.unified.secondary?.documentRemId,receipt.source.tagTrigger?.triggerTagRemId,
   receipt.source.archiveBinding?.documentRemId,...columnBindings.map(column=>column.documentRemId)].filter(Boolean));
  desiredTags.add(shared);ownedTags.add(shared);
  for(const tag of root.tags??[]){
   if(tag.tagRemId===shared||tag.name!=='已发布')continue;
   const older=await reader.read(tag.tagRemId);
   if(older.remId===tag.tagRemId&&older.title==='已发布'&&older.remType!=='portal'&&knownContainers.has(older.parentRemId))
    ownedTags.add(older.remId);
  }
 }
 if(desiredPin!==null)ownedTags.add(bindings.pinned);
 const add=[...desiredTags].filter(id=>!existing.has(id));
 const remove=[...ownedTags].filter(id=>existing.has(id)&&!desiredTags.has(id));
 if(add.length||remove.length){
  const before=await reader.read(sourceId);
  assert(before.parentRemId===root.parentRemId&&(await physicalColumn(reader,before,columnBindings,receipt.legacyArchived))?.id===physical?.id,'sync_article_column_parent_changed');
  assert(equal((before.tags??[]).map(tag=>tag.tagRemId).sort(),[...existing].sort()),'sync_article_tags_changed_before_write');
  await reader.updateTags(sourceId,add,remove);
  const after=await reader.read(sourceId);
  const actual=new Set((after.tags??[]).map(tag=>tag.tagRemId));
  assert(after.parentRemId===root.parentRemId&&(await physicalColumn(reader,after,columnBindings,receipt.legacyArchived))?.id===physical?.id,'sync_article_column_parent_changed');
  assert(add.every(id=>actual.has(id))&&remove.every(id=>!actual.has(id))
   &&[...existing].filter(id=>!remove.includes(id)).every(id=>actual.has(id)),'sync_article_tags_readback_mismatch');
 }
 sync.properties[receipt.articleId]={permission:desiredPermission,pinned:desiredPin,columns:desiredColumns,...(pinDeferred?{pinDeferred:true}:{})};
 receipt.columnIds=current.columns;
 if(!current.columns.includes(receipt.columnId))receipt.columnId=current.columns[0]??'';
 if(reader.columnDocuments){
  receipt.source.columnTargets=columnBindings.filter(column=>current.columns.includes(column.id));
  if(physical)receipt.source.columnParent=physical;
  else if(!receipt.source.nestedParentRemId)delete receipt.source.columnParent;
 }
 o.saveState();
 o.saveSync();
 return {article:fresh,issues};
}
