"""One digest per Shanghai day, with exact-version publication and readback."""
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
from html import escape
import json
import os
from pathlib import Path
import re
import tempfile

from zhihu_article_format import format_structure, normalize

SHANGHAI = timezone(timedelta(hours=8))


def require(value, issue):
    if not value:
        raise ValueError("digest_" + issue)


def atomic(file, value):
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False, mode="w", encoding="utf8") as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, file)


def numeric(value):
    require(isinstance(value, str) and re.fullmatch(r"[1-9][0-9]*", value), "invalid_id")
    return value


def publication_day(receipt):
    if receipt.get("legacyArchived") or receipt["stage"] not in ("verified", "archived"):
        return None
    epoch = receipt.get("publishedEpoch")
    require(type(epoch) is int and epoch > 0, "publication_date_unknown")
    return datetime.fromtimestamp(epoch, SHANGHAI).date()


def activity_day(epoch):
    return datetime.fromtimestamp(epoch, SHANGHAI).date()


def activity_epoch(value):
    require(isinstance(value, str), "revision_date_unknown")
    try:
        stamp = datetime.fromisoformat(value)
    except ValueError as error:
        raise ValueError("digest_revision_date_unknown") from error
    require(stamp.tzinfo is not None and stamp.timestamp() > 0, "revision_date_unknown")
    return int(stamp.timestamp())


def revision_activity(home, sync):
    """Verified publication events survive later reviews of the same article."""
    completed = {row.get("submittedSlot"): row for row in sync.get("revisions", {}).values()
                 if row.get("stage") == "completed" and row.get("submittedSlot")}
    public_jobs = {}
    for file in (home / "public-reviews").glob("*.json"):
        if not re.fullmatch(r"[a-f0-9]{64}", file.stem):
            continue
        job = json.loads(file.read_text(encoding="utf8"))
        version = job.get("executorVersion")
        if (job.get("kind") == "revision" and job.get("status") == "public"
                and isinstance(version, str) and re.fullmatch(r"[a-f0-9]{64}", version)):
            public_jobs["manual:" + version] = numeric(job["target"])

    events = {}
    for slot, submission in sync.get("updatedSlots", {}).items():
        article_id = submission.get("articleId")
        verified_at = submission.get("verifiedAt")
        revision = completed.get(slot)
        if not verified_at and revision and revision.get("articleId") == article_id:
            verified_at = revision.get("updatedAt")
        if not verified_at and slot in public_jobs and public_jobs[slot] == article_id:
            # Older workbench jobs retain a confirmed outcome and its exact
            # submission time, even after a later revision replaced the row.
            verified_at = submission.get("at")
        if not verified_at:
            continue
        epoch = submission.get("updatedEpoch")
        if type(epoch) is not int or epoch <= 0:
            epoch = activity_epoch(verified_at)
        created = submission.get("createdEpoch")
        if created is None and revision and revision.get("articleId") == article_id:
            created = (revision.get("expectedPublic") or {}).get("created")
        events[slot] = (epoch, numeric(article_id), created)
    for article_id, row in sync.get("revisions", {}).items():
        if row.get("stage") == "completed" and row.get("submittedSlot") not in events:
            require(row.get("articleId") == article_id, "revision_identity")
            events[row.get("submittedSlot") or "legacy:" + article_id] = (
                activity_epoch(row.get("updatedAt")), numeric(article_id), (row.get("expectedPublic") or {}).get("created"))
    return sorted((event for event in events.values() if event[1] not in sync.get("retiredArticles", {})),
                  key=lambda event: (event[0], event[1]))


def publication(client, article_id, account, created=None):
    article = client._get("https://zhuanlan.zhihu.com/api/articles/" + article_id)
    require(str(article["id"]) == article_id and article["author"]["id"] == account
            and article.get("state") == "published" and article.get("is_visible") is True
            and not article.get("content_need_truncated") and (created is None or article.get("created") == created),
            "public_article_not_confirmed")
    title = article["title"].strip()
    require(title and not re.search(r"[\r\n]", title), "invalid_title")
    return title


def collect(client, receipts, day, account):
    articles = {}
    for receipt in receipts:
        if publication_day(receipt) != day:
            continue
        epoch = receipt["publishedEpoch"]
        article_id = numeric(receipt["articleId"])
        url = "https://zhuanlan.zhihu.com/p/" + article_id
        require(receipt.get("url") == url, "article_url_mismatch")
        if article_id in articles:
            require(articles[article_id][0] == epoch, "conflicting_receipts")
            continue
        articles[article_id] = (epoch, publication(client, article_id, account, epoch), url)
    return sorted(articles.values())


def collect_revisions(client, receipts, sync, events, day, account):
    by_id = {receipt.get("articleId"): receipt for receipt in receipts}
    articles = {}
    for epoch, article_id, created in events:
        if activity_day(epoch) != day or article_id in articles:
            continue
        receipt = by_id.get(article_id)
        url = "https://zhuanlan.zhihu.com/p/" + article_id
        require(receipt and receipt["stage"] in ("verified", "archived") and receipt.get("url") == url,
                "revision_receipt_unconfirmed")
        baseline = sync.get("articles", {}).get(article_id, {}).get("publishedSnapshot") or {}
        if created is None:
            created = receipt.get("publishedEpoch") or baseline.get("created")
        articles[article_id] = (epoch, publication(client, article_id, account, created), url)
    return sorted(articles.values())


