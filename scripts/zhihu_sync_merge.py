"""Three-way article reconciliation. Node identity is authoritative; no semantic rewriting."""
from zhihu_sync_model import signature,rows_from_html
from zhihu_article_format import normalize,format_structure,prepare as prepare_layout

def atom(node,root=False,ai_tag=None):
    nested=bool(node.get('nestedDocumentRef'))
    return {'text':node['text'],'runs':None if root or nested else node.get('richText'),
            'writingLabel':node.get('writingLabel') if not root and not nested else None,
            'writingTodo':bool(node.get('writingTodo')) if not root and not nested else False,
            'nested':nested,'refs':[] if nested else node.get('inlineRefs',[]),'ai':any(t['tagRemId']==ai_tag for t in node.get('tags',[])) if ai_tag and not nested else False}

def legacy_rich_baseline(source, html):
    """Recover missing historical runs only from a verified one-to-one public projection."""
    if all(isinstance(node.get('richText'), list) for node in source['nodes']):
        return source
    rendered = prepare_layout(source['nodes'], ai_generated_tag_rem_id=source.get('aiGeneratedTagRemId'))['html']
    if normalize(rendered) != normalize(html) or format_structure(rendered) != format_structure(html):
        raise ValueError('sync_legacy_baseline_unverified')
    rows, _ = rows_from_html(html)
    visible = [node for node in source['nodes'][1:] if node['text'].strip()]
    if len(visible) != len(rows) or any(node['depth'] != row['depth'] for node, row in zip(visible, rows)):
        raise ValueError('sync_legacy_baseline_unverified')
    runs_by_id = {node['remId']: row['runs'] for node, row in zip(visible, rows)}
    nodes = []
    for node in source['nodes']:
        if isinstance(node.get('richText'), list):
            nodes.append(node)
        else:
            runs = ([{'text': node['text']}] if node['text'] else []) if node['depth'] == 0 else runs_by_id.get(node['remId'], [])
            nodes.append({**node, 'richText': runs})
    return {**source, 'nodes': nodes}

