// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package stats

import (
	"regexp"
	"strings"
)

// agentRegion says where on the captured pane a rule looks. The classifier only
// ever reads the bottom 24 lines of the capture, lowercased.
type agentRegion string

const (
	// regionTail matches the pattern anywhere in the text the caller supplies.
	regionTail agentRegion = "tail"
	// regionStatusLine matches one line at a time, after normalizedStatusLine
	// removed the spinner glyph and bullet.
	regionStatusLine agentRegion = "status-line"
	// regionComposerFooter is the control row below Claude's ruled composer.
	regionComposerFooter agentRegion = "composer-footer"
	// regionAboveComposer is a Claude status row that must sit directly above
	// the ruled composer (only blank rows or the update banner may separate them).
	regionAboveComposer agentRegion = "above-composer"
)

// agentStatusRule is one piece of screen evidence. State is the status the
// evidence argues for. Rules with the same State and Region are alternatives.
type agentStatusRule struct {
	Agent   string // "claude", "codex", or "*" for both
	State   AgentStatus
	Name    string // unique, kebab-case; callers look rules up by this name
	Region  agentRegion
	Pattern *regexp.Regexp // matched against lowercase text (see Region)
	Control string         // optional: a "·"-separated control the row must also contain
	Example string         // a real screen line (or lines) this rule must match
	Note    string         // why the rule exists, and the Claude/Codex version seen
}

// statusLinePrefix builds a pattern equal to hasStatusLinePrefix for several prefixes:
// the prefix must end the line or be followed by space, punctuation, or a symbol.
func statusLinePrefix(prefixes ...string) *regexp.Regexp {
	quoted := make([]string, len(prefixes))
	for index, prefix := range prefixes {
		quoted[index] = regexp.QuoteMeta(prefix)
	}
	return regexp.MustCompile(`^(?:` + strings.Join(quoted, "|") + `)(?:$|[\s\p{Z}\x{85}\p{P}\p{S}])`)
}

// HOW TO ADD OR CHANGE A SCREEN RULE
//
//  1. Append one agentStatusRule to agentStatusRules below. Pick the narrowest
//     Region, give it a unique Name, and paste a real captured line as Example
//     (lowercase is not required; Example is lowercased before matching).
//  2. Run `go test ./internal/stats -run 'TestAgentStatusRules|TestAgentStatusClaudeBackground'`.
//     TestAgentStatusRulesAreSelfChecking fails when a rule has no name or example,
//     or when its Example does not match its own Pattern.
//  3. Add a plain-text screen under internal/stats/testdata/ and one case in
//     agent_status_screen_test.go that proves the state, plus a counter-screen
//     that must NOT produce it. Assert states, not prose.
//
// Evaluation order inside classifyVisibleAgentText (first decisive result wins):
// completion-footer reset, interruption, ask (approval controls), working
// footer (currentWorkingFooterIndex: claude-interrupt-footer,
// claude-waiting-background-agents, codex-working-line), composer-question,
// idle composer, conflict checks, then ask > run > transition > error > idle.
// Slice order is the priority among rules of the same State and Region.
var agentStatusRules = []agentStatusRule{
	{
		Agent: "*", State: AgentStatusAsk, Name: "ask-controls", Region: regionTail,
		Pattern: regexp.MustCompile(`enter to select|esc to cancel|yes, and don't ask|yes/no|what should claude|what should codex|approve this|approve command|approval required|approval needed|allow this|would you like to run the following`),
		Example: "enter to select · ↑/↓ to navigate · esc to cancel",
		Note:    "Approval and question dialogs; matched on unquoted pane text only.",
	},
	{
		Agent: "*", State: AgentStatusAsk, Name: "ask-controls-under-working-footer", Region: regionTail,
		Pattern: regexp.MustCompile(`enter to select|esc to cancel|approval required|would you like to run the following`),
		Example: "would you like to run the following command?",
		Note:    "Narrower set used below a live working footer, where prose like `yes/no` is tool output.",
	},
	{
		Agent: "*", State: AgentStatusAsk, Name: "ask-kind-approval", Region: regionTail,
		Pattern: regexp.MustCompile(`enter to select|esc to cancel|yes, and don't ask|yes/no|approve this|approve command|approval required|approval needed|allow this|would you like to run the following`),
		Example: "approval required",
		Note:    "Chooses attention kind `approval` over `unknown`; same as ask-controls minus the free-text question phrases.",
	},
	{
		Agent: "*", State: AgentStatusTransition, Name: "completion-status-line", Region: regionStatusLine,
		Pattern: statusLinePrefix("goal achieved", "all tasks complete", "all tasks completed", "task completed", "finished"),
		Example: "◦ goal achieved",
		Note:    "Explicit completion row.",
	},
	{
		Agent: "*", State: AgentStatusError, Name: "error-status-line", Region: regionStatusLine,
		Pattern: statusLinePrefix("error:", "fatal", "traceback", "command failed", "exited with code"),
		Example: "error: connection refused",
		Note:    "Failure-shaped rows only; generic words like `errors` appear in idle suggestions.",
	},
	{
		Agent: "*", State: AgentStatusIdle, Name: "idle-composer-phrases", Region: regionTail,
		Pattern: regexp.MustCompile(`ask anything|ask codex to do anything|type your message|use /|new task|claude code`),
		Example: "› ask codex to do anything",
		Note:    "Composer placeholder or banner text.",
	},
	{
		Agent: "claude", State: AgentStatusRun, Name: "claude-interrupt-footer", Region: regionComposerFooter,
		Pattern: claudeInterruptFooter, Control: "esc to interrupt",
		Example: "⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
		Note:    "Claude shows the interrupt control below the ruled composer only while a turn runs (2.1.311).",
	},
	{
		Agent: "claude", State: AgentStatusRun, Name: "claude-waiting-background-agents", Region: regionAboveComposer,
		Pattern: regexp.MustCompile(`^[\p{S}*·•∙⋅]\s+waiting for (?:\d+ )?background (?:agents?|tasks?|shells?)(?: to finish)?(?:…|\.\.\.)?$`),
		Example: "* waiting for 2 background agents to finish",
		Note: "No spinner and no interrupt control, yet the main turn is blocked on subagents or shells. " +
			"The footer `N background tasks`, `N agents`, and the agent roster rows are NOT evidence: " +
			"they persist while Claude is idle at an empty prompt.",
	},
	{
		Agent: "codex", State: AgentStatusRun, Name: "codex-working-line", Region: regionStatusLine,
		Pattern: regexp.MustCompile(`^(?:working|thinking|pursuing goal|goal active|still running|tool use|compacting context|waiting for background terminal)(?:[\s\p{Z}\x{85}]*$|[\s\p{Z}\x{85}]*[(:·…-]|[\s\p{Z}\x{85}]*\.\.\.)`),
		Example: "◦ working (4m 40s • esc to interrupt)",
		Note:    "Codex busy row; the marker must be followed by a duration, separator, or end of line.",
	},
}

