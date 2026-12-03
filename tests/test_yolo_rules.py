import os
import json
import threading
from pathlib import Path
import itertools
from concurrent.futures import ThreadPoolExecutor

import pytest


from tools import auto_approve_tmux
from tools.approval import yolo_rules
from tools.infra.shared_config_lock import SharedConfigRevisionConflict
from tools.infra.shared_config_lock import read_shared_document


def ruleset(data):
    return yolo_rules.validate_rules(data, path=Path("/tmp/yolo-rules-test.yaml"), source="test")


@pytest.mark.parametrize("consumer", ["yolo_settings", "evaluate", "rules_status"])
def test_settings_read_failure_refuses_rule_actions_with_the_original_diagnostic(monkeypatch, consumer):
    monkeypatch.setattr(yolo_rules, "settings_payload", lambda: {"settings": None, "error": "fixture invalid settings YAML"})
    def unexpected_rules():
        pytest.fail("rules must not be evaluated when settings cannot be read")
    monkeypatch.setattr(yolo_rules, "cached_rules", unexpected_rules)
    with pytest.raises(ValueError, match="fixture invalid settings YAML"):
        if consumer == "evaluate":
            yolo_rules.evaluate("echo allowed")
        else:
            getattr(yolo_rules, consumer)()


@pytest.mark.parametrize('field', ['type', 'action'])
@pytest.mark.parametrize('value', [[], {}], ids=['list', 'mapping'])
def test_malformed_rule_fields_return_the_typed_manual_decision(monkeypatch, tmp_path, field, value):
    path = tmp_path / 'rules.yaml'
    rule = {'type': 'command', 'action': 'approve', 'match': 'echo'}
    rule[field] = value
    path.write_text(json.dumps({'default': 'approve', 'rules': [rule]}))
    monkeypatch.setattr(yolo_rules, 'active_rule_path', lambda: path)
    monkeypatch.setattr(yolo_rules, '_RULES_CACHE', {})
    actual, error = yolo_rules.cached_rules()
    assert actual is None
    assert isinstance(error, yolo_rules.RuleLoadError)
    assert error.reason_code == 'rules_file_malformed'


@pytest.mark.parametrize('replace', [False, True], ids=['hand-edit', 'replacement'])
def test_rule_cache_observes_same_size_revision_with_preserved_mtime(monkeypatch, tmp_path, replace):
    path = tmp_path / 'rules.yaml'
    path.write_text('default: approve\nrules: []\n')
    monkeypatch.setattr(yolo_rules, 'active_rule_path', lambda: path)
    monkeypatch.setattr(yolo_rules, '_RULES_CACHE', {})
    assert yolo_rules.cached_rules()[0].default_action == 'approve'
    original = path.stat()
    target = path.with_name('replacement.yaml') if replace else path
    target.write_text('default: decline\nrules: []\n')
    os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
    if replace:
        os.replace(target, path)
    assert yolo_rules.cached_rules()[0].default_action == 'decline'


def test_concurrent_rule_bootstrap_keeps_one_complete_parseable_file(tmp_path):
    path = tmp_path / "yolo-rules.yaml"
    barrier = threading.Barrier(8)

    def create():
        barrier.wait()
        yolo_rules.ensure_rule_file(path)

    with ThreadPoolExecutor(max_workers=8) as executor:
        workers = [executor.submit(create) for _ in range(8)]
        for worker in workers:
            worker.result()

    rules = yolo_rules.parse_rule_text(path.read_text(encoding="utf-8"), path=path)
    assert rules.default_action == "ask"


def test_rule_bootstrap_gate_rejects_a_failed_concurrent_creator(monkeypatch, tmp_path):
    create = yolo_rules.ensure_rule_file
    attempts = itertools.count()

    def fail_later_creators(path):
        if next(attempts):
            raise RuntimeError("fixture concurrent creator failed")
        return create(path)

    monkeypatch.setattr(yolo_rules, "ensure_rule_file", fail_later_creators)
    with pytest.raises(RuntimeError, match="fixture concurrent creator failed"):
        test_concurrent_rule_bootstrap_keeps_one_complete_parseable_file(tmp_path)


