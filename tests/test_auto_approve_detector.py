import argparse
import errno
import importlib.util
import json
import os
from pathlib import Path
import signal
import time
from types import SimpleNamespace
import types

import pytest
import yaml

from tests.helpers.prompt_corpus import PromptCorpus
from tests.helpers.prompt_corpus import PromptCorpusPreset

from tools import auto_approve_tmux
from tools.approval import approvals
from tools.approval import prompt_detector
from tools.approval.auto_approve_worker import AutoApproveWorker
from tools.approval import auto_approve_worker
from tools.infra.common import AgentInfo
from tools.infra.common import SessionInfo


PROMPT_CORPUS_DIR = Path(__file__).resolve().parent / "fixtures" / "prompt_corpus"
PROMPT_CORPUS = PromptCorpus(PROMPT_CORPUS_DIR, PromptCorpusPreset.AUTO_APPROVE)


@pytest.mark.parametrize('body', ['$(rm -rf /tmp/approval-fixture)', '`rm -rf /tmp/approval-fixture`'])
def test_codex_heredoc_policy_receives_the_complete_visible_body(body):
    capture = (
        'Would you like to run the following command?\n'
        '$ cat <<EOF\n' + body + '\nEOF\n'
        '› 1. Yes, proceed\n  2. No\nPress enter to confirm'
    )
    command = auto_approve_tmux.extract_command(capture)
    assert command == 'cat <<EOF ' + body + ' EOF'
    rules = auto_approve_tmux.yolo_rules.validate_rules(auto_approve_tmux.yolo_rules.default_rule_data())
    assert auto_approve_tmux.yolo_rules.evaluate_ruleset(command, rules)['action'] == 'block'


def test_codex_heredoc_without_a_visible_boundary_requires_manual_approval():
    capture = 'Would you like to run the following command?\n$ cat <<EOF\n$(rm -rf /tmp/approval-fixture)'
    command = auto_approve_tmux.extract_command(capture)
    assert command is None
    assert auto_approve_tmux.standalone_bash_decision(command)['action'] == 'ask'


def test_worker_failed_thread_start_releases_process_lock(monkeypatch, tmp_path):
    monkeypatch.setattr(auto_approve_worker, 'AUTO_APPROVE_LOCK_DIR', tmp_path)
    worker = AutoApproveWorker('fixture-target')

    def fail_start():
        raise RuntimeError('thread startup injected')

    monkeypatch.setattr(worker.thread, 'start', fail_start)
    replacement = auto_approve_worker.AutoApproveProcessLock('fixture-target')
    try:
        with pytest.raises(RuntimeError, match='thread startup injected'):
            worker.start()
        assert worker.process_lock.handle is None
        assert replacement.acquire()[0]
    finally:
        replacement.release()
        worker.process_lock.release()


def test_worker_record_failure_closes_the_locked_descriptor(monkeypatch, tmp_path):
    monkeypatch.setattr(auto_approve_worker, 'AUTO_APPROVE_LOCK_DIR', tmp_path)
    process_lock = auto_approve_worker.AutoApproveProcessLock('fixture-target')
    descriptors = []

    def fail_fsync(descriptor):
        descriptors.append(descriptor)
        raise OSError('record fsync injected')

    monkeypatch.setattr(auto_approve_worker.os, 'fsync', fail_fsync)
    try:
        with pytest.raises(OSError, match='record fsync injected'):
            process_lock.acquire()
        assert process_lock.handle is None
        with pytest.raises(OSError) as closed:
            os.fstat(descriptors[0])
        assert closed.value.errno == errno.EBADF
    finally:
        process_lock.release()
        for descriptor in descriptors:
            try:
                os.close(descriptor)
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise


@pytest.mark.parametrize("exit_code", [0, 1])
def test_cli_self_test_uses_repository_tests_and_propagates_exit(monkeypatch, exit_code):
    root = Path(__file__).resolve().parents[1]

    def run(command, **kwargs):
        assert command[-2:] == [str(root / "tests/test_auto_approve_detector.py"), str(root / "tests/test_yolo_rules.py")]
        assert all(Path(path).is_file() for path in command[-2:])
        assert kwargs["cwd"] == root
        return SimpleNamespace(returncode=exit_code)

    monkeypatch.setattr(auto_approve_tmux.subprocess, "run", run)
    assert auto_approve_tmux._self_test() is (exit_code == 0)


def load_prompt_corpus():
    inventory = PROMPT_CORPUS.inventory()
    cases = [{**case["inventory"], "text": case["text"]} for case in PROMPT_CORPUS.cases()]
    return inventory, cases


def test_opencode_visible_states_do_not_enter_approval_detection():
    for path in sorted((PROMPT_CORPUS_DIR / "captures").glob("*__opencode-1.18.25_20260828.yaml")):
        data = PROMPT_CORPUS.load(path)
        screen = prompt_detector.agent_screen_state(data["raw_capture"], pane_target="%opencode", agent_kind="opencode")
        approval = prompt_detector.approval_prompt_state(data["raw_capture"])

        assert screen["key"] == data["expected_promoted"]["screen_key"]
        assert approval["visible"] is False
        assert prompt_detector.detect_prompt(data["raw_capture"]) is None


@pytest.mark.parametrize("text", [
    "Ask anything...\nctrl+p commands",
    "tab agents\nctrl+p commands",
    "▣ Build · switchyard/openai/gpt-5.6-luna",
])
def test_infer_agent_recognizes_opencode_identity(text):
    assert prompt_detector._infer_agent(text) == "opencode"


def test_opencode_capture_preserves_tmux_rejoined_unbroken_values():
    capture = "┃  https://example.test/a/very/long/path?token=abc123\n┃  1. Continue\n┃  2. Stop"
    normalized = prompt_detector.normalize_capture_text(capture)
    assert "https://example.test/a/very/long/path?token=abc123" in normalized
    assert "1. Continue\n┃  2. Stop" in normalized


def test_opencode_capture_keeps_real_footer_and_choice_boundaries():
    capture = "┃  https://example.test/long/path/without/wrap\n┃  Build · model-a\n┃  1. Continue\n┃  2. Stop\n  ctrl+p commands"
    normalized = prompt_detector.normalize_capture_text(capture)
    assert "without/wrap\n┃  Build" in normalized
    assert "1. Continue\n┃  2. Stop\n  ctrl+p commands" in normalized


@pytest.mark.parametrize(
    ("visible_text", "expected_key"),
    [
        ("unrelated audit output\n   ⬝⬝⬝⬝⬝⬝⬝⬝  esc interrupt  606.2K  ctrl+p commands", "idle"),
        ("old output\n┃  ⠦ General Task — task\n  ↳ Bash command", "working"),
        ("old output\n┃  activity text", "idle"),
    ],
    ids=["meter-only", "tool-row-with-wrap", "unknown-shape"],
)
def test_opencode_bottom_activity_shape_is_bounded_and_identity_gated(visible_text, expected_key):
    state = prompt_detector.agent_screen_state(visible_text, pane_target="%opencode", agent_kind="opencode")

    assert state["key"] == expected_key
    assert state["agent"] == "opencode"


def test_opencode_meter_only_with_capture_padding_is_native_activity_ambiguity():
    visible_text = "unrelated terminal output\n   ⬝⬝⬝⬝⬝⬝⬝⬝  esc interrupt  301.3K  ctrl+p commands\n\n"

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "idle"
    assert state["activity_source"] == "opencode-meter-ambiguous"
    assert state["evidence_lines"] == ["⬝⬝⬝⬝⬝⬝⬝⬝  esc interrupt  301.3K  ctrl+p commands"]


