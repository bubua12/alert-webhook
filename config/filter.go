package config

import (
	"alert-webhook/utils"
	"fmt"
	"regexp"
	"strings"
	"sync"
)

const maxFilterRegexCacheSize = 256

var (
	filterRegexMu    sync.RWMutex
	filterRegexCache = make(map[string]*regexp.Regexp)
)

// AlertFilter 告警过滤规则配置
type AlertFilter struct {
	// 高级多维条件规则列表（按顺序评估，首次命中即决定放行或拦截）
	Rules []FilterRule `yaml:"rules,omitempty" json:"rules"`
	// 基于告警名称的过滤规则
	AlertName AlertNameFilter `yaml:"alert_name" json:"alert_name"`
	// 基于告警级别的过滤规则
	Severity SeverityFilter `yaml:"severity" json:"severity"`
}

// FilterRule 高级多维过滤规则
type FilterRule struct {
	ID         string            `yaml:"id,omitempty" json:"id,omitempty"`
	Name       string            `yaml:"name,omitempty" json:"name,omitempty"`
	Enabled    *bool             `yaml:"enabled,omitempty" json:"enabled,omitempty"`
	Action     string            `yaml:"action,omitempty" json:"action"`
	Status     string            `yaml:"status,omitempty" json:"status"`
	MatchMode  string            `yaml:"match_mode,omitempty" json:"match_mode"`
	Conditions []FilterCondition `yaml:"conditions,omitempty" json:"conditions"`
}

// IsEnabled returns whether the rule is enabled (defaults to true when Enabled is nil).
func (r FilterRule) IsEnabled() bool {
	return r.Enabled == nil || *r.Enabled
}

// Clone returns an isolated deep copy of FilterRule.
func (r FilterRule) Clone() FilterRule {
	cloned := r
	if r.Enabled != nil {
		cloned.Enabled = boolPtr(*r.Enabled)
	}
	cloned.Conditions = make([]FilterCondition, len(r.Conditions))
	copy(cloned.Conditions, r.Conditions)
	return cloned
}

// DisplayName returns a human-readable rule label (trimmed Name or "规则 #N").
func (r FilterRule) DisplayName(index int) string {
	if name := strings.TrimSpace(r.Name); name != "" {
		return name
	}
	return fmt.Sprintf("规则 #%d", index+1)
}

// FilterCondition 单个过滤条件
type FilterCondition struct {
	Field         string `yaml:"field" json:"field"`
	Key           string `yaml:"key,omitempty" json:"key,omitempty"`
	Operator      string `yaml:"operator" json:"operator"`
	Value         string `yaml:"value" json:"value"`
	CaseSensitive bool   `yaml:"case_sensitive,omitempty" json:"case_sensitive,omitempty"`
}

// AlertNameFilter 告警名称过滤规则
type AlertNameFilter struct {
	// 包含规则：只有在此列表中的告警名称才会被转发
	Include []string `yaml:"include" json:"include"`
	// 排除规则：在此列表中的告警名称不会被转发
	Exclude []string `yaml:"exclude" json:"exclude"`
}

// SeverityFilter 告警级别过滤规则
type SeverityFilter struct {
	// 包含规则：只有在此列表中的告警级别才会被转发
	Include []string `yaml:"include" json:"include"`
	// 排除规则：在此列表中的告警级别不会被转发
	Exclude []string `yaml:"exclude" json:"exclude"`
}

// FilterDecision describes whether an alert passes filter rules and why.
type FilterDecision struct {
	Allowed bool   `json:"allowed"`
	Reason  string `json:"reason"`
	Rule    string `json:"rule,omitempty"`
}

// AlertFilterInput carries full alert context for multi-dimensional filter evaluation.
type AlertFilterInput struct {
	Source      string
	Status      string
	AlertName   string
	Severity    string
	Instance    string
	Summary     string
	Description string
	Labels      map[string]string
	Annotations map[string]string
}