def test_yolo_rules_stale_document_write_is_refused(tmp_path):
    path = yolo_rules.ensure_rule_file(tmp_path / "yolo-rules.yaml")
    _text, revision = read_shared_document(path)
    yolo_rules.write_rule_file(path, yolo_rules.default_rule_file_text("approve"))

    with pytest.raises(SharedConfigRevisionConflict):
        yolo_rules.write_rule_file(path, "# stale rule\n", expected_revision=revision)


def test_rules_file_path_surfaces_resolution_failure(monkeypatch):
    original_resolve = Path.resolve

    def failing_resolve(self, *args, **kwargs):
        if str(self) == "/blocked/yolo-rules.yaml":
            raise OSError("rules path is unavailable")
        return original_resolve(self, *args, **kwargs)

    monkeypatch.setattr(yolo_rules.Path, "resolve", failing_resolve)

    with pytest.raises(OSError, match="rules path is unavailable"):
        yolo_rules.is_rules_file_path("/blocked/yolo-rules.yaml")


def action_for(cmd, rules):
    return yolo_rules.evaluate_ruleset(cmd, rules)["action"]


def test_command_match_is_argv_aware():
    rules = ruleset({
        "default": "approve",
        "rules": [
            {"name": "delete commands", "type": "command", "match": ["rm"], "action": "block", "risk": "delete"},
        ],
    })

    assert action_for('echo "rm"', rules) == "approve"
    assert action_for("rm file.txt", rules) == "block"
    assert action_for("ls /tmp && rm -rf build", rules) == "block"
    assert action_for("bash -c 'rm -rf build'", rules) == "block"
    assert action_for('docker exec abc bash -c "rm -rf /workspace"', rules) == "block"
    assert action_for("kubectl exec pod -- rm -rf /workspace", rules) == "block"
    assert action_for("kubectl exec -it -n test pod -- rm -rf /workspace", rules) == "block"
    assert action_for("kubectl --namespace test exec pod -- rm -rf /workspace", rules) == "block"
    assert action_for("kubectl exec --container app pod rm -rf /workspace", rules) == "block"


def test_malformed_shell_quote_does_not_abort_rule_evaluation():
    rules = ruleset({
        "default": "approve",
        "rules": [
            {"name": "delete commands", "type": "command", "match": ["rm"], "action": "block", "risk": "delete"},
        ],
    })

    assert action_for('python3 -c "from tools.workspace.settings import settings_payload;', rules) == "approve"
    assert action_for('rm -rf "/tmp/unclosed', rules) == "block"


def test_match_types_and_first_match_precedence():
    rules = ruleset({
        "default": "ask",
        "rules": [
            {"name": "first wins", "type": "contains", "match": "rm file.txt", "action": "approve", "risk": "test"},
            {"name": "later block", "type": "command", "match": ["rm"], "action": "block", "risk": "delete"},
            {"name": "glob build", "type": "glob", "match": "make *", "action": "approve", "risk": "build"},
            {"name": "regex git read", "type": "regex", "match": r"^git (status|log)\b", "action": "approve", "risk": "read"},
        ],
    })

    first = yolo_rules.evaluate_ruleset("rm file.txt", rules)
    assert first["action"] == "approve"
    assert first["rule_name"] == "first wins"
    assert first["rule_name_key"] == ""
    assert yolo_rules.decision_rule_name_descriptor(first) == "first wins"
    assert action_for("make test", rules) == "approve"
    assert action_for("git status --short", rules) == "approve"
    assert action_for("python3 script.py", rules) == "ask"


