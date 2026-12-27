import {describe,it,expect} from 'vitest';
import {syncArticleProperties} from './zhihu-article-properties.mjs';

function fixture(){
 const tags={pinned:'pin',permission:{public:'public',need_review:'review',reserved:'reserved'}};
 const root={remId:'root',parentRemId:'library',tags:[{tagRemId:'col-tag',name:'Column'},{tagRemId:'pin',name:'置顶'}]};
 const receipt={articleId:'123',source:{remId:'root'},columnIds:[]};
 const article={id:'123',author:{id:'owner'},state:'published',copyright_permission:'need_review',
  activity_topping_info:{state:'untopped'},contributions:[]};
 const reader={columnDocuments:[{id:'col',documentRemId:'col-tag',title:'Column'}],
  read:async()=>structuredClone(root),
  updateTags:async(_id,add,remove)=>{root.tags=root.tags.filter(tag=>!remove.includes(tag.tagRemId))
   .concat(add.map(tagRemId=>({tagRemId,name:tagRemId})));}};
 const calls=[];
 const publisher={syncModel:async(action,args)=>{
  if(action==='read-article')return structuredClone(article);
  calls.push(args.change);
  const {field,value,column}=args.change;
  if(field==='permission')article.copyright_permission=value;
  if(field==='column')article.contributions=value?[{state:'accepted',column:{id:column}}]:[];
  if(field==='pinned')article.activity_topping_info.state=value?'topped':'untopped';
  return {permission:article.copyright_permission,pinned:article.activity_topping_info.state==='topped',
   columns:article.contributions.map(x=>x.column.id)};
 }};
 const o={cfg:{accountId:'owner',articlePropertyTags:tags},reader,publisher,sync:{},saveState(){},saveSync(){}};
 return {o,root,receipt,article,calls};
}

