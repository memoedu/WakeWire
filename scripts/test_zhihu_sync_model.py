import sys,unittest
from pathlib import Path
from zhihu_sync_model import plan_article,rows_from_html
from zhihu_outline_overflow import overflow_spaces

def source(rows):
    return {'remId':'root','fingerprint':'frozen','nodes':[{'remId':'root','text':'Title','depth':0}]+[{'remId':rid,'parentRemId':parent,'depth':depth,'text':text,'richText':[{'text':text}]} for rid,parent,depth,text in rows]}

class SyncModelTests(unittest.TestCase):
    def test_blank_separator_is_anchored_to_following_sibling_after_parent_insertion(self):
        old=source([('a','root',1,'Parent'),('b','a',2,'Detailed explanation'),('x','b',3,'Child detail'),('gap','a',2,''),('c','a',2,'Tail item')])
        html='<ul><li>Parent</li><ul><li>New group</li><ul><li>Detailed explanation</li><li>Child detail</li></ul></ul></ul><p><br/></p><ul><ul><li>Tail item</li></ul></ul>'
        plan=plan_article(old,html)
        self.assertEqual(plan['blankIntents'],[{'id':'gap','parentId':'a','beforeId':'c'}])
    def test_two_consecutive_blanks_have_distinct_stable_anchors(self):
        old=source([('a','root',1,'First item'),('gap1','root',1,''),('gap2','root',1,''),('b','root',1,'Last item')])
        plan=plan_article(old,'<ul><li>First item</li></ul><p><br/></p><p><br/></p><ul><li>Last item</li></ul>')
        self.assertEqual(plan['blankIntents'],[{'id':'gap1','parentId':'root','beforeId':'gap2'},{'id':'gap2','parentId':'root','beforeId':'b'}])
    def test_additive_parent_insertion_keeps_existing_child_identities(self):
        old=source([('a','root',1,'Parent'),('b','a',2,'Detailed explanation.'),('c','b',3,'Child detail'),('d','a',2,'Tail item')])
        html='<ul><li>Parent</li><ul><li>New group</li><ul><li>Detailed explanation</li><li>Child detail</li></ul><li>Tail item</li></ul></ul>'
        plan=plan_article(old,html)
        self.assertEqual(plan['deletedIds'],0)
        self.assertEqual(plan['retainedIds'],4)
        mapped={n['id']:n for n in plan['nodes']}
        self.assertEqual(mapped['b']['parentId'],'new:1')
        self.assertEqual(mapped['c']['parentId'],'new:1')
        self.assertTrue(mapped['b']['contentChanged'])
    def test_deletion_or_ambiguous_replacement_is_not_applied(self):
        old=source([('a','root',1,'First important clause'),('b','root',1,'Second important clause')])
        with self.assertRaisesRegex(ValueError,'deletion_or_ambiguous'):
            plan_article(old,'<ul><li>First important clause</li></ul>')
    def test_links_math_marks_and_linebreaks_are_kept(self):
        rows,_=rows_from_html('<ul><li><b>Strong</b><br/><a href="https://example.org">Reference</a><img eeimg="1" src="" alt="x^2"/></li></ul>')
        self.assertEqual(rows[0]['runs'],[{'text':'Strong','bold':True},{'text':'\n'},{'type':'link','url':'https://example.org','children':[{'text':'Reference'}]},{'type':'math','tex':'x^2','display':False}])
    def test_lifted_card_recovers_existing_parent_and_updates_only_label(self):
        old=source([('a','root',1,'Parent')])
        old['nodes'].append({'remId':'b','parentRemId':'a','depth':2,'text':'Reference: old','richText':[{'text':'Reference:'},{'type':'link','url':'https://example.org','children':[{'text':'Old title'}]}]})
        html='<ul><li>Parent</li></ul><p>Reference:</p><a data-draft-node="block" data-draft-type="link-card" data-draft-title="New title" href="https://example.org">New title</a>'
        plan=plan_article(old,html)
        self.assertEqual(plan['nodes'][1]['id'],'b')
        self.assertEqual(plan['nodes'][1]['parentId'],'a')
        self.assertTrue(plan['nodes'][1]['contentChanged'])
    def test_new_lifted_cards_preserve_order_and_do_not_capture_following_list(self):
        old=source([('a','root',1,'Intro'),('b','a',2,'Detail'),('c','root',1,'Next')])
        card=lambda title,url:f'<a data-draft-type="link-card" data-draft-node="block" href="{url}">{title}</a>'
        html='<ul><li>Intro</li></ul>'+card('One','https://example.org/one')+card('Two','https://example.org/two')+'<ul><ul><li>Detail</li></ul><li>Next</li></ul>'
        plan=plan_article(old,html)
        self.assertEqual([(r['id'],r['parentId'],r['depth']) for r in plan['nodes']], [('a','root',1),('new:1','a',2),('new:2','a',2),('b','a',2),('c','root',1)])
        self.assertEqual(plan['nodes'][1]['runs'],[{'type':'link','url':'https://example.org/one','children':[{'text':'One'}]}])
        self.assertEqual(plan['retainedIds'],3)
    def test_leading_lifted_card_is_a_root_child(self):
        old=source([('a','root',1,'Intro')])
        plan=plan_article(old,'<a data-draft-type="link-card" data-draft-node="block" href="https://example.org">Link</a><ul><li>Intro</li></ul>')
        self.assertEqual([(r['parentId'],r['depth']) for r in plan['nodes']],[('root',1),('root',1)])
    def test_unhandled_media_fails_before_any_write(self):
        with self.assertRaisesRegex(ValueError,'media'):
            rows_from_html('<ul><li>Text<img src="https://example.org/photo.png"/></li></ul>')
    def test_generated_article_ai_badge_is_not_an_authored_blank(self):
        rows,gaps=rows_from_html('<p><img eeimg="1" src="" alt="\\color{#7040a0}{\\text{AI}}"/></p><ul><li>Author text</li></ul>')
        self.assertEqual(gaps,[])
        self.assertEqual(len(rows),1)
    def test_unchanged_script_marks_retain_existing_source_atoms(self):
        old=source([('a','root',1,'x2 and yn')])
        old['nodes'][1]['richText']=[{'text':'x'},{'text':'2','superscript':True},
                                    {'text':' and y'},{'text':'n','subscript':True}]
        html='<ul><li>x<sup>2</sup> and y<sub>n</sub></li></ul>'
        plan=plan_article(old,html)
        self.assertEqual(plan['changes'],[])
        self.assertEqual(plan['nodes'][0]['runs'],old['nodes'][1]['richText'])
        self.assertTrue(plan_article(old,html.replace('<sup>2</sup>','2'))['changes'][0]['contentChanged'])

    def test_decoding_damage_never_becomes_a_source_update(self):
        old=source([('a','root',1,'继续投入生产')])
        with self.assertRaisesRegex(ValueError,'replacement_character'):
            plan_article(old,'<ul><li>��续投入生产</li></ul>')


    def test_overflow_indent_roundtrip_restores_depth_and_rich_text(self):
        html='<h2>Heading</h2>'+''.join('<ul><li>'+text+'</li>' for text in [
            'Second level','Third level','Fourth level','Fifth level','Sixth level',
            '<u>Seventh level</u>','<b>Eighth level</b><br/>Second line <a href="https://example.org">Reference</a><img eeimg="1" alt="x^2"/>'
        ])+'</ul>'*7
        expected,gaps=rows_from_html(html)
        actual,actual_gaps=rows_from_html(overflow_spaces(html))
        self.assertEqual([r['depth'] for r in actual],list(range(1,9)))
        self.assertEqual(actual,expected)
        self.assertEqual(actual_gaps,gaps)
    def test_unapplied_sibling_reorder_is_not_reported_as_verified(self):
        old=source([('a','root',1,'First clause'),('b','root',1,'Second clause')])
        with self.assertRaisesRegex(ValueError,'sibling_reorder'):
            plan_article(old,'<ul><li>Second clause</li><li>First clause</li></ul>')
    def test_generated_ai_marker_in_overflow_is_not_source_formula(self):
        html='<h2>Heading</h2>'+''.join('<ul><li>'+text+'</li>' for text in [
            'Second','Third','Fourth','Fifth','Sixth','<img eeimg="1" alt="\\color{#7040a0}{\\text{AI}}"/> Seventh'
        ])+'</ul>'*6
        expected,_=rows_from_html(html);actual,_=rows_from_html(overflow_spaces(html))
        self.assertEqual(actual,expected)
        self.assertTrue(actual[-1]['aiPrefix'])

if __name__=='__main__':unittest.main()