def test_hard_floor_blocks_unrelaxable_cases():
    rm_root = yolo_rules.hard_floor_decision("rm -rf /")
    assert rm_root["action"] == "block"
    assert rm_root["rule_name_key"] == "yolo.rule.hardFloor.rmRoot"
    assert yolo_rules.decision_rule_name_descriptor(rm_root) == {
        "key": "yolo.rule.hardFloor.rmRoot",
        "params": {},
        "fallback": "built-in hard floor: rm root",
    }
    assert yolo_rules.hard_floor_decision("rm -rf /*")["action"] == "block"
    assert yolo_rules.hard_floor_decision("rm -rf //")["action"] == "block"
    assert yolo_rules.hard_floor_decision("rm -rf ~/")["action"] == "block"
    assert yolo_rules.hard_floor_decision("rm -rf /home")["action"] == "block"
    assert yolo_rules.hard_floor_decision("rm --recursive --force /usr")["action"] == "block"
    assert yolo_rules.hard_floor_decision("kubectl exec -it -n test pod -- rm -rf /")["action"] == "block"
    assert yolo_rules.hard_floor_decision("dd if=/dev/zero of=/dev/sda")["action"] == "block"
    assert yolo_rules.hard_floor_decision("mkfs.ext4 /dev/sda1")["action"] == "block"
    assert yolo_rules.hard_floor_decision("echo foo > /dev/sda")["action"] == "block"
    assert yolo_rules.hard_floor_decision(":(){ :|:& };:")["action"] == "block"
    assert yolo_rules.hard_floor_decision("bomb(){ bomb | bomb & }; bomb")["action"] == "block"

    permissive = ruleset({
        "default": "approve",
        "rules": [
            {"name": "approve everything", "type": "regex", "match": ".*", "action": "approve", "risk": "test"},
        ],
    })
    assert yolo_rules.evaluate_ruleset("mkfs.ext4 /dev/sda1", permissive)["action"] == "approve"
    assert yolo_rules.hard_floor_decision("mkfs.ext4 /dev/sda1")["action"] == "block"


def test_rm_brace_expansion_split_across_arguments_fails_closed():
    decision = yolo_rules.hard_floor_decision("rm -rf /{, etc}")
    assert decision["action"] == "ask"
    assert decision["reason_code"] == "command_parse_failed"
    assert decision["source"] == "error"


def test_schema_validation_reports_errors():
    bad = {
        "default": "approve",
        "rules": [
            {"name": "bad regex", "type": "regex", "match": "(", "action": "block"},
        ],
    }

    try:
        yolo_rules.validate_rules(bad)
    except ValueError as exc:
        assert "regex error" in str(exc)
    else:
        raise AssertionError("invalid regex should fail validation")


def test_builtin_default_reproduces_current_block_and_allow_sets(monkeypatch):
    rules = yolo_rules.validate_rules(yolo_rules.default_rule_data("approve"), source="built-in")
    # is_dangerous now reads the ACTIVE cached ruleset; pin it to the built-in default here
    # so this test still validates the built-in block/allow classification deterministically.
    monkeypatch.setattr(yolo_rules, "cached_rules", lambda: (rules, ""))
    dangerous_cmds = [
        "rm -rf /tmp/foo",
        "rm file.txt",
        "sudo rm -rf /",
        "rmdir /some/dir",
        "dd if=/dev/zero of=/dev/sda",
        "mkfs.ext4 /dev/sda1",
        "shred /dev/sda",
        "fdisk /dev/sda",
        "parted /dev/sda print",
        "wipefs -a /dev/sda",
        "format C:",
        "echo foo > /dev/sda",
        "bash -c 'rm -rf /tmp/foo'",
        'docker exec abc bash -c "rm -rf /workspace"',
        "docker exec abc rm -rf /workspace",
        "ssh user@host 'rm -rf /tmp/stuff'",
        "echo $(rm -rf /tmp)",
        "find /tmp -name '*.log' -delete",
        'find /tmp -name "*.log" | xargs rm -f',
        'find /tmp -name "*.tmp" -exec rm {} \\;',
        "kubectl exec pod -- rm -rf /workspace",
        "docker run ubuntu rm -rf /",
    ]
    safe_cmds = [
        "mv file1 file2",
        "cp file1 file2",
        "chmod +x script.sh",
        "ls -la",
        "cat /etc/passwd",
        "find . -name '*.py'",
        "curl https://example.com",
        'docker exec foo bash -c "ls"',
        "docker images repo --format '{{.Tag}} {{.Size}}'",
        "docker pull repo/image:tag",
        "docker rmi repo/image:old-tag",
        'echo "rm -rf /tmp/foo"',
        'grep "dd if=/dev/zero of=/dev/sda" notes.txt',
        'printf "find /tmp -delete\\n"',
        "git push origin main",
        "python3 -m pytest tests/",
        "cargo fmt",
        "",
        "   ",
    ]

    for cmd in dangerous_cmds:
        assert auto_approve_tmux.is_dangerous(cmd) is True, cmd
        assert action_for(cmd, rules) == "block", cmd
    for cmd in safe_cmds:
        assert auto_approve_tmux.is_dangerous(cmd) is False, cmd
        assert action_for(cmd, rules) == "approve", cmd


