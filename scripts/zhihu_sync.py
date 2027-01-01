"""JSON-only directional synchronization helpers; credentials never leave the local client."""
import importlib.util,json,re,sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zhihu_sync_model import plan_article,rows_from_html
from zhihu_article_format import normalize,format_structure
from zhihu_cli.exceptions import DataFetchError, LoginError

spec=importlib.util.spec_from_file_location('sync_adapter',Path(__file__).with_name('zhihu-client.py'))
adapter=importlib.util.module_from_spec(spec);spec.loader.exec_module(adapter)
FOOTER=re.compile(r'(<p(?:\s[^>]*)?>\s*<br\s*/?>\s*</p>)(<p(?:\s[^>]*)?>第\d+\s*篇\s*\|\s*day\s*\d+</p>)?<p(?:\s[^>]*)?>首次发布时间：(\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}|待发布)</p>\s*$')

DRAFT_FOOTER=re.compile(r'<p(?:\s[^>]*)?>\s*<br\s*/?>\s*</p><p(?:\s[^>]*)?>(初稿完成于|初稿写于) (\d{4}\.\d{2}\.\d{2}(?: \d{2}:\d{2})?)</p>\s*$')
SERIES_TITLE=re.compile(r'（(第\d+\s*篇\s*\|\s*day\s*\d+)）$')

def legacy_footer_transition(before, article):
    """Recognize the author's verifiable migration from a series title to a footer."""
    previous_series = SERIES_TITLE.search(before['title'])
    footer = FOOTER.search(article['content'])
    if not previous_series or not footer or FOOTER.search(before['content']):
        return None
    series = re.search(r'第\d+\s*篇\s*\|\s*day\s*\d+', footer[2] or '')
    same_series = series and re.sub(r'\s+', '', series[0]) == re.sub(r'\s+', '', previous_series[1])
    created = article.get('created')
    published_at = (datetime.fromtimestamp(created, timezone(timedelta(hours=8))).strftime('%Y.%m.%d %H:%M')
                    if type(created) in (int, float) else None)
    if (not same_series or article['title'] != before['title'][:previous_series.start()]
            or str(before['id']) != str(article['id']) or article.get('state') != 'published'
            or not before.get('author', {}).get('id')
            or before.get('author', {}).get('id') != article.get('author', {}).get('id')
            or before.get('created') != created or footer[3] != published_at):
        raise ValueError('sync_legacy_footer_transition_requires_review')
    return {'baseline': {**before, 'title': article['title'], 'content': before['content'] + footer[0]},
            'firstPublishedAt': published_at, 'seriesLabel': series[0]}

def unified_body(article, expected):
    html=article['content']
    if not expected:return html,''
    match=DRAFT_FOOTER.search(html)
    if not match or match[2]!=expected or match[1]!=('初稿写于' if len(expected)>10 else '初稿完成于'):raise ValueError('sync_draft_date_changed')
    return html[:match.start()],html[match.start():]

def body(article):
    match=FOOTER.search(article['content'])
    if not match:raise ValueError('sync_publication_footer_unrecognized')
    return article['content'][:match.start()],article['content'][match.start():]

def split_declaration(html, expected, dated):
    if not expected:
        return html
    line = adapter.declaration_html(expected)
    end = len(html.rstrip())
    if dated:
        date = re.search(r'<p(?:\s[^>]*)?>(?:初稿完成于 |初稿写于 |首次发布时间：)[^<]*</p>\s*$', html)
        if not date:
            raise ValueError('sync_declaration_changed')
        end = date.start()
    paragraph = re.search(r'<p(?:\s[^>]*)?>[^<]*</p>\s*$', html[:end])
    if (not paragraph or normalize(paragraph[0]) != normalize(line)
            or format_structure(paragraph[0]) != format_structure(line)):
        raise ValueError('sync_declaration_changed')
    start = paragraph.start()
    if not dated:
        gap = re.search(r'<p(?:\s[^>]*)?>\s*<br\s*/?>\s*</p>\s*$', html[:start])
        if not gap:
            raise ValueError('sync_declaration_changed')
        start = gap.start()
    return html[:start] + html[end:]

