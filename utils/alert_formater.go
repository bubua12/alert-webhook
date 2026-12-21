package utils

import (
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/alertmanager/template"
)

var (
	shanghaiOnce sync.Once
	shanghaiLoc  *time.Location
)

// GetShanghaiLocation safely returns the Asia/Shanghai location, falling back to UTC+8 if tzdata is unavailable.
func GetShanghaiLocation() *time.Location {
	shanghaiOnce.Do(func() {
		loc, err := time.LoadLocation("Asia/Shanghai")
		if err != nil || loc == nil {
			loc = time.FixedZone("CST", 8*3600)
		}
		shanghaiLoc = loc
	})
	return shanghaiLoc
}

const (
	wechatMaxMessageBytes = 4000
	collapseFooterReserve = 260
)

func formatCollapseNotice(total, shown, omitted int) string {
	return fmt.Sprintf("\n> **⚠️ 告警风暴折叠:** 本次共收到 %d 条告警，已展示前 %d 条，其余 %d 条已折叠，请前往 Web 控制台查看完整记录", total, shown, omitted)
}

func formatFeishuAlertEntry(loc *time.Location, status string, index int, alert template.Alert) string {
	var builder strings.Builder
	if index > 0 {
		builder.WriteString("> ---\n")
	}
	if status == "firing" {
		severity := alert.Labels["severity"]
		builder.WriteString(fmt.Sprintf("> **告警名称:** %s\n", alert.Labels["alertname"]))
		builder.WriteString(fmt.Sprintf("> **级别:** %s\n", MapSeverity(severity)))
		builder.WriteString(fmt.Sprintf("> **实例:** %s\n", alert.Labels["instance"]))
		builder.WriteString(fmt.Sprintf("> **摘要:** %s\n", alert.Annotations["summary"]))
		builder.WriteString(fmt.Sprintf("> **描述:** %s\n", alert.Annotations["description"]))
		builder.WriteString(fmt.Sprintf("> **触发时间:** %s\n", alert.StartsAt.In(loc).Format("2006-01-02 15:04:05")))
	} else if status == "resolved" {
		builder.WriteString(fmt.Sprintf("> **告警名称:** %s\n", alert.Labels["alertname"]))
		if dur := FormatAlertDuration(alert.StartsAt, alert.EndsAt); dur != "" {
			builder.WriteString(fmt.Sprintf("> **持续时间:** %s\n", dur))
		}
		builder.WriteString(fmt.Sprintf("> **恢复时间:** %s\n", alert.EndsAt.In(loc).Format("2006-01-02 15:04:05")))
	}
	return builder.String()
}

func AlertFormatFeishu(data template.Data) string {
	msg, _ := FormatFeishuCapped(data, 0)
	return msg
}

// FormatFeishuCapped formats alerts for Feishu, truncating excess alerts when maxBytes > 0 and appending a collapse notice.
func FormatFeishuCapped(data template.Data, maxBytes int) (string, int) {
	loc := GetShanghaiLocation()
	var builder strings.Builder

	switch data.Status {
	case "firing":
		builder.WriteString("**🔥 Prometheus告警通知**\n")
		builder.WriteString("请关注告警信息，相关人员请注意\n")
		builder.WriteString("> **状态:** 告警中\n")
	case "resolved":
		builder.WriteString("**✅ Prometheus告警恢复**\n")
		builder.WriteString("> **状态:** 已恢复\n")
	default:
		return "", 0
	}

	return formatCappedAlerts(&builder, data, maxBytes, func(i int, alert template.Alert) string {
		return formatFeishuAlertEntry(loc, data.Status, i, alert)
	})
}