def load_sync(home):
    file = home / "sync-state.json"
    return json.loads(file.read_text(encoding="utf8")) if file.exists() else {}


def render(day, items, revisions=(), layout_version=2):
    title = f"{day.month} 月 {day.day} 日｜今日写作更新"
    if layout_version == 1:
        rows = [f"今天新发布了 {len(items)} 篇文章。"]
        for i, (_, name, url) in enumerate(items, 1):
            rows.append(f'{i}. 《{escape(name)}》 <a href="{url}">{url}</a>')
    else:
        require(layout_version == 2, "layout_version")
        rows = []
        for section, (heading, articles) in enumerate((("今天新发布的文章", items), ("今天修订的文章", revisions)), 1):
            rows.append(f"{section}. {heading}")
            rows.extend(f'　　{section}.{index} 《<a href="{url}">{escape(name)}</a>》'
                        for index, (_, name, url) in enumerate(articles, 1))
            if not articles:
                rows.append("　　无")
    html = "<p>" + "</p><p>".join(rows) + "</p>"
    result = {"title": title, "html": html, "text": normalize(html), "format": format_structure(html)}
    if layout_version == 2:
        result["layoutVersion"] = layout_version
    return result


def matches(cloud, expected):
    return all(cloud.get(k) == expected[k] for k in ("title", "text", "format"))


def pin_body_matches(part, record):
    content = part.get("content", "")
    if part.get("title") == record["title"]:
        return normalize(content) == record["text"] and format_structure(content) == record["format"]
    if part.get("title"):
        return False
    # Zhihu's pin endpoint flattens the title into the text part and converts
    # internal article URL labels to the article titles. The generated row
    # already contains the exact expected title; retain its original href.
    body = re.sub(
        r'(《([^<>]+)》 <a href="(https://zhuanlan\.zhihu\.com/p/\d+)">)\3(</a>)',
        lambda match: match[1] + match[2] + match[4], record["html"],
    )
    expected = escape(record["title"]) + " | " + body
    return normalize(content) == normalize(expected) and format_structure(content) == format_structure(expected)


def verify_pin(client, record):
    pin_id = numeric(record["pinId"])
    pin = client._get("https://www.zhihu.com/api/v4/pins/" + pin_id)
    require(str(pin["id"]) == pin_id and pin["type"] == "pin" and pin["state"] == "normal"
            and pin["author"]["id"] == record["account"] and pin.get("is_deleted") is False
            and pin.get("view_permission") == "all", "pin_identity_or_visibility")
    parts = pin["content"]
    require(len(parts) == 1 and parts[0]["type"] == "text", "pin_layout")
    part = parts[0]
    require(pin_body_matches(part, record), "pin_readback")
    record.update(stage="published", url="https://www.zhihu.com/pin/" + pin_id)
    record.setdefault("publishedAt", datetime.now(SHANGHAI).isoformat())