var agentStatusRuleIndex = func() map[string]*agentStatusRule {
	index := make(map[string]*agentStatusRule, len(agentStatusRules))
	for position := range agentStatusRules {
		index[agentStatusRules[position].Name] = &agentStatusRules[position]
	}
	return index
}()

func agentRule(name string) *agentStatusRule {
	rule := agentStatusRuleIndex[name]
	if rule == nil {
		panic("unknown agent status rule: " + name)
	}
	return rule
}

// appliesTo reports whether the rule is meant for this agent kind.
func (rule *agentStatusRule) appliesTo(kind string) bool {
	return rule.Agent == "*" || rule.Agent == kind
}

// matchesText applies a regionTail rule to caller-supplied lowercase text.
func (rule *agentStatusRule) matchesText(text string) bool {
	return rule.Pattern.MatchString(text)
}

// matchesLine applies a line-shaped rule to one lowercase row. Status-line rules
// see the normalized row; footer and above-composer rules see the trimmed row.
func (rule *agentStatusRule) matchesLine(line string) bool {
	switch rule.Region {
	case regionStatusLine:
		line = normalizedStatusLine(line)
	default:
		line = strings.TrimSpace(strings.ToLower(line))
	}
	if !rule.Pattern.MatchString(line) {
		return false
	}
	if rule.Control == "" {
		return true
	}
	for _, control := range strings.Split(line, "·") {
		if strings.TrimSpace(control) == rule.Control {
			return true
		}
	}
	return false
}

// matchesAnyLine reports whether any row of the lowercase text matches a status-line rule.
func (rule *agentStatusRule) matchesAnyLine(text string) bool {
	for _, line := range strings.Split(text, "\n") {
		if rule.matchesLine(line) {
			return true
		}
	}
	return false
}

// The classifier lowercases its lines before it looks for evidence.
var claudeUpdateBannerAnyCase = regexp.MustCompile(`(?i)` + claudeUpdateBanner.String())

// claudeAboveComposer reports whether lines[index] is directly above Claude's
// ruled composer: rule, `❯` prompt row, rule. Blank rows and the update banner
// may sit between the status row and the upper rule. Prose or scrollback that
// merely repeats the status text higher up therefore cannot count.
func claudeAboveComposer(lines []string, index int) bool {
	next := index + 1
	for ; next < len(lines); next++ {
		text := strings.TrimSpace(lines[next])
		if text == "" || claudeUpdateBannerAnyCase.MatchString(text) {
			continue
		}
		break
	}
	if next+2 >= len(lines) {
		return false
	}
	upper := strings.TrimSpace(lines[next])
	return (capacityRuleLine(upper) || claudeLabelledComposerRule.MatchString(upper)) &&
		strings.HasPrefix(strings.TrimSpace(lines[next+1]), "❯") &&
		capacityRuleLine(strings.TrimSpace(lines[next+2]))
}