def article_plan(source,article,split=body):
    html,footer=split(article)
    plan=plan_article(source,html)
    root=source['nodes'][0]
    title=article['title']
    if not title or '\n' in title or '\ufffd' in title:raise ValueError('sync_remote_title_invalid')
    if title!=root['text']:
        plan['changes'].insert(0,{'id':root['remId'],'oldId':root['remId'],'parentId':root['parentRemId'],'oldParentId':root['parentRemId'],
            'runs':[{'text':title}],'oldContent':root['richText'],'contentChanged':True,'parentChanged':False})
    # Never replace a native reference with generated status text or a public link.
    protected = {node['remId'] for node in source['nodes'] if node.get('inlineRefs')
                 or any('remLinkTargetId' in run for run in node.get('richText', []))
                 or re.search(r'remnote(?:://|\.(?:com|io)/)', json.dumps(node.get('richText', [])), re.I)}
    if any(row['oldId'] in protected and row['contentChanged'] for row in plan['changes']):
        raise ValueError('sync_reference_requires_review')
    return {**plan,'tagTrigger':source.get('tagTrigger',False),'articleId':str(article['id']),'publicationFooter':footer}

def _main(request):
    action=request['action']
    expected=request.get('draftCompletedOn')
    baseline = request.get('baselineSource') or request.get('baseline') or request.get('before') or request.get('source') or {}
    nodes = baseline.get('nodes') or [{}]
    declaration = request.get('declaration', nodes[0].get('declaration', {}).get('text'))
    def split(article):
        content,_=adapter.split_blog_footer(article['content'],request.get('blogFooter'))
        content=split_declaration(content,declaration, bool(expected) or not request.get('plainBody'))
        source={**article,'content':content}
        return unified_body(source,expected) if request.get('plainBody') else body(source)
    def project(source, article):
        return article_plan(source, article, split)
    if action=='reconcile':
        from zhihu_sync_merge import reconcile
        return reconcile(request,project,split)
    if action=='legacy-footer-transition':
        return legacy_footer_transition(request['before'], request['article'])
    if action=='metadata':
        html,footer=split(request['article'])
        if not footer or request.get("plainBody"):return {'body':html,'firstPublishedAt':None,'seriesLabel':None}
        match=FOOTER.search(footer)
        series=re.search(r'第\d+\s*篇\s*\|\s*day\s*\d+',footer)
        return {'body':html,'firstPublishedAt':match[3],'seriesLabel':series[0] if series else None}
    if action=='view':
        article=request['article'];html=article.get('content','')
        return {'id':str(article['id']),'authorId':article.get('author',{}).get('id'),'title':article['title'],'text':normalize(html),'format':format_structure(html),'tableOfContents':adapter.catalog_setting(article),'state':article.get('state')}
    if action=='legacy-script-draft':
        # Predict the one known editor sanitization of the previous prepared HTML.
        # All remaining text, layout, link targets and directory state must match.
        html=request['html']
        cleaned,count=re.subn(r'<(sup|sub)>.*?</\1>', '', html, flags=re.S)
        if not count:
            return {'matched':False}
        cloud=request['cloud']
        return {'matched':cloud['text']==normalize(cleaned) and cloud['format']==format_structure(cleaned)
                and cloud['tableOfContents']==adapter.has_catalog_headings(html)}
    if action=='assert-published':
        before,article=request['before'],request['article']
        if not article or before['title']!=article['title'] or normalize(before['content'])!=normalize(article['content']) or format_structure(before['content'])!=format_structure(article['content']) or adapter.catalog_setting(before)!=adapter.catalog_setting(article):
            raise ValueError('sync_published_changed_during_planning')
        return {'unchanged':True}
    if action=='plan':
        source,baseline=request['source'],request['baseline']
        old={n['remId']:n for n in baseline['nodes']}
        if source['fingerprint']!=baseline['fingerprint'] or [n['remId'] for n in source['nodes']]!=[n['remId'] for n in baseline['nodes']] or len(source['nodes'])!=len(old) or any(n['remId'] not in old or n['text']!=old[n['remId']]['text'] or
            n.get('richText')!=old[n['remId']].get('richText') or n.get('inlineRefs',[])!=old[n['remId']].get('inlineRefs',[]) or
            (n['depth'] and n['parentRemId']!=old[n['remId']]['parentRemId']) for n in source['nodes']):
            raise ValueError('sync_local_changes_require_reconciliation')
        return project(source,request['article'])
    if action=='verify':
        source,before=request['source'],request['before']
        if not {n['remId'] for n in before['nodes']}.issubset(n['remId'] for n in source['nodes']):
            raise ValueError('sync_original_identity_lost')
        plan=project(source,request['article'])
        if plan['changes']:raise ValueError('sync_readback_content_or_hierarchy_mismatch')
        rendered=adapter.prepare_layout(source['nodes'],ai_generated_tag_rem_id=source.get('aiGeneratedTagRemId'))['html']
        _,expected_gaps=rows_from_html(rendered)
        if expected_gaps!=plan['remoteGaps']:raise ValueError('sync_readback_blank_render_mismatch')
        for gap in plan['blankIntents']:
            siblings=[n['remId'] for n in source['nodes'] if n.get('parentRemId')==gap['parentId']]
            if siblings.index(gap['id'])!=siblings.index(gap['beforeId'])-1:raise ValueError('sync_readback_blank_position_mismatch')
        return {'verified':True,'nodes':len(source['nodes']),'visibleNodes':len(plan['nodes']),'publicationFooter':plan['publicationFooter'],'retainedOriginalNodes':len(before['nodes'])}
    cfg=json.loads(Path(request['configFile']).read_text(encoding='utf-8-sig')) if request.get('configFile') else {'cookieSnapshot':request['snapshotPath'],'accountId':request['expectedAccountId']}
    with adapter.load_client(cfg['cookieSnapshot']) as client:
        account=client.get_self_info()
        if account['id']!=cfg['accountId']:raise ValueError('sync_account_changed')
        if action=='change-property':
            from zhihu_article_properties import change_property
            return change_property(client,adapter,cfg['accountId'],request['id'],request['change'],request['expected'])
        if action=='ensure-publication-permission':
            from zhihu_article_properties import ensure_publication_permission
            return ensure_publication_permission(client,adapter,cfg['accountId'],request['id'],request['permission'],request['expected'])
        if action=='read-article':
            article_id=request['id']
            if not re.fullmatch(r'\d+',article_id):raise ValueError('sync_invalid_article_id')
            suffix='/draft' if request.get('draft') else ''
            try:
                article=client._get(f'https://zhuanlan.zhihu.com/api/articles/{article_id}{suffix}')
            except DataFetchError as error:
                if not suffix and re.match(r'^API request failed with status 404:',str(error)):
                    raise ValueError('sync_article_not_found') from error
                raise
            if str(article.get('id'))!=article_id or article.get('author',{}).get('id')!=cfg['accountId'] or article.get('content_need_truncated'):
                raise ValueError('sync_article_identity_changed')
            return article
        if action=='confirm-article-absence':
            article_id=request['id']
            if not re.fullmatch(r'[1-9]\d*',article_id):raise ValueError('sync_invalid_article_id')
            response=client._session.get(f'https://zhuanlan.zhihu.com/api/articles/{article_id}',timeout=15)
            if response.status_code in (401,403):raise LoginError('article identity verification refused')
            if response.status_code==200:return {'absent':False}
            if response.status_code!=404:raise ValueError('sync_article_absence_unconfirmed')
            offset=0
            seen=set()
            for _ in range(100):
                page=client.get_user_articles(account['url_token'],offset=offset,limit=20)
                items=page.get('data',[])
                ids=[str(item['id']) for item in items]
                if article_id in ids:return {'absent':False}
                if len(set(ids))!=len(ids) or seen.intersection(ids):raise ValueError('sync_article_inventory_incomplete')
                seen.update(ids)
                if page.get('paging',{}).get('is_end') is True:
                    return {'absent':True,'detailStatus':404,'inventoryCount':len(seen)}
                if not items:break
                offset+=len(items)
            raise ValueError('sync_article_inventory_incomplete')
        if action=='read-published':
            ids=request['ids']
            if not ids or len(ids)>100 or len(set(ids))!=len(ids):raise ValueError('sync_invalid_article_scope')
            result=[]
            for article_id in ids:
                if not re.fullmatch(r'\d+',article_id):raise ValueError('sync_invalid_article_id')
                article=client._get(f'https://zhuanlan.zhihu.com/api/articles/{article_id}')
                if str(article.get('id'))!=article_id or article.get('author',{}).get('id')!=cfg['accountId'] or article.get('state')!='published' or article.get('content_need_truncated'):
                    raise ValueError('sync_published_identity_or_content_changed')
                result.append(article)
            return result
        if action=='read-draft':
            article_id=request['id']
            if not re.fullmatch(r'\d+',article_id):raise ValueError('sync_invalid_draft_id')
            article=client._get(f'https://zhuanlan.zhihu.com/api/articles/{article_id}/draft')
            if str(article.get('id'))!=article_id or article.get('author',{}).get('id')!=cfg['accountId'] or article.get('state')!='draft':raise ValueError('sync_draft_identity_changed')
            return article
    raise ValueError('sync_unknown_action')

def main(request):
    engine=request.get('illustrationEngine')
    if engine:
        sys.path.insert(0,str(Path(engine).parent))
        from illustration_native import sync_action
        return sync_action(request,_main,adapter)
    return _main(request)

if __name__=='__main__':
    try:print(json.dumps({'ok':True,'data':main(json.load(sys.stdin))},ensure_ascii=True))
    except Exception as error:
        message=str(error) if isinstance(error,ValueError) and re.fullmatch('[A-Za-z_]+',str(error)) else type(error).__name__
        print(json.dumps({'ok':False,'error':message}));sys.exit(1)