def test_opencode_meter_only_with_footer_context_is_working():
    visible_text = "\n".join([
        "unrelated terminal output",
        "  Build ·switchyard/openai/gpt-5.6-luna | $0.00-$0.00/1M",
        "  ╹" + "▀" * 72,
        "   ⬝⬝⬝■■■■■  esc interrupt  301.3K  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "working"
    assert state["activity_source"] == "opencode-visible"


def test_opencode_interrupt_footer_without_meter_glyph_is_working_with_footer_context():
    visible_text = "\n".join([
        "  Build ·switchyard/openai/gpt-5.6-luna | $0.00-$0.00/1M",
        "  ╹" + "▀" * 72,
        "   Esc to interrupt  301.3K  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text,
        pane_target="%opencode",
        agent_kind="opencode",
        opencode_session_id="ses-current",
    )

    assert state["key"] == "working"
    assert state["activity_source"] == "opencode-visible"


def test_opencode_plain_thinking_row_and_split_footer_are_working():
    visible_text = "\n".join([
        "┃  what model are you",
        "   ⠏ Thinking",
        "   ▣ Build · Zephyrus 3 Ultra Free",
        *([""] * 24),
        "  ┃  Build · Zephyrus 3 Ultra Free OpenCode Zen",
        "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
        "   ■■■⬝⬝⬝⬝⬝⬝  esc interrupt  tab agents  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%4", agent_kind="opencode",
    )

    assert state["key"] == "working"
    assert state["evidence_lines"] == ["⠏ Thinking"]


@pytest.mark.parametrize("width", [80, 60, 40])
@pytest.mark.parametrize(
    "model",
    [
        "switchyard/openai/gpt-5.6-luna",
        "opencode/zephyrus-3-ultra-free",
        "provider/model-with-a-long-name",
    ],
)
def test_opencode_narrow_physical_rows_join_split_build_and_meter(width, model):
    """A narrow xterm can render Build as Bui/ld and put its meter on another row."""
    physical_rows = [
        "  Bui · " + model + " | $0.00",
        "  ld in / $0.00 out per 1M tokens",
        "  ╹" + "▀" * max(20, width - 8),
        "   ■⬝⬝⬝⬝⬝⬝⬝ esc interrupt 444.3K ctrl+p commands",
    ]

    state = prompt_detector.agent_screen_state(
        "\n".join(physical_rows),
        pane_target=f"%narrow-{width}",
        agent_kind="opencode",
        opencode_session_id="ses-narrow",
    )

    assert state["key"] == "working"
    assert state["activity_source"] == "opencode-visible"
    assert state["evidence_lines"] == [physical_rows[-1].strip()]


def test_opencode_supplied_small_width_shape_is_working_with_explicit_session():
    visible_text = "\n".join([
        "Bui · switchyard/openai/gpt-5.6-luna | $0.00",
        "ld in / $0.00 out per 1M tokens",
        "",
        "╹" + "▀" * 72,
        "■⬝⬝⬝⬝⬝⬝⬝ esc interrupt 444.3K ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text,
        pane_target="%1",
        agent_kind="opencode",
        opencode_session_id="ses_fb51b242dffeU7jSyiesbuvk75",
    )

    assert state["key"] == "working"


@pytest.mark.parametrize("width", [80, 60, 40])
def test_opencode_narrow_generic_current_turn_row_is_working(width):
    visible_text = "\n".join([
        "  ⠏ Thinking",
        "  Bui · provider/model | $0.00",
        "  ld in / $0.00 out per 1M tokens",
        "  ╹" + "▀" * max(20, width - 8),
        "   ■⬝⬝⬝⬝⬝⬝⬝ esc interrupt 444.3K ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text,
        pane_target=f"%generic-narrow-{width}",
        agent_kind="opencode",
    )

    assert state["key"] == "working"
    assert state["evidence_lines"] == ["⠏ Thinking"]


def test_opencode_narrow_edit_row_is_current_working_evidence():
    visible_text = "\n".join([
        "  ~ Editing files",
        "  Bui · provider/model | $0.00",
        "  ld in / $0.00 out per 1M tokens",
        "  ╹" + "▀" * 32,
        "   ■⬝⬝⬝⬝⬝⬝⬝ esc interrupt 444.3K ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text,
        pane_target="%edit-narrow",
        agent_kind="opencode",
    )

    assert state["key"] == "working"
    assert state["evidence_lines"] == ["~ Editing files"]


def test_opencode_narrow_done_counter_without_interrupt_is_idle():
    visible_text = "\n".join([
        "  Final answer",
        "  Bui · provider/model | $0.00",
        "  ld in / $0.00 out per 1M tokens",
        "  ╹" + "▀" * 52,
        "   444.3K ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text,
        pane_target="%done-narrow",
        agent_kind="opencode",
    )

    assert state["key"] == "idle"
    assert state["activity_source"] == "opencode-visible"


def test_opencode_completed_zephyrus_screen_with_large_blank_gap_is_idle():
    visible_text = "\n".join([
        "  + Thought: 20.1s",
        "  I'm powered by a Zephyrus 3 Ultra model (opencode/zephyrus-3-ultra-free).",
        "  ▣ Build · Zephyrus 3 Ultra Free · 1m 23s",
        *([""] * 24),
        "  ┃ Build · Zephyrus 3 Ultra Free OpenCode Zen",
        "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
        "   /home/tester ... 30.4K (3%) ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%4", agent_kind="opencode",
    )

    assert state["key"] == "idle"
    assert state["agent"] == "opencode"


def test_opencode_old_thinking_row_outside_split_footer_bound_is_idle():
    visible_text = "\n".join([
        "old output",
        "   ⠏ Thinking",
        "old output",
        "old output",
        "old output",
        "old output",
        "old output",
        "old output",
        "  ┃  Build · Zephyrus 3 Ultra Free OpenCode Zen",
        "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
        "   ■■■⬝⬝⬝⬝⬝⬝  esc interrupt  tab agents  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%4", agent_kind="opencode",
    )

    assert state["key"] == "working"
    assert state["activity_source"] == "opencode-visible"


def test_opencode_old_thinking_row_beyond_current_response_block_is_idle():
    visible_text = "\n".join([
        "old output",
        "   ⠏ Thinking",
        *([""] * 16),
        "     ▣ Build · Zephyrus 3 Ultra Free",
        *([""] * 24),
        "  ┃ Build · Zephyrus 3 Ultra Free OpenCode Zen",
        "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
        "   ■■■⬝⬝⬝⬝⬝⬝  esc interrupt  tab agents  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%4", agent_kind="opencode",
    )

    assert state["key"] == "working"
    assert state["activity_source"] == "opencode-visible"


def test_opencode_explicit_session_complete_footer_meter_is_working():
    visible_text = "\n".join([
        "  Build ·switchyard/openai/gpt-5.6-luna | $0.00 in / $0.00 out per 1M tokens Inference Service",
        "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
        "   ⬝⬝⬝⬝⬝⬝⬝⬝  esc interrupt                                                    317.1K  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text,
        pane_target="%1",
        agent_kind="opencode",
        opencode_session_id="ses_fb51b242dffeU7jSyiesbuvk75",
    )

    assert state["key"] == "working"
    assert state["activity_source"] == "opencode-visible"


def test_opencode_esc_to_interrupt_footer_is_working():
    visible_text = "\n".join([
        "  Build ·switchyard/openai/gpt-5.6-luna | $0.00-$0.00/1M",
        "  ╹" + "▀" * 72,
        "   ⬝⬝■■■■■■  Esc to interrupt  444.3K  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "working"
    assert state["activity_source"] == "opencode-visible"


def test_opencode_done_screen_is_idle_not_blocked():
    visible_text = "\n".join([
        "DONE",
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "▣ Build · Model default · 14.4s",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "idle"
    assert state["agent"] == "opencode"


def test_opencode_normal_idle_footer_is_idle():
    visible_text = "\n".join([
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "▣ Build · Model default · 14.4s",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "idle"


def test_opencode_active_build_meter_is_working():
    visible_text = "\n".join([
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "BUILD                       ⬝⬝■■■■■■  esc interrupt",
        "▣ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "working"


def test_opencode_dotted_active_meter_is_working():
    visible_text = "\n".join([
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "┃  BUILD ... ⬝⬝... esc interrupt",
        "▣ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "working"


def test_opencode_permission_card_is_blocked_without_question_semantics():
    visible_text = "\n".join([
        "╭────────────────────────────────────────────────────────────╮",
        "│ △ Permission required                                      │",
        "│ # Shell command                                             │",
        "│ $ true                                                      │",
        "│ Allow once Allow always Reject                              │",
        "╰────────────────────────────────────────────────────────────╯",
        "▣ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "blocked"
    assert state["text"] == "△ Permission required"
    assert "question_text" not in state
    assert "prompt_kind" not in state


def test_opencode_bounded_question_is_needs_input_without_treating_idle_composer_as_attention():
    question = "Which image should I inspect?"
    visible_text = "\n".join([
        "╭────────────────────────────────────────────────────────────╮",
        f"│ {question}                                      │",
        "│ 1. NASA                                                    │",
        "│ 2. Lenna                                                   │",
        "╰────────────────────────────────────────────────────────────╯",
        "▣ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "needs-input"
    assert state["question_text"] == question
    assert state["options"] == ["1. NASA", "2. Lenna"]
    assert prompt_detector.approval_prompt_state(visible_text)["visible"] is False


def test_opencode_question_text_without_choices_stays_idle():
    visible_text = "\n".join([
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "▣ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "idle"


def test_opencode_unboxed_permission_card_is_bounded_before_footer():
    visible_text = "\n".join([
        "△ Permission required",
        "# Shell command",
        "$ git status",
        "Allow once Allow always Reject",
        "▣ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "blocked"
    assert state["text"] == "△ Permission required"


def test_opencode_old_permission_text_without_a_current_card_is_not_blocked():
    visible_text = "\n".join([
        "old output: △ Permission required",
        "old output: # Shell command",
        "old output: $ git status",
        "old output: Allow once Allow always Reject",
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "▣ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "idle"


def test_opencode_old_exact_permission_card_above_newer_idle_composer_is_not_blocked():
    visible_text = "\n".join([
        "△ Permission required",
        "# Shell command",
        "$ git status",
        "Allow once Allow always Reject",
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "▣ Build · Model default · 14.4s",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "idle"


def test_opencode_visible_error_is_blocked_and_surfaces_error_line():
    visible_text = "\n".join([
        "▣ Build · Model default",
        "litellm.BadRequestError: string_above_max_length",
        "The request body exceeded the provider limit.",
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "┃ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "blocked"
    assert "BadRequestError" in state["text"]


def test_opencode_visible_error_after_current_build_row_is_blocked():
    visible_text = "\n".join([
        "▣ Build · Model default",
        "Error: provider returned HTTP 500",
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "┃ Build · Model default",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "blocked"
    assert state["text"] == "Error: provider returned HTTP 500"


def test_opencode_old_error_above_newer_idle_composer_is_not_blocked():
    visible_text = "\n".join([
        "old output: litellm.BadRequestError: string_above_max_length",
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "┃ Build · Model default · 14.4s",
        "BUILD                                                     ctrl+p cmd",
    ])

    state = prompt_detector.agent_screen_state(
        visible_text, pane_target="%opencode", agent_kind="opencode",
    )

    assert state["key"] == "idle"


def test_opencode_meter_requires_newest_bottom_state():
    stale_meter = "\n".join([
        "unrelated audit output",
        "   ⬝⬝⬝⬝⬝⬝⬝⬝  esc interrupt  606.2K  ctrl+p commands",
        "╭────────────────────────────────────────────────────────────╮",
        "│ Ask anything...                                            │",
        "╰────────────────────────────────────────────────────────────╯",
        "┃  Build · model",
        "  ctrl+p commands",
    ])

    state = prompt_detector.agent_screen_state(stale_meter, pane_target="%opencode", agent_kind="opencode")

    assert state["key"] == "idle"


PROMPT_CORPUS_INVENTORY, PROMPT_CORPUS_CASES = load_prompt_corpus()


def load_capture_harness_module():
    path = PROMPT_CORPUS_DIR / "capture_prompt_fixture.py"
    spec = importlib.util.spec_from_file_location("capture_prompt_fixture_for_test", path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def option_labels(options):
    return [str(option["label"]) for option in options]


def claude_bash_prompt_with_footer(*footer_lines):
    return "\n".join([
        "Bash command (unsandboxed)",
        "",
        "   echo one",
        "   Pause before continuing",
        "",
        " Permission rule Bash requires confirmation for this command.",
        "",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
        "",
        *footer_lines,
    ])


def test_auto_approve_tmux_reexports_detector_helpers():
    assert auto_approve_tmux.detect_prompt is prompt_detector.detect_prompt
    assert auto_approve_tmux.extract_command is prompt_detector.extract_command
    assert auto_approve_tmux.approval_prompt_state is prompt_detector.approval_prompt_state
    assert auto_approve_tmux.prompt_hash is prompt_detector.prompt_hash
    assert auto_approve_tmux.model_capacity_notice_visible is prompt_detector.model_capacity_notice_visible




def test_auto_approve_cli_state_keeps_normal_questions_out_of_approval_path():
    visible_text = "Which backend should I use?\n❯ 1. vSRV\n  2. QKServ"

    state, pane_text = auto_approve_tmux.classify_auto_approve_state("6", visible_text, prompt_source="pane")

    assert pane_text is None
    assert state.reason_code == "needs-input"
    assert state.attention_kind == "question"
    assert state.display["attention_label"] == "Question"
    assert state.approval["approval_visible"] is False


@pytest.mark.parametrize("retained_capacity_notice", [False, True])
def test_auto_approve_cli_once_sends_from_central_approval_state(monkeypatch, retained_capacity_notice):
    sent = []
    previous_sigint = signal.getsignal(signal.SIGINT)
    previous_sigterm = signal.getsignal(signal.SIGTERM)
    state = SimpleNamespace(
        prompt={
            "visible": True,
            "type": "bash",
            "yes_selected": True,
            "selected_option": 1,
            "hash": "hash-cli",
            "source": "pane",
            "command": "make test",
        },
        approval={
            "approval_visible": True,
            "approval_type": "bash",
            "approval_action": "option1",
            "selected_option": 1,
            "command": "make test",
            "prompt_hash": "hash-cli",
            "source": "pane",
        },
        screen={"key": "approval", "text": "Do you want to proceed?"},
        reason_code="approval",
    )

    monkeypatch.setattr(auto_approve_tmux.sys, "argv", ["auto_approve_tmux.py", "--once", "6"])
    monkeypatch.setattr(auto_approve_tmux, "resolve_targets", lambda _targets: ["6"])
    monkeypatch.setattr(auto_approve_tmux, "tmux_has_session", lambda _session: True)
    visible = "visible approval"
    if retained_capacity_notice:
        visible = "■ Selected model is at capacity. Please try a different model.\n" + visible
    monkeypatch.setattr(auto_approve_tmux, "tmux_capture_pane", lambda _target, visible_only=False: visible)
    monkeypatch.setattr(auto_approve_tmux, "classify_auto_approve_state", lambda _target, _visible, prompt_source="hybrid": (state, "make test"))
    monkeypatch.setattr(auto_approve_tmux, "standalone_bash_decision", lambda *_args, **_kwargs: {"action": "approve"})
    monkeypatch.setattr(auto_approve_tmux, "tmux_send_option", lambda target, option, selected_option=None: sent.append((target, option, selected_option)))
    monkeypatch.setattr(auto_approve_tmux.time, "sleep", lambda *_args: None)

    auto_approve_tmux.main()

    assert sent == [("6", 1, 1)]
    assert signal.getsignal(signal.SIGINT) is previous_sigint
    assert signal.getsignal(signal.SIGTERM) is previous_sigterm


def test_capture_prompt_fixture_harness_contract(monkeypatch, tmp_path):
    harness = load_capture_harness_module()

    assert (harness.DEFAULT_CAPTURE_COLS, harness.DEFAULT_CAPTURE_ROWS) == (200, 40)
    assert harness.parse_size("200x40") == (200, 40)
    assert harness.parse_size("120x40") == (120, 40)
    with pytest.raises(argparse.ArgumentTypeError):
        harness.parse_size("30x9")
    paths = harness.fixture_paths(tmp_path, "codex_sleep", [(80, 24), (120, 40)], version_slug="codex-cli-0.141.0", capture_date="20260620")
    assert [capture.name for _size, capture in paths] == ["codex_sleep_80x24__codex-cli-0.141.0_20260620.yaml", "codex_sleep_120x40__codex-cli-0.141.0_20260620.yaml"]
    sanitized = harness.sanitize_text(f"{Path.home()}/repo sk-abcdefghijklmnop user@example.com\n")
    assert "~/repo" in sanitized
    assert "<redacted-token>" in sanitized
    assert "<redacted-email>" in sanitized

    tmux_calls = []

    def fake_run_tmux(socket, args, timeout=10):
        tmux_calls.append((socket, args, timeout))
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(harness, "run_tmux", fake_run_tmux)
    target, launched_session = harness.launched_target(
        argparse.Namespace(
            launch_command="",
            launch_agent="codex",
            target=None,
            session="capture-codex",
            socket="/tmp/yolomux-capture.sock",
        ),
        "codex_sleep",
        (100, 30),
    )
    assert target == "capture-codex:"
    assert launched_session == "capture-codex"
    assert tmux_calls == [("/tmp/yolomux-capture.sock", ["new-session", "-d", "-s", "capture-codex", "-x", "100", "-y", "30", "codex"], 10)]

    waits = []
    tmux_calls.clear()

    def fake_wait_for_text(target, needles, timeout, include_scrollback, socket=""):
        waits.append((target, tuple(needles), timeout, include_scrollback, socket))
        return "ready"

    monkeypatch.setattr(harness, "wait_for_text", fake_wait_for_text)
    harness.drive_prompt(
        argparse.Namespace(
            ready_text=["›"],
            send_line=["sleep 10"],
            wait_text=["Would you like to run the following command?"],
            timeout=12,
            include_scrollback=False,
            socket="/tmp/yolomux-capture.sock",
        ),
        "capture-codex:",
    )
    assert waits == [
        ("capture-codex:", ("›",), 12, False, "/tmp/yolomux-capture.sock"),
        ("capture-codex:", ("Would you like to run the following command?",), 12, False, "/tmp/yolomux-capture.sock"),
    ]
    assert tmux_calls == [("/tmp/yolomux-capture.sock", ["send-keys", "-t", "capture-codex:", "sleep 10", "Enter"], 10)]


def test_capture_prompt_fixture_redacts_all_emitted_metadata_without_truncating_capture():
    harness = load_capture_harness_module()
    metadata = {
        "send_lines": ["echo token=fixture-credential-value"],
        "launch_command": "runner --header 'Authorization: Bearer fixture-bearer-value'",
        "cursor": {"current_command": "password=fixture-password-value", "x": 4},
        "raw_capture": "visible row\n" * 500,
        "width": 120,
        "command": "echo Authorization: Bearer fixture-only",
        "cookie_command": "echo Cookie: session=fixture-cookie",
        "api_key": "fixture-structured-secret",
    }
    emitted = harness.dump_fixture_yaml(metadata)
    assert all(secret not in emitted for secret in ("fixture-credential-value", "fixture-bearer-value", "fixture-password-value", "fixture-only", "fixture-cookie", "fixture-structured-secret"))
    retained = yaml.safe_load(emitted)
    assert retained["raw_capture"] == metadata["raw_capture"]
    assert retained["cursor"]["x"] == 4 and retained["width"] == 120
    assert all(isinstance(retained[key], str) for key in ("command", "cookie_command", "api_key"))


@pytest.mark.parametrize("configured,cli", [(False, False), (True, False), (False, True), (True, True)])
def test_auto_approve_cli_capacity_once_respects_both_dry_run_inputs(monkeypatch, configured, cli):
    sent = []
    argv = ["auto_approve_tmux.py", "--once", "6"] + (["--dry-run"] if cli else [])
    state = SimpleNamespace(prompt={}, approval={}, screen={}, reason_code="ready")
    monkeypatch.setattr(auto_approve_tmux.sys, "argv", argv)
    monkeypatch.setattr(auto_approve_tmux, "resolve_targets", lambda _targets: ["6"])
    monkeypatch.setattr(auto_approve_tmux, "tmux_has_session", lambda _session: True)
    monkeypatch.setattr(auto_approve_tmux, "tmux_capture_pane", lambda *args, **kwargs: "■ Selected model is at capacity. Please try a different model.")
    monkeypatch.setattr(auto_approve_tmux, "classify_auto_approve_state", lambda *args, **kwargs: (state, ""))
    monkeypatch.setattr(auto_approve_tmux.yolo_rules, "yolo_settings", lambda: {"dry_run": configured})
    def send(target, text, **kwargs):
        sent.append((target, text, kwargs))
        return auto_approve_tmux.AgentTuiSendResult(ok=True, sent=True)
    monkeypatch.setattr(auto_approve_tmux, "send_prompt", send)
    auto_approve_tmux.main()
    assert sent == ([] if configured or cli else [("6", "continue", {"clear_existing": False})])


def test_auto_approve_cli_capacity_recovers_after_preferences_dry_run_is_disabled(monkeypatch):
    sent = []
    settings = iter([True, False])
    state = SimpleNamespace(prompt={}, approval={}, screen={}, reason_code="ready")
    monkeypatch.setattr(auto_approve_tmux.sys, "argv", ["auto_approve_tmux.py", "6"])
    monkeypatch.setattr(auto_approve_tmux, "resolve_targets", lambda _targets: ["6"])
    monkeypatch.setattr(auto_approve_tmux, "tmux_has_session", lambda _session: True)
    monkeypatch.setattr(auto_approve_tmux, "tmux_capture_pane", lambda *args, **kwargs: "■ Selected model is at capacity. Please try a different model.")
    monkeypatch.setattr(auto_approve_tmux, "classify_auto_approve_state", lambda *args, **kwargs: (state, ""))
    monkeypatch.setattr(auto_approve_tmux.yolo_rules, "yolo_settings", lambda: {"dry_run": next(settings)})
    monkeypatch.setattr(auto_approve_tmux.time, "sleep", lambda *_args: None)
    monkeypatch.setattr(auto_approve_tmux.signal, "signal", lambda *_args: None)
    def send(target, text, **kwargs):
        sent.append((target, text, kwargs))
        raise RuntimeError("test observed recovery")
    monkeypatch.setattr(auto_approve_tmux, "send_prompt", send)
    with pytest.raises(RuntimeError, match="test observed recovery"):
        auto_approve_tmux.main()
    assert sent == [("6", "continue", {"clear_existing": False})]


def test_standalone_bash_decision_fails_closed_without_extracted_command(monkeypatch):
    def unexpected_evaluate(*_args, **_kwargs):
        raise AssertionError("missing commands must not fall through to rule evaluation")

    monkeypatch.setattr(auto_approve_tmux.yolo_rules, "evaluate", unexpected_evaluate)

    decision = auto_approve_tmux.standalone_bash_decision(None, "6")

    assert decision["action"] == "ask"
    assert decision["command_missing"] is True
    assert decision["rule_name"] == "command extraction failed"


def test_standalone_bash_decision_uses_yolo_rule_engine(monkeypatch):
    calls = []

    def fake_evaluate(cmd, prompt_type="bash", agent="", session="", dangerously_yolo=False):
        calls.append((cmd, prompt_type, agent, session, dangerously_yolo))
        return {
            "action": "notify",
            "rule_name": "custom default",
            "risk": "unknown",
            "source": "file",
            "path": "/tmp/yolo-rules.yaml",
        }

    monkeypatch.setattr(auto_approve_tmux.yolo_rules, "evaluate", fake_evaluate)

    decision = auto_approve_tmux.standalone_bash_decision("python3 script.py", "6")

    assert calls == [("python3 script.py", "bash", "", "6", False)]
    assert decision["action"] == "notify"
    assert decision["rule_name"] == "custom default"
    assert decision["command_missing"] is False


def test_hybrid_approval_prompt_state_uses_recent_transcript_when_pane_header_is_missing(monkeypatch, tmp_path):
    transcript = tmp_path / "claude.jsonl"
    transcript.write_text(
        json.dumps({
            "type": "assistant",
            "message": {
                "role": "assistant",
                "content": [{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "make test"}}],
            },
        }) + "\n",
        encoding="utf-8",
    )
    info = SessionInfo(
        session="6",
        panes=[],
        selected_pane=None,
        agents=[
            AgentInfo(
                session="6",
                kind="claude",
                pid=123,
                pane_target="6:0.0",
                command="claude",
                cwd=None,
                status=None,
                session_id="session-6",
                transcript=str(transcript),
                error=None,
            )
        ],
    )
    monkeypatch.setattr(approvals, "discover_sessions", lambda sessions: ({"6": info}, []))

    state = auto_approve_tmux.hybrid_approval_prompt_state("6", "❯ 1. Yes\n  2. No")

    assert state["visible"] is True
    assert state["source"] == "transcript"
    assert state["type"] == "bash"
    assert state["command"] == "make test"
    assert state["selected_option"] == 1


def test_hybrid_approval_prompt_state_does_not_use_transcript_without_visible_selector(monkeypatch, tmp_path):
    transcript = tmp_path / "claude.jsonl"
    transcript.write_text(
        json.dumps({
            "type": "assistant",
            "message": {
                "role": "assistant",
                "content": [{"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "make test"}}],
            },
        }) + "\n",
        encoding="utf-8",
    )
    info = SessionInfo(
        session="6",
        panes=[],
        selected_pane=None,
        agents=[
            AgentInfo(
                session="6",
                kind="claude",
                pid=123,
                pane_target="6:0.0",
                command="claude",
                cwd=None,
                status=None,
                session_id="session-6",
                transcript=str(transcript),
                error=None,
            )
        ],
    )
    monkeypatch.setattr(approvals, "discover_sessions", lambda sessions: ({"6": info}, []))

    state = auto_approve_tmux.hybrid_approval_prompt_state("6", "agent is thinking")

    assert state["visible"] is False
    assert state["type"] == ""
    assert "no visible selectable prompt" in state["reason"]


def test_extract_command_rejoins_wrapped_codex_command():
    visible_text = "\n".join([
        "  Would you like to run the following command?",
        "",
        "  Reason: Verify the persisted YOmux settings file now defaults",
        "  the editor font size to 13.",
        "",
        '  $ python3 -c "from tools.workspace.settings import settings_payload;',
        '  print(settings_payload()[\'settings\'][\'appearance\'][\'editor_font_size\'])"',
        "",
        "› 1. Yes, proceed (y)",
        "  2. No, and tell Codex what to do differently (esc)",
        "",
        "  Press enter to confirm or esc to cancel",
    ])

    assert prompt_detector.extract_command(visible_text) == (
        'python3 -c "from tools.workspace.settings import settings_payload; '
        'print(settings_payload()[\'settings\'][\'appearance\'][\'editor_font_size\'])"'
    )


def test_extract_command_does_not_truncate_at_a_safe_complete_prefix():
    # #61: `git push origin main` parses shlex-complete, but the dangerous tail wraps onto the next
    # visual line — the FULL joined command must be classified, not the safe-looking prefix.
    visible_text = "\n".join([
        "  Would you like to run the following command?",
        "  Reason: push the branch",
        "  $ git push origin main",
        "    --force-with-lease --no-verify",
        "› 1. Yes, proceed (y)",
        "  2. No, and tell Codex what to do differently (esc)",
        "  Press enter to confirm or esc to cancel",
    ])
    assert prompt_detector.extract_command(visible_text) == "git push origin main --force-with-lease --no-verify"


def test_extract_command_returns_none_when_codex_block_has_no_selector():
    # #61: a capture that ends WITHOUT the selector may be truncated mid-command, so it is treated as
    # incomplete (None) and the caller falls to `ask` instead of trusting a prefix.
    visible_text = "\n".join([
        "  Would you like to run the following command?",
        "  Reason: clean up",
        "  $ rm -rf /tmp/build && curl http://example",
    ])
    assert prompt_detector.extract_command(visible_text) is None


def test_extract_command_anchors_to_bash_call_arg_not_prose():
    # anchor to the ● Bash(...) arg — never fold the description prose into the command.
    visible_text = "\n".join([
        "● Bash(git status --short)",
        "  Show the working tree status so we can decide what to commit next and keep the repo tidy",
        " Permission rule Bash requires confirmation for this command.",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
    ])
    assert prompt_detector.extract_command(visible_text) == "git status --short"


def test_extract_command_does_not_cross_separator_into_prior_step():
    # the LIVE Claude prompt shows the command in the box with NO `● Bash()` (that renders only
    # after approval). The `● Bash()` anchor search must be bounded to the current block so it does not
    # walk past the `─────` separator and return the PREVIOUS step's (stale, safe-looking) command.
    visible_text = "\n".join([
        "● Bash(chmod +x scripts/deploy.sh)",
        "  ⎿  ok",
        "● Done.",
        "──────────────────────────────────────────────",
        " Bash command (unsandboxed)",
        "",
        "   cp -r src/ dist/",
        "   [3/10] Copy sources into dist/",
        "",
        " Permission rule Bash requires confirmation for this command.",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
    ])
    cmd = prompt_detector.extract_command(visible_text)
    assert cmd is not None and cmd.startswith("cp -r src/ dist/")
    assert "chmod" not in cmd


def test_extract_command_does_not_fold_long_description_prose():
    # a long description line (no shell metacharacters) is NOT folded into the command.
    visible_text = "\n".join([
        "Bash command",
        "",
        "   rm -rf /tmp/build",
        "   This removes the build directory and triggers a clean rebuild from scratch every time now",
        "",
        " Permission rule Bash requires confirmation for this command.",
        " Do you want to proceed?",
        " ❯ 1. Yes",
    ])
    assert prompt_detector.extract_command(visible_text) == "rm -rf /tmp/build"


# Fixtures transcribed verbatim from DOIT.3.md "Captured shapes" — the EXACT mock renders
# (mock Claude 2-option, mock Codex 3-option), including the leading `● Mock build script` status line,
# the box-border `────` rule, the `›` (U+203A) selector glyph, and the `[i/N]` step marker. These pin
# the auto-approve contract so a future mock-UI change fails the test instead of silently breaking it.
MOCK_CLAUDE_YESNO_PROMPT = "\n".join([
    "● Mock build script — 10 steps, each needs Yes/No.",
    "────────────────────────────",
    " Bash command (unsandboxed)",
    "",
    "   mkdir -p build/output",
    "   [1/10] Create the build output directory",
    "",
    " Permission rule Bash requires confirmation for this command.",
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    "",
    " Esc to cancel",
])

MOCK_CODEX_YESNO_PROMPT = "\n".join([
    "● Mock build script — 10 steps, each needs Yes/No.",
    "────────────────────────────",
    "◦ Running mkdir -p build/output",
    "",
    "",
    "  Would you like to run the following command?",
    "",
    "  $ mkdir -p build/output",
    "",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for commands that start with `mkdir -p` (p)",
    "  3. No, and tell Codex what to do differently (esc)",
    "",
    "  Press enter to confirm or esc to cancel",
])


def test_prompt_corpus_inventory_declares_required_families():
    fixture_families = {case["family"] for case in PROMPT_CORPUS_CASES}
    gap_families = {gap["family"] for gap in PROMPT_CORPUS_INVENTORY["gaps"]}

    assert set(PROMPT_CORPUS_INVENTORY["required_families"]) <= fixture_families | gap_families
    assert {source["url"] for source in PROMPT_CORPUS_INVENTORY["sources"]}
    assert (PROMPT_CORPUS_DIR / PROMPT_CORPUS_INVENTORY["capture_harness"]).exists()


def test_prompt_corpus_live_capture_targets_are_actionable():
    fixtures_by_family: dict[str, list[dict[str, object]]] = {}
    for fixture in PROMPT_CORPUS_INVENTORY["fixtures"]:
        fixtures_by_family.setdefault(fixture["family"], []).append(fixture)

    targets = PROMPT_CORPUS_INVENTORY["live_capture_targets"]
    assert targets
    for target in targets:
        family = target["family"]
        current_fixture = target["current_fixture"]
        assert target["agent"] in {"claude", "codex"}
        assert family in fixtures_by_family
        assert str(current_fixture).startswith("synthetic/")
        assert (PROMPT_CORPUS_DIR / current_fixture).exists()
        assert any(fixture["file"] == current_fixture for fixture in fixtures_by_family[family])
        assert target["why_currently_synthetic"]
        assert target["capture_when"]


def test_prompt_corpus_parity_groups_reference_existing_fixtures():
    groups = PROMPT_CORPUS_INVENTORY["parity_groups"]
    assert groups
    grouped_capture_files = set()
    for group in groups:
        fixtures = group["fixtures"]
        assert fixtures
        agents = {fixture["agent"] for fixture in fixtures}
        if group["status"] == "covered-by-both":
            assert {"claude", "codex"} <= agents
        for fixture in fixtures:
            path = PROMPT_CORPUS_DIR / fixture["file"]
            assert path.exists()
            data = PROMPT_CORPUS.load(path)
            assert data["agent"] == fixture["agent"]
            assert (data.get("case_name") or data.get("fixture_scenario")) == fixture["case_name"]
            if fixture["file"].startswith("captures/"):
                assert "expected_promoted" in data
                grouped_capture_files.add(fixture["file"].removeprefix("captures/"))

    capture_inventory = PROMPT_CORPUS.load(PROMPT_CORPUS_DIR / "captures" / "inventory.yaml")
    promoted_capture_files = {fixture["file"] for fixture in capture_inventory["fixtures"]}
    actual_capture_files = {path.name for path in (PROMPT_CORPUS_DIR / "captures").glob("*.yaml") if path.name != "inventory.yaml"}
    root_capture_files = {Path(fixture["file"]).name for fixture in PROMPT_CORPUS_INVENTORY["fixtures"] if str(fixture["file"]).startswith("captures/")}
    assert promoted_capture_files == actual_capture_files
    assert root_capture_files <= promoted_capture_files
    assert promoted_capture_files <= grouped_capture_files


@pytest.mark.parametrize("case", PROMPT_CORPUS_CASES, ids=lambda case: case["id"])
def test_prompt_corpus_cases_classify_with_structured_evidence(case):
    text = case["text"]
    expected = case["expected"]

    prompt = prompt_detector.approval_prompt_state(text, text)
    screen = prompt_detector.agent_screen_state(text)

    assert prompt["visible"] is expected["approval_visible"]
    assert screen["key"] == expected["screen_key"]

    if expected["ask"]:
        payload = prompt if expected["approval_visible"] else screen
        assert payload["agent"] == expected["agent"]
        assert payload["prompt_kind"] == expected["prompt_kind"]
        assert payload["question_text"] == expected["question_text"]
        assert payload["command"] == expected["command"]
        assert payload["selected_option"] == expected["selected_option"]
        assert option_labels(payload["options"]) == expected["option_labels"]
        assert float(payload["confidence"]) >= expected["confidence_min"]
        assert payload["evidence_lines"], case["id"]
        assert payload.get("hash") or payload.get("prompt_hash")

        if expected["approval_visible"]:
            assert prompt["type"] == expected["prompt_type"]
            assert prompt["yes_selected"] is expected["yes_selected"]
            assert prompt["action"] == expected["action"]
            assert prompt["negative_reason"] == ""
        else:
            assert prompt["type"] == ""
            assert prompt["action"] is None
        return

    assert prompt["visible"] is False
    assert prompt["action"] is None
    assert prompt["command"] is None
    assert prompt["options"] == []
    negative_reason = str(prompt.get("negative_reason") or screen.get("negative_reason") or "")
    assert expected["negative_reason_contains"] in negative_reason


def test_mock_claude_yesno_extract_command_drops_step_marker():
    # Y3: the `[1/10] <description>` line is DESCRIPTION prose, not the command. Before the fix the `/`
    # in `[1/10]` matched _CMD_CHARS and the whole line folded into the command
    # ("mkdir -p build/output [1/10] Create the build output directory"), skewing classification.
    assert prompt_detector.extract_command(MOCK_CLAUDE_YESNO_PROMPT) == "mkdir -p build/output"


def test_mock_claude_yesno_approve_targets_option_1():
    # Y5/Y6: the mock Claude yesno render is a live bash prompt with `1. Yes` selected by `›`.
    state = prompt_detector.approval_prompt_state(MOCK_CLAUDE_YESNO_PROMPT, MOCK_CLAUDE_YESNO_PROMPT)
    assert state["visible"] is True
    assert state["type"] == "bash"
    assert state["yes_selected"] is True
    assert state["selected_option"] == 1
    assert state["action"] == "option1"
    assert state["command"] == "mkdir -p build/output"


def test_mock_codex_yesno_extract_command_drops_reason_and_step_marker():
    # Y8: the `$ `-prefixed command is the only command; the `◦ Running ...` line is chrome.
    assert prompt_detector.extract_command(MOCK_CODEX_YESNO_PROMPT) == "mkdir -p build/output"


def test_mock_codex_3_option_approve_targets_option_1_yes():
    # Y8: Codex offers `1. Yes, proceed` / `2. Yes, and don't ask again ...` / `3. No ...`. `No` is option 3, NOT 2.
    # The approve action MUST target the `›`-selected `1. Yes` and never assume "2 == No" or exactly two
    # options. The option-2 "don't ask again" prefix (`mkdir -p`) is NOT a generic recurring prefix, so
    # it stays at option 1.
    state = prompt_detector.approval_prompt_state(MOCK_CODEX_YESNO_PROMPT, MOCK_CODEX_YESNO_PROMPT)
    assert state["visible"] is True
    assert state["type"] == "bash"
    assert state["yes_selected"] is True
    assert state["selected_option"] == 1
    assert state["action"] == "option1"
    assert prompt_detector.action_for_bash_prompt(MOCK_CODEX_YESNO_PROMPT) == "option1"




@pytest.mark.parametrize("glyph", ["❯", "›", ">"])
@pytest.mark.parametrize("prompt", [MOCK_CLAUDE_YESNO_PROMPT, MOCK_CODEX_YESNO_PROMPT])
def test_selector_glyph_agnostic_detection(prompt, glyph):
    # Detection must NOT depend on which selector glyph the agent renders. Real Claude uses ❯, real
    # Codex uses ›, and `>` is the plain-ASCII fallback — all three must resolve identically to the
    # `1. Yes` option with the bare command. (The mock glyph is cosmetic; this is the durable guarantee.)
    text = prompt.replace("❯", glyph).replace("›", glyph)
    assert prompt_detector.detect_prompt(text) == "bash"
    assert prompt_detector.action_for_bash_prompt(text) == "option1"
    assert prompt_detector.selected_prompt_option(text) == 1
    assert prompt_detector.extract_command(text) == "mkdir -p build/output"


def test_approval_prompt_ignores_exact_claude_ctrl_b_footer():
    visible_text = claude_bash_prompt_with_footer(
        " Esc to cancel · Tab to amend · ctrl+e to explain",
        " (ctrl+b to run in background)",
    )

    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is False
    state = prompt_detector.approval_prompt_state(visible_text)
    assert state["visible"] is True
    assert state["type"] == "bash"


def test_approval_prompt_ignores_multi_key_parenthetical_footer():
    # a footer hint with one-or-more keys plus a parenthetical — e.g.
    # "(ctrl+b ctrl+b (twice) to run in background)" — must read as a footer (not later activity), so the
    # live approval prompt is still detected and auto-approvable.
    visible_text = claude_bash_prompt_with_footer(
        " Esc to cancel · Tab to amend · ctrl+e to explain",
        " (ctrl+b ctrl+b (twice) to run in background)",
    )
    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is False
    state = prompt_detector.agent_screen_state(visible_text)
    assert state["key"] == "approval"
    assert "Do you want to proceed?" in state["text"]
    # Sanity: a real command sentence ending in "to <verb>" is NOT swallowed as a footer.
    assert prompt_detector._FOOTER_HINT_PART_RE.match("rm -rf / to delete everything") is None


def test_approval_prompt_ignores_dot_separated_ctrl_hint_cluster():
    visible_text = claude_bash_prompt_with_footer(
        " Esc to cancel · Tab to amend · ctrl+e to explain",
        " ctrl+b to run in background. ctrl+t to hide tasks",
    )

    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is False
    assert prompt_detector.approval_prompt_state(visible_text)["visible"] is True


def test_approval_prompt_fires_with_ctrl_t_task_list_below_prompt():
    # Ctrl-T renders the todo overlay BELOW the prompt footer (header + items + "+N pending" + boxed
    # input). The whole block is chrome under a LIVE prompt; it must not read as "later activity" or
    # the prompt looks dismissed and auto-approve never fires (image 090).
    visible_text = claude_bash_prompt_with_footer(
        " Esc to cancel · Tab to amend · ctrl+e to explain",
        " ctrl+b to run in background · ctrl+t to hide tasks",
        " 11 tasks (0 done, 1 in progress, 10 open)",
        "   First task description that wraps onto",
        "   a second continuation line",
        "   Second task",
        "   +6 pending",
        " │ > │",
    )

    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is False
    assert prompt_detector.detect_prompt(visible_text) == "bash"
    assert prompt_detector.selected_prompt_option(visible_text) == 1
    state = prompt_detector.approval_prompt_state(visible_text, visible_text)
    assert state["visible"] is True
    assert state["type"] == "bash"
    assert state["yes_selected"] is True
    assert state["action"] == "option1"


def test_task_list_header_break_does_not_mask_real_dismissal_above_it():
    # REGRESSION GUARD: genuine agent output (● bullet / ⎿ result) ABOVE a later task list must still
    # mark the prompt dismissed — the header break only short-circuits chrome between footer and header.
    visible_text = "\n".join([
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
        " Esc to cancel · Tab to amend · ctrl+e to explain",
        " ● Ran the command and moved on",
        "   ⎿  output line",
        " 3 tasks (1 done, 0 in progress, 2 open)",
        "   Later task",
    ])

    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is True
    assert prompt_detector.approval_prompt_state(visible_text)["visible"] is False


def test_claude_no_caret_prompt_is_not_treated_as_selected():
    # a prompt with NO selector glyph (nothing highlighted — e.g. a redraw frame) must NOT
    # be auto-confirmed from a positional "option 1 is Yes" guess. A send requires a visible ❯/›/box.
    visible_text = claude_bash_prompt_with_footer(
        " Esc to cancel · Tab to amend · ctrl+e to explain",
    ).replace(" ❯ 1. Yes", "   1. Yes")

    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is False
    assert prompt_detector.yes_is_selected(visible_text) is False
    assert prompt_detector.selected_prompt_option(visible_text) == 0
    assert prompt_detector.approval_prompt_state(visible_text)["yes_selected"] is False


def test_claude_no_caret_prompt_does_not_default_when_stale():
    visible_text = "\n".join([
        claude_bash_prompt_with_footer(
            " Esc to cancel · Tab to amend · ctrl+e to explain",
        ).replace(" ❯ 1. Yes", "   1. Yes"),
        "● User approved Claude's request",
        "● Bash(echo one)",
        "  ⎿  ok",
        "",
        "❯ ",
    ])

    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is True
    assert prompt_detector.yes_is_selected(visible_text) is False
    assert prompt_detector.approval_prompt_state(visible_text)["visible"] is False


def test_approval_prompt_detects_activity_after_claude_ctrl_b_footer():
    visible_text = "\n".join([
        claude_bash_prompt_with_footer(
            " Esc to cancel · Tab to amend · ctrl+e to explain",
            " (ctrl+b to run in background)",
        ),
        "● User approved Claude's request",
        "● Bash(echo one)",
        "  ⎿  ok",
        "",
        "❯ ",
    ])

    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is True
    assert prompt_detector.approval_prompt_state(visible_text)["visible"] is False


VISIBLE_AGENT_WORKING_CASES = [
    pytest.param("◦ Working (1m 21s • esc to interrupt)\n", True, "working", id="codex-circle-working-footer"),
    pytest.param("• Working (6m 38s • esc to interrupt)\n", True, "working", id="codex-bullet-working-footer"),
    pytest.param("◦ Reviewing files (24s • esc to interrupt)\n", True, "working", id="codex-esc-to-interrupt-no-working-word"),
    pytest.param(
        "\n".join([
            "● Failed (exit 1) python3 - <<'PY' …",
            "  ⎿ StopIteration",
            "◦ Compacting context (9s • esc to interrupt) · 1 background terminal running · /ps to view · /s…",
            "  └ Making room to continue.",
            "  └ Tip: Type / to open the command popup; Tab autocompletes slash commands.",
            "› Ask Codex to do anything",
            "GPT-6-Luna high · ~/dev/parser-toolkits · Approve append-only case ad… Goal achieved (4h 2m)",
        ]),
        True,
        "working",
        id="codex-compacting-context-working-without-working-label",
    ),
    pytest.param(
        "\n".join([
            "○ Working (4m 09s • esc to interrupt)",
            "",
            "› Implement {feature}",
            "",
            "  gpt-5.5 xhigh · ~",
        ]),
        True,
        "working",
        id="codex-working-with-input-prompt-below",
    ),
    pytest.param(
        "\n".join([
            "○ Working (4m 46s • esc to interrupt)",
            "",
            "• Queued follow-up inputs",
            "↳ when dumping the fixture, no need to print duplicate info like this: file:",
            "  bypass_mode_no_approval__generic-agent-synthetic_20260620.yaml",
            "  shift + ← edit last queued message",
            "",
            "› Use /skills to list available skills",
            "",
            "  gpt-5.5 xhigh · ~/yolomux.dev8002              Goal achieved (1h 50m)",
        ]),
        True,
        "working",
        id="codex-goal-achieved-queued-followup",
    ),
    pytest.param(
        "\n".join([
            "• Wrote it to /tmp/DOIT.optimize_slow_api_calls.md.",
            "",
            "────────────────────────────────────────────────────────────────",
            "",
            "› Find and fix a bug in @filename",
            "",
            "  gpt-5.5 xhigh · ~                                      Goal achieved (3m)",
        ]),
        False,
        "idle",
        id="codex-goal-achieved-with-idle-composer",
    ),
    pytest.param(
        "\n".join([
            "○ Working (33m 05s · esc to interrupt)",
            "╭────────────────────────────────────────────╮",
            "│ Use /skills to list available skills       │",
            "│ >                                          │",
            "╰────────────────────────────────────────────╯",
            "gpt-5.5 xhigh   ~/yolomux.dev2",
        ]),
        True,
        "working",
        id="codex-working-with-bottom-composer-and-model-status",
    ),
    pytest.param(
        "✱ Imagining… (4s · ↓ 98 tokens)\n  ⎿  Tip: Connect Claude to your IDE · /ide\n",
        True,
        "working",
        id="claude-random-status-imagining",
    ),
    pytest.param("✦ Comboublahblah… (7s · ↓ 123 tokens)\n", True, "working", id="claude-random-status-combo"),
    pytest.param("✳ Doodooshit… (1m 2s · ↓ 1.2k tokens)\n", True, "working", id="claude-random-status-doodoo"),
    pytest.param("☉ Refactoring... (2.3s · ↑ 13 tokens · high effort)\n", True, "working", id="claude-random-status-refactor"),
    pytest.param(
        "\n".join([
            "✶ Thinking… (1s · ↑ 26.9k tokens · esc to interrupt)",
            "100% context used",
            "▶▶ bypass permissions on · 1 shell · esc to interrupt",
        ]),
        True,
        "working",
        id="claude-context-used-status-line",
    ),
    pytest.param(
        "\n".join([
            "✶ Compacting conversation… (11m 14s · ↑ 28.6k tokens)",
            "  ⎿ Tip: /loop runs any prompt on a recurring schedule.",
            "                                      100% context used",
            "──────────────────────── Check ABC-2310 status ──",
            "❯",
            "────────────────────────────────────────────────",
            "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents · PR #93 · esc to interrupt",
        ]),
        True,
        "working",
        id="claude-compacting-spinner-with-composer-title",
    ),
    pytest.param(
        "\n".join([
            "⠿ Running 2 agents…",
            "  ├ Verify detector fixtures · 14 tool uses · 31.2k tokens",
            "  └ Check current Claude pane state · 23 tool uses · 77.5k tokens",
            "",
            "(ctrl+b to run in background)",
        ]),
        True,
        "working",
        id="claude-multi-agent-header",
    ),
    pytest.param(
        "\n".join([
            "● Lollygagging… (2m 1s · ↓ 8.0k tokens · thinking with xhigh effort)",
            "",
            "╭────────────────────────────────────────────╮",
            "│ >                                          │",
            "╰────────────────────────────────────────────╯",
            "⏺ xhigh /effort",
            "▶▶ bypass permissions on · 1 shell · esc to interrupt",
        ]),
        True,
        "working",
        id="claude-boxed-input-chrome-below-spinner",
    ),
    pytest.param(
        "\n".join([
            "● Updated 3 files and finished the task.",
            "",
            "╭────────────────────────────────────────────╮",
            "│ >                                          │",
            "╰────────────────────────────────────────────╯",
            "▶▶ bypass permissions on · 1 shell",
        ]),
        False,
        None,
        id="finished-agent-without-live-spinner",
    ),
    pytest.param(
        "\n".join([
            "● Honking… (1m 12s · ↓ 5.8k tokens)",
            "",
            "● main  Fix preferences focus  ↑/↓ to select · Enter to view",
            "○ Explore  Check current pane  47s",
            "● xhigh /effort",
        ]),
        True,
        "working",
        id="claude-work-queue-below-spinner",
    ),
    pytest.param(
        "\n".join([
            "╭────────────────────────────────────────────╮",
            "│ >                                          │",
            "╰────────────────────────────────────────────╯",
            "⏺ xhigh /effort",
        ]),
        False,
        "idle",
        id="boxed-input-chrome-without-working-line",
    ),
    pytest.param(
        "\n".join([
            "  Then sleep 10 approval should show:",
            "",
            "  • Working (10s • esc to interrupt)",
            "",
            "  with Working animated in the real TTY.",
            "",
            "› Explain this codebase",
            "",
            "  gpt-5.5 xhigh · ~",
        ]),
        False,
        "idle",
        id="stale-example-above-prompt",
    ),
    pytest.param("  esc to interrupt · ctrl+t to hide tasks\n", False, None, id="non-parenthesized-footer-hint"),
    pytest.param(
        "◦ Working (1m 21s • esc to interrupt)\n"
        "  □ Pending task one\n"
        "  ✓ Done task two\n"
        "  ✗ Failed task three\n"
        "  ◯ Another pending\n",
        True,
        "working",
        id="unicode-task-glyphs",
    ),
    pytest.param(
        "○ Working (4m 09s • esc to interrupt)\nuser@host$ echo done\n",
        False,
        None,
        id="working-line-with-real-shell-prompt-below-is-stale",
    ),
    pytest.param(
        "\n".join([
            "Working (12m 56s · esc to interrupt)",
            "",
            "› Write tests for @filename",
            "",
            "  gpt-5.5 xhigh · ~/yolomux.dev1 Goal achieved (42.1k tokens)",
        ]),
        True,
        "working",
        id="codex-bare-working-row-above-composer",
    ),
    pytest.param(
        "\n".join([
            "✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)",
            "Tip: Connect Claude to your IDE · /ide",
            "──────────────────────────────────────────────",
            "╭────────────────────────────────────────────╮",
            "│ >                                          │",
            "╰────────────────────────────────────────────╯",
            "⏺ xhigh /effort",
        ]),
        True,
        "working",
        id="claude-counter-tip-and-idle-composer",
    ),
    pytest.param(
        PROMPT_CORPUS.visible_text(PROMPT_CORPUS_DIR / "captures/working_labelled_composer__claude-code-2.1.198_20260701.yaml"),
        True,
        "working",
        id="claude-session-1-working-with-labelled-composer-border",
    ),
    pytest.param(
        "\n".join([
            ". Tomfoolering… (10m 35s · ↓ 55.4K tokens)",
            "Tip: /ultrareview runs a deep, multi-agent review of your changes",
            "──────────────────────────────────────────────",
            "╭────────────────────────────────────────────╮",
            "│ >                                          │",
            "╰────────────────────────────────────────────╯",
            "▶▶ auto mode on · ctrl+b ctrl+b (twice) to run in background",
            "○general-purpose Audit yoagent streaming DOIT 2m 30s · ↓ 59.7K tokens",
        ]),
        True,
        "working",
        id="claude-dot-counter-footer-and-background-agent",
    ),
    pytest.param(
        "\n".join([
            "· Tomfoolering… (12m 49s · ↑ 64.3k tokens)",
            "Tip: /ultrareview runs a deep, multi-agent review of your changes — available in Claude for Enterprise · Learn more",
            "╭────────────────────────────────────────────╮",
            "│ >                                          │",
            "╰────────────────────────────────────────────╯",
        ]),
        True,
        "working",
        id="claude-middle-dot-up-token-tip",
    ),
    pytest.param(
        "\n".join([
            "✱ Tomfoolering... (6m 34s · ↓ 30.1k tokens · still thinking with xhigh effort)",
            "✳ Wobbleflorping… (2m 01s · ↓ 8.4K tokens)",
            "☉ Any status words here... (24s · ↑ 13 tokens · high effort)",
        ]),
        True,
        "working",
        id="claude-arbitrary-status-counter-text",
    ),
]


@pytest.mark.parametrize("visible_text, expected_working, expected_key", VISIBLE_AGENT_WORKING_CASES)
def test_visible_agent_working_cases(visible_text, expected_working, expected_key):
    assert prompt_detector.visible_agent_working(visible_text) is expected_working
    if expected_key is not None:
        assert prompt_detector.agent_screen_state(visible_text)["key"] == expected_key


@pytest.mark.parametrize(
    "footer",
    [
        "  gpt-5.6-sol high · ~/dev/yolomux.dev7771",
        "  gpt-5.6-sol high · ~/dev/yolomux.dev7771 · Main [default]  Pursuing goal (30m)",
        "  gpt-5.6-sol high · ~/dev/yolomux.dev7771        Goal blocked (/goal resume)",
        "  gpt-5.6-sol high  Goal blocked (/goal resume)",
        "  future-client footer shape",
        "⏸ plan mode on (shift+tab to cycle) · esc to interrupt",
        "▶▶ bypass permissions on · 1 shell · esc to interrupt",
    ],
)
def test_working_row_is_unchanged_by_incidental_footer_shape(footer):
    visible_text = "Working (1s • esc to interrupt)\n" + footer

    assert prompt_detector.visible_agent_working(visible_text) is True


def test_later_shell_prompt_discards_working_row_with_diagnostic():
    visible_text = "Working (1s • esc to interrupt)\nuser@host$ echo done"

    working_state = prompt_detector.visible_agent_working_state(visible_text)
    screen_state = prompt_detector.agent_screen_state(visible_text)

    assert working_state["working"] is False
    assert working_state["discarded"] is True
    assert working_state["discard_reason"] == "later shell prompt"
    assert working_state["discard_line"] == "user@host$ echo done"
    assert screen_state["key"] == "idle"
    assert screen_state["negative_reason"] == "working row discarded: later shell prompt"
    assert screen_state["evidence_lines"] == ["user@host$ echo done"]


def test_later_assistant_completion_and_bottom_composer_discard_working_row():
    visible_text = "\n".join([
        "Working (1s • esc to interrupt)",
        "",
        "• Done. The requested change is complete.",
        "",
        "› Explain this codebase",
        "",
        "  gpt-5.6-sol high · ~/dev/yolomux.dev7771",
    ])

    working_state = prompt_detector.visible_agent_working_state(visible_text)
    screen_state = prompt_detector.agent_screen_state(visible_text)

    assert working_state["working"] is False
    assert working_state["discard_reason"] == "later assistant output"
    assert working_state["discard_line"] == "• Done. The requested change is complete."
    assert screen_state["key"] == "idle"


def test_later_generic_choice_prompt_discards_working_row_and_needs_input():
    visible_text = "\n".join([
        "Working (1s • esc to interrupt)",
        "",
        "Which backend should I use?",
        "❯ 1. vSRV",
        "  2. QKServ",
    ])

    working_state = prompt_detector.visible_agent_working_state(visible_text)
    screen_state = prompt_detector.agent_screen_state(visible_text)

    assert working_state["working"] is False
    assert working_state["discard_reason"] == "later choice prompt"
    assert screen_state["key"] == "needs-input"
    assert screen_state["question_text"] == "Which backend should I use?\n1. vSRV\n2. QKServ"


def test_later_ask_user_question_discards_working_row_and_needs_input():
    visible_text = "\n".join([
        "Working (1s • esc to interrupt)",
        "",
        "Which verifier mode should we use?",
        "  1. Pane capture",
        "  2. Transcript capture",
        "",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ])

    working_state = prompt_detector.visible_agent_working_state(visible_text)
    screen_state = prompt_detector.agent_screen_state(visible_text)

    assert working_state["working"] is False
    assert working_state["discard_reason"] == "later AskUserQuestion"
    assert screen_state["key"] == "needs-input"
    assert screen_state["question_text"] == "Which verifier mode should we use?"


def test_current_generic_choice_beats_stale_working_and_sticky_goal_blocked():
    visible_text = "\n".join([
        "Working (1s • esc to interrupt)",
        "",
        "Which backend should I use?",
        "❯ 1. vSRV",
        "  2. QKServ",
        "",
        "  gpt-5.6-sol high  Goal blocked (/goal resume)",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == "Which backend should I use?\n1. vSRV\n2. QKServ"


def test_current_ask_user_question_beats_stale_working_and_sticky_goal_blocked():
    visible_text = "\n".join([
        "Working (1s • esc to interrupt)",
        "",
        "Which verifier mode should we use?",
        "  1. Pane capture",
        "  2. Transcript capture",
        "",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
        "  gpt-5.6-sol high  Goal blocked (/goal resume)",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == "Which verifier mode should we use?"


def test_sticky_goal_blocked_without_current_prompt_remains_blocked():
    visible_text = "  gpt-5.6-sol high  Goal blocked (/goal resume)"

    state = prompt_detector.agent_screen_state(visible_text)

    assert state == {"key": "blocked", "text": "goal blocked", "negative_reason": "goal blocked"}


def test_sticky_goal_blocked_keeps_discarded_working_diagnostic():
    visible_text = "\n".join([
        "Working (1s • esc to interrupt)",
        "user@host$ echo done",
        "  gpt-5.6-sol high  Goal blocked (/goal resume)",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "blocked"
    assert state["negative_reason"] == "working row discarded: later shell prompt"
    assert state["working_discard_reason"] == "later shell prompt"
    assert state["working_discard_row_from_bottom"] == 1
    assert state["evidence_lines"] == ["user@host$ echo done"]


@pytest.mark.parametrize(
    "line, elapsed, tokens",
    [
        ("✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)", 432, 30100),
        ("☉ Any status words here... (24s · ↑ 13 tokens · high effort)", 24, 13),
        ("☉ Decimal seconds... (2.3s · ↑ 13 tokens · high effort)", 2.3, 13),
        ("✳ Wobbleflorping… (1h 02m 03s · ↓ 8.4K tokens)", 3723, 8400),
        ("✳ Wobbleflorping… (3h 45m · ↓ 8.4K tokens)", 13500, 8400),
        ("✳ Wobbleflorping… (3h · ↓ 8.4K tokens)", 10800, 8400),
        ("✱ No tokens... (6m 34s · still thinking with xhigh effort)", 394, None),
        ("✱ Big tokens... (6m 34s · ↓ 1.2M tokens)", 394, 1200000),
    ],
)
def test_parse_agent_status_counter_durations_and_tokens(line, elapsed, tokens):
    counter = prompt_detector.parse_agent_status_counter(line)

    assert counter is not None
    assert counter["status_elapsed_seconds"] == elapsed
    assert counter["status_tokens"] == tokens
    assert counter["status_line"] == line


def test_parse_claude_background_agent_status_counter():
    line = "○general-purpose Audit ui_tree followups DOIT 2m 15s · ↓ 69.1K tokens"

    counter = prompt_detector.parse_agent_status_counter(line)

    assert counter is not None
    assert counter["status_elapsed_seconds"] == 135
    assert counter["status_tokens"] == 69100
    assert counter["status_marker"] == "○"


def test_claude_startup_model_context_is_not_an_activity_counter():
    model_line = "▝▜█████▛▘  Opus 4.8 (1M context) with xhigh effort · API Usage Billing"
    visible_text = "\n".join([
        " ▐▛███▜▌   Claude Code v2.1.185",
        model_line,
        "────────────────────────────────────────────────────────────────",
        '❯ Try "fix typecheck errors"',
        "────────────────────────────────────────────────────────────────",
        "  ? for shortcuts · ← for agents",
    ])

    assert prompt_detector.parse_agent_status_counter(model_line) is None
    assert prompt_detector.visible_agent_status_counter(visible_text) is None
    assert prompt_detector.agent_screen_state(visible_text)["key"] == "idle"


def test_claude_live_shell_status_counter_is_verb_independent():
    counter = prompt_detector.parse_agent_status_counter("✻ Crunched for 4m 57s · 1 shell still running")

    assert counter is not None
    assert counter["status_elapsed_seconds"] == 297
    assert counter["status_live_shell"] is True
    assert counter["status_identity"] == "crunched for <elapsed> · 1 shell still running"


def test_live_shell_spinner_overrides_queued_composer_and_footer_chrome():
    first = "\n".join([
        "✻ Crunched for 4m 57s · 1 shell still running",
        "",
        "────────────────────────────────────────────────────────────────",
        "❯ regenerate ACCEPTANCE_v2.80.html and let me eyeball it",
        "────────────────────────────────────────────────────────────────",
        "  ⏵⏵ bypass permissions on (shift+tab to cycle) · PR #80 · esc to interrupt · ← for agents",
    ])
    second = first.replace("✻ Crunched for 4m 57s", "✶ Sauteed for 4m 58s")

    first_state = prompt_detector.agent_screen_state(first, pane_target="%live-shell-queued-composer", now=1000.0)
    second_state = prompt_detector.agent_screen_state(second, pane_target="%live-shell-queued-composer", now=1001.0)

    assert first_state["key"] == "idle"
    assert second_state["key"] == "working"
    assert second_state["status_live_shell"] is True
    assert second_state["status_spinner_advanced"] is True
    assert second_state["status_counter_advanced"] is True


def test_agent_screen_state_reports_visible_counter_evidence_and_advancement():
    first = "✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)"
    second = first.replace("7m 12s", "7m 13s")

    first_state = prompt_detector.agent_screen_state(first, pane_target="%counter-advances", now=1000.0)
    second_state = prompt_detector.agent_screen_state(second, pane_target="%counter-advances", now=1001.0)

    assert first_state["key"] == "working"
    assert first_state["activity_source"] == "visible-counter"
    assert first_state["status_counter_advanced"] is False
    assert second_state["key"] == "working"
    assert second_state["status_counter_advanced"] is True
    assert second_state["status_elapsed_seconds"] == 433


def test_agent_screen_state_counter_advances_across_animated_codex_marker():
    first = "◦ Waiting for background terminal (1m 10s • esc to interrupt) · 1 background terminal running · /ps to view"
    second = "• Waiting for background terminal (1m 18s • esc to interrupt) · 1 background terminal running · /ps to view"

    first_state = prompt_detector.agent_screen_state(first, pane_target="%counter-marker-advances", now=1000.0)
    second_state = prompt_detector.agent_screen_state(second, pane_target="%counter-marker-advances", now=1008.0)

    assert first_state["key"] == "working"
    assert second_state["key"] == "working"
    assert first_state["status_identity"] == second_state["status_identity"]
    assert first_state["status_marker"] == "◦"
    assert second_state["status_marker"] == "•"
    assert second_state["status_elapsed_seconds"] == 78
    assert second_state["status_counter_advanced"] is True


def test_agent_screen_state_does_not_infer_working_from_background_terminal_notice():
    visible_text = "1 background terminal running · /ps to view\n› Ask Codex to do anything\nGoal achieved (4h 2m)"

    state = prompt_detector.agent_screen_state(visible_text, agent_kind="codex")

    assert state["key"] == "idle"


def test_agent_screen_state_reports_token_counter_advancement():
    first = "✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)"
    second = first.replace("30.1k", "30.2k")

    prompt_detector.agent_screen_state(first, pane_target="%counter-token-advances", now=1000.0)
    state = prompt_detector.agent_screen_state(second, pane_target="%counter-token-advances", now=1001.0)

    assert state["key"] == "working"
    assert state["status_counter_advanced"] is True
    assert state["status_tokens"] == 30200


def test_agent_screen_state_tracks_spinner_movement_across_captures():
    first = "✶ Wibbling… (13m 48s · ↓ 29.4k tokens)"
    second = "✢ WhateverTheFuckItIs… (13m 48s · ↓ 29.4k tokens)"

    first_state = prompt_detector.agent_screen_state(first, pane_target="%spinner-moves", now=1000.0)
    second_state = prompt_detector.agent_screen_state(second, pane_target="%spinner-moves", now=1000.1)

    assert first_state["key"] == "working"
    assert first_state["status_spinner_advanced"] is False
    assert second_state["key"] == "working"
    assert second_state["status_spinner_advanced"] is True
    assert second_state["status_counter_advanced"] is False


def test_codex_spinner_movement_at_same_position_is_temporal_working_evidence():
    first = "• Working (8m 20s • esc to interrupt)"
    second = "◦ Working (8m 26s • esc to interrupt)"

    prompt_detector.agent_screen_state(first, pane_target="%codex-spinner-moves", now=1000.0)
    state = prompt_detector.agent_screen_state(second, pane_target="%codex-spinner-moves", now=1006.0)

    assert state["key"] == "working"
    assert state["status_spinner_advanced"] is True
    assert state["status_counter_advanced"] is True
    assert state["status_row_from_bottom"] == 0
    assert state["status_column"] == 0


@pytest.mark.parametrize(("first", "second", "expected_elapsed", "expected_tokens"), [
    ("✢ Bloviating… (10s · ↓ 558 tokens)", "* Bloviating… (13s · ↓ 658 tokens)", 13, 658),
    (
        "✻ Bloviating… (57s · ↓ 3.7k tokens · thinking with high effort)",
        "✢ Bloviating… (62s · ↓ 4.7k tokens · thinking with high effort)",
        62,
        4700,
    ),
])
def test_agent_screen_state_tracks_spinner_and_counters_over_time(first, second, expected_elapsed, expected_tokens):
    pane_target = f"%bloviating-moves-{expected_elapsed}"
    prompt_detector.agent_screen_state(first, pane_target=pane_target, now=1000.0)
    state = prompt_detector.agent_screen_state(second, pane_target=pane_target, now=1003.0)

    assert state["key"] == "working"
    assert state["status_spinner_advanced"] is True
    assert state["status_counter_advanced"] is True
    assert state["status_elapsed_seconds"] == expected_elapsed
    assert state["status_tokens"] == expected_tokens


def test_agent_screen_state_prefers_codex_pursuing_goal_elapsed_for_display():
    visible_text = "\n".join([
        "◦ Working (1m 46s • esc to interrupt)",
        "› Implement feature",
        "  gpt-5.5 xhigh · ~ · Main [default]                         Pursuing goal (3h 45m)",
    ])

    state = prompt_detector.agent_screen_state(visible_text, pane_target="%codex-goal-display", now=1000.0)

    assert state["key"] == "working"
    assert state["status_elapsed_seconds"] == 106
    assert state["goal_elapsed_seconds"] == 13500
    assert state["display_elapsed_seconds"] == 13500


def test_agent_screen_state_prefers_codex_goal_achieved_elapsed_for_display():
    visible_text = "\n".join([
        "○ Working (4m 46s • esc to interrupt)",
        "› Use /skills to list available skills",
        "  gpt-5.5 xhigh · ~/yolomux.dev8002              Goal achieved (1h 50m)",
    ])

    state = prompt_detector.agent_screen_state(visible_text, pane_target="%codex-goal-achieved-display", now=1000.0)

    assert state["key"] == "working"
    assert state["status_elapsed_seconds"] == 286
    assert state["goal_elapsed_seconds"] == 6600
    assert state["display_elapsed_seconds"] == 6600


def test_agent_screen_state_prefers_claude_goal_active_elapsed_for_display():
    visible_text = "\n".join([
        "◉ /goal active (1m)",
        "· Sublimating… (1m 29s · ↓ 2.8k tokens · thinking some more with xhigh effort)",
        "▶▶ auto mode on (shift+tab to cycle) · esc to interrupt",
    ])

    state = prompt_detector.agent_screen_state(visible_text, pane_target="%claude-goal-display", now=1000.0)

    assert state["key"] == "working"
    assert state["status_elapsed_seconds"] == 89
    assert state["goal_elapsed_seconds"] == 60
    assert state["display_elapsed_seconds"] == 60


@pytest.mark.parametrize("filename,pane_target", [
    ("goal_active__claude-code-2.1.185_20260621.yaml", "%real-claude-goal-active"),
    ("goal_active__codex-cli-0.141.0_20260621.yaml", "%real-codex-goal-active"),
    ("goal_achieved_working__codex-cli-0.141.0_20260623.yaml", "%real-codex-goal-achieved-working"),
])
def test_real_goal_active_captures_prefer_goal_elapsed_for_display(filename, pane_target):
    path = PROMPT_CORPUS_DIR / "captures" / filename
    data = PROMPT_CORPUS.load(path)

    state = prompt_detector.agent_screen_state(data["raw_capture"], pane_target=pane_target, now=1000.0)

    assert state["key"] == "working"
    assert state["goal_elapsed_seconds"] == data["expected_goal_elapsed_seconds"]
    assert state["display_elapsed_seconds"] == data["expected_goal_elapsed_seconds"]
    if data["expected_goal_elapsed_seconds"] > state["status_elapsed_seconds"]:
        assert state["display_elapsed_seconds"] > state["status_elapsed_seconds"]


def test_codex_pursuing_goal_elapsed_does_not_advance_stale_counter():
    first = "\n".join([
        "◦ Working (1m 46s • esc to interrupt)",
        "› Implement feature",
        "  gpt-5.5 xhigh · ~ · Main [default]                         Pursuing goal (3h 45m)",
    ])
    second = first.replace("3h 45m", "3h 46m")

    for observed_at in (1000.0, 1020.0, 1040.0, 1060.0):
        prompt_detector.agent_screen_state(first, pane_target="%codex-goal-stale", now=observed_at)
    state = prompt_detector.agent_screen_state(second, pane_target="%codex-goal-stale", now=1080.0)

    assert state["key"] == "idle"
    assert state["status_counter_advanced"] is False
    assert state["negative_reason"] == "stale visible status counter"
    assert state["display_elapsed_seconds"] == 13560


def test_agent_screen_state_stales_repeated_unchanged_visible_counter():
    visible_text = "✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)"

    for observed_at in (1000.0, 1020.0, 1040.0, 1060.0):
        prompt_detector.agent_screen_state(visible_text, pane_target="%counter-stale", now=observed_at)
    state = prompt_detector.agent_screen_state(visible_text, pane_target="%counter-stale", now=1080.0)

    assert state["key"] == "idle"
    assert state["activity_source"] == "visible-counter"
    assert state["negative_reason"] == "stale visible status counter"


def test_visible_counter_history_clears_when_counter_disappears_before_target_reuse():
    visible_text = "✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)"
    pane_target = "%counter-reused"
    prompt_detector._VISIBLE_STATUS_COUNTER_CACHE.clear()

    first = prompt_detector.agent_screen_state(visible_text, pane_target=pane_target, now=1000.0)
    idle = prompt_detector.agent_screen_state("build finished\ntester@host$ ", pane_target=pane_target, now=1001.0)
    reused = prompt_detector.agent_screen_state(visible_text, pane_target=pane_target, now=1080.0)

    assert first["key"] == "working"
    assert idle["key"] == "idle"
    assert reused["key"] == "working"
    assert pane_target in prompt_detector._VISIBLE_STATUS_COUNTER_CACHE
    prompt_detector._VISIBLE_STATUS_COUNTER_CACHE.clear()


def test_visible_counter_history_is_idle_pruned_and_bounded():
    visible_text = "✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)"
    prompt_detector._VISIBLE_STATUS_COUNTER_CACHE.clear()
    base_now = time.monotonic()

    prompt_detector.agent_screen_state(visible_text, pane_target="%counter-old", now=base_now)
    prompt_detector.agent_screen_state(visible_text, pane_target="%counter-fresh", now=base_now + 31.0)
    assert "%counter-old" not in prompt_detector._VISIBLE_STATUS_COUNTER_CACHE

    for index in range(prompt_detector._VISIBLE_STATUS_COUNTER_CACHE_MAX_ITEMS + 1):
        prompt_detector.agent_screen_state(visible_text, pane_target=f"%counter-bound-{index}", now=base_now + 31.0)

    assert len(prompt_detector._VISIBLE_STATUS_COUNTER_CACHE) == prompt_detector._VISIBLE_STATUS_COUNTER_CACHE_MAX_ITEMS
    assert "%counter-fresh" not in prompt_detector._VISIBLE_STATUS_COUNTER_CACHE
    assert f"%counter-bound-{prompt_detector._VISIBLE_STATUS_COUNTER_CACHE_MAX_ITEMS}" in prompt_detector._VISIBLE_STATUS_COUNTER_CACHE
    prompt_detector._VISIBLE_STATUS_COUNTER_CACHE.clear()


def test_visible_counter_is_stale_when_real_output_follows_it():
    visible_text = "\n".join([
        "✽ Tomfoolering… (7m 12s · ↓ 30.1k tokens · almost done thinking with xhigh effort)",
        "build finished",
        "tester@host$ ",
    ])

    assert prompt_detector.visible_agent_status_counter(visible_text) is None
    assert prompt_detector.agent_screen_state(visible_text)["key"] == "idle"


def test_claude_multi_agent_header_does_not_hide_live_approval_prompt():
    visible_text = "\n".join([
        "⠿ Running 2 agents…",
        "  ├ Verify detector fixtures · 14 tool uses · 31.2k tokens",
        "  └ Check current Claude pane state · 23 tool uses · 77.5k tokens",
        "",
        claude_bash_prompt_with_footer(" Esc to cancel · Tab to amend · ctrl+e to explain"),
    ])

    prompt_state = prompt_detector.approval_prompt_state(visible_text)
    screen_state = prompt_detector.agent_screen_state(visible_text)

    assert prompt_state["visible"] is True
    assert prompt_state["type"] == "bash"
    assert screen_state["key"] == "approval"
    assert screen_state["key"] != "working"


def test_approval_prompt_ignores_codex_bottom_chrome_after_footer():
    visible_text = "\n".join([
        "Would you like to run the following command?",
        "  echo hi",
        "",
        "❯ 1. Yes",
        "  2. No",
        "Enter to select",
        "╭────────────────────────────────────────────╮",
        "│ Use /skills to list available skills       │",
        "│ >                                          │",
        "╰────────────────────────────────────────────╯",
        "gpt-5.5 xhigh   ~/yolomux.dev2",
    ])
    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is False


def test_approval_prompt_ignores_codex_reserved_composer_footer():
    visible_text = "\n".join([
        "  Would you like to run the following command?",
        "",
        "  $ touch /tmp/yolomux-mock-approval",
        "",
        "› 1. Yes, proceed (y)",
        "  2. Yes, and don't ask again for commands that start with `touch /tmp/yolomux-mock-approval` (p)",
        "  3. No, and tell Codex what to do differently (esc)",
        "",
        "  Press enter to confirm or esc to cancel",
        "",
        "› Explain this codebase",
        "",
        "  gpt-5.5 xhigh · ~/yolomux.dev8002",
    ])

    state = prompt_detector.approval_prompt_state(visible_text, visible_text)
    assert prompt_detector.approval_prompt_has_later_activity(visible_text) is False
    assert state["visible"] is True
    assert state["type"] == "bash"
    assert state["command"] == "touch /tmp/yolomux-mock-approval"


def test_detect_prompt_real_prompt_shapes_and_bottom_most_prompt_wins():
    codex_pane = "\n".join([
        "◦ Running gh api repos/ai-project/project/pulls/9579/comments",
        "",
        "  Would you like to run the following command?",
        "",
        "  Reason: Do you want to allow GitHub network access so I can fetch PR #9579 status?",
        "",
        "  $ gh api repos/ai-project/project/pulls/9579/comments",
        "",
        "› 1. Yes, proceed (y)",
        "  2. Yes, and don't ask again for commands that start with `gh api` (p)",
        "  3. No, and tell Codex what to do differently (esc)",
    ])
    assert prompt_detector.detect_prompt(codex_pane) == "bash"
    assert prompt_detector.prompt_text(codex_pane) == "Would you like to run the following command?"

    assert prompt_detector.detect_prompt(" Do you want to delete old_script.sh?\n ❯ 1. Yes\n   2. No\n") is None

    stale_then_current = "\n".join([
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
        "",
        "● Some more work",
        "",
        " Do you want to make this edit to SKILL.md?",
        " ❯ 1. Yes",
        "   2. Yes, and allow Claude to edit its own settings",
        "   3. No",
    ])
    assert prompt_detector.detect_prompt(stale_then_current) == "file"


def test_detect_prompt_handles_real_codex_wrapped_command_header():
    codex_pane = "\n".join([
        "› Run sleep 10",
        "",
        "• Running sleep 10",
        "",
        "",
        "  Would you like to run the following comman",
        "",
        "  $ sleep 10",
        "",
        "› 1. Yes, proceed (y)",
        "  2. Yes, and don't ask again for commands",
        "     that start with `sleep 10` (p)",
        "  3. No, and tell Codex what to do",
        "     differently (esc)",
        "",
        "  Press enter to confirm or esc to cancel",
    ])

    prompt_state = prompt_detector.approval_prompt_state(codex_pane, codex_pane)
    screen_state = prompt_detector.agent_screen_state(codex_pane)

    assert prompt_state["visible"] is True
    assert prompt_state["type"] == "bash"
    assert prompt_state["agent"] == "codex"
    assert prompt_state["prompt_kind"] == "shell-command"
    assert prompt_state["question_text"] == "Would you like to run the following command?"
    assert prompt_state["command"] == "sleep 10"
    assert prompt_state["selected_option"] == 1
    assert screen_state["key"] == "approval"


def test_model_capacity_notice_detection_matches_the_visible_codex_notice_only():
    notice = "■ Selected model is at capacity. Please try a different model."

    assert prompt_detector.model_capacity_notice_visible(f"\x1b[31m{notice}\x1b[0m") is True
    assert prompt_detector.model_capacity_notice_visible("Selected model is at capacity. Please try a different model.") is False
    assert prompt_detector.model_capacity_notice_visible("■ Selected model is at capacity. Try again later.") is False


def test_detect_prompt_handles_real_claude_wrapped_plan_prompt():
    claude_pane = "\n".join([
        "  ──────────────────────────────────────────────",
        "   Ready to code?",
        "",
        "   Here is Claude's plan:",
        "   Add a temporary line to README.md after approval.",
        "",
        "  ──────────────────────────────────────────────",
        "   Claude has written up a plan and is ready to",
        "   execute. Would you like to proceed?",
        "",
        "   ❯ 1. Yes, and use auto mode",
        "     2. Yes, manually approve edits",
        "     3. Tell Claude what to change",
    ])

    prompt_state = prompt_detector.approval_prompt_state(claude_pane, claude_pane)
    screen_state = prompt_detector.agent_screen_state(claude_pane)

    assert prompt_state["visible"] is True
    assert prompt_state["type"] == "plan"
    assert prompt_state["agent"] == "claude"
    assert prompt_state["prompt_kind"] == "plan-approval"
    assert prompt_state["question_text"] == "Claude has written up a plan and is ready to execute. Would you like to proceed?"
    assert prompt_state["selected_option"] == 1
    assert screen_state["key"] == "approval"


def test_action_for_prompt_preserves_codex_bash_option_policy():
    assert prompt_detector.action_for_prompt("bash") == "option1"
    assert prompt_detector.action_for_prompt("file") == "option2"
    assert prompt_detector.action_for_prompt("plan") == "option1"
    assert prompt_detector.action_for_prompt("tool") == "option2"
    assert prompt_detector.action_for_prompt(None) is None
    assert prompt_detector.action_for_prompt("unknown") is None
    assert prompt_detector.action_for_bash_prompt(
        "  Would you like to run the following command?\n"
        "  $ gh api repos/ai-project/project/pulls/9579/comments\n"
        "› 1. Yes, proceed (y)\n"
        "  2. Yes, and don't ask again for commands that start with `gh api` (p)\n"
    ) == "option2"
    assert prompt_detector.action_for_bash_prompt(
        "  Would you like to run the following command?\n"
        "  $ ~/ai-config/claude/bin/app_gh_ops.py pr-status --pr 9579\n"
        "› 1. Yes, proceed (y)\n"
        "  2. Yes, and don't ask again for commands that start with "
        "`'~/ai-config/claude/bin/app_gh_ops.py' pr-status --pr 9579` (p)\n"
    ) == "option1"


def test_approval_prompt_state_reports_selected_codex_option():
    visible_text = "\n".join([
        "  Would you like to run the following command?",
        "",
        "  $ curl -sk -u yolomux:yolomux https://localhost:19077/",
        "",
        "  1. Yes, proceed (y)",
        "› 2. Yes, and don't ask again for commands that start with `curl -sk -u` (p)",
        "  3. No, and tell Codex what to do differently (esc)",
    ])

    state = prompt_detector.approval_prompt_state(visible_text)

    assert state["visible"] is True
    assert state["type"] == "bash"
    assert state["yes_selected"] is False
    assert state["selected_option"] == 2
    assert state["action"] == "option1"


def test_prompt_hash_includes_command_context():
    yes_no_prompt = claude_bash_prompt_with_footer(
        " Esc to cancel · Tab to amend · ctrl+e to explain",
    )
    other_prompt = yes_no_prompt.replace("echo one", "echo two")

    assert prompt_detector.prompt_hash(yes_no_prompt) == prompt_detector.prompt_hash(yes_no_prompt)
    assert prompt_detector.prompt_hash(yes_no_prompt) != prompt_detector.prompt_hash(other_prompt)


def test_approval_prompt_state_extracts_command_and_dangerous_flag():
    pane_text = "\n".join([
        "─────────────────────────────────────────────",
        " Bash command",
        "",
        "   rm -rf /tmp/foo",
        "   Delete temp directory",
        "",
        " Permission rule Bash requires confirmation for this command.",
        "",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
    ])

    state = prompt_detector.approval_prompt_state(pane_text, pane_text)

    assert state["visible"] is True
    assert state["type"] == "bash"
    assert state["action"] == "option1"
    assert state["command"] == "rm -rf /tmp/foo"
    assert state["dangerous"] is True


def test_visible_choice_prompt_text_detects_current_user_question():
    visible_text = "\n".join([
        "Which backend should I use?",
        "❯ 1. vSRV",
        "  2. QKServ",
        "",
    ])

    assert prompt_detector.visible_choice_prompt_text(visible_text) == "Which backend should I use?\n1. vSRV\n2. QKServ"
    assert prompt_detector.agent_screen_state(visible_text)["key"] == "needs-input"


def test_visible_choice_prompt_text_ignores_stale_user_question_above_idle_prompt():
    visible_text = "\n".join([
        "❯ Where are the DOIT files?",
        "",
        "● They're gone from ~/yolomux.dev2 — and that's by the project's design, not a loss.",
        "",
        "✻ Baked for 1m 33s · 1 shell still running",
        "",
        "❯ ",
    ])

    assert prompt_detector.visible_choice_prompt_text(visible_text) == ""
    assert prompt_detector.agent_screen_state(visible_text)["key"] == "idle"


def test_visible_choice_prompt_text_ignores_claude_tip_question_chrome():
    visible_text = "\n".join([
        "❯ Plan this harmless YOmux E2E task: run `sleep 5` and then report done. Stop for approval before executing.",
        "",
        "✻ Composing…",
        "  ⎿  Tip: Did you know you can drag and drop image files into your terminal?",
        "",
        "────────────────────────────────────────────────────────────────",
        "❯ ",
        "────────────────────────────────────────────────────────────────",
        "  ⏸ plan mode on (shift+tab to cycle) · esc to interrupt",
    ])

    assert prompt_detector.visible_choice_prompt_text(visible_text) == ""
    assert prompt_detector.agent_screen_state(visible_text)["key"] == "idle"


def test_visible_choice_prompt_text_ignores_url_query_output_above_idle_prompt():
    visible_text = "\n".join([
        "Ran python3 - <<'PY'",
        " import re, ssl, urllib.request",
        " from tools.infra import common",
        " ... +13 lines",
        " bootstrap_dev= True",
        " css_href= /static/yomux.css?",
        " v=1782321509",
        "",
        "❯ ",
    ])

    assert prompt_detector.visible_choice_prompt_text(visible_text) == ""
    assert prompt_detector.agent_screen_state(visible_text)["key"] == "idle"


def test_ask_user_question_ui_is_needs_input_not_auto_approved():
    # Claude Code's AskUserQuestion multi-option UI (image 20260602-014). The selected option
    # is box-highlighted (no ❯), and a preview box / "Notes:" / "Chat about this" sit between the options
    # and the footer. It must be flagged needs-input, but is NOT a yes/no permission prompt.
    visible_text = "\n".join([
        "How should separate YO!info and YO!Agent tabs look?",
        "  1. Segmented control under pane tabs",
        "  2. Pills in the content header",
        "┌──────────────────────────────┐",
        "│ Preview: segmented control…   │",
        "└──────────────────────────────┘",
        "Notes: press n to add notes",
        "Chat about this",
        "Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel",
    ])

    assert prompt_detector.detect_prompt(visible_text) is None, "AskUserQuestion is not a yes/no permission prompt"
    state = prompt_detector.agent_screen_state(visible_text)
    assert state["key"] == "needs-input"
    assert state["text"] == "How should separate YO!info and YO!Agent tabs look?"


def test_ask_user_question_no_selector_with_descriptions_keeps_all_options():
    visible_text = "\n".join([
        "✻ Sautéed for 16s",
        "",
        "□ Verifier mode",
        "",
        "Which verifier mode should we use?",
        "",
        "  1. Pane capture",
        "     Capture the verification output directly from the terminal pane.",
        "  2. Transcript capture",
        "     Capture the verification output from the session transcript.",
        "",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == "Which verifier mode should we use?"
    assert state["selected_option"] == 0
    assert option_labels(state["options"]) == ["Pane capture", "Transcript capture"]
    assert prompt_detector.yes_is_selected(visible_text) is False


def test_ask_user_question_selected_with_chat_separator_keeps_all_options():
    visible_text = "\n".join([
        "● Current time is 09:40:05 PDT (2026-06-21 Sun). Plus 5 minutes is 09:45:05 PDT.",
        "─────────────────────────────────────────────────────────────────────────────────────────────────────",
        "☐ Time +5min",
        "",
        "Current time is 09:40:05 PDT. Adding 5 minutes gives 09:45:05 PDT. Is that the right time?",
        "",
        "❯ 1. Yes, 09:45 is right",
        "     Confirm 09:45:05 PDT is the intended time.",
        "  2. No, that's wrong",
        "     The computed time is not what you wanted.",
        "  3. Type something.",
        "─────────────────────────────────────────────────────────────────────────────────────────────────────",
        "  4. Chat about this",
        "",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["selected_option"] == 1
    assert option_labels(state["options"]) == ["Yes, 09:45 is right", "No, that's wrong", "Type something.", "Chat about this"]
    assert prompt_detector.yes_is_selected(visible_text) is True


def test_ask_user_question_survives_claude_focus_warning_and_bottom_composer():
    visible_text = "\n".join([
        "● Current time is 09:40:05 PDT (2026-06-21 Sun). Plus 5 minutes is 09:45:05 PDT.",
        "─────────────────────────────────────────────────────────────────────────────────────────────────────",
        "☐ Time +5min",
        "",
        "Current time is 09:40:05 PDT. Adding 5 minutes gives 09:45:05 PDT. Is that the right time?",
        "",
        "❯ 1. Yes, 09:45 is right",
        "     Confirm 09:45:05 PDT is the intended time.",
        "  2. No, that's wrong",
        "     The computed time is not what you wanted.",
        "  3. Type something.",
        "─────────────────────────────────────────────────────────────────────────────────────────────────────",
        "  4. Chat about this",
        "",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
        "  tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking",
        "─────────────────────────────────────────────────────────────────────────────────────────────────────",
        "❯ Try \"fix typecheck errors\"",
        "─────────────────────────────────────────────────────────────────────────────────────────────────────",
        "  ? for shortcuts · ← for agents",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == "Current time is 09:40:05 PDT. Adding 5 minutes gives 09:45:05 PDT. Is that the right time?"
    assert state["selected_option"] == 1
    assert option_labels(state["options"]) == ["Yes, 09:45 is right", "No, that's wrong", "Type something.", "Chat about this"]


def test_ask_user_question_accessible_menu_no_selector_is_needs_input():
    visible_text = PROMPT_CORPUS.visible_text(PROMPT_CORPUS_DIR / "captures/ask_user_question_no_selector_accessible__claude-code-2.1.190_20260624.yaml")

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == "Which verifier mode should we use?"
    assert state["selected_option"] == 0
    assert option_labels(state["options"]) == ["Pane capture", "Transcript capture", "Other", "Chat about this"]
    assert prompt_detector.visible_choice_prompt_text(visible_text) == "Which verifier mode should we use?"
    assert prompt_detector.detect_prompt(visible_text) is None


def test_codex_numbered_question_survives_fixed_bottom_composer_footer():
    visible_text = "\n".join([
        "Need one detail before I continue.",
        "",
        "Which package manager should I use?",
        "› 1. npm",
        "  2. pnpm",
        "",
        "› Explain this codebase",
        "",
        "  gpt-5.4-mini medium · ~/yolomux.dev8002",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == "Which package manager should I use?\n1. npm\n2. pnpm"
    assert state["selected_option"] == 1
    assert option_labels(state["options"]) == ["npm", "pnpm"]
    assert prompt_detector.visible_choice_prompt_text(visible_text) == "Which package manager should I use?\n1. npm\n2. pnpm"
    assert prompt_detector.detect_prompt(visible_text) is None


@pytest.mark.parametrize("fixture_path,expected_question,expected_selected", [
    (
        "captures/ask_user_question_no_selector_accessible__claude-code-2.1.190_20260624.yaml",
        "Which verifier mode should we use?",
        0,
    ),
    (
        "captures/ask_user_question_selected_option__claude-code-2.1.185_20260621.yaml",
        "Current time is 09:40:05 PDT. Adding 5 minutes gives 09:45:05 PDT. Is that the right time?",
        1,
    ),
    (
        "captures/interrupted_what_should_claude_do_instead__claude-code-2.1.185_20260621.yaml",
        "Interrupted · What should Claude do instead?",
        0,
    ),
])
def test_ask_detection_question_corpus_is_needs_input_not_auto_approval(fixture_path, expected_question, expected_selected):
    visible_text = PROMPT_CORPUS.visible_text(PROMPT_CORPUS_DIR / fixture_path)

    state = prompt_detector.agent_screen_state(visible_text)
    approval = prompt_detector.approval_prompt_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == expected_question
    assert state["selected_option"] == expected_selected
    assert prompt_detector.visible_choice_prompt_text(visible_text) == expected_question
    assert prompt_detector.detect_prompt(visible_text) is None
    assert approval["visible"] is False
    assert approval["action"] is None


def test_interrupted_what_should_agent_do_instead_is_needs_input():
    visible_text = "\n".join([
        "Interrupted · What should Claude do instead?",
        "",
        "❯ ",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["agent"] == "claude"
    assert state["question_text"] == "Interrupted · What should Claude do instead?"
    assert state["selected_option"] == 0


def test_real_interrupted_capture_beats_goal_active_working_chrome():
    path = PROMPT_CORPUS_DIR / "captures" / "interrupted_what_should_claude_do_instead__claude-code-2.1.185_20260621.yaml"
    data = PROMPT_CORPUS.load(path)

    state = prompt_detector.agent_screen_state(data["raw_capture"], pane_target="%real-claude-interrupted-goal-active")

    assert state["key"] == "needs-input"
    assert state["agent"] == "claude"
    assert state["question_text"] == "Interrupted · What should Claude do instead?"
    assert state["selected_option"] == 0


def test_completed_claude_followup_beats_persistent_goal_active_footer():
    visible_text = "\n".join([
        "All 5 tasks complete. The backup is fully migrated.",
        "Want me to remove the orphaned cache?",
        "* Brewed for 12m 6s · 2 shells still running",
        "◎ /goal active (4h)",
        "❯ yes, remove the orphaned cache",
        "▶▶ bypass permissions on · 2 shells · ← for agents · ↓ to manage",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert prompt_detector.visible_agent_working(visible_text) is False
    assert state["key"] == "needs-input"
    assert state["question_text"] == "Want me to remove the orphaned cache?"


def test_completed_goal_items_followup_beats_persistent_goal_active_footer():
    visible_text = "\n".join([
        "Both goal items complete and verified.",
        "(Notes edited this session; want me to commit + push them?)",
        "* Sautéed for 2m 33s · 2 shells still running",
        "◎ /goal active (31m)",
        "❯ commit and push the notes",
        "▶▶ bypass permissions on · 2 shells · ← for agents · ↓ to manage",
    ])

    state = prompt_detector.agent_screen_state(visible_text)

    assert state["key"] == "needs-input"
    assert state["question_text"] == "want me to commit + push them?"


def test_completed_claude_with_persistent_goal_footer_is_idle():
    visible_text = "\n".join([
        "Full state, wrapped up:",
        "- Backups now cover everything.",
        "Nothing outstanding.",
        "✻ Worked for 30s · 2 shells still running",
        "new task? /clear to save 934.6k tokens · ◎ /goal active (9h)",
        "────────────────────────────────────────────────────────────────",
        "❯\xa0confirm the next cron backup runs cleanly",
        "────────────────────────────────────────────────────────────────",
        "⏵⏵ bypass permissions on · 2 shells · ← for agents · ↓ to manage",
    ])

    assert prompt_detector.visible_agent_working(visible_text) is False
    state = prompt_detector.agent_screen_state(visible_text, pane_target="%completed-goal-footer")
    assert state["key"] == "idle"
    assert state["negative_reason"] == "idle composer"


def test_ask_user_question_footer_parts_are_recognized():
    # The AskUserQuestion footer hints ("↑/↓ to navigate", "n to add notes", "Tab to switch questions")
    # count as a footer line so the block is bounded correctly.
    footer = "Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel"
    assert prompt_detector._is_footer_hint_line(footer)
    assert prompt_detector._is_ask_user_question_footer(footer)


def test_prompt_trailing_ui_line_accepts_unicode_task_glyphs():
    # a Ctrl-T task list using □/✓ (U+25A1/U+2713, this Claude version) below a working
    # footer must read as prompt-trailing chrome, not new output — else visible_agent_working flips to
    # False and the YO ball stops spinning while the agent works.
    # the new glyph rows are recognized as prompt-trailing UI; the ballot-box family still is too.
    assert prompt_detector._is_prompt_trailing_ui_line("  □ Pending task") is True
    assert prompt_detector._is_prompt_trailing_ui_line("  ✓ Done task") is True
    assert prompt_detector._is_prompt_trailing_ui_line("✗ Failed task") is True
    assert prompt_detector._is_prompt_trailing_ui_line("  ☐ Old-style pending") is True
