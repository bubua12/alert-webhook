package utils

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/alertmanager/template"
)

func TestGetShanghaiLocation(t *testing.T) {
	loc := GetShanghaiLocation()
	if loc == nil {
		t.Fatal("expected non-nil Shanghai location")
	}
	utcTime := time.Date(2026, 1, 15, 0, 0, 0, 0, time.UTC)
	shTime := utcTime.In(loc)
	if shTime.Hour() != 8 {
		t.Fatalf("expected 08:00 in Asia/Shanghai for 00:00 UTC, got %02d:00", shTime.Hour())
	}
}

func TestAlertFormattersUseShanghaiTime(t *testing.T) {
	startsUTC := time.Date(2026, 6, 1, 2, 30, 45, 0, time.UTC) // 10:30:45 CST
	endsUTC := time.Date(2026, 6, 1, 3, 45, 10, 0, time.UTC)   // 11:45:10 CST

	firingData := template.Data{
		Status: "firing",
		Alerts: []template.Alert{
			{
				Status: "firing",
				Labels: template.KV{
					"alertname": "HighCPU",
					"severity":  "critical",
					"instance":  "10.0.0.1:9100",
				},
				Annotations: template.KV{
					"summary":     "CPU > 90%",
					"description": "CPU sustained high usage",
				},
				StartsAt: startsUTC,
			},
		},
	}

	wechatMsg := AlertFormatWechat(firingData)
	dingMsg := AlertFormatDingtalk(firingData)
	feishuMsg := AlertFormatFeishu(firingData)

	for name, msg := range map[string]string{
		"wechat":   wechatMsg,
		"dingtalk": dingMsg,
		"feishu":   feishuMsg,
	} {
		if !strings.Contains(msg, "2026-06-01 10:30:45") {
			t.Errorf("%s firing formatter did not convert to Asia/Shanghai time, got:\n%s", name, msg)
		}
		if !strings.Contains(msg, "HighCPU") {
			t.Errorf("%s firing formatter missing alertname", name)
		}
		if !strings.Contains(msg, "P1") {
			t.Errorf("%s firing formatter missing mapped severity P1", name)
		}
	}

	resolvedData := template.Data{
		Status: "resolved",
		Alerts: []template.Alert{
			{
				Status: "resolved",
				Labels: template.KV{
					"alertname": "HighCPU",
					"severity":  "critical",
				},
				StartsAt: startsUTC,
				EndsAt:   endsUTC,
			},
		},
	}

	for name, msg := range map[string]string{
		"wechat":   AlertFormatWechat(resolvedData),
		"dingtalk": AlertFormatDingtalk(resolvedData),
		"feishu":   AlertFormatFeishu(resolvedData),
	} {
		if !strings.Contains(msg, "2026-06-01 11:45:10") {
			t.Errorf("%s resolved formatter did not convert EndsAt to Asia/Shanghai time, got:\n%s", name, msg)
		}
	}
}

func TestSplitWeChatAlerts(t *testing.T) {
	alerts := make([]template.Alert, 0, 25)
	for i := 0; i < 25; i++ {
		alerts = append(alerts, template.Alert{
			Status: "firing",
			Labels: template.KV{
				"alertname": "BatchTestAlert",
				"severity":  "warning",
				"instance":  "node-01",
			},
			Annotations: template.KV{
				"summary":     strings.Repeat("S", 120),
				"description": strings.Repeat("D", 180),
			},
			StartsAt: time.Now(),
		})
	}

	batches := SplitWeChatAlerts(template.Data{
		Status: "firing",
		Alerts: alerts,
	})
	if len(batches) < 2 {
		t.Fatalf("expected multiple WeChat batches, got %d", len(batches))
	}
	total := 0
	for i, b := range batches {
		rendered := AlertFormatWechat(b)
		if len(rendered) > 4000 {
			t.Errorf("batch %d exceeded 4000 bytes: %d", i, len(rendered))
		}
		total += len(b.Alerts)
	}
	if total != 25 {
		t.Fatalf("expected 25 total alerts across batches, got %d", total)
	}
}