func compileFilterRegex(pattern string, caseSensitive bool) (*regexp.Regexp, error) {
	if _, err := regexp.Compile(pattern); err != nil {
		return nil, err
	}

	cacheKey := fmt.Sprintf("%t\x00%s", caseSensitive, pattern)
	filterRegexMu.RLock()
	if re, ok := filterRegexCache[cacheKey]; ok {
		filterRegexMu.RUnlock()
		return re, nil
	}
	filterRegexMu.RUnlock()

	effectivePattern := pattern
	if !caseSensitive {
		effectivePattern = "(?i:" + pattern + ")"
	}
	compiled, err := regexp.Compile(effectivePattern)
	if err != nil {
		return nil, err
	}

	filterRegexMu.Lock()
	if len(filterRegexCache) >= maxFilterRegexCacheSize {
		clear(filterRegexCache)
	}
	filterRegexCache[cacheKey] = compiled
	filterRegexMu.Unlock()

	return compiled, nil
}

func normalizeAlertFilter(f *AlertFilter) {
	if f == nil {
		return
	}
	if f.Rules == nil {
		f.Rules = []FilterRule{}
	}
	for i := range f.Rules {
		r := &f.Rules[i]
		r.ID = strings.TrimSpace(r.ID)
		r.Name = strings.TrimSpace(r.Name)
		r.Action = strings.ToLower(strings.TrimSpace(r.Action))
		if r.Action == "" {
			r.Action = "drop"
		}
		r.Status = strings.ToLower(strings.TrimSpace(r.Status))
		if r.Status == "" {
			r.Status = "all"
		}
		r.MatchMode = strings.ToLower(strings.TrimSpace(r.MatchMode))
		if r.MatchMode == "" {
			r.MatchMode = "all"
		}
		if r.Conditions == nil {
			r.Conditions = []FilterCondition{}
		}
		for j := range r.Conditions {
			c := &r.Conditions[j]
			c.Field = strings.ToLower(strings.TrimSpace(c.Field))
			if c.Field == "" {
				c.Field = "any"
			}
			c.Key = strings.TrimSpace(c.Key)
			c.Operator = strings.ToLower(strings.TrimSpace(c.Operator))
			if c.Operator == "" {
				c.Operator = "contains"
			}
			c.Value = strings.TrimSpace(c.Value)
		}
	}
	if f.AlertName.Include == nil {
		f.AlertName.Include = []string{}
	}
	if f.AlertName.Exclude == nil {
		f.AlertName.Exclude = []string{}
	}
	if f.Severity.Include == nil {
		f.Severity.Include = []string{}
	}
	if f.Severity.Exclude == nil {
		f.Severity.Exclude = []string{}
	}
}

func isValidFilterField(field string) bool {
	switch field {
	case "any", "alert_name", "severity", "instance", "summary", "description", "source", "label", "annotation":
		return true
	default:
		return false
	}
}

func isValidFilterOperator(op string) bool {
	switch op {
	case "contains", "not_contains", "equals", "not_equals", "wildcard", "regex":
		return true
	default:
		return false
	}
}

