"""An absent field on page three must preserve the earlier pages' learned rule."""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.builder.annotate import Annotation, hypotheses, page
from src.builder.capture import Capture, plain_documents
from src.builder.harvest import harvest
from src.builder.learn import (apply_to, draft_site_json, learn_for_runtime,
                               load_session, read_rule)
from src.builder.roundtrip import compare_latest, draft_samples


AUTHOR_RULE = {"from": "meta", "document": "page", "property": "og:video:actor"}


def saved_sample(root, name, author, *, recorded=None, absent=(), picks=None):
    directory = root / name
    directory.mkdir()
    markup = f'<h1>{name}</h1>'
    if author is not None:
        markup += f'<meta property="og:video:actor" content="{author}">'
    capture = Capture(url=f"https://fixture.test/work/{name}", status=200,
                      documents=plain_documents(markup))
    capture.write(directory / "capture.json")
    fields = {"title": name, "creator": author} if recorded is None else recorded
    payload = {"mode": "confirm", "fields": fields, "absent": list(absent),
               "picks": picks or {}, "hypotheses": {"creator": {
                   "value": fields.get("creator"), "rule": AUTHOR_RULE, "from": ["confirmed"]}}}
    path = directory / "annotations.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return load_session(directory), path


@pytest.mark.parametrize("answer", [None, "None", "explicitly-absent"])
def test_missing_third_author_preserves_the_rule_through_reload_and_roundtrip(tmp_path, answer):
    first, _ = saved_sample(tmp_path, "one", "First author")
    second, _ = saved_sample(tmp_path, "two", "Second author")
    fields = {"title": "three"}
    if answer != "explicitly-absent":
        fields["creator"] = answer
    third, path = saved_sample(tmp_path, "three", None, recorded=fields,
                               absent=["creator"] if answer == "explicitly-absent" else [])
    original = path.read_bytes()
    assert third.absent == {"creator"}
    assert third.annotated.get("creator") is None
    samples = [first, second, third]
    learning = learn_for_runtime(samples)
    rule = learning.chosen_rules()["creator"]
    assert read_rule(rule, first.capture) == "First author"
    assert read_rule(rule, second.capture) == "Second author"
    assert read_rule(rule, third.capture) is None
    draft = draft_site_json(samples, learning)
    reloaded = draft_samples(tmp_path / "one", draft)
    result = compare_latest(reloaded, draft, tmp_path)
    assert result.ok, result.to_json()
    author = next(item for item in result.comparisons if item.field == "author")
    assert author.accepted == author.runtime == "Second author"
    fourth, _ = saved_sample(tmp_path, "four", "Fourth author")
    assert apply_to(reloaded, fourth.capture)["creator"]["value"] == "Fourth author"
    assert path.read_bytes() == original, "legacy recovery must not rewrite saved evidence"


def test_null_stays_null_when_received_and_has_no_value_hypothesis():
    annotation = Annotation.from_json({"mode": "confirm", "fields": {"creator": None}})
    assert annotation.to_json()["fields"]["creator"] is None
    capture = Capture(url="https://fixture.test/work/empty", documents=plain_documents("<h1>Empty</h1>"))
    assert hypotheses(annotation.fields, harvest(capture),
                      applied={"creator": {"value": None, "rule": AUTHOR_RULE}}) == {}


def test_a_real_name_spelled_none_is_preserved(tmp_path):
    sample, _ = saved_sample(tmp_path, "one", "None")
    assert sample.annotated["creator"] == "None"
    assert not sample.absent
    draft = draft_site_json([sample], learn_for_runtime([sample]))
    assert compare_latest([sample], draft, tmp_path).ok


def test_nonempty_unreadable_answer_still_blocks_acceptance(tmp_path):
    first, _ = saved_sample(tmp_path, "one", "First author")
    second, _ = saved_sample(tmp_path, "two", None,
                              recorded={"title": "two", "creator": "Expected author"})
    draft = draft_site_json([first, second], learn_for_runtime([first, second]))
    result = compare_latest([first, second], draft, tmp_path)
    assert not result.ok
    assert "author" in [item.field for item in result.disagreeing()]


@pytest.mark.parametrize("value", [None, "", [], "Next author"])
def test_confirmation_button_submits_absence_or_the_actual_value(tmp_path, value):
    capture = Capture(url="https://fixture.test/work/three", documents=plain_documents("<h1>Third</h1>"))
    html = page(harvest(capture), url=capture.url, mode="confirm",
                applied={"creator": {"value": value, "rule": AUTHOR_RULE}},
                fields=(("creator", "multi", "Author"),), lang="en")
    script = re.search(r"<script>(.*?)</script>", html, re.S).group(1)
    harness = r'''
const assert = require('node:assert/strict');
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.value = ''; }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text || ''; }
  appendChild(child) { this.children.push(child); }
}
const nodes = new Map();
global.document = {
  body: new Element('body'), createElement: tag => new Element(tag),
  getElementById: id => {
    if (!nodes.has(id)) nodes.set(id, new Element(id));
    return nodes.get(id);
  },
};
let submitted;
global.fetch = async (url, request) => {
  submitted = JSON.parse(request.body);
  return {json: async () => ({ok: true, fields: []})};
};
'''
    assertions = r'''
const field = () => document.getElementById('fields').children[0];
const accept = field().children.find(child => child.className === 'ok');
const empty = DATA.applied.creator.value == null || DATA.applied.creator.value === ''
  || (Array.isArray(DATA.applied.creator.value) && !DATA.applied.creator.value.length);
assert.equal(accept.textContent, empty ? T.absentButton : T.accept);
accept.onclick({stopPropagation() {}});
if (empty) {
  assert(field().children.some(child => child.textContent === T.absentValue));
  assert(!field().children.some(child => child.className === 'ok'));
}
document.getElementById('save').onclick().then(async () => {
  assert.deepEqual(submitted.absent, empty ? ['creator'] : []);
  if (empty) assert(!Object.hasOwn(submitted.fields, 'creator'));
  else assert.equal(submitted.fields.creator, DATA.applied.creator.value);
  if (empty) {
    field().onclick();
    const row = document.getElementById('list').children.find(child => child.className.startsWith('cand'));
    row.onclick({target: {closest: () => null}});
    assert(!field().children.some(child => child.textContent === T.absentValue));
    await document.getElementById('save').onclick();
    assert.deepEqual(submitted.absent, []);
    assert.equal(submitted.fields.creator, 'Third');
  }
});
'''
    path = tmp_path / "confirmation.cjs"
    path.write_text(harness + script + assertions, encoding="utf-8")
    result = subprocess.run(["node", str(path)], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