describe('published article property synchronization',()=>{
 it('adds author-selected column and pin and defaults permissions, then pulls remote changes back',async()=>{
  const {o,root,receipt,article,calls}=fixture();
  await syncArticleProperties(o,receipt,article);
  expect(calls.map(x=>x.field)).toEqual(['permission','column','pinned']);
  expect(receipt.columnIds).toEqual(['col']);
  expect(root.tags.map(x=>x.tagRemId)).toContain('public');
  article.copyright_permission='reserved';article.activity_topping_info.state='untopped';article.contributions=[];
  calls.length=0;
  const result=await syncArticleProperties(o,receipt,article);
  expect(result.issues).toEqual([]);
  expect(calls).toEqual([]);
  expect(root.tags.map(x=>x.tagRemId)).toEqual(['reserved']);
  expect(receipt.columnIds).toEqual([]);
 });
 it('preserves an unapplied pin tag and synchronizes the other settings on permission denial',async()=>{
  const {o,root,receipt,article}=fixture();
  const sync=o.publisher.syncModel;
  o.publisher.syncModel=async(action,args)=>{
   if(args.change?.field==='pinned')throw Error('Zhihu client failed: sync_article_pin_forbidden');
   return sync(action,args);
  };
  const result=await syncArticleProperties(o,receipt,article);
  expect(result.issues).toEqual(['sync_article_pin_forbidden']);
  expect(root.tags.map(x=>x.tagRemId)).toContain('pin');
  expect(root.tags.map(x=>x.tagRemId)).toContain('public');
  expect(receipt.columnIds).toEqual(['col']);
 });
 it('retains a deferred local pin while permitting a remote pin to be read back',async()=>{
  const {o,root,receipt,article,calls}=fixture();
  o.cfg.articlePropertyTags.pinWritesEnabled=false;
  const result=await syncArticleProperties(o,receipt,article);
  expect(result.issues).toEqual([]);
  expect(o.sync.properties[receipt.articleId].pinDeferred).toBe(true);
  expect(calls.map(change=>change.field)).not.toContain('pinned');
  expect(root.tags.map(tag=>tag.tagRemId)).toContain('pin');
  article.activity_topping_info.state='topped';
  expect((await syncArticleProperties(o,receipt,article)).issues).toEqual([]);
  expect(o.sync.properties[receipt.articleId].pinned).toBe(true);
 });
 it('maps an existing remote column to its local tag and propagates an explicit tag removal',async()=>{
  const {o,root,receipt,article,calls}=fixture();
  root.tags=[];
  article.copyright_permission='public';
  article.contributions=[{state:'accepted',column:{id:'col'}}];
  expect((await syncArticleProperties(o,receipt,article)).issues).toEqual([]);
  expect(calls).toEqual([]);
  expect(root.tags.map(tag=>tag.tagRemId)).toContain('col-tag');
  root.tags=root.tags.filter(tag=>tag.tagRemId!=='col-tag');
  await syncArticleProperties(o,receipt,article);
  expect(calls).toEqual([{field:'column',column:'col',value:false}]);
  expect(receipt.columnIds).toEqual([]);
 });
 it('uses a direct parent as column membership without repeating its tag',async()=>{
  const {o,root,receipt,article,calls}=fixture();
  root.parentRemId='col-tag';
  root.tags=['col-tag','other-tag','public','unrelated'].map(tagRemId=>({tagRemId,name:tagRemId}));
  o.reader.columnDocuments.push({id:'other',documentRemId:'other-tag',title:'Other'});
  article.copyright_permission='public';
  article.contributions=['col','other'].map(id=>({state:'accepted',column:{id}}));
  for(let i=0;i<2;i++){
   expect((await syncArticleProperties(o,receipt,article)).issues).toEqual([]);
   expect(root.tags.map(tag=>tag.tagRemId)).toEqual(['other-tag','public','unrelated']);
   expect(receipt.columnIds).toEqual(['col','other']);
   expect(receipt.source.columnParent.documentRemId).toBe('col-tag');
  }
  expect(calls).toEqual([]);
 });
 it('restores an absent remote parent column without adding a redundant local tag',async()=>{
  const {o,root,receipt,article,calls}=fixture();
  root.parentRemId='col-tag';root.tags=[{tagRemId:'public',name:'Public'}];
  article.copyright_permission='public';
  await syncArticleProperties(o,receipt,article);
  expect(calls).toEqual([{field:'column',column:'col',value:true}]);
  expect(root.tags.map(tag=>tag.tagRemId)).toEqual(['public']);
  expect(receipt.columnIds).toEqual(['col']);
 });
 it('recognizes an existing column archive bucket and removes only the redundant tag',async()=>{
  const {o,root,receipt,article,calls}=fixture();
  root.parentRemId='archive';receipt.legacyArchived=true;
  root.tags=['col-tag','other-tag','public'].map(tagRemId=>({tagRemId,name:tagRemId}));
  const originalRead=o.reader.read;
  o.reader.read=async id=>id==='archive'?{remId:'archive',parentRemId:'col-tag',title:'已发布',remType:'document'}:originalRead(id);
  o.reader.columnDocuments.push({id:'other',documentRemId:'other-tag',title:'Other'});
  article.copyright_permission='public';
  article.contributions=['col','other'].map(id=>({state:'accepted',column:{id}}));
  for(let i=0;i<2;i++)await syncArticleProperties(o,receipt,article);
  expect(root.tags.map(tag=>tag.tagRemId)).toEqual(['other-tag','public']);
  expect(receipt.source.columnParent.documentRemId).toBe('col-tag');
  expect(receipt.columnIds).toEqual(['col','other']);
  expect(calls).toEqual([]);
 });
 it('migrates a verified archived article to the shared published marker without losing its other tags',async()=>{
  const {o,root,receipt,article,calls}=fixture();
  o.cfg.unified={sharedPublishedTagRemId:'shared'};
  o.cfg.documentRemId='library';receipt.stage='archived';root.parentRemId='col-tag';
  root.tags=[{tagRemId:'old',name:'已发布'},{tagRemId:'col-tag',name:'Column'},
   {tagRemId:'public',name:'Public'},{tagRemId:'keep',name:'Keep'}];
  const read=o.reader.read;
  o.reader.read=async id=>id==='shared'?{remId:'shared',title:'已发布',parentRemId:'library',remType:'text'}:
   id==='old'?{remId:'old',title:'已发布',parentRemId:'col-tag',remType:'text'}:read(id);
  article.copyright_permission='public';article.contributions=[{state:'accepted',column:{id:'col'}}];
  for(let i=0;i<2;i++)expect((await syncArticleProperties(o,receipt,article)).issues).toEqual([]);
  expect(root.tags.map(tag=>tag.tagRemId)).toEqual(['public','keep','shared']);
  expect(receipt.columnIds).toEqual(['col']);
  expect(calls).toEqual([]);
 });
});