def reconcile(request,project,body):
    base,local,remote=request['baselineSource'],request['source'],request['article']
    before=request['baselineArticle']
    old_html,_=body(before);html,_=body(remote)
    base=legacy_rich_baseline(base,old_html)
    baseline={n['remId']:n for n in base['nodes']};actual={n['remId']:n for n in local['nodes']}
    def conflict(code,ids=None):return {'direction':'conflict','code':code,'nodeIds':ids or []}
    red=set(local.get('omittedRedRemIds',[]))
    # Physical source removals may be rendered into a reviewed public revision
    # when the remote body is unchanged. Never apply them to RemNote.
    for node in base['nodes']:
        if node.get('parentRemId') in red:
            red.add(node['remId'])
    split={n["remId"] for n in local["nodes"] if n.get("nestedDocumentRef")}
    for node in base["nodes"]:
        if node.get("parentRemId") in split:
            split.add(node["remId"])
    missing=sorted(set(baseline)-set(actual)-red-split)
    changed={rid for rid,n in actual.items() if rid not in baseline or atom(n,rid==local['remId'],local.get('aiGeneratedTagRemId'))!=atom(baseline[rid],rid==base['remId'],base.get('aiGeneratedTagRemId'))}
    shape=lambda source:[(n['remId'],n.get('parentRemId') if n['depth'] else None,n['depth']) for n in source['nodes']]
    local_changed=bool(changed) or shape(base)!=shape(local)
    remote_changed=before['title']!=remote['title'] or normalize(old_html)!=normalize(html) or format_structure(old_html)!=format_structure(html)
    declaration_changed = base['nodes'][0].get('declaration') != local['nodes'][0].get('declaration')
    if declaration_changed:
        if remote_changed:
            return conflict('sync_declaration_and_remote_edit')
        local_changed = True
    if missing and (remote_changed or not request.get('allowSourceRemoval')):
        return conflict('sync_source_deletion_requires_review',missing)
    if not remote_changed:return {'direction':'local' if local_changed else 'none','changedNodeIds':sorted(changed)}
    # A derived formula is presentation, never a RemNote math fragment. Keep
    # concurrent source edits fenced. With an unchanged source, the planner can
    # verify the exact label rows and pull independent editor changes.
    if any(n.get('writingLabel') for n in [*base['nodes'],*local['nodes']]):
        try:
            rendered=prepare_layout(local['nodes'],ai_generated_tag_rem_id=local.get('aiGeneratedTagRemId'))['html']
            if (local['nodes'][0]['text']==remote['title'] and normalize(rendered)==normalize(html)
                    and format_structure(rendered)==format_structure(html)):
                return {'direction':'converged','changedNodeIds':sorted(changed)}
            plain={**local,'nodes':[{k:v for k,v in node.items() if k not in ('writingLabel','writingTodo')} for node in local['nodes']]}
            match=project(plain,remote)
            _, gaps=rows_from_html(prepare_layout(plain['nodes'],ai_generated_tag_rem_id=plain.get('aiGeneratedTagRemId'))['html'])
            if not match['changes'] and match['remoteGaps']==gaps:
                return {'direction':'local','changedNodeIds':sorted(changed)}
        except ValueError:
            pass
        if local_changed:
            return conflict('sync_writing_label_remote_edit_requires_review')
        try:
            baseline_plan=project(base,before)
            if baseline_plan['changes']:
                return conflict('sync_writing_label_remote_edit_requires_review')
        except ValueError:
            return conflict('sync_writing_label_remote_edit_requires_review')
    if any(n.get('nestedDocumentRef') for n in [*base['nodes'],*local['nodes']]):return conflict('sync_nested_document_remote_edit_requires_review')
    if set(baseline)-set(actual):return conflict('sync_red_filter_and_remote_edit')
    if base.get('omittedBacklinkPortalRemIds') or local.get('omittedBacklinkPortalRemIds'):return conflict('sync_derived_backlink_remote_edit_requires_review')
    try:remote_plan=project(base,remote)
    except ValueError as error:return conflict(str(error))
    if (base.get('omittedRedRemIds') or red) and any(not row['oldId'] or row['parentChanged'] for row in remote_plan['changes']):
        return conflict('sync_red_filter_structure_requires_review')
    _,old_gaps=rows_from_html(old_html)
    if not remote_plan['changes'] and old_gaps!=remote_plan['remoteGaps']:
        return conflict('sync_blank_structure_requires_review')
    if not local_changed:
        plan=project(local,remote)
        return {'direction':'remote','pullPlan':plan,'changedNodeIds':[n['id'] for n in plan['changes']]}
    # Structural changes on both sides can represent the very same author edit.
    # Verify the complete current projection before treating them as a conflict.
    try:
        current_plan=project(local,remote)
        _,local_gaps=rows_from_html(prepare_layout(local['nodes'],ai_generated_tag_rem_id=local.get('aiGeneratedTagRemId'))['html'])
        ai_changed=any(atom(n,rid==local['remId'],local.get('aiGeneratedTagRemId'))['ai']!=atom(baseline[rid],rid==base['remId'],base.get('aiGeneratedTagRemId'))['ai'] for rid,n in actual.items() if rid in baseline)
        equal=not current_plan['changes'] and local_gaps==current_plan['remoteGaps'] and not ai_changed
    except ValueError:equal=False
    if equal:return {'direction':'converged','changedNodeIds':sorted(changed)}
    if any(not row['oldId'] or row['parentChanged'] for row in remote_plan['changes']):
        return conflict('sync_concurrent_structure_requires_review',[n['id'] for n in remote_plan['changes']])
    if old_gaps!=remote_plan['remoteGaps']:return conflict('sync_concurrent_blank_structure_requires_review')
    updates=[];conflicts=[]
    for row in remote_plan['changes']:
        rid=row['id'];node=actual.get(rid)
        if not node:return conflict('sync_missing_merge_identity',[rid])
        same=(remote['title']==node['text']) if rid==local['remId'] else signature(row['runs'])==signature(node['richText'])
        if same:continue
        if rid in changed:conflicts.append(rid);continue
        updates.append({**row,'oldContent':node['richText'],'oldParentId':node['parentRemId'],
                        'parentId':node['parentRemId'],'parentChanged':False})
    if conflicts:return conflict('sync_same_node_conflict',conflicts)
    if not updates:
        return {'direction':'local','changedNodeIds':sorted(changed)}
    plan={**remote_plan,'fingerprint':local['fingerprint'],'sourceId':local['remId'],
          'tagTrigger':local.get('tagTrigger',False),'changes':updates,'blankIntents':[],
          'nodes':[{'id':n['remId'],'oldId':n['remId'],'parentId':n['parentRemId']} for n in local['nodes'][1:] if n['text'].strip()]}
    return {'direction':'merged','pullPlan':plan,'changedNodeIds':sorted(changed|{n['id'] for n in updates})}