func formatDingtalkAlertEntry(loc *time.Location, status string, index int, alert template.Alert) string {
	var builder strings.Builder
	if index > 0 {
		builder.WriteString("> ---\n")
	}
	if status == "firing" {
		sev := alert.Labels["severity"]
		color := DingTalkMapSeverityColor(sev)
		builder.WriteString(fmt.Sprintf("**状态: <font color=\"%s\">告警中</font>**\n\n", color))
		builder.WriteString(fmt.Sprintf("**告警名称: <font color=\"%s\">%s</font>**\n\n", color, alert.Labels["alertname"]))
		builder.WriteString(fmt.Sprintf("**告警级别: <font color=\"%s\">%s</font>**\n\n", color, MapSeverity(sev)))
		builder.WriteString(fmt.Sprintf("**监控实例:** %s\n\n", alert.Labels["instance"]))
		builder.WriteString(fmt.Sprintf("**告警摘要:** %s\n\n", alert.Annotations["summary"]))
		builder.WriteString(fmt.Sprintf("**触发时间:** %s\n\n", alert.StartsAt.In(loc).Format("2006-01-02 15:04:05")))
		if desc, ok := alert.Annotations["description"]; ok && desc != "" {
			builder.WriteString(fmt.Sprintf("**详细描述:** %s\n\n", desc))
		}
	} else if status == "resolved" {
		builder.WriteString(fmt.Sprintf("**告警名称**: %s\n", alert.Labels["alertname"]))
		if dur := FormatAlertDuration(alert.StartsAt, alert.EndsAt); dur != "" {
			builder.WriteString(fmt.Sprintf("**持续时间**: %s\n", dur))
		}
		builder.WriteString(fmt.Sprintf("**恢复时间**: %s\n\n", alert.EndsAt.In(loc).Format("2006-01-02 15:04:05")))
	}
	return builder.String()
}

func AlertFormatDingtalk(data template.Data) string {
	msg, _ := FormatDingtalkCapped(data, 0)
	return msg
}

// FormatDingtalkCapped formats alerts for DingTalk, truncating excess alerts when maxBytes > 0 and appending a collapse notice.
func FormatDingtalkCapped(data template.Data, maxBytes int) (string, int) {
	loc := GetShanghaiLocation()
	var builder strings.Builder

	switch data.Status {
	case "firing":
		builder.WriteString("### 🔥 Prometheus告警通知\n\n")
		builder.WriteString(">请关注告警信息\n\n")
	case "resolved":
		builder.WriteString("### ✅ Prometheus告警恢复\n\n")
		builder.WriteString("状态: **已恢复**\n\n")
	default:
		return "", 0
	}

	return formatCappedAlerts(&builder, data, maxBytes, func(i int, alert template.Alert) string {
		return formatDingtalkAlertEntry(loc, data.Status, i, alert)
	})
}

func formatCappedAlerts(builder *strings.Builder, data template.Data, maxBytes int, formatEntry func(int, template.Alert) string) (string, int) {
	total := len(data.Alerts)
	if total == 0 {
		return builder.String(), 0
	}

	softLimit := 0
	if maxBytes > 0 {
		softLimit = maxBytes - collapseFooterReserve
		if softLimit < 0 {
			softLimit = 0
		}
	}

	shown := 0
	for i, alert := range data.Alerts {
		entry := formatEntry(i, alert)
		if maxBytes > 0 && shown > 0 {
			nextLen := builder.Len() + len(entry)
			isLast := i == total-1
			if nextLen > softLimit && (!isLast || nextLen > maxBytes) {
				break
			}
		}
		builder.WriteString(entry)
		shown++
	}

	omitted := total - shown
	if omitted > 0 {
		notice := formatCollapseNotice(total, shown, omitted)
		if maxBytes <= 0 || builder.Len()+len(notice) <= maxBytes {
			builder.WriteString(notice)
			builder.WriteByte('\n')
		}
	}
	return builder.String(), omitted
}

// FormatAlertDuration formats the duration between startsAt and endsAt in human-readable Chinese.
func FormatAlertDuration(startsAt, endsAt time.Time) string {
	if startsAt.IsZero() || endsAt.IsZero() {
		return ""
	}
	d := endsAt.Sub(startsAt)
	if d < 0 {
		return ""
	}
	totalSec := int64(d / time.Second)
	switch {
	case totalSec == 0:
		if d > 0 {
			return "< 1秒"
		}
		return "0秒"
	case totalSec < 60:
		return fmt.Sprintf("%d秒", totalSec)
	case totalSec < 3600:
		mins := totalSec / 60
		secs := totalSec % 60
		if secs == 0 {
			return fmt.Sprintf("%d分", mins)
		}
		return fmt.Sprintf("%d分%d秒", mins, secs)
	case totalSec < 86400:
		hours := totalSec / 3600
		mins := (totalSec % 3600) / 60
		if mins == 0 {
			return fmt.Sprintf("%d小时", hours)
		}
		return fmt.Sprintf("%d小时%d分", hours, mins)
	default:
		days := totalSec / 86400
		hours := (totalSec % 86400) / 3600
		mins := (totalSec % 3600) / 60
		var b strings.Builder
		if days > 0 {
			fmt.Fprintf(&b, "%d天", days)
		}
		if hours > 0 {
			fmt.Fprintf(&b, "%d小时", hours)
		}
		if mins > 0 {
			fmt.Fprintf(&b, "%d分", mins)
		}
		return b.String()
	}
}

