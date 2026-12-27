"""Conflicts and publication metadata must not become silent source overwrites."""
import copy,unittest
from zhihu_sync import main

def fixture():
    root={'remId':'root','text':'Title','parentRemId':'document','depth':0,'richText':[{'text':'Title'}]}
    child={'remId':'body','text':'Body','parentRemId':'root','depth':1,'richText':[{'text':'Body'}]}
    source={'remId':'root','fingerprint':'frozen','nodes':[root,child]}
    article={'id':'123','title':'Title','content':'<ul><li>Body</li></ul><p><br/></p><p>第2 篇 | day 1</p><p>首次发布时间：2026.01.01 12:00</p>'}
    return source,article

class SyncHelperTests(unittest.TestCase):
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
