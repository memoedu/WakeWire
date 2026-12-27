"""Author-only article settings, independent of article body publication."""
import re


def properties(article):
    pin_state = article.get("activity_topping_info", {}).get("state")
    permission = article.get("copyright_permission")
    columns = sorted({
        str(item["column"].get("url_token") or item["column"]["id"])
        for item in article.get("contributions", [])
        if item.get("state") == "accepted" and item.get("column")
    })
    if permission not in ("public", "need_review", "reserved"):
        raise ValueError("article_copyright_state_unknown")
    return {"permission": permission, "pinned": {"topped": True, "untopped": False}.get(pin_state),
            "columns": columns}


def change_property(client, adapter, account_id, article_id, change, expected, expected_body=None):
    if not re.fullmatch(r"[1-9]\d*", article_id):
        raise ValueError("invalid_article_id")
    url = f"https://zhuanlan.zhihu.com/api/articles/{article_id}"

    def read():
        article = client._get(url)
        if (str(article.get("id")) != article_id or article.get("author", {}).get("id") != account_id
                or article.get("state") != "published" or article.get("content_need_truncated")):
            raise ValueError("article_property_identity_changed")
        return article

    before = read()
    old = properties(before)
    if old != expected:
        raise ValueError("article_property_changed_before_write")
    if expected_body is not None:
        verify_body(adapter, before, expected_body)
    field, value = change["field"], change["value"]
    target = dict(old)
    if field == "permission":
        if value not in ("public", "need_review", "reserved"):
            raise ValueError("article_copyright_value_invalid")
        target[field] = value
        if target == old:
            return old
        response = client._session.put(
            f"https://www.zhihu.com/api/v4/articles/{article_id}/copyright-permission",
            data={"copyright_permission": value}, timeout=15,
            headers={"Origin": "https://zhuanlan.zhihu.com", "Referer": f"https://zhuanlan.zhihu.com/p/{article_id}"})
    elif field == "column":
        column = change["column"]
        adapter.check_column(client, column)
        if type(value) is not bool:
            raise ValueError("article_column_value_invalid")
        target["columns"] = sorted(set(old["columns"]) | {column} if value else set(old["columns"]) - {column})
        if target == old:
            return old
        endpoint = f"https://www.zhihu.com/api/v4/columns/{column}/items"
        payload = {"type": "article", "id": article_id}
        response = (client._session.post(endpoint, json=payload, timeout=15) if value
                    else client._session.delete(endpoint, data=payload, timeout=15))
    elif field == "pinned":
        if type(value) is not bool or old[field] is None:
            raise ValueError("article_pin_state_unknown")
        target[field] = value
        if target == old:
            return old
        endpoint = f"https://www.zhihu.com/api/v4/members/{account_id}/toppings"
        response = (client._session.post(endpoint, data={"action_type": 1, "content_type": 4,
                                                        "content_token": article_id}, timeout=15)
                    if value else client._session.delete(endpoint, timeout=15))
    else:
        raise ValueError("article_property_unknown")
    # Even on a non-2xx response, the independent read settles the actual result.
    after = read()
    if before["title"] != after["title"] or before["content"] != after["content"]:
        raise ValueError("article_body_changed_during_property_write")
    actual = properties(after)
    if actual != target:
        if field == "pinned" and response.status_code == 403:
            raise ValueError("sync_article_pin_forbidden")
        raise ValueError("article_property_readback_mismatch")
    return actual


def verify_body(adapter, article, expected):
    if (article['title'] != expected['title']
            or adapter.normalize(article['content']) != expected['text']
            or adapter.format_structure(article['content']) != expected['format']
            or ('tableOfContents' in expected
                and adapter.catalog_setting(article) != expected['tableOfContents'])):
        raise ValueError('article_permission_body_changed')


def ensure_publication_permission(client, adapter, account_id, article_id, value, expected_body):
    if not re.fullmatch(r'[1-9]\d*', article_id):
        raise ValueError('invalid_article_id')
    article = client._get(f'https://zhuanlan.zhihu.com/api/articles/{article_id}')
    if (str(article.get('id')) != article_id or article.get('author', {}).get('id') != account_id
            or article.get('state') != 'published' or article.get('content_need_truncated')):
        raise ValueError('article_property_identity_changed')
    verify_body(adapter, article, expected_body)
    before = properties(article)
    return change_property(client, adapter, account_id, article_id,
                           {'field': 'permission', 'value': value}, before, expected_body)
