import json
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch
from zhihu_digest import SHANGHAI, run_digest
from zhihu_article_format import normalize, format_structure
from zhihu_sync import main as sync


class DigestTests(unittest.TestCase):
    def setUp(self):
        home = TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.dir = Path(home.name)
        day = datetime.now(SHANGHAI).date() - timedelta(days=2)
        epoch = int(datetime.combine(day, datetime.min.time(), SHANGHAI).timestamp())
        self.args = dict(home=home.name, expectedAccountId="owner", day=day.isoformat())
        self.record = self.dir / "digests" / (day.isoformat() + ".json")
        self.receipt = dict(stage="verified", articleId="25", publishedEpoch=epoch,
                            url="https://zhuanlan.zhihu.com/p/25")
        self.article = dict(id=25, created=epoch, title="A < B", author={"id": "owner"},
                            state="published", is_visible=True)
        self.client = MagicMock()
        self.client._get.return_value = self.article
        self.adapter = MagicMock()
        self.adapter.create_draft.return_value = {"id": "71"}
        self.cloud = dict(id="71", state="draft", title="", text="", authorId="owner",
                          editorUrl="https://zhuanlan.zhihu.com/p/71/edit")
        self.adapter.read_draft.side_effect = lambda *_: self.cloud.copy()

        def write(client, draft_id, title, html, owner, before):
            self.cloud.update(title=title, text=normalize(html), format=format_structure(html))
        self.adapter.write_draft.side_effect = write
        self.save([self.receipt])

    def save(self, receipts):
        (self.dir / "state.json").write_text(json.dumps(dict(receipts=receipts)), encoding="utf8")

    def invoke(self, mode="digest", version=None):
        return run_digest(self.client, self.adapter, dict(self.args, mode=mode, version=version))

    def review(self):
        self.invoke()
        return json.loads(self.record.read_text(encoding="utf8"))["version"]

    def test_only_verified_unique_new_publications_on_shanghai_date(self):
        self.save([dict(self.receipt, publishedEpoch=self.receipt["publishedEpoch"] - 1),
                   dict(self.receipt, publishedEpoch=self.receipt["publishedEpoch"] + 86400),
                   dict(self.receipt, stage="submitting"), dict(self.receipt, stage="published"),
                   dict(self.receipt, legacyArchived=True)])
        self.assertEqual(self.invoke()["status"], "empty")
        self.adapter.create_draft.assert_not_called()
        self.save([self.receipt, dict(self.receipt, stage="archived")])
        review = self.invoke()
        self.assertEqual(review, self.invoke())
        self.assertIn("1篇", self.cloud["text"].replace(" ", ""))
        self.assertIn(self.receipt["url"], self.cloud["text"])
        self.assertNotIn("/edit", self.cloud["text"])
        self.adapter.write_draft.assert_called_once()
        self.adapter.create_draft.assert_called_once()
        self.client.create_pin.assert_not_called()

    def test_fail_closed(self):
        for k, v in (("author", {"id": "unknown"}), ("is_visible", False), ("created", 0), ("state", "draft")):
            self.client._get.return_value = dict(self.article, **{k: v})
            with self.assertRaisesRegex(ValueError, "not_confirmed"):
                self.invoke()
        self.adapter.create_draft.assert_not_called()

    def test_revision_and_cloud_edits_invalidate_approval(self):
        version = self.review()
        self.article["title"] = "Changed"
        with self.assertRaisesRegex(ValueError, "version"):
            self.invoke("publish-digest", version)
        new = self.review()
        self.assertNotEqual(version, new)
        self.cloud["text"] = "author changes"
        with self.assertRaisesRegex(ValueError, "edits_preserved"):
            self.invoke()
        with self.assertRaisesRegex(ValueError, "version"):
            self.invoke("publish-digest", new)
        self.client.create_pin.assert_not_called()

    def test_scheduled_digest_updates_previous_private_review_in_place(self):
        version = self.review()
        self.article["title"] = "Updated historical article title"
        result = run_digest(self.client, self.adapter, dict(self.args, mode="digest", day=None))
        self.assertEqual(result["status"], "empty")
        self.assertEqual(result["historical"][0]["status"], "review-updated")
        self.assertNotEqual(version, json.loads(self.record.read_text(encoding="utf8"))["version"])
        self.adapter.create_draft.assert_called_once()
        self.client.create_pin.assert_not_called()

    def test_unknown_creation_and_publication_never_replayed(self):
        self.adapter.create_draft.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.invoke()
        with self.assertRaisesRegex(ValueError, "creation_unknown"):
            self.invoke()
        self.adapter.create_draft.assert_called_once()

    def test_unknown_submission_is_fenced(self):
        version = self.review()
        self.client.create_pin.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.invoke("publish-digest", version)
        with self.assertRaisesRegex(ValueError, "submission_unknown"):
            self.invoke("publish-digest", version)
        self.client.create_pin.assert_called_once()

    def test_exact_version_and_public_readback(self):
        version = self.review()
        record = json.loads(self.record.read_text(encoding="utf8"))
        self.client.create_pin.return_value = {"id": "91"}
        pin = dict(id=91, type="pin", state="normal", author={"id": "owner"}, is_deleted=False,
                   view_permission="private", content=[dict(type="text", title=record["title"], content=record["html"])])
        self.client._get.side_effect = lambda url: pin if "/pins/" in url else self.article
        with self.assertRaisesRegex(ValueError, "visibility"):
            self.invoke("publish-digest", version)
        pin["view_permission"] = "all"
        self.assertEqual(self.invoke("verify-digest")["url"], "https://www.zhihu.com/pin/91")
        self.assertEqual(self.invoke()["status"], "published")
        self.article["title"] = "Changed after publication"
        result = run_digest(self.client, self.adapter, dict(self.args, mode="digest", day=None))
        self.assertEqual(result["historical"][0]["status"], "published_projection_changed")
        self.assertEqual(result["historical"][0]["url"], "https://www.zhihu.com/pin/91")
        self.client.create_pin.assert_called_once()

    def test_platform_flattened_title_and_internal_link_label_readback(self):
        version = self.review()
        record = json.loads(self.record.read_text(encoding="utf8"))
        self.client.create_pin.return_value = {"id": "91"}
        canonical = (record["title"] + ' | <p>今天新发布了 1 篇文章。</p>'
                     '<p>1. 《A &lt; B》 <a href="https://zhuanlan.zhihu.com/p/25" '
                     'data-icon-type="link" class="internal">A &lt; B</a></p>')
        pin = dict(id=91, type="pin", state="normal", author={"id": "owner"}, is_deleted=False,
                   view_permission="all", content=[dict(type="text", content=canonical.replace('/25"', '/26"'))])
        self.client._get.side_effect = lambda url: pin if "/pins/" in url else self.article
        with self.assertRaisesRegex(ValueError, "pin_readback"):
            self.invoke("publish-digest", version)
        pin["content"][0]["content"] = canonical.replace("1 篇", "2 篇")
        with self.assertRaisesRegex(ValueError, "pin_readback"):
            self.invoke("verify-digest")
        pin["content"][0]["content"] = canonical
        self.assertEqual(self.invoke("verify-digest")["url"], "https://www.zhihu.com/pin/91")
        self.assertEqual(self.invoke()["status"], "published")
        self.client.create_pin.assert_called_once()

    def test_scheduled_auto_publish_waits_for_closed_day_and_never_duplicates(self):
        self.client.create_pin.return_value = {"id": "91"}

        def read(url):
            if "/pins/" not in url:
                return self.article
            record = json.loads(self.record.read_text(encoding="utf8"))
            return dict(id=91, type="pin", state="normal", author={"id": "owner"}, is_deleted=False,
                        view_permission="all", content=[dict(type="text", title=record["title"], content=record["html"])])

        self.client._get.side_effect = read
        args = dict(self.args, mode="digest", day=None, autoPublishFrom=self.args["day"])
        end = datetime.fromisoformat(self.args["day"]).replace(hour=23, minute=50, tzinfo=SHANGHAI)
        with patch("zhihu_digest.datetime", wraps=datetime) as clock:
            clock.now.return_value = end
            self.assertEqual(run_digest(self.client, self.adapter, args)["status"], "review")
            self.client.create_pin.assert_not_called()
            clock.now.return_value = end + timedelta(minutes=15)
            self.assertEqual(run_digest(self.client, self.adapter, args)["status"], "published")
            self.assertEqual(run_digest(self.client, self.adapter, args)["status"], "published")
        self.client.create_pin.assert_called_once()
        self.adapter.create_draft.assert_called_once()
        self.assertEqual(json.loads(self.record.read_text(encoding="utf8"))["stage"], "published")

    def test_scheduled_auto_publish_catches_up_missed_day_with_no_preview(self):
        self.client.create_pin.return_value = {"id": "91"}

        def read(url):
            if "/pins/" not in url:
                return self.article
            record = json.loads(self.record.read_text(encoding="utf8"))
            return dict(id=91, type="pin", state="normal", author={"id": "owner"}, is_deleted=False,
                        view_permission="all", content=[dict(type="text", title=record["title"], content=record["html"])])

        self.client._get.side_effect = read
        args = dict(self.args, mode="digest", day=None, autoPublishFrom=self.args["day"])
        self.assertFalse(self.record.exists())
        result = run_digest(self.client, self.adapter, args)
        self.assertEqual(result["historical"][0]["status"], "published")
        self.client.create_pin.assert_called_once()
        self.adapter.create_draft.assert_called_once()

    def test_auto_publish_scope_does_not_cover_old_or_explicit_reviews(self):
        self.assertEqual(run_digest(self.client, self.adapter, dict(self.args, mode="digest", autoPublishFrom=self.args["day"]))["status"], "review")
        start = (datetime.fromisoformat(self.args["day"]).date() + timedelta(days=1)).isoformat()
        run_digest(self.client, self.adapter, dict(self.args, mode="digest", day=None, autoPublishFrom=start))
        self.client.create_pin.assert_not_called()

    def test_unified_sync_keeps_body_unmodified(self):
        for body in ("<p>正文</p>", "<p>正文</p><p><br/></p><p>首次发布时间：待发布</p>"):
            self.assertEqual(sync(dict(action="metadata", plainBody=True, article={"content": body})),
                             dict(body=body, firstPublishedAt=None, seriesLabel=None))


if __name__ == "__main__":
    unittest.main()
