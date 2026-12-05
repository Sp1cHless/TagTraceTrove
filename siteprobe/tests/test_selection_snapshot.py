"""A review already recorded the chosen work addresses; do not crawl its list again."""
from __future__ import annotations

import copy
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.generic import selection, site_api


def document():
    return {
        "source_site": "fixture.test", "target_kind": "artist", "target_ref": "Artist",
        "source_url": "https://fixture.test/artist/Artist", "listing": "artist_Artist",
        "selected_source_ids": ["2", "1", "3"], "excluded_source_ids": ["3"],
        "selected_items": [{"source_id": str(index), "title": f"Work {index}",
            "detail_url": f"https://fixture.test/work/{index}",
            "cover_url": f"review_media/{index}.jpg", "cover_source": f"https://fixture.test/covers/{index}.jpg"}
            for index in (1, 2, 3)],
    }


def prepare(tmp_path, monkeypatch):
    monkeypatch.setattr(selection.export_layout, "listing_dir", lambda *args: tmp_path / "listing")
    monkeypatch.setattr(site_api, "iter_options", lambda *args: {})


def test_complete_saved_selection_goes_straight_to_the_selected_work_reader(tmp_path, monkeypatch):
    prepare(tmp_path, monkeypatch)
    saved = document()
    original = copy.deepcopy(saved)
    messages = []

    def no_listing(*args):
        raise AssertionError("a complete selection must not re-list the author page")

    class ReachedWorkReader(Exception):
        pass

    def read_selected(*args, cards, **kwargs):
        assert [card["source_id"] for card in cards] == ["2", "1"]
        assert [card["detail_url"] for card in cards] == [
            "https://fixture.test/work/2", "https://fixture.test/work/1"]
        assert all(card["cover_url"] == card["cover_source"] for card in cards)
        raise ReachedWorkReader

    monkeypatch.setattr(site_api, "optional_list_cards", no_listing)
    monkeypatch.setattr(site_api, "collect_items", read_selected)
    with pytest.raises(ReachedWorkReader):
        selection._export_generically(SimpleNamespace(key="fixture.test"), object(), saved,
            selection.selection_ids(saved), export_root=tmp_path, project_root=tmp_path,
            workers=4, progress=messages.append)
    assert saved == original
    assert any("listing scan skipped" in message for message in messages)


@pytest.mark.parametrize("problem", ["legacy", "missing-card", "missing-url", "duplicate"])
def test_legacy_or_incomplete_selections_keep_the_existing_listing_fallback(tmp_path, monkeypatch, problem):
    prepare(tmp_path, monkeypatch)
    saved = document()
    if problem == "legacy":
        del saved["selected_items"]
    elif problem == "missing-card":
        saved["selected_items"] = saved["selected_items"][:1]
    elif problem == "missing-url":
        del saved["selected_items"][0]["detail_url"]
    else:
        saved["selected_items"].append(saved["selected_items"][0])
    calls = []

    def relist(template, kind, ref, options):
        calls.append((kind, ref, options["target_url"]))
        raise RuntimeError("legacy listing fallback")

    fetcher = SimpleNamespace(list_cards=relist)
    with pytest.raises(RuntimeError, match="legacy listing fallback"):
        selection._export_generically(SimpleNamespace(key="fixture.test"), fetcher, saved,
            selection.selection_ids(saved), export_root=tmp_path, project_root=tmp_path,
            workers=4, progress=lambda message: None)
    assert calls == [("artist", {"id": "Artist"}, saved["source_url"])]


def test_saved_card_url_alias_and_whitelist_are_preserved():
    saved = document()
    saved["whitelisted_source_ids"] = ["4"]
    saved["selected_items"].append({"source_id": "4", "url": "https://fixture.test/work/4"})
    cards = selection._selected_cards(saved, selection.selection_ids(saved))
    assert [card["source_id"] for card in cards] == ["2", "1", "4"]
    assert cards[-1]["url"] == "https://fixture.test/work/4"


def test_site_exporter_still_owns_its_selection_flow(tmp_path, monkeypatch):
    saved = document()
    path = tmp_path / "selection.json"
    import json

    path.write_text(json.dumps(saved), encoding="utf-8")
    template = SimpleNamespace(key="fixture.test")
    monkeypatch.setattr(selection, "reader_for", lambda key: template)
    monkeypatch.setattr(selection.export_layout, "site_root", lambda *args: tmp_path / "export")
    called = []

    def exporter(actual_template, actual_path, options):
        called.append((actual_template, actual_path, options["selection"]))
        return tmp_path / "site-output"

    monkeypatch.setattr(selection, "load_fetcher", lambda template: SimpleNamespace(export_selection=exporter))
    assert selection.run_selection(path, project_root=tmp_path, progress=lambda message: None) == tmp_path / "site-output"
    assert called == [(template, path, saved)]
