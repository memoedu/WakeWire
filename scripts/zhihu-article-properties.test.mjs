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
});