func TestFilterValidAlertsAndMappings(t *testing.T) {
	alerts := []template.Alert{
		{Labels: template.KV{"alertname": "A", "severity": "none"}},
		{Labels: template.KV{"alertname": "B", "severity": "warning"}},
	}
	valid := FilterValidAlerts(alerts)
	if len(valid) != 1 || valid[0].Labels["alertname"] != "B" {
		t.Fatalf("unexpected FilterValidAlerts result: %+v", valid)
	}

	if MapSeverity("emergency") != "P0" || MapSeverity("critical") != "P1" || MapSeverity("warning") != "P2" || MapSeverity("info") != "P3" {
		t.Fatal("unexpected MapSeverity mapping")
	}
}

func TestValidateWebhookResponse(t *testing.T) {
	cases := []struct {
		name    string
		client  string
		status  int
		body    string
		wantErr bool
	}{
		{"wechat ok", "wechat", http.StatusOK, `{"errcode":0,"errmsg":"ok"}`, false},
		{"wechat errcode", "wechat", http.StatusOK, `{"errcode":93000,"errmsg":"invalid key"}`, true},
		{"dingtalk ok", "dingtalk", http.StatusOK, `{"errcode":0,"errmsg":"ok"}`, false},
		{"dingtalk errcode", "dingtalk", http.StatusOK, `{"errcode":310000,"errmsg":"keywords not in content"}`, true},
		{"feishu v2 ok", "feishu", http.StatusOK, `{"code":0,"msg":"success"}`, false},
		{"feishu v2 error", "feishu", http.StatusOK, `{"code":19021,"msg":"sign match fail"}`, true},
		{"feishu v1 error", "feishu", http.StatusOK, `{"StatusCode":9499,"StatusMessage":"bad request"}`, true},
		{"http 500", "wechat", http.StatusInternalServerError, `internal error`, true},
		{"plain 200", "wechat", http.StatusOK, `ok`, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateWebhookResponse(tc.client, tc.status, []byte(tc.body))
			if (err != nil) != tc.wantErr {
				t.Fatalf("ValidateWebhookResponse() err=%v, wantErr=%v", err, tc.wantErr)
			}
		})
	}
}

func TestValidateWebhookResponseRateLimit(t *testing.T) {
	cases := []struct {
		name        string
		client      string
		status      int
		body        string
		rateLimited bool
	}{
		{"wechat 45009", "wechat", http.StatusOK, `{"errcode":45009,"errmsg":"api freq out of limit"}`, true},
		{"wechat 40001", "wechat", http.StatusOK, `{"errcode":40001,"errmsg":"invalid credential"}`, false},
		{"dingtalk 130101", "dingtalk", http.StatusOK, `{"errcode":130101,"errmsg":"too many messages"}`, true},
		{"dingtalk 310000", "dingtalk", http.StatusOK, `{"errcode":310000,"errmsg":"sign error"}`, false},
		{"feishu 11232", "feishu", http.StatusOK, `{"code":11232,"msg":"rate limited"}`, true},
		{"feishu 99991400", "feishu", http.StatusOK, `{"code":99991400,"msg":"frequency limit"}`, true},
		{"feishu statuscode 11232", "feishu", http.StatusOK, `{"StatusCode":11232,"StatusMessage":"rate limited"}`, true},
		{"feishu 19021", "feishu", http.StatusOK, `{"code":19021,"msg":"forbidden"}`, false},
		{"http 429", "wechat", http.StatusTooManyRequests, `too many requests`, true},
		{"http 500", "wechat", http.StatusInternalServerError, `server error`, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateWebhookResponse(tc.client, tc.status, []byte(tc.body))
			if err == nil {
				t.Fatal("expected error")
			}
			if IsRateLimitError(err) != tc.rateLimited {
				t.Fatalf("IsRateLimitError(%v) = %v, want %v", err, IsRateLimitError(err), tc.rateLimited)
			}
		})
	}

	if IsRateLimitError(nil) {
		t.Fatal("IsRateLimitError(nil) must be false")
	}
	if IsRateLimitError(errors.New("plain error")) {
		t.Fatal("IsRateLimitError(plain) must be false")
	}
}