def run_digest_day(client, adapter, request):
    mode, account = request["mode"], request["expectedAccountId"]
    require(mode in ("digest", "publish-digest", "verify-digest", "digest-check"), "mode")
    home = Path(request["home"])
    state = json.loads((home / "state.json").read_text(encoding="utf8"))
    require(callable(getattr(client, "create_pin", None)), "pin_client_unavailable")
    now = datetime.now(SHANGHAI)
    day = date.fromisoformat(request["day"]) if request.get("day") else now.date()
    if not request.get("day") and now.hour == 0:
        day -= timedelta(days=1)
    key = day.isoformat()
    require(day <= now.date() and (mode != "publish-digest" or request.get("day") == key), "date")
    file = home / "digests" / (key + ".json")
    record = json.loads(file.read_text(encoding="utf8")) if file.exists() else None
    if record:
        require(record["account"] == account and record["day"] == key, "binding_changed")
    if mode == "digest-check":
        return {"status": "checked", "day": key, "stage": record and record["stage"]}
    if record and record["stage"] in ("submitting", "published"):
        if not record.get("pinId") and mode == "verify-digest" and request.get("version"):
            # Bind a recovered ID only after independent readback. Never repeat a POST.
            record["pinId"] = numeric(request["version"])
        require(record.get("pinId"), "submission_unknown")
        verify_pin(client, record)
        atomic(file, record)
        return {"day": key, "status": "published", "url": record["url"]}
    require(mode != "verify-digest", "nothing_to_verify")
    sync = load_sync(home)
    items = collect(client, state["receipts"], day, account)
    revisions = collect_revisions(client, state["receipts"], sync, revision_activity(home, sync), day, account)
    if not items and not revisions:
        require(not record and mode == "digest", "empty_or_changed")
        return {"day": key, "status": "empty"}
    prepared = render(day, items, revisions)
    if not record:
        require(mode == "digest", "review_required")
        file.parent.mkdir(mode=0o700, exist_ok=True)
        record = {"stage": "creating", "day": key, "account": account}
        atomic(file, record)
        record["draftId"] = numeric(adapter.create_draft(client)["id"])
        atomic(file, record)
    require(record.get("draftId"), "draft_creation_unknown")
    draft_id = numeric(record["draftId"])
    link = f"https://zhuanlan.zhihu.com/p/{draft_id}/edit"
    version = sha256(json.dumps([account, key, draft_id, prepared], sort_keys=True).encode()).hexdigest()

    def read():
        cloud = adapter.read_draft(client, draft_id)
        require(cloud["id"] == draft_id and cloud["authorId"] == account and cloud["state"] == "draft"
                and cloud["editorUrl"] == link and not cloud.get("tableOfContents"), "review_identity")
        return cloud

    cloud = read()
    if mode == "digest":
        if record["stage"] == "writing":
            require(matches(cloud, record), "draft_write_unknown")
        elif record["stage"] == "creating":
            require(not cloud["title"] and not cloud["text"], "new_draft_changed")
        else:
            require(record["stage"] == "review" and matches(cloud, record), "author_edits_preserved")
        if not matches(cloud, prepared):
            record.update(prepared, stage="writing", version=version)
            atomic(file, record)
            adapter.write_draft(client, draft_id, prepared["title"], prepared["html"], account, cloud)
            require(matches(read(), prepared), "draft_readback")
        record.update(prepared, stage="review", version=version, editorUrl=link)
        atomic(file, record)
        start = request.get("autoPublishFrom")
        if start and date.fromisoformat(start) <= day < now.date():
            # Reuse the normal exact-version submission and unknown-result fence.
            # A current-day preview waits until the publication date is closed.
            return run_digest_day(client, adapter, dict(request, mode="publish-digest", day=key, version=version))
        return {"day": key, "status": "review", "editorUrl": link}
    require(record["stage"] == "review" and record["version"] == version == request.get("version")
            and matches(cloud, prepared) and matches(record, prepared) and record["html"] == prepared["html"],
            "review_version_changed")
    record.update(stage="submitting", approvedVersion=version,
                  publicationMode="automatic" if request.get("autoPublishFrom") else "manual",
                  submittedAt=datetime.now(SHANGHAI).isoformat())
    atomic(file, record)
    # pyzhihu-cli wraps the body in one paragraph.
    result = client.create_pin(title=prepared["title"], content=prepared["html"][3:-4])
    record["pinId"] = numeric(str(result.get("id", "")))
    atomic(file, record)
    verify_pin(client, record)
    atomic(file, record)
    return {"day": key, "status": "published", "url": record["url"]}


def run_digest(client, adapter, request):
    if request["mode"] != "digest" or request.get("day"):
        return run_digest_day(client, adapter, dict(request, autoPublishFrom=None))
    home = Path(request["home"])
    now = datetime.now(SHANGHAI)
    day = now.date() - timedelta(days=1) if now.hour == 0 else now.date()
    receipts = json.loads((home / "state.json").read_text(encoding="utf8"))["receipts"]
    sync = load_sync(home)
    events = revision_activity(home, sync)
    history = []
    days = {file.stem for file in (home / "digests").glob("????-??-??.json")}
    if request.get("autoPublishFrom"):
        start = date.fromisoformat(request["autoPublishFrom"])
        # A missed scheduled run must not lose a day's articles just because
        # its review record was never created.
        days.update(published.isoformat() for receipt in receipts
                    if (published := publication_day(receipt)) and start <= published < day)
        days.update(revised.isoformat() for epoch, _, _ in events
                    if start <= (revised := activity_day(epoch)) < day)
    for key in sorted(days):
        try:
            old_day = date.fromisoformat(key)
            if old_day >= day:
                continue
            file = home / "digests" / (key + ".json")
            old = json.loads(file.read_text(encoding="utf8")) if file.exists() else None
            result = run_digest_day(client, adapter, dict(request, day=key))
            record = json.loads(file.read_text(encoding="utf8"))
            if result["status"] == "published":
                items = collect(client, receipts, old_day, request["expectedAccountId"])
                layout = record.get("layoutVersion", 1)
                revisions = collect_revisions(client, receipts, sync, events, old_day, request["expectedAccountId"]) if layout == 2 else ()
                desired = render(old_day, items, revisions, layout)
                # The configured client has creation and verification but no
                # verified edit operation for an existing published pin.
                if not matches(desired, record):
                    result.update(status="published_projection_changed", issue="digest_pin_edit_unavailable")
            elif result["status"] == "review" and old and record.get("version") != old.get("version"):
                result["status"] = "review-updated"
            history.append(result)
        except Exception as error:
            issue = str(error) if isinstance(error, ValueError) and re.fullmatch(r"digest_[a-z_]+", str(error)) else type(error).__name__
            history.append(dict(day=key, status="blocked", issue=issue))
    atomic(home / "digest-history.json", {"checkedAt": datetime.now(SHANGHAI).isoformat(), "items": history})
    result = run_digest_day(client, adapter, request)
    result["historical"] = history
    return result
