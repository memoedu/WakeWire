"""Conflicts and publication metadata must not become silent source overwrites."""
import copy,json,subprocess,sys,unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, patch
from zhihu_sync import main

def fixture():
    root={'remId':'root','text':'Title','parentRemId':'document','depth':0,'richText':[{'text':'Title'}]}
    child={'remId':'body','text':'Body','parentRemId':'root','depth':1,'richText':[{'text':'Body'}]}
    source={'remId':'root','fingerprint':'frozen','nodes':[root,child]}
    article={'id':'123','title':'Title','content':'<ul><li>Body</li></ul><p><br/></p><p>第2 篇 | day 1</p><p>首次发布时间：2026.01.01 12:00</p>'}
    return source,article

class SyncHelperTests(unittest.TestCase):
    def test_configured_illustration_engine_is_used_by_both_entrypoints(self):
        with TemporaryDirectory() as directory:
            engine = Path(directory) / 'illustration_native.py'
            engine.write_text(
                'def sync_action(request, original, adapter):\n'
                '    return {"route": "sync", "action": request["action"]}\n'
                'def client_action(request, original, adapter):\n'
                '    return {"route": "client", "action": request["action"]}\n',
                encoding='utf-8')
            for script, route, action in (
                ('zhihu_sync.py', 'sync', 'read-article'),
                ('zhihu-client.py', 'client', 'verify'),
            ):
                with self.subTest(script=script):
                    result = subprocess.run(
                        [sys.executable, '-B', str(Path(__file__).with_name(script))],
                        input=json.dumps({'action': action, 'illustrationEngine': str(engine)}),
                        text=True, capture_output=True, check=True)
                    self.assertEqual(json.loads(result.stdout), {
                        'ok': True, 'data': {'route': route, 'action': action}})

    def test_legacy_script_draft_matches_only_complete_sanitized_projection(self):
        from zhihu_sync import adapter
        old='<p>Text x<sup>2</sup> <a href="https://example.com/a#片段">source</a></p>'
        cloud='<p>Text x <a href="https://example.com/a#%E7%89%87%E6%AE%B5">source</a></p>'
        actual={'text':adapter.normalize(cloud),'format':adapter.format_structure(cloud),'tableOfContents':False}
        self.assertTrue(main({'action':'legacy-script-draft','html':old,'cloud':actual})['matched'])
        self.assertFalse(main({'action':'legacy-script-draft','html':old,'cloud':{**actual,'text':'Author edit'}})['matched'])
        changed=cloud.replace('https://example.com/a','https://example.com/b')
        self.assertFalse(main({'action':'legacy-script-draft','html':old,'cloud':{**actual,'format':adapter.format_structure(changed)}})['matched'])

    def test_blog_index_and_article_are_distinct_receipted_links(self):
        from urllib.parse import quote
        from zhihu_sync import adapter
        text = '因平台功能受限，无法展现全部富文本效果，如需更优的阅读体验，可移步我的个人博客浏览同一篇目'
        index = 'https://example.org/blog/'
        href = index + 'r-61#node-r-62'
        footer = dict(text=text, href=href)
        body = '<p>正文</p>'
        line = adapter.blog_footer_html(footer)
        self.assertEqual(line, '<p>' + text.replace('个人博客', f'<a href="{index}">个人博客</a>')
                         .replace('同一篇目', f'<a href="{href}">同一篇目</a>') + '</p>')
        result = adapter.finish_prepared({'html':body}, None, [], None, blog_footer=footer)
        self.assertEqual(result['html'], body + line)
        wrapped = line
        for url in [index, href]:
            wrapped = wrapped.replace(f'href="{url}"', 'rel="nofollow" href="https://link.zhihu.com/?target=' +
                                      quote(url, safe='') + '"')
        self.assertEqual(adapter.split_blog_footer(body + wrapped, footer), (body, wrapped))
        for tampered in [line.replace(index, 'https://other.example/blog/', 1), line.replace(href, index),
                         line.replace('浏览', '转向'), line.replace('个人博客', '同一篇目'), line + body,
                         line.replace('<a ', '<a href="https://example.org/" ', 1)]:
            with self.assertRaisesRegex(ValueError, 'sync_blog_footer_changed'):
                adapter.split_blog_footer(body + tampered, footer)
        self.assertEqual(adapter.split_blog_footer(body + line, None), (body + line, ''))

    def test_declaration_is_reviewed_metadata_and_never_pulled_into_source(self):
        from zhihu_sync import adapter
        base, _ = fixture()
        base['nodes'][1].update(text='Original body text', richText=[{'text': 'Original body text'}])
        statement = '本文由 AI 与人类共同撰写。'
        base['nodes'][0]['declaration'] = {'tagRemId': 'tag', 'text': statement}
        local = copy.deepcopy(base)
        local['nodes'][0]['declaration']['text'] = '修改后的声明。'

        def article(source, date=None, legacy=False):
            stamp = '2026.01.01 12:00' if legacy else None
            series = '第2 篇 | day 1' if legacy else None
            result = adapter.finish_prepared(adapter.prepare_layout(source['nodes'], stamp), stamp, [], series,
                                            date, declaration=source['nodes'][0]['declaration']['text'])
            return {'id': '123', 'title': result['title'], 'content': result['html']}

        for date, legacy in ((None, False), ('2026.11.21', False), ('2026.11.21 12:30', False), (None, True)):
            before = article(base, date, legacy)
            request = {'action': 'reconcile', 'plainBody': not legacy, 'draftCompletedOn': date,
                       'baselineSource': base, 'source': local, 'baselineArticle': before, 'article': before}
            self.assertEqual(main(request)['direction'], 'local')
            self.assertEqual(main({**request, 'source': base})['direction'], 'none')
            with self.assertRaisesRegex(ValueError, 'sync_declaration_changed'):
                main({**request, 'article': article(local, date, legacy)})
            result = main({'action': 'metadata', 'plainBody': not legacy, 'draftCompletedOn': date,
                           'declaration': statement, 'article': before})
            self.assertEqual(result['body'], adapter.prepare_layout(base['nodes'])['html'])
            if date or legacy:
                self.assertIn('<p>' + statement + '</p><p>', before['content'])
            else:
                self.assertTrue(before['content'].endswith('<p>' + statement + '</p>'))

    def test_final_blog_line_follows_both_date_styles_and_roundtrips(self):
        from urllib.parse import quote
        from zhihu_sync import adapter
        source,original=fixture()
        footer={'text':'在我的 Blog 上阅读','href':'https://example.org/blog/r-61#node-r-726f6f74'}
        line=adapter.blog_footer_html(footer)
        self.assertEqual(line,'<p><a href="https://example.org/blog/r-61#node-r-726f6f74">在我的 Blog 上阅读</a></p>')
        body='<ul><li>Body</li></ul>'
        for date in (None,'2026.01.01 12:00'):
            rendered=adapter.finish_prepared({'html':body},None,None,None,date,footer)
            self.assertTrue(rendered['html'].endswith(line))
            self.assertEqual(rendered['html'].count(footer['text']),1)
            config=dict(plainBody=True,draftCompletedOn=date,blogFooter=footer)
            before={**original,'content':rendered['html']}
            wrapped='https://link.zhihu.com/?target='+quote(footer['href'],safe='')
            article={**before,'content':before['content'].replace(footer['href'],wrapped)}
            self.assertEqual(main(dict(config,action='metadata',article=article))['body'],body)
            self.assertEqual(main(dict(config,action='reconcile',article=article,baselineArticle=before,
                                       baselineSource=source,source=source))['direction'],'none')
            unrelated={**article,'content':article['content'].replace('Body','Edited')}
            with self.assertRaisesRegex(ValueError,'sync_remote_deletion_or_ambiguous_replacement'):
                main(dict(config,action='plan',source=source,baseline=source,article=unrelated))
            changed={**article,'content':article['content'].replace('Body','Body!')}
            plan=main(dict(config,action='plan',source=source,baseline=source,article=changed))
            self.assertEqual([row['oldId'] for row in plan['changes']],['body'])
            self.assertNotIn(footer['text'],str(plan['changes']))
        legacy={**original,'content':original['content']+line}
        self.assertEqual(main(dict(action='metadata',blogFooter=footer,article=legacy)),
                         dict(body=body,firstPublishedAt='2026.01.01 12:00',seriesLabel='第2 篇 | day 1'))
        # A matching line without a publishing receipt belongs to the author.
        self.assertEqual(main(dict(action='metadata',plainBody=True,article=legacy))['body'],legacy['content'])
        for forged in (line.replace('r-61','r-62'),line.replace('阅读','浏览'),'',line+'<p>after</p>'):
            with self.assertRaisesRegex(ValueError,'sync_blog_footer_changed'):
                main(dict(action='metadata',plainBody=True,blogFooter=footer,article={'content':body+forged}))
        with self.assertRaisesRegex(ValueError,'article_blog_footer_invalid'):
            adapter.blog_footer_html({**footer,'href':'https://example.org/blog/unpublished'})

    def test_missing_article_requires_complete_authenticated_inventory(self):
        from zhihu_sync import adapter
        client=MagicMock()
        client.__enter__.return_value=client
        client.get_self_info.return_value={'id':'owner','url_token':'owned'}
        client._session.get.return_value.status_code=404
        client.get_user_articles.side_effect=[{'data':[{'id':'111'}],'paging':{'is_end':False}},
                                              {'data':[{'id':'222'}],'paging':{'is_end':True}}]
        request={'action':'confirm-article-absence','id':'123','snapshotPath':'fixture','expectedAccountId':'owner'}
        with patch.object(adapter,'load_client',return_value=client):
            self.assertEqual(main(request),{'absent':True,'detailStatus':404,'inventoryCount':2})
            client.get_user_articles.side_effect=[{'data':[{'id':'123'}],'paging':{'is_end':True}}]
            self.assertEqual(main(request),{'absent':False})
            client.get_user_articles.side_effect=[{'data':[],'paging':{'is_end':False}}]
            with self.assertRaisesRegex(ValueError,'sync_article_inventory_incomplete'):main(request)

    def test_legacy_series_title_migrates_verified_metadata_and_hydrates_old_runs(self):
        from datetime import datetime, timezone, timedelta
        from zhihu_sync import adapter
        source, _ = fixture()
        source['nodes'][1].update(text='Independent body with **bold content** for historical verification',
                                  richText=[{'text':'Independent body with '},{'text':'bold content','bold':True},
                                            {'text':' for historical verification'}])
        legacy=copy.deepcopy(source)
        for node in legacy['nodes']:del node['richText']
        created=int(datetime(2026,1,1,12,0,tzinfo=timezone(timedelta(hours=8))).timestamp())
        before={'id':'123','title':'Title（第2 篇 | day 1）','content':adapter.prepare(legacy['nodes'])['html'],
                'created':created,'author':{'id':'owner'},'state':'published'}
        actual={**before,'title':'Title','content':before['content']+'<p><br/></p><p>第2 篇 | day 1</p><p>首次发布时间：2026.01.01 12:00</p>'}
        migrated=main({'action':'legacy-footer-transition','before':before,'article':actual})
        self.assertEqual(migrated['firstPublishedAt'],'2026.01.01 12:00')
        self.assertEqual(migrated['seriesLabel'],'第2 篇 | day 1')
        result=main({'action':'reconcile','baselineSource':legacy,'source':source,
                     'baselineArticle':migrated['baseline'],'article':actual})
        self.assertIn(result['direction'],('none','local','converged'))
        self.assertNotIn('richText',legacy['nodes'][1])
        with self.assertRaisesRegex(ValueError,'sync_legacy_footer_transition_requires_review'):
            main({'action':'legacy-footer-transition','before':before,'article':{**actual,'created':created+60}})

    def test_independently_equal_structure_does_not_create_duplicate_nodes(self):
        from zhihu_sync import adapter
        base,_=fixture(); base['nodes'][1].update(text='First independent body',richText=[{'text':'First independent body'}])
        base['nodes'].append({'remId':'tail','text':'Second independent body','parentRemId':'root','depth':1,'richText':[{'text':'Second independent body'}]})
        local=copy.deepcopy(base)
        wrapper={'remId':'section','text':'Shared section','parentRemId':'root','depth':1,'richText':[{'text':'Shared section'}]}
        local['nodes'].insert(1,wrapper)
        for node in local['nodes'][2:]:node.update(parentRemId='section',depth=2)
        before={'id':'123','title':'Title','content':adapter.prepare(base['nodes'])['html']}
        remote={**before,'content':adapter.prepare(local['nodes'])['html']}
        result=main({'action':'reconcile','plainBody':True,'baselineSource':base,'source':local,'baselineArticle':before,'article':remote})
        self.assertEqual(result['direction'],'converged')
        self.assertNotIn('pullPlan',result)

    def test_label_only_revision_and_concurrent_editor_change(self):
        base,article=fixture()
        current=copy.deepcopy(base)
        current["nodes"][1]["writingLabel"]=r"\color{#24669b}{\text{题外话}}"
        request=dict(action="reconcile",baselineSource=base,source=current,
                     baselineArticle=article,article=copy.deepcopy(article))
        self.assertEqual(main(request)["direction"],"local")
        request["article"]["content"]=article["content"].replace("Body","Edited")
        result=main(request)
        self.assertEqual(result["direction"],"conflict")
        self.assertNotIn("pullPlan", result)

    def test_matching_remote_body_still_applies_the_current_writing_label(self):
        from zhihu_sync import adapter
        base,_=fixture()
        base['nodes'][1].update(text='An independent original article body',richText=[{'text':'An independent original article body'}],remType='text')
        local=copy.deepcopy(base)
        local['nodes'][1].update(text='An independently revised article body',richText=[{'text':'An independently revised article body'}],
                                 writingLabel=r'\color{#24669b}{\text{题外话}}')
        plain=copy.deepcopy(local);del plain['nodes'][1]['writingLabel']
        before={'id':'123','title':'Title','content':adapter.prepare(base['nodes'])['html']}
        actual={**before,'content':adapter.prepare(plain['nodes'])['html']}
        request={'action':'reconcile','plainBody':True,'baselineSource':base,'source':local,'baselineArticle':before,'article':actual}
        self.assertEqual(main(request)['direction'],'local')
        request['article']={**actual,'content':adapter.prepare(local['nodes'])['html']}
        self.assertEqual(main(request)['direction'],'converged')

    def test_pull_independent_edit_preserves_pending_writing_command(self):
        from zhihu_sync import adapter
        base,_=fixture()
        body='A substantial independent paragraph about a topic.'
        revised=body+' Additional detail.'
        base['nodes'][1].update(text=body,richText=[{'text':body}],remType='text')
        todo='%Follow up on the source links'
        base['nodes'].append({'remId':'todo','parentRemId':'root','depth':1,'remType':'text',
                              'text':todo,'richText':[{'text':todo}], 'writingTodo':True,
                              'writingLabel':r'\color{#7040a0}{\text{AI 待办}}'})
        before={'id':'123','title':'Title','content':adapter.prepare(base['nodes'])['html']}
        actual={**before,'content':before['content'].replace(body,revised)}
        request={'action':'reconcile','plainBody':True,'baselineSource':base,'source':base,
                 'baselineArticle':before,'article':actual}
        result=main(request)
        self.assertEqual(result['direction'],'remote')
        self.assertEqual([row['oldId'] for row in result['pullPlan']['changes']],['body'])
        self.assertEqual(result['pullPlan']['changes'][0]['runs'],[{'text':revised}])
        source=copy.deepcopy(base)
        source['nodes'][1].update(text=revised,richText=[{'text':revised}])
        self.assertTrue(main({'action':'verify','plainBody':True,'before':base,'source':source,'article':actual})['verified'])
        changed_label=copy.deepcopy(source)
        changed_label['nodes'][-1]['writingLabel']=r'\color{#7040a0}{\text{Other}}'
        for modified in (actual['content'].replace('Follow up on the source links','Changed command'),
                         adapter.prepare(changed_label['nodes'])['html'],
                         actual['content'].replace('</ul>','<li>New row</li></ul>')):
            result=main({**request,'article':{**actual,'content':modified}})
            self.assertEqual(result['direction'],'conflict')
            self.assertNotIn('pullPlan',result)

    def test_minute_draft_footer_round_trip(self):
        from zhihu_sync import adapter
        source,article=fixture()
        source['nodes'][1].update(text='Independent article body',richText=[{'text':'Independent article body'}])
        date='2026.11.21 23:59'
        prepared=adapter.main({'action':'prepare','nodes':source['nodes'],'draftCompletedOn':date})
        article['content']=prepared['html']
        self.assertTrue(article['content'].endswith('<p>初稿写于 2026.11.21 23:59</p>'))
        request=dict(plainBody=True,draftCompletedOn=date,article=article,source=source,baseline=source)
        self.assertEqual(main(dict(request,action='plan'))['changes'],[])
        self.assertEqual(main(dict(request,action='metadata'))['body'],adapter.prepare(source['nodes'])['html'])
        article['content']=article['content'].replace('23:59','23:58')
        with self.assertRaisesRegex(ValueError,'sync_draft_date_changed'):
            main(dict(request,action='plan'))

    def test_unified_draft_footer_round_trip_and_author_edits(self):
        from zhihu_sync import adapter
        source,article=fixture()
        source['nodes'][1].update(text='Independent article body',richText=[{'text':'Independent article body'}])
        date='2026.11.21'
        prepared=adapter.main({'action':'prepare','nodes':source['nodes'],'draftCompletedOn':date})
        article['content']=prepared['html']
        self.assertTrue(article['content'].endswith('<p>初稿完成于 2026.11.21</p>'))
        self.assertNotIn('首次发布时间',prepared['text'])
        request=dict(plainBody=True,draftCompletedOn=date,article=article,source=source,baseline=source)
        self.assertEqual(main(dict(request,action='plan'))['changes'],[])
        self.assertEqual(main(dict(request,action='metadata'))['body'],adapter.prepare(source['nodes'])['html'])
        self.assertEqual(main(dict(request,action='metadata',draftCompletedOn=None))['body'],article['content'])
        article['content']=article['content'].replace('11.21','11.23')
        with self.assertRaisesRegex(ValueError,'sync_draft_date_changed'):
            main(dict(request,action='plan'))

    def test_unchanged_author_body_ignores_generated_footer(self):
        source,article=fixture()
        plan=main({'action':'plan','source':source,'baseline':source,'article':article})
        self.assertEqual(plan['changes'],[])
        self.assertIn('首次发布时间',plan['publicationFooter'])
    def test_local_format_change_blocks_pull_even_when_plain_text_is_unchanged(self):
        baseline,article=fixture();source=copy.deepcopy(baseline)
        source['nodes'][1]['richText'][0]['bold']=True
        with self.assertRaisesRegex(ValueError,'local_changes'):
            main({'action':'plan','source':source,'baseline':baseline,'article':article})
    def test_remote_edit_cannot_flatten_native_reference(self):
        source,article=fixture()
        source['nodes'][1]['inlineRefs']=[{'targetRemId':'other','text':'Body'}]
        source['nodes'][1]['richText']=[{'text':'[[Body]]'}]
        article['content']=article['content'].replace('Body','<a href="https://zhuanlan.zhihu.com/p/456">Body</a>')
        with self.assertRaisesRegex(ValueError,'sync_reference_requires_review'):
            main({'action':'plan','source':source,'baseline':source,'article':article})

    def test_native_inline_rem_link_keeps_alias_and_rejects_overwriting_linked_node(self):
        source,article=fixture()
        source['nodes'][1]['richText']=[{'text':'Body','remLinkTargetId':'concept'}]
        request={'action':'plan','source':source,'baseline':source,'article':article}
        self.assertEqual(main(request)['changes'],[])
        article['content']=article['content'].replace('Body','<a href="https://zhuanlan.zhihu.com/p/456">Body</a>')
        with self.assertRaisesRegex(ValueError,'sync_reference_requires_review'):
            main(request)

    def test_remote_title_change_reuses_root_identity(self):
        source,article=fixture();article['title']='Changed title'
        plan=main({'action':'plan','source':source,'baseline':source,'article':article})
        self.assertEqual(len(plan['changes']),1)
        self.assertEqual(plan['changes'][0]['id'],'root')
        self.assertEqual(plan['changes'][0]['runs'],[{'text':'Changed title'}])
    def test_remote_edit_since_capture_blocks_apply(self):
        _,article=fixture();changed=copy.deepcopy(article);changed['content']=changed['content'].replace('Body','Author edit')
        with self.assertRaisesRegex(ValueError,'changed_during_planning'):
            main({'action':'assert-published','before':article,'article':changed})
    def test_removed_visible_blank_is_not_a_successful_readback(self):
        source,article=fixture()
        source['nodes'][1].update(text='An independently checked body',richText=[{'text':'An independently checked body'}])
        article['content']=article['content'].replace('Body','An independently checked body')
        source['nodes'] += [{'remId':'gap','parentRemId':'root','depth':1,'text':'','richText':[]},
            {'remId':'tail','parentRemId':'root','depth':1,'text':'Tail','richText':[{'text':'Tail'}]}]
        article['content']=article['content'].replace('</li>','</li><li>Tail</li>',1)
        with self.assertRaisesRegex(ValueError,'blank_render'):
            main({'action':'verify','source':source,'before':source,'article':article})

if __name__=='__main__':unittest.main()