func makeStormTestData(count int) template.Data {
	alerts := make([]template.Alert, 0, count)
	now := time.Now()
	for i := 0; i < count; i++ {
		alerts = append(alerts, template.Alert{
			Status: "firing",
			Labels: template.KV{
				"alertname": "KubePodNotReady",
				"severity":  "warning",
				"instance":  "pod-" + strconv.Itoa(i),
			},
			Annotations: template.KV{
				"summary":     "Pod has been in a non-ready state for more than 15 minutes.",
				"description": "Pod syncplant-backend/pod-" + strconv.Itoa(i) + " " + strings.Repeat("d", 140),
			},
			StartsAt: now,
		})
	}
	return template.Data{
		Status: "firing",
		Alerts: alerts,
	}
}

func TestRenderWeChatMessagesStormCollapse(t *testing.T) {
	data := makeStormTestData(500)
	msgs, omitted := RenderWeChatMessages(data, 5)
	if len(msgs) == 0 || len(msgs) > 5 {
		t.Fatalf("expected 1..5 batches, got %d", len(msgs))
	}
	if omitted <= 0 {
		t.Fatalf("expected omitted > 0 for 500 alerts, got %d", omitted)
	}
	for i, msg := range msgs {
		if len(msg) > wechatMaxMessageBytes {
			t.Fatalf("batch %d exceeded %d bytes: %d", i, wechatMaxMessageBytes, len(msg))
		}
	}
	last := msgs[len(msgs)-1]
	if !strings.Contains(last, "告警风暴折叠") || !strings.Contains(last, "500") || !strings.Contains(last, strconv.Itoa(omitted)) {
		t.Fatalf("expected collapse notice in last batch, got:\n%s", last)
	}
}

func TestFormatDingtalkAndFeishuCapped(t *testing.T) {
	small := makeStormTestData(2)
	dtSmall, dtOmitted0 := FormatDingtalkCapped(small, 16000)
	if dtOmitted0 != 0 || dtSmall != AlertFormatDingtalk(small) {
		t.Fatalf("expected uncapped DingTalk output to match AlertFormatDingtalk, omitted=%d", dtOmitted0)
	}
	fsSmall, fsOmitted0 := FormatFeishuCapped(small, 20000)
	if fsOmitted0 != 0 || fsSmall != AlertFormatFeishu(small) {
		t.Fatalf("expected uncapped Feishu output to match AlertFormatFeishu, omitted=%d", fsOmitted0)
	}

	storm := makeStormTestData(200)
	dtMsg, dtOmitted := FormatDingtalkCapped(storm, 4000)
	if dtOmitted <= 0 || len(dtMsg) > 4000 {
		t.Fatalf("expected truncated DingTalk message <= 4000B with omitted > 0, len=%d omitted=%d", len(dtMsg), dtOmitted)
	}
	if !strings.Contains(dtMsg, "告警风暴折叠") || !strings.Contains(dtMsg, "200") || !strings.Contains(dtMsg, strconv.Itoa(dtOmitted)) {
		t.Fatalf("missing DingTalk collapse notice:\n%s", dtMsg)
	}

	fsMsg, fsOmitted := FormatFeishuCapped(storm, 4000)
	if fsOmitted <= 0 || len(fsMsg) > 4000 {
		t.Fatalf("expected truncated Feishu message <= 4000B with omitted > 0, len=%d omitted=%d", len(fsMsg), fsOmitted)
	}
	if !strings.Contains(fsMsg, "告警风暴折叠") || !strings.Contains(fsMsg, "200") || !strings.Contains(fsMsg, strconv.Itoa(fsOmitted)) {
		t.Fatalf("missing Feishu collapse notice:\n%s", fsMsg)
	}
}