// ValidateAlertFilter validates advanced filter rules and returns errors/warnings.
func ValidateAlertFilter(f AlertFilter) []ValidationIssue {
	issues := make([]ValidationIssue, 0)
	for i, r := range f.Rules {
		prefix := fmt.Sprintf("filter.rules[%d]", i)
		label := r.DisplayName(i)

		action := strings.ToLower(strings.TrimSpace(r.Action))
		if action != "" && action != "drop" && action != "allow" {
			issues = append(issues, ValidationIssue{
				Field:   prefix + ".action",
				Level:   "error",
				Message: fmt.Sprintf("过滤规则「%s」动作无效 %q（支持 drop 或 allow）", label, r.Action),
			})
		}

		status := strings.ToLower(strings.TrimSpace(r.Status))
		if status != "" && status != "all" && status != "firing" && status != "resolved" {
			issues = append(issues, ValidationIssue{
				Field:   prefix + ".status",
				Level:   "error",
				Message: fmt.Sprintf("过滤规则「%s」状态范围无效 %q（支持 all、firing 或 resolved）", label, r.Status),
			})
		}

		matchMode := strings.ToLower(strings.TrimSpace(r.MatchMode))
		if matchMode != "" && matchMode != "all" && matchMode != "any" {
			issues = append(issues, ValidationIssue{
				Field:   prefix + ".match_mode",
				Level:   "error",
				Message: fmt.Sprintf("过滤规则「%s」匹配模式无效 %q（支持 all 或 any）", label, r.MatchMode),
			})
		}

		if len(r.Conditions) == 0 && (status == "" || status == "all") {
			level := "warning"
			msg := fmt.Sprintf("过滤规则「%s」尚未添加任何匹配条件（已停用）", label)
			if r.IsEnabled() {
				level = "error"
				msg = fmt.Sprintf("过滤规则「%s」在状态为 all 时至少需要 1 个匹配条件，否则将影响全部告警", label)
			}
			issues = append(issues, ValidationIssue{
				Field:   prefix + ".conditions",
				Level:   level,
				Message: msg,
			})
		}

		for j, cond := range r.Conditions {
			cPrefix := fmt.Sprintf("%s.conditions[%d]", prefix, j)
			field := strings.ToLower(strings.TrimSpace(cond.Field))
			if field == "" {
				field = "any"
			}
			if !isValidFilterField(field) {
				issues = append(issues, ValidationIssue{
					Field:   cPrefix + ".field",
					Level:   "error",
					Message: fmt.Sprintf("过滤规则「%s」条件 #%d 字段无效 %q", label, j+1, cond.Field),
				})
			}
			if (field == "label" || field == "annotation") && strings.TrimSpace(cond.Key) == "" {
				issues = append(issues, ValidationIssue{
					Field:   cPrefix + ".key",
					Level:   "error",
					Message: fmt.Sprintf("过滤规则「%s」条件 #%d 选择 %s 时必须填写 Key", label, j+1, field),
				})
			}

			op := strings.ToLower(strings.TrimSpace(cond.Operator))
			if op == "" {
				op = "contains"
			}
			if !isValidFilterOperator(op) {
				issues = append(issues, ValidationIssue{
					Field:   cPrefix + ".operator",
					Level:   "error",
					Message: fmt.Sprintf("过滤规则「%s」条件 #%d 操作符无效 %q", label, j+1, cond.Operator),
				})
			}

			val := strings.TrimSpace(cond.Value)
			if val == "" {
				issues = append(issues, ValidationIssue{
					Field:   cPrefix + ".value",
					Level:   "error",
					Message: fmt.Sprintf("过滤规则「%s」条件 #%d 匹配值不能为空", label, j+1),
				})
			} else if op == "regex" {
				if _, err := compileFilterRegex(val, cond.CaseSensitive); err != nil {
					issues = append(issues, ValidationIssue{
						Field:   cPrefix + ".value",
						Level:   "error",
						Message: fmt.Sprintf("过滤规则「%s」条件 #%d 正则表达式语法错误: %v", label, j+1, err),
					})
				}
			}
		}
	}
	return issues
}