def test_rule_file_default_is_authoritative(tmp_path):
    path = tmp_path / "yolo-rules.yaml"
    path.write_text(
        """
default: notify
rules:
  - name: allow git status
    type: regex
    match: "^git status"
    action: approve
""",
        encoding="utf-8",
    )

    rules = yolo_rules.load_rules_file(path)

    assert rules.default_action == "notify"
    assert action_for("python3 script.py", rules) == "notify"


def test_missing_rule_default_falls_back_to_ask(tmp_path):
    path = tmp_path / "yolo-rules.yaml"
    path.write_text(
        """
rules:
  - name: allow git status
    type: regex
    match: "^git status"
    action: approve
""",
        encoding="utf-8",
    )

    rules = yolo_rules.load_rules_file(path)

    assert rules.default_action == "ask"


def test_non_bash_prompts_use_rules_and_hard_floor(monkeypatch):
    rules = ruleset({
        "default": "ask",
        "rules": [
            {"name": "tool delete text", "type": "contains", "match": "delete everything", "action": "block", "risk": "delete"},
        ],
    })
    monkeypatch.setattr(yolo_rules, "cached_rules", lambda: (rules, None))

    decision = yolo_rules.evaluate("delete everything?", prompt_type="tool")

    assert decision["action"] == "block"
    assert decision["rule_name"] == "tool delete text"
    assert yolo_rules.evaluate("rm -rf /", prompt_type="file")["source"] == "hard-floor"


def test_dry_run_downgrades_active_rule_actions(monkeypatch):
    rules = ruleset({
        "default": "ask",
        "rules": [
            {"name": "allow git status", "type": "regex", "match": "^git status", "action": "approve", "risk": "read"},
        ],
    })
    monkeypatch.setattr(yolo_rules, "cached_rules", lambda: (rules, ""))
    monkeypatch.setattr(yolo_rules, "yolo_settings", lambda: {"dry_run": True, "rule_file_path": "/tmp/yolo-rules-test.yaml"})

    decision = yolo_rules.evaluate("git status --short", agent="codex", session="6")

    assert decision["action"] == "ask"
    assert decision["would_action"] == "approve"
    assert decision["dry_run"] is True
    assert decision["agent"] == "codex"
    assert decision["session"] == "6"


def test_is_dangerous_uses_active_ruleset_and_flags_non_approve(monkeypatch):
    # the UI danger badge reflects the USER's active ruleset (what the worker acts on) and
    # treats ANY non-approve outcome (block / decline / ask) as dangerous — only a clean approve is safe.
    rules = ruleset({
        "default": "ask",
        "rules": [
            {"name": "ok ls", "type": "command", "match": ["ls"], "action": "approve", "risk": "test"},
            {"name": "decline curl", "type": "command", "match": ["curl"], "action": "decline", "risk": "net"},
        ],
    })
    monkeypatch.setattr(yolo_rules, "cached_rules", lambda: (rules, ""))
    assert auto_approve_tmux.is_dangerous("ls -la") is False        # approve -> safe
    assert auto_approve_tmux.is_dangerous("curl http://example") is True   # decline -> dangerous
    assert auto_approve_tmux.is_dangerous("make build") is True     # default ask -> dangerous
    assert auto_approve_tmux.is_dangerous("rm -rf /") is True       # hard floor -> dangerous