func TestSeverityNormalizationAndColors(t *testing.T) {
	cases := []struct {
		input     string
		wantLevel string
		wantColor string
	}{
		{"emergency", "P0", "red"},
		{"P0", "P0", "red"},
		{" p0 ", "P0", "red"},
		{"critical", "P1", "red"},
		{"P1", "P1", "red"},
		{"Critical", "P1", "red"},
		{"warning", "P2", "warning"},
		{"warn", "P2", "warning"},
		{"WARN", "P2", "warning"},
		{"p2", "P2", "warning"},
		{"P2", "P2", "warning"},
		{"info", "P3", "comment"},
		{"P3", "P3", "comment"},
		{"custom", "custom", "comment"},
		{" custom ", "custom", "comment"},
		{"", "", "comment"},
	}
	for _, tc := range cases {
		if got := MapSeverity(tc.input); got != tc.wantLevel {
			t.Errorf("MapSeverity(%q) = %q, want %q", tc.input, got, tc.wantLevel)
		}
		if got := MapSeverityColor(tc.input); got != tc.wantColor {
			t.Errorf("MapSeverityColor(%q) = %q, want %q", tc.input, got, tc.wantColor)
		}
	}

	alerts := []template.Alert{
		{Labels: template.KV{"severity": "info"}},
		{Labels: template.KV{"severity": "WARN"}},
		{Labels: template.KV{"severity": "P1"}},
	}
	if got := getHighestSeverity(alerts); got != "p1" {
		t.Errorf("getHighestSeverity() = %q, want p1", got)
	}

	alertsWithP0 := []template.Alert{
		{Labels: template.KV{"severity": "critical"}},
		{Labels: template.KV{"severity": " p0 "}},
	}
	if got := getHighestSeverity(alertsWithP0); got != "p0" {
		t.Errorf("getHighestSeverity() = %q, want p0", got)
	}

	alertsUnknown := []template.Alert{
		{Labels: template.KV{"severity": "mystery"}},
	}
	if got := getHighestSeverity(alertsUnknown); got != "mystery" {
		t.Errorf("getHighestSeverity() = %q, want mystery", got)
	}
	if got := MapSeverityColor(getHighestSeverity(alertsUnknown)); got == "black" || got != "comment" {
		t.Errorf("unknown highest severity color = %q, want comment", got)
	}
}

