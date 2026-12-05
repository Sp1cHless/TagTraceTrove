"""Work identity survives optional path prefixes without dropping route scope."""
from __future__ import annotations

import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.builder.capture import Capture
from src.builder.harvest import Harvest
from src.builder.learn import Learning, Sample, draft_site_json, url_pattern_for
from src.builder.listing import target_rule_for_id
from src.builder.roundtrip import unnameable_targets
from src.generic.template import TargetRule


def samples_for(paths):
    return [Sample(name=f"work{index}", capture=Capture(url=f"https://fixture.test{path}"),
                   harvest=Harvest(url=f"https://fixture.test{path}"))
            for index, path in enumerate(paths)]


@pytest.mark.parametrize(("paths", "expected"), [
    (["/dm53/cn/ipx-747-uncensored-leak", "/dm15/cn/mimk-138-uncensored-leak", "/cn/cus-2512"],
     ["ipx-747-uncensored-leak", "mimk-138-uncensored-leak", "cus-2512"]),
    (["/shard/one/en/work/42.html", "/shard/two/en/work/43.html", "/en/work/44.html"],
     ["42", "43", "44"]),
    (["/mobile/cn/Alpha", "/cn/Beta"], ["Alpha", "Beta"]),
    (["/work/42", "/work/43/chapter/name"], ["42", "43"]),
    (["/novel/42.html", "/novel/43.html"], ["42", "43"]),
])
def test_all_sample_addresses_capture_an_id_and_pass_the_install_gate(paths, expected):
    samples = samples_for(paths)
    pattern = url_pattern_for(samples)
    target = TargetRule(kind="work", url_pattern=re.compile(pattern), id_group=None,
                        label="Work", single=True)
    assert target.url_pattern.groups == 1, "prefix alternatives must never become id groups"
    for sample, wanted in zip(samples, expected):
        for suffix in ("", "/", "?page=2&sort=recent", "#fragment"):
            url = sample.url + suffix
            assert target.match(url)["id"] == wanted
    draft = draft_site_json(samples, Learning(fields=[]))
    assert not unnameable_targets(draft, [sample.url for sample in samples])
    assert target.match("https://other.test" + paths[0]) is None
    assert target.match("https://fixture.test/other/123") is None


def test_optional_prefix_work_ids_agree_with_listing_card_ids():
    samples = samples_for(["/dm53/cn/ipx-747-uncensored-leak",
                           "/dm15/cn/mimk-138-uncensored-leak", "/cn/cus-2512"])
    pattern = url_pattern_for(samples)
    target = TargetRule(kind="work", url_pattern=re.compile(pattern), id_group=None,
                        label="Work", single=True)
    for sample in samples:
        card = target_rule_for_id({"from": "html", "select": "a", "attr": "href"}, sample.url, pattern)
        assert card is not None
        assert re.search(card["filter"][0], sample.url).group(card["group"]) == target.match(sample.url)["id"]


def test_the_shared_route_is_required_and_unseen_prefix_depths_are_not_claimed():
    samples = samples_for(["/dm53/cn/first-10", "/dm15/cn/second-20", "/cn/third-30"])
    pattern = re.compile(url_pattern_for(samples))
    for path in ("/cn/", "/dm53/en/first-10", "/first-10", "/a/b/cn/first-10", "/cnx/first-10"):
        assert not pattern.search("https://fixture.test" + path), path
    # Prefix values vary with a channel; they are not part of the work's id.
    assert pattern.search("https://fixture.test/dm99/cn/fourth-40").group("id") == "40"


def test_unrelated_routes_still_fail_the_install_gate():
    samples = samples_for(["/video/first-10", "/profile/person/second-20"])
    draft = draft_site_json(samples, Learning(fields=[]))
    assert unnameable_targets(draft, [sample.url for sample in samples])