func formatInlineCode(value string) string {
	v := strings.TrimSpace(value)
	if v == "" {
		return ""
	}
	v = strings.ReplaceAll(v, "`", "'")
	return "`" + v + "`"
}

func extractAlertTarget(labels template.KV) string {
	pod := strings.TrimSpace(labels["pod"])
	ns := strings.TrimSpace(labels["namespace"])
	if pod != "" {
		if ns != "" {
			return ns + "/" + pod
		}
		return pod
	}
	return ""
}

func extractAlertService(labels template.KV) string {
	for _, key := range []string{"service", "app", "application", "service_name"} {
		if v := strings.TrimSpace(labels[key]); v != "" {
			return v
		}
	}
	return ""
}

func formatWechatDescriptionBlock(desc string) string {
	trimmed := strings.TrimSpace(desc)
	if trimmed == "" {
		return ""
	}
	normalized := strings.ReplaceAll(trimmed, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	normalized = strings.ReplaceAll(normalized, "```", "'''")

	lines := strings.Split(normalized, "\n")
	var b strings.Builder
	b.WriteString("> **描述:**\n> ```\n")
	for _, line := range lines {
		b.WriteString("> ")
		b.WriteString(line)
		b.WriteByte('\n')
	}
	b.WriteString("> ```\n")
	return b.String()
}

func AlertFormatWechat(data template.Data) string {
	var builder strings.Builder
	loc := GetShanghaiLocation()

	if data.Status == "firing" {
		highestSeverity := getHighestSeverity(data.Alerts)
		builder.WriteString(fmt.Sprintf("### 🔥 <font color=\"%s\">Prometheus 告警通知</font>\n", MapSeverityColor(highestSeverity)))
		builder.WriteString("请关注告警信息，相关人员请注意\n")

		for i, alert := range data.Alerts {
			if i > 0 {
				builder.WriteByte('\n')
			}
			sev := alert.Labels["severity"]
			color := MapSeverityColor(sev)
			builder.WriteString(fmt.Sprintf("> **状态: <font color=\"%s\">告警中</font>**\n", color))
			builder.WriteString(fmt.Sprintf("> **名称: <font color=\"%s\">%s</font>**\n", color, alert.Labels["alertname"]))
			if mappedSev := MapSeverity(sev); mappedSev != "" {
				builder.WriteString(fmt.Sprintf("> **级别: <font color=\"%s\">%s</font>**\n", color, mappedSev))
			}
			if inst := strings.TrimSpace(alert.Labels["instance"]); inst != "" {
				builder.WriteString(fmt.Sprintf("> **实例:** %s\n", inst))
			}
			if target := extractAlertTarget(alert.Labels); target != "" {
				builder.WriteString(fmt.Sprintf("> **对象:** %s\n", formatInlineCode(target)))
			} else if svc := extractAlertService(alert.Labels); svc != "" {
				builder.WriteString(fmt.Sprintf("> **服务:** %s\n", formatInlineCode(svc)))
			}
			if summary := strings.TrimSpace(alert.Annotations["summary"]); summary != "" {
				builder.WriteString(fmt.Sprintf("> **摘要:** %s\n", summary))
			}
			if descBlock := formatWechatDescriptionBlock(alert.Annotations["description"]); descBlock != "" {
				builder.WriteString(descBlock)
			}
			if !alert.StartsAt.IsZero() {
				builder.WriteString(fmt.Sprintf("> **时间:** %s\n", alert.StartsAt.In(loc).Format("2006-01-02 15:04:05")))
			}
		}
	} else if data.Status == "resolved" {
		builder.WriteString("### ✅ <font color=\"info\">Prometheus 告警恢复</font>\n")
		for i, alert := range data.Alerts {
			if i > 0 {
				builder.WriteByte('\n')
			}
			builder.WriteString("> **状态: <font color=\"info\">已恢复</font>**\n")
			builder.WriteString(fmt.Sprintf("> **名称:** %s\n", alert.Labels["alertname"]))
			if inst := strings.TrimSpace(alert.Labels["instance"]); inst != "" {
				builder.WriteString(fmt.Sprintf("> **实例:** %s\n", inst))
			}
			if target := extractAlertTarget(alert.Labels); target != "" {
				builder.WriteString(fmt.Sprintf("> **对象:** %s\n", formatInlineCode(target)))
			} else if svc := extractAlertService(alert.Labels); svc != "" {
				builder.WriteString(fmt.Sprintf("> **服务:** %s\n", formatInlineCode(svc)))
			}
			if summary := strings.TrimSpace(alert.Annotations["summary"]); summary != "" {
				builder.WriteString(fmt.Sprintf("> **摘要:** %s\n", summary))
			}
			if dur := FormatAlertDuration(alert.StartsAt, alert.EndsAt); dur != "" {
				builder.WriteString(fmt.Sprintf("> **持续:** %s\n", dur))
			}
			var ts time.Time
			if !alert.EndsAt.IsZero() {
				ts = alert.EndsAt
			} else if !alert.StartsAt.IsZero() {
				ts = alert.StartsAt
			}
			if !ts.IsZero() {
				builder.WriteString(fmt.Sprintf("> **时间:** %s\n", ts.In(loc).Format("2006-01-02 15:04:05")))
			}
		}
	}

	return builder.String()
}

// MapSeverity 映射告警等级为标准内部等级（如 P0/P1/P2/P3）
func MapSeverity(severity string) string {
	trimmed := strings.TrimSpace(severity)
	switch strings.ToLower(trimmed) {
	case "emergency", "p0":
		return "P0"
	case "critical", "p1":
		return "P1"
	case "warning", "warn", "p2":
		return "P2"
	case "info", "p3":
		return "P3"
	default:
		return trimmed
	}
}

// getHighestSeverity 获取告警列表中的最高严重级别
// 优先级：emergency/p0 > critical/p1 > warning/warn/p2 > info/p3 > 其他
func getHighestSeverity(alerts []template.Alert) string {
	if len(alerts) == 0 {
		return "info"
	}

	severityPriority := map[string]int{
		"emergency": 4,
		"p0":        4,
		"critical":  3,
		"p1":        3,
		"warning":   2,
		"warn":      2,
		"p2":        2,
		"info":      1,
		"p3":        1,
	}

	highestSeverity := "info"
	highestPriority := 0

	for _, alert := range alerts {
		severity := strings.ToLower(strings.TrimSpace(alert.Labels["severity"]))
		if priority, exists := severityPriority[severity]; exists {
			if priority > highestPriority {
				highestPriority = priority
				highestSeverity = severity
			}
		} else {
			if highestPriority == 0 {
				highestSeverity = severity
			}
		}
	}

	return highestSeverity
}

// MapSeverityColor 返回告警等级对应的字体颜色（用于企业微信）
func MapSeverityColor(severity string) string {
	switch strings.ToLower(strings.TrimSpace(severity)) {
	case "emergency", "p0":
		return "red"
	case "critical", "p1":
		return "red"
	case "warning", "warn", "p2":
		return "warning"
	case "info", "p3":
		return "comment"
	default:
		return "comment"
	}
}

func DingTalkMapSeverityColor(severity string) string {
	switch severity {
	case "emergency":
		return "#FF0000"
	case "critical":
		return "#FF7F0E"
	case "warning":
		return "#FFD700"
	case "info":
		return "comment"
	default:
		return "black"
	}
}

func FilterValidAlerts(alerts []template.Alert) []template.Alert {
	valid := make([]template.Alert, 0)
	for _, alert := range alerts {
		if alert.Labels["severity"] != "none" {
			valid = append(valid, alert)
		}
	}
	return valid
}

// SplitWeChatAlerts 将告警按批次分组，确保每批消息不超过企业微信长度限制
// 返回多个 template.Data，每个包含一部分告警
func SplitWeChatAlerts(data template.Data) []template.Data {
	batches, _ := SplitWeChatAlertsCapped(data, 0)
	return batches
}

// SplitWeChatAlertsCapped splits alerts into batches up to maxBatches (unlimited when maxBatches <= 0)
// and returns the batches along with the number of omitted alerts.
func SplitWeChatAlertsCapped(data template.Data, maxBatches int) ([]template.Data, int) {
	var result []template.Data

	// 如果没有告警，直接返回原数据
	if len(data.Alerts) == 0 {
		return []template.Data{data}, 0
	}

	// 先检查单个告警是否会超长
	singleAlert := template.Data{
		Status: data.Status,
		Alerts: []template.Alert{data.Alerts[0]},
	}
	singleMsg := AlertFormatWechat(singleAlert)

	// 如果单个告警就超长，那只能发送单个告警
	if len(singleMsg) > wechatMaxMessageBytes {
		log.Printf("[警告] 单个告警消息长度 %d 字节，超过微信限制，将尝试发送", len(singleMsg))
		limit := len(data.Alerts)
		if maxBatches > 0 && limit > maxBatches {
			limit = maxBatches
		}
		for _, alert := range data.Alerts[:limit] {
			result = append(result, template.Data{
				Status: data.Status,
				Alerts: []template.Alert{alert},
			})
		}
		return result, len(data.Alerts) - limit
	}

	// 动态分组告警
	currentBatch := template.Data{
		Status: data.Status,
		Alerts: []template.Alert{},
	}
	shown := 0

	for _, alert := range data.Alerts {
		// Copy into a temporary slice so testing does not mutate currentBatch.Alerts' backing array if overflow occurs.
		candidate := make([]template.Alert, len(currentBatch.Alerts)+1)
		copy(candidate, currentBatch.Alerts)
		candidate[len(currentBatch.Alerts)] = alert

		testBatch := template.Data{
			Status: data.Status,
			Alerts: candidate,
		}
		testMsg := AlertFormatWechat(testBatch)

		// 如果添加后超长，先保存当前批次，然后开始新批次
		if len(testMsg) > wechatMaxMessageBytes {
			if len(currentBatch.Alerts) > 0 {
				result = append(result, currentBatch)
				shown += len(currentBatch.Alerts)
				if maxBatches > 0 && len(result) >= maxBatches {
					currentBatch.Alerts = nil
					break
				}
			}
			currentBatch = template.Data{
				Status: data.Status,
				Alerts: []template.Alert{alert},
			}
		} else {
			currentBatch.Alerts = candidate
		}
	}

	// 添加最后一个批次
	if len(currentBatch.Alerts) > 0 && (maxBatches <= 0 || len(result) < maxBatches) {
		result = append(result, currentBatch)
		shown += len(currentBatch.Alerts)
	}

	return result, len(data.Alerts) - shown
}

// RenderWeChatMessages renders batched WeChat markdown messages up to maxBatches,
// folding excess alerts with a summary footer inside the last batch when omitted > 0.
func RenderWeChatMessages(data template.Data, maxBatches int) ([]string, int) {
	batches, omitted := SplitWeChatAlertsCapped(data, maxBatches)
	msgs := make([]string, len(batches))
	for i, batch := range batches {
		msgs[i] = AlertFormatWechat(batch)
	}

	totalAlerts := len(data.Alerts)
	if omitted <= 0 || totalAlerts == 0 || len(batches) == 0 {
		return msgs, omitted
	}

	lastIdx := len(batches) - 1
	lastBatch := batches[lastIdx]
	shown := totalAlerts - omitted
	lastMsg := msgs[lastIdx]
	notice := formatCollapseNotice(totalAlerts, shown, omitted)

	if len(lastMsg)+len(notice) > wechatMaxMessageBytes {
		for len(lastBatch.Alerts) > 1 {
			lastBatch.Alerts = lastBatch.Alerts[:len(lastBatch.Alerts)-1]
			shown--
			omitted++
			lastMsg = AlertFormatWechat(lastBatch)
			notice = formatCollapseNotice(totalAlerts, shown, omitted)
			if len(lastMsg)+len(notice) <= wechatMaxMessageBytes {
				break
			}
		}
	}

	if len(lastMsg)+len(notice) <= wechatMaxMessageBytes {
		msgs[lastIdx] = lastMsg + notice
	} else {
		msgs[lastIdx] = lastMsg
	}

	return msgs, omitted
}