func TestFormatAlertDuration(t *testing.T) {
	base := time.Date(2026, 6, 1, 10, 0, 0, 0, time.UTC)
	cases := []struct {
		name   string
		starts time.Time
		ends   time.Time
		want   string
	}{
		{"0s", base, base, "0秒"},
		{"500ms", base, base.Add(500 * time.Millisecond), "< 1秒"},
		{"45s", base, base.Add(45 * time.Second), "45秒"},
		{"5m", base, base.Add(5 * time.Minute), "5分"},
		{"9m20s", base, base.Add(9*time.Minute + 20*time.Second), "9分20秒"},
		{"7m21s", base, base.Add(7*time.Minute + 21*time.Second), "7分21秒"},
		{"1h", base, base.Add(time.Hour), "1小时"},
		{"1h37m", base, base.Add(time.Hour + 37*time.Minute), "1小时37分"},
		{"25h5m", base, base.Add(25*time.Hour + 5*time.Minute), "1天1小时5分"},
		{"48h", base, base.Add(48 * time.Hour), "2天"},
		{"zero start", time.Time{}, base, ""},
		{"zero end", base, time.Time{}, ""},
		{"both zero", time.Time{}, time.Time{}, ""},
		{"negative", base.Add(time.Minute), base, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := FormatAlertDuration(tc.starts, tc.ends); got != tc.want {
				t.Fatalf("FormatAlertDuration() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAlertFormatWechatFiringDetails(t *testing.T) {
	startsUTC := time.Date(2026, 6, 1, 2, 0, 0, 0, time.UTC) // 10:00:00 CST
	cases := []struct {
		name      string
		severity  string
		wantLevel string
		wantColor string
	}{
		{"emergency", "emergency", "P0", "red"},
		{"critical", "critical", "P1", "red"},
		{"P1", "P1", "P1", "red"},
		{"warning", "warning", "P2", "warning"},
		{"warn", "warn", "P2", "warning"},
		{"P2", "P2", "P2", "warning"},
		{"info", "info", "P3", "comment"},
		{"unknown", "mystery", "mystery", "comment"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			data := template.Data{
				Status: "firing",
				Alerts: []template.Alert{
					{
						Status: "firing",
						Labels: template.KV{
							"alertname": "TestAlert",
							"severity":  tc.severity,
							"project":   "secret-project",
							"instance":  "10.0.0.1:9100",
						},
						Annotations: template.KV{
							"summary":     "Something happened",
							"description": "single line detail",
						},
						StartsAt: startsUTC,
					},
				},
			}
			msg := AlertFormatWechat(data)
			wantHeader := "### 🔥 <font color=\"" + tc.wantColor + "\">Prometheus 告警通知</font>\n请关注告警信息，相关人员请注意\n"
			if !strings.HasPrefix(msg, wantHeader) {
				t.Fatalf("unexpected header, want prefix:\n%s\ngot:\n%s", wantHeader, msg)
			}
			if !strings.Contains(msg, "> **状态: <font color=\""+tc.wantColor+"\">告警中</font>**\n") {
				t.Errorf("missing highlighted status in:\n%s", msg)
			}
			if !strings.Contains(msg, "> **名称: <font color=\""+tc.wantColor+"\">TestAlert</font>**\n") {
				t.Errorf("missing highlighted alertname in:\n%s", msg)
			}
			if !strings.Contains(msg, "> **级别: <font color=\""+tc.wantColor+"\">"+tc.wantLevel+"</font>**\n") {
				t.Errorf("missing highlighted severity in:\n%s", msg)
			}
			if strings.Contains(msg, "项目") || strings.Contains(msg, "secret-project") {
				t.Errorf("project must be omitted, got:\n%s", msg)
			}
			if strings.Contains(msg, `color="black"`) {
				t.Errorf("must not contain color=\"black\", got:\n%s", msg)
			}
			wantDesc := "> **描述:**\n> ```\n> single line detail\n> ```\n"
			if !strings.Contains(msg, wantDesc) {
				t.Errorf("missing fenced description block, want:\n%s\ngot:\n%s", wantDesc, msg)
			}
			if !strings.Contains(msg, "> **时间:** 2026-06-01 10:00:00\n") {
				t.Errorf("missing firing timestamp in:\n%s", msg)
			}
		})
	}
}

func TestAlertFormatWechatTargetServiceAndDescription(t *testing.T) {
	startsUTC := time.Date(2026, 6, 1, 2, 0, 0, 0, time.UTC)

	t.Run("namespace and pod take priority over service", func(t *testing.T) {
		msg := AlertFormatWechat(template.Data{
			Status: "firing",
			Alerts: []template.Alert{{
				Status: "firing",
				Labels: template.KV{
					"alertname": "PodCrashLoop",
					"severity":  "critical",
					"namespace": "prod",
					"pod":       "api-`v1`",
					"service":   "api-svc",
					"project":   "ignored-proj",
				},
				Annotations: template.KV{
					"description": "line 1\r\n```yaml\r\nfoo: bar\r\n```\rline 4",
				},
				StartsAt: startsUTC,
			}},
		})
		if !strings.Contains(msg, "> **对象:** `prod/api-'v1'`\n") {
			t.Errorf("expected namespace/pod with backticks escaped, got:\n%s", msg)
		}
		if strings.Contains(msg, "> **服务:**") {
			t.Errorf("service must not appear when pod is present, got:\n%s", msg)
		}
		if strings.Contains(msg, "项目") {
			t.Errorf("project must be omitted, got:\n%s", msg)
		}
		wantDesc := "> **描述:**\n> ```\n> line 1\n> '''yaml\n> foo: bar\n> '''\n> line 4\n> ```\n"
		if !strings.Contains(msg, wantDesc) {
			t.Errorf("unexpected description block, want:\n%s\ngot:\n%s", wantDesc, msg)
		}
		for _, line := range strings.Split(strings.TrimSuffix(wantDesc, "\n"), "\n") {
			if !strings.HasPrefix(line, "> ") {
				t.Errorf("description line missing '> ' prefix: %q", line)
			}
		}
	})

	t.Run("pod only", func(t *testing.T) {
		msg := AlertFormatWechat(template.Data{
			Status: "firing",
			Alerts: []template.Alert{{
				Status: "firing",
				Labels: template.KV{
					"alertname": "PodOOM",
					"severity":  "warning",
					"pod":       "worker-0",
					"app":       "worker",
				},
				Annotations: template.KV{
					"description": "   \n\t  ",
				},
				StartsAt: startsUTC,
			}},
		})
		if !strings.Contains(msg, "> **对象:** `worker-0`\n") {
			t.Errorf("expected pod-only target, got:\n%s", msg)
		}
		if strings.Contains(msg, "> **服务:**") {
			t.Errorf("service must not appear when pod is present, got:\n%s", msg)
		}
		if strings.Contains(msg, "> **描述:**") {
			t.Errorf("empty/whitespace description must be omitted, got:\n%s", msg)
		}
	})

	t.Run("service fallbacks", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			labels template.KV
			want   string
		}{
			{"service", template.KV{"service": "svc-a", "app": "app-b"}, "`svc-a`"},
			{"app", template.KV{"app": "app-b", "application": "app-c"}, "`app-b`"},
			{"application", template.KV{"application": "app-c", "service_name": "svc-d"}, "`app-c`"},
			{"service_name", template.KV{"service_name": "svc-d"}, "`svc-d`"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tc.labels["alertname"] = "SvcDown"
				tc.labels["severity"] = "P2"
				msg := AlertFormatWechat(template.Data{
					Status: "firing",
					Alerts: []template.Alert{{Labels: tc.labels}},
				})
				if !strings.Contains(msg, "> **服务:** "+tc.want+"\n") {
					t.Errorf("expected service %s, got:\n%s", tc.want, msg)
				}
			})
		}
	})
}