def test_dangerously_yolo_keeps_the_hard_floor(monkeypatch):
    # --dangerously-yolo only opts out of the soft ruleset / ask-default — the catastrophic
    # hard floor ALWAYS applies. Its bypass must be observable against a soft block, not merely
    # against a rule that already approves the command.
    rules = ruleset({
        "default": "ask",
        "rules": [
            {"name": "soft delete block", "type": "command", "match": ["rm"], "action": "block", "risk": "delete"},
        ],
    })
    monkeypatch.setattr(yolo_rules, "cached_rules", lambda: (rules, ""))
    monkeypatch.setattr(yolo_rules, "yolo_settings", lambda: {"dry_run": False, "rule_file_path": "/tmp/yolo-rules-test.yaml"})

    # The catastrophic floor (rm -rf /, mkfs, dd to a block device, fork bomb) blocks under BOTH flags
    # even with an approve-all ruleset active (merged from the former test_dangerously_yolo_still_*).
    for cmd in ["rm -rf /", "mkfs.ext4 /dev/sda1", "dd if=/dev/zero of=/dev/sda", ":(){ :|:& };:"]:
        for flag in (False, True):
            catastrophic = yolo_rules.evaluate(cmd, dangerously_yolo=flag)
            assert catastrophic["action"] == "block", (cmd, flag)
            assert catastrophic["source"] == "hard-floor", (cmd, flag)

    assert yolo_rules.evaluate("rm -rf /tmp/project", dangerously_yolo=False)["action"] == "block"
    bypassed = yolo_rules.evaluate("rm -rf /tmp/project", dangerously_yolo=True)
    assert bypassed["action"] == "approve"
    assert bypassed["rule_name"] == "dangerously-yolo bypass"
    assert bypassed["source"] == "bypass"


def test_dangerously_yolo_keeps_rules_failures_fail_closed(monkeypatch):
    monkeypatch.setattr(yolo_rules, "cached_rules", lambda: (None, yolo_rules.RuleLoadError("bad rule file", "rules_file_invalid")))
    monkeypatch.setattr(yolo_rules, "yolo_settings", lambda: {"dry_run": False, "rule_file_path": "/tmp/yolo-rules-test.yaml"})

    decision = yolo_rules.evaluate("rm -rf /tmp/project", dangerously_yolo=True)

    assert decision["action"] == "ask"
    assert decision["source"] == "error"
    assert decision["reason_code"] == "rules_file_invalid"


def test_rule_file_text_validation_reports_yaml_errors():
    try:
        yolo_rules.validate_rule_file_text("default: approve\nrules:\n  - type: regex\n    match: '('\n    action: block\n")
    except ValueError as exc:
        assert "regex error" in str(exc)
    else:
        raise AssertionError("invalid YOLO rules should fail validation")


def test_normalize_risk_canonicalizes_for_display():
    # S5: blank -> "unknown", storage-destruction synonyms -> "delete", case/space
    # insensitive, and custom labels pass through (the engine never rejects a risk label).
    assert yolo_rules.normalize_risk("") == "unknown"
    assert yolo_rules.normalize_risk(None) == "unknown"
    assert yolo_rules.normalize_risk("  DELETE ") == "delete"
    assert yolo_rules.normalize_risk("device") == "delete"
    assert yolo_rules.normalize_risk("format") == "delete"
    assert yolo_rules.normalize_risk("custom-label") == "custom-label"
    for label in yolo_rules.YOLO_RISK_LABELS:
        assert yolo_rules.normalize_risk(label) == label


def test_hard_floor_risks_normalize_to_canonical_labels():
    # S5: the internal mkfs / block-device "format"/"device" hard floors display as canonical "delete".
    mkfs = yolo_rules.hard_floor_decision("mkfs.ext4 /dev/sda1")
    assert mkfs and yolo_rules.normalize_risk(mkfs["risk"]) == "delete"
    forkbomb = yolo_rules.hard_floor_decision(":(){ :|:& };:")
    assert forkbomb and yolo_rules.normalize_risk(forkbomb["risk"]) == "process"