func extractFilterFieldValues(input AlertFilterInput, field, key string) []string {
	alertName := input.AlertName
	if alertName == "" && input.Labels != nil {
		alertName = input.Labels["alertname"]
	}
	severity := input.Severity
	if severity == "" && input.Labels != nil {
		severity = input.Labels["severity"]
	}
	instance := input.Instance
	if instance == "" && input.Labels != nil {
		instance = input.Labels["instance"]
	}
	summary := input.Summary
	if summary == "" && input.Annotations != nil {
		summary = input.Annotations["summary"]
	}
	description := input.Description
	if description == "" && input.Annotations != nil {
		description = input.Annotations["description"]
	}

	mappedSeverity := ""
	if trimmedSev := strings.TrimSpace(severity); trimmedSev != "" {
		lowerSev := strings.ToLower(trimmedSev)
		if m := utils.MapSeverity(lowerSev); m != "" && m != lowerSev && !strings.EqualFold(m, severity) {
			mappedSeverity = m
		}
	}

	switch field {
	case "alert_name":
		return []string{alertName}
	case "severity":
		vals := []string{severity}
		if mappedSeverity != "" {
			vals = append(vals, mappedSeverity)
		}
		return vals
	case "instance":
		return []string{instance}
	case "summary":
		return []string{summary}
	case "description":
		return []string{description}
	case "source":
		return []string{input.Source}
	case "label":
		val := ""
		if input.Labels != nil {
			val = input.Labels[key]
		}
		if val == "" {
			switch key {
			case "alertname":
				val = alertName
			case "severity":
				val = severity
			case "instance":
				val = instance
			}
		}
		return []string{val}
	case "annotation":
		val := ""
		if input.Annotations != nil {
			val = input.Annotations[key]
		}
		if val == "" {
			switch key {
			case "summary":
				val = summary
			case "description":
				val = description
			}
		}
		return []string{val}
	case "any", "":
		vals := make([]string, 0, 8+len(input.Labels)+len(input.Annotations))
		add := func(s string) {
			if s != "" {
				vals = append(vals, s)
			}
		}
		add(alertName)
		add(severity)
		add(mappedSeverity)
		add(instance)
		add(summary)
		add(description)
		add(input.Source)
		for _, v := range input.Labels {
			add(v)
		}
		for _, v := range input.Annotations {
			add(v)
		}
		if input.Labels != nil {
			ns := strings.TrimSpace(input.Labels["namespace"])
			pod := strings.TrimSpace(input.Labels["pod"])
			if ns != "" && pod != "" {
				vals = append(vals, ns+"/"+pod)
			}
		}
		if len(vals) == 0 {
			return []string{""}
		}
		return vals
	default:
		return []string{""}
	}
}