func TestAlertFormatWechatResolvedAndDurationAcrossChannels(t *testing.T) {
	startsUTC := time.Date(2026, 6, 1, 2, 0, 0, 0, time.UTC)              // 10:00:00 CST
	endsUTC := startsUTC.Add(9*time.Minute + 20*time.Second)              // 10:09:20 CST
	data := template.Data{
		Status: "resolved",
		Alerts: []template.Alert{{
			Status: "resolved",
			Labels: template.KV{
				"alertname": "HighLatency",
				"severity":  "critical",
				"project":   "ignored-project",
				"instance":  "10.0.0.2:8080",
				"namespace": "backend",
				"pod":       "gateway-7f",
			},
			Annotations: template.KV{
				"summary": "p99 > 500ms",
			},
			StartsAt: startsUTC,
			EndsAt:   endsUTC,
		}},
	}

	wechat := AlertFormatWechat(data)
	wantParts := []string{
		"### ✅ <font color=\"info\">Prometheus 告警恢复</font>\n",
		"> **状态: <font color=\"info\">已恢复</font>**\n",
		"> **名称:** HighLatency\n",
		"> **实例:** 10.0.0.2:8080\n",
		"> **对象:** `backend/gateway-7f`\n",
		"> **摘要:** p99 > 500ms\n",
		"> **持续:** 9分20秒\n",
		"> **时间:** 2026-06-01 10:09:20\n",
	}
	for _, part := range wantParts {
		if !strings.Contains(wechat, part) {
			t.Errorf("wechat resolved missing %q, got:\n%s", part, wechat)
		}
	}
	if strings.Contains(wechat, "项目") || strings.Contains(wechat, `color="black"`) {
		t.Errorf("wechat resolved contains forbidden content:\n%s", wechat)
	}

	feishu := AlertFormatFeishu(data)
	if !strings.Contains(feishu, "> **持续时间:** 9分20秒\n> **恢复时间:** 2026-06-01 10:09:20\n") {
		t.Errorf("feishu resolved missing duration before recovery time:\n%s", feishu)
	}
	dingtalk := AlertFormatDingtalk(data)
	if !strings.Contains(dingtalk, "**持续时间**: 9分20秒\n**恢复时间**: 2026-06-01 10:09:20\n") {
		t.Errorf("dingtalk resolved missing duration before recovery time:\n%s", dingtalk)
	}

	// Zero StartsAt and negative duration omit 持续; zero EndsAt falls back to StartsAt.
	zeroStart := AlertFormatWechat(template.Data{
		Status: "resolved",
		Alerts: []template.Alert{{
			Status: "resolved",
			Labels: template.KV{"alertname": "NoStart", "service": "billing"},
			EndsAt: endsUTC,
		}},
	})
	if strings.Contains(zeroStart, "**持续:**") {
		t.Errorf("expected 持续 omitted when StartsAt is zero, got:\n%s", zeroStart)
	}
	if !strings.Contains(zeroStart, "> **服务:** `billing`\n") {
		t.Errorf("expected service fallback in resolved alert, got:\n%s", zeroStart)
	}

	negDur := AlertFormatWechat(template.Data{
		Status: "resolved",
		Alerts: []template.Alert{{
			Status:   "resolved",
			Labels:   template.KV{"alertname": "NegDur"},
			StartsAt: endsUTC,
			EndsAt:   startsUTC,
		}},
	})
	if strings.Contains(negDur, "**持续:**") {
		t.Errorf("expected 持续 omitted when EndsAt < StartsAt, got:\n%s", negDur)
	}

	zeroEnd := AlertFormatWechat(template.Data{
		Status: "resolved",
		Alerts: []template.Alert{{
			Status:   "resolved",
			Labels:   template.KV{"alertname": "NoEnd"},
			StartsAt: startsUTC,
		}},
	})
	if !strings.Contains(zeroEnd, "> **时间:** 2026-06-01 10:00:00\n") {
		t.Errorf("expected resolved timestamp fallback to StartsAt, got:\n%s", zeroEnd)
	}
}

