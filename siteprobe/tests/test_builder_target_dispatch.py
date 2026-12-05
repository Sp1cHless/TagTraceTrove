"""A merged listing adapter must dispatch as a listing at the real run door."""
from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.builder.capture import Capture
from src.builder.harvest import Harvest
from src.builder.learn import Sample, url_pattern_for
from src.builder.roundtrip import install, probe_draft
from src.generic import probe, registry
from src.generic.runner import RunOptions, resolve
from src.generic.template import load_template


HOST = "https://fixture.test"
ARTIST = HOST + "/dm3/cn/actresses/Artist?page=1"
WORKS = [HOST + path for path in ("/dm53/cn/ipx-747-uncensored-leak",
                                 "/dm15/cn/mimk-138-uncensored-leak", "/cn/cus-2512")]


def draft(*, listing=False, broad=False):
    samples = [Sample(name=str(index), capture=Capture(url=url), harvest=Harvest(url=url))
               for index, url in enumerate(WORKS)]
    pattern = url_pattern_for(samples)
    if broad:
        pattern = pattern.removesuffix("/?(?:[?#].*)?$")
    base = {"schema_version": 1, "key": "fixture.test", "tool": "fixture_test",
            "source_site": "fixture.test", "export_group": "fixture.test", "hosts": ["fixture.test"]}
    if listing:
        return {**base, "targets": {"artist": {"url_pattern":
            r"^https?://fixture\.test/dm3/cn/actresses/(?P<id>[^/?#]+)/?(?:[?#].*)?$"}},
            "listings": {"artist": {"document": "listing_html", "row_selector": "article", "fields": {}}}}
    return {**base, "targets": {"work": {"url_pattern": pattern, "single": True}},
            "work": {"fields": {"title": {"from": "html", "select": "h1", "text": True}}}}


def merged(tmp_path, monkeypatch, *, broad=False):
    home = tmp_path / "home"
    monkeypatch.setenv("SITEPROBE_HOME", str(home))
    registry.forget_adapters()
    install(draft(broad=broad), home / "local")
    path = install(draft(listing=True), home / "local") / "site.json"
    monkeypatch.setattr(registry, "all_templates", lambda: [load_template(path)])
    return home, path


def test_generated_work_pattern_does_not_claim_a_listing_prefix():
    import re

    pattern = re.compile(draft()["targets"]["work"]["url_pattern"])
    for url in WORKS:
        for suffix in ("", "/", "?page=2", "#fragment"):
            assert pattern.search(url + suffix)
    for url in (ARTIST, HOST + "/cn/actresses/Artist", HOST + "/cn/tags/Tag"):
        assert pattern.search(url) is None


@pytest.mark.parametrize("site", [None, "fixture.test"])
def test_explicit_artist_kind_is_honored_even_with_an_old_overbroad_work_rule(tmp_path, monkeypatch, site):
    merged(tmp_path, monkeypatch, broad=True)
    _template, kind, ref = resolve(RunOptions(raw_input=ARTIST, site_key=site, target_kind="artist"))
    assert kind == "artist"
    assert ref["id"] == "Artist"


def test_corrected_combined_adapter_automatically_dispatches_both_kinds(tmp_path, monkeypatch):
    _home, path = merged(tmp_path, monkeypatch)
    template = load_template(path)
    assert template.match_target(ARTIST) == ("artist", {"id": "Artist"})
    assert resolve(RunOptions(raw_input=ARTIST))[1:] == ("artist", {"id": "Artist"})
    for url in WORKS:
        _template, kind, ref = resolve(RunOptions(raw_input=url))
        assert kind == "work"
        assert ref["id"] == url.rsplit("/", 1)[-1]


@pytest.mark.parametrize("site", [None, "fixture.test"])
def test_wrong_requested_kind_never_silently_falls_back_to_work(tmp_path, monkeypatch, site):
    merged(tmp_path, monkeypatch)
    with pytest.raises((registry.RegistryError, ValueError)):
        resolve(RunOptions(raw_input=WORKS[0], site_key=site, target_kind="artist"))


def test_probe_refuses_a_merged_adapter_that_dispatches_the_listing_as_work(tmp_path, monkeypatch):
    home, path = merged(tmp_path, monkeypatch, broad=True)
    original = path.read_bytes()

    def unexpected(*args, **kwargs):
        raise AssertionError("wrong dispatch must be refused before fetching")

    monkeypatch.setattr(probe, "runtime_probe", unexpected)
    result = probe_draft(draft(listing=True), ARTIST, building="listing", target_kind="artist",
                         learned_root=home / "local")
    assert not result.ok
    assert "routes this address to work" in result.stages[0].detail
    assert path.read_bytes() == original


def test_probe_uses_the_work_and_listing_halves_together_in_a_scratch_home(tmp_path, monkeypatch):
    home, path = merged(tmp_path, monkeypatch)
    work = draft()
    work["session"] = {"profile_dir": str(tmp_path / "profile")}
    install(work, home / "local")
    original = path.read_bytes()
    seen = []

    def inspect(request, **kwargs):
        payload = json.loads((request.home / "local/fixture_test/site.json").read_text(encoding="utf-8"))
        assert "work" in payload and "listings" in payload
        assert set(payload["targets"]) == {"work", "artist"}
        assert request.home != home
        profile = request.home / "local/fixture_test" / payload["session"]["profile_dir"]
        assert profile.resolve() == (tmp_path / "profile").resolve()
        seen.append(request)
        return SimpleNamespace(ok=True)

    monkeypatch.setattr(probe, "runtime_probe", inspect)
    assert probe_draft(draft(listing=True), ARTIST, building="listing", target_kind="artist",
                       learned_root=home / "local").ok
    assert seen
    assert path.read_bytes() == original