func matchFilterCondition(input AlertFilterInput, cond FilterCondition) bool {
	targetVal := strings.TrimSpace(cond.Value)
	if targetVal == "" {
		return false
	}

	field := strings.ToLower(strings.TrimSpace(cond.Field))
	if field == "" {
		field = "any"
	}
	op := strings.ToLower(strings.TrimSpace(cond.Operator))
	if op == "" {
		op = "contains"
	}
	candidates := extractFilterFieldValues(input, field, strings.TrimSpace(cond.Key))

	matchSingle := func(candidate string) bool {
		switch op {
		case "contains", "not_contains":
			if cond.CaseSensitive {
				return strings.Contains(candidate, targetVal)
			}
			return strings.Contains(strings.ToLower(candidate), strings.ToLower(targetVal))
		case "equals", "not_equals":
			if cond.CaseSensitive {
				return candidate == targetVal
			}
			return strings.EqualFold(candidate, targetVal)
		case "wildcard":
			if cond.CaseSensitive {
				return matchesPattern(candidate, targetVal)
			}
			return matchesPattern(strings.ToLower(candidate), strings.ToLower(targetVal))
		case "regex":
			re, err := compileFilterRegex(targetVal, cond.CaseSensitive)
			if err != nil {
				return false
			}
			return re.MatchString(candidate)
		default:
			return false
		}
	}

	switch op {
	case "contains", "equals", "wildcard", "regex":
		for _, cand := range candidates {
			if matchSingle(cand) {
				return true
			}
		}
		return false
	case "not_contains", "not_equals":
		for _, cand := range candidates {
			if matchSingle(cand) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func formatFilterConditionSummary(cond FilterCondition) string {
	field := strings.ToLower(strings.TrimSpace(cond.Field))
	if field == "" {
		field = "any"
	}
	key := strings.TrimSpace(cond.Key)
	fieldLabel := field
	switch field {
	case "any":
		fieldLabel = "任意文本"
	case "alert_name":
		fieldLabel = "告警名称"
	case "severity":
		fieldLabel = "级别"
	case "instance":
		fieldLabel = "实例"
	case "summary":
		fieldLabel = "摘要"
	case "description":
		fieldLabel = "描述"
	case "source":
		fieldLabel = "来源"
	case "label":
		fieldLabel = fmt.Sprintf("label[%s]", key)
	case "annotation":
		fieldLabel = fmt.Sprintf("annotation[%s]", key)
	}

	op := strings.ToLower(strings.TrimSpace(cond.Operator))
	if op == "" {
		op = "contains"
	}
	opLabel := op
	switch op {
	case "contains":
		opLabel = "包含"
	case "not_contains":
		opLabel = "不包含"
	case "equals":
		opLabel = "等于"
	case "not_equals":
		opLabel = "不等于"
	case "wildcard":
		opLabel = "通配"
	case "regex":
		opLabel = "正则"
	}

	return fmt.Sprintf("%s %s %q", fieldLabel, opLabel, strings.TrimSpace(cond.Value))
}

func formatFilterRuleDetail(status string, conds []FilterCondition) string {
	parts := make([]string, 0, 4)
	if status == "firing" || status == "resolved" {
		parts = append(parts, "状态="+status)
	}
	const maxCondDisplay = 3
	limit := len(conds)
	if limit > maxCondDisplay {
		limit = maxCondDisplay
	}
	for i := 0; i < limit; i++ {
		parts = append(parts, formatFilterConditionSummary(conds[i]))
	}
	if len(conds) > maxCondDisplay {
		parts = append(parts, fmt.Sprintf("等 %d 项", len(conds)))
	}
	return strings.Join(parts, "; ")
}

// EvaluateAlert evaluates full alert context against advanced Filter.Rules first,
// then falls back to AlertName and Severity rules.
func (c *AppConfig) EvaluateAlert(input AlertFilterInput) FilterDecision {
	if c == nil {
		return FilterDecision{Allowed: true, Reason: "未配置过滤规则，默认放行"}
	}

	alertName := input.AlertName
	if alertName == "" && input.Labels != nil {
		alertName = input.Labels["alertname"]
	}
	severity := input.Severity
	if severity == "" && input.Labels != nil {
		severity = input.Labels["severity"]
	}

	// 1. 高级多维规则引擎（按配置顺序执行，首次命中即停）
	for idx, rule := range c.Filter.Rules {
		if !rule.IsEnabled() {
			continue
		}
		action := strings.ToLower(strings.TrimSpace(rule.Action))
		if action == "" {
			action = "drop"
		}
		if action != "drop" && action != "allow" {
			continue
		}

		status := strings.ToLower(strings.TrimSpace(rule.Status))
		if status == "" {
			status = "all"
		}
		if status != "all" && status != "firing" && status != "resolved" {
			continue
		}
		if status == "all" && len(rule.Conditions) == 0 {
			continue
		}
		if (status == "firing" || status == "resolved") && !strings.EqualFold(strings.TrimSpace(input.Status), status) {
			continue
		}

		matchMode := strings.ToLower(strings.TrimSpace(rule.MatchMode))
		if matchMode == "" {
			matchMode = "all"
		}

		matched := false
		var detailConds []FilterCondition
		if len(rule.Conditions) == 0 {
			matched = true
		} else if matchMode == "any" {
			for _, cond := range rule.Conditions {
				if matchFilterCondition(input, cond) {
					matched = true
					detailConds = append(detailConds, cond)
				}
			}
		} else {
			matched = true
			for _, cond := range rule.Conditions {
				if !matchFilterCondition(input, cond) {
					matched = false
					break
				}
			}
			if matched {
				detailConds = rule.Conditions
			}
		}

		if !matched {
			continue
		}

		label := rule.DisplayName(idx)
		detail := formatFilterRuleDetail(status, detailConds)
		if action == "allow" {
			return FilterDecision{
				Allowed: true,
				Reason:  fmt.Sprintf("命中放行规则「%s」（%s）", label, detail),
				Rule:    fmt.Sprintf("rules[%d]:allow:%s", idx, label),
			}
		}
		return FilterDecision{
			Allowed: false,
			Reason:  fmt.Sprintf("命中拦截规则「%s」（%s）", label, detail),
			Rule:    fmt.Sprintf("rules[%d]:drop:%s", idx, label),
		}
	}

	// 2. 告警名称排除规则（优先级高于包含规则）
	for _, pattern := range c.Filter.AlertName.Exclude {
		if matchesPattern(alertName, pattern) {
			return FilterDecision{
				Allowed: false,
				Reason:  fmt.Sprintf("告警名称 %q 匹配排除规则 %q", alertName, pattern),
				Rule:    "alert_name.exclude:" + pattern,
			}
		}
	}

	// 3. 告警名称包含规则
	if len(c.Filter.AlertName.Include) > 0 {
		matched := false
		for _, pattern := range c.Filter.AlertName.Include {
			if matchesPattern(alertName, pattern) {
				matched = true
				break
			}
		}
		if !matched {
			return FilterDecision{
				Allowed: false,
				Reason:  fmt.Sprintf("告警名称 %q 未匹配任何包含规则", alertName),
				Rule:    "alert_name.include",
			}
		}
	}

	// 4. 告警级别排除规则
	for _, pattern := range c.Filter.Severity.Exclude {
		if matchesPattern(severity, pattern) {
			return FilterDecision{
				Allowed: false,
				Reason:  fmt.Sprintf("告警级别 %q 匹配排除规则 %q", severity, pattern),
				Rule:    "severity.exclude:" + pattern,
			}
		}
	}

	// 5. 告警级别包含规则
	if len(c.Filter.Severity.Include) > 0 {
		matched := false
		for _, pattern := range c.Filter.Severity.Include {
			if matchesPattern(severity, pattern) {
				matched = true
				break
			}
		}
		if !matched {
			return FilterDecision{
				Allowed: false,
				Reason:  fmt.Sprintf("告警级别 %q 未匹配任何包含规则", severity),
				Rule:    "severity.include",
			}
		}
	}

	return FilterDecision{
		Allowed: true,
		Reason:  "通过所有过滤规则",
	}
}

// EvaluateAlertFilter evaluates alertName and severity against filter rules and returns a structured decision.
func (c *AppConfig) EvaluateAlertFilter(alertName, severity string) FilterDecision {
	return c.EvaluateAlert(AlertFilterInput{
		AlertName: alertName,
		Severity:  severity,
	})
}

// ShouldSendAlert 根据过滤规则判断是否应该发送告警
func (c *AppConfig) ShouldSendAlert(alertName, severity string) bool {
	return c.EvaluateAlertFilter(alertName, severity).Allowed
}

// matchesPattern supports exact match and '*' wildcard matching.
func matchesPattern(value, pattern string) bool {
	if value == pattern {
		return true
	}
	if strings.Contains(pattern, "*") {
		return matchWildcard(value, pattern)
	}
	return false
}

// matchWildcard implements full '*' globbing across UTF-8 runes.
func matchWildcard(value, pattern string) bool {
	v := []rune(value)
	p := []rune(pattern)

	vi, pi := 0, 0
	starIdx, matchIdx := -1, 0

	for vi < len(v) {
		if pi < len(p) && p[pi] == v[vi] {
			vi++
			pi++
		} else if pi < len(p) && p[pi] == '*' {
			starIdx = pi
			matchIdx = vi
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			vi = matchIdx
		} else {
			return false
		}
	}

	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}