func TestAlertFormatWechatMultiAlertAndBatchSplit(t *testing.T) {
	startsUTC := time.Date(2026, 6, 1, 2, 0, 0, 0, time.UTC)

	firingMulti := template.Data{
		Status: "firing",
		Alerts: []template.Alert{
			{
				Status:   "firing",
				Labels:   template.KV{"alertname": "WarnA", "severity": "warn", "project": "p1"},
				StartsAt: startsUTC,
			},
			{
				Status:   "firing",
				Labels:   template.KV{"alertname": "CritB", "severity": "P1", "project": "p2"},
				StartsAt: startsUTC,
			},
		},
	}
	firingMsg := AlertFormatWechat(firingMulti)
	if !strings.HasPrefix(firingMsg, "### 🔥 <font color=\"red\">Prometheus 告警通知</font>\n") {
		t.Errorf("expected highest severity red header, got:\n%s", firingMsg)
	}
	if !strings.Contains(firingMsg, "> **时间:** 2026-06-01 10:00:00\n\n> **状态: <font color=\"red\">告警中</font>**\n") {
		t.Errorf("expected blank line separating firing alert blocks, got:\n%s", firingMsg)
	}

	resolvedAlerts := make([]template.Alert, 0, 25)
	for i := 0; i < 25; i++ {
		resolvedAlerts = append(resolvedAlerts, template.Alert{
			Status: "resolved",
			Labels: template.KV{
				"alertname": "ResolvedBatch-" + strconv.Itoa(i),
				"severity":  "warning",
				"instance":  "node-" + strconv.Itoa(i),
				"project":   "ignored",
				"namespace": "default",
				"pod":       "pod-" + strconv.Itoa(i),
			},
			Annotations: template.KV{
				"summary": strings.Repeat("S", 100),
			},
			StartsAt: startsUTC,
			EndsAt:   startsUTC.Add(time.Duration(i+1) * time.Minute),
		})
	}
	resolvedMulti := AlertFormatWechat(template.Data{
		Status: "resolved",
		Alerts: resolvedAlerts[:2],
	})
	if !strings.Contains(resolvedMulti, "> **时间:** 2026-06-01 10:01:00\n\n> **状态: <font color=\"info\">已恢复</font>**\n") {
		t.Errorf("expected blank line separating resolved alert blocks, got:\n%s", resolvedMulti)
	}

	batches := SplitWeChatAlerts(template.Data{
		Status: "resolved",
		Alerts: resolvedAlerts,
	})
	if len(batches) < 2 {
		t.Fatalf("expected multiple resolved WeChat batches, got %d", len(batches))
	}
	total := 0
	for i, b := range batches {
		rendered := AlertFormatWechat(b)
		if len(rendered) > wechatMaxMessageBytes {
			t.Errorf("resolved batch %d exceeded %d bytes: %d", i, wechatMaxMessageBytes, len(rendered))
		}
		if strings.Contains(rendered, `color="black"`) || strings.Contains(rendered, "项目") {
			t.Errorf("resolved batch %d contains forbidden content", i)
		}
		total += len(b.Alerts)
	}
	if total != 25 {
		t.Fatalf("expected 25 resolved alerts across batches, got %d", total)
	}
}
