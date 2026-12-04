package config

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"gopkg.in/yaml.v2"
)

// DefaultConfigYAML is written when the target config file does not exist on first boot.
const DefaultConfigYAML = `server:
  port: "0.0.0.0:18082"
  ui_enabled: true
  auth_token: ""
  data_dir: "./data"
  log_dir: "./logs"

# 消息接收客户端，留空时可通过 Web 控制台或环境变量配置
client: []

# 通知渠道配置：除单地址 webhook_url 外，也支持通过 webhooks 列表配置多个推送目标
notifiers:
  wechat:
    webhook_url: ""
  dingtalk:
    webhook_url: ""
  feishu:
    webhook_url: ""

clickhouse:
  host: "localhost"
  port: 9000
  database: "nginxlogs"
  username: "default"
  password: ""

# 大流量告警配置
traffic_alert:
  enabled: false
  check_interval: 300
  request_size_threshold: 1048576
  response_size_threshold: 5242880
  time_window: 10
  count_threshold: 5

# 告警过滤规则配置
filter:
  rules: []
  alert_name:
    include: []
    exclude: []
  severity:
    include: []
    exclude:
      - "info"
      - "none"

# Kafka消费者组监控配置
kafka_monitor:
  enabled: false
  kafka_ui_url: "http://localhost:8090"
  cluster_name: "local-kafka"
  check_interval: 60
  consumer_lag_threshold: 100000
  monitored_groups: []
  ignored_groups: []
`

// ConfigManager provides thread-safe configuration access, atomic persistence,
// environment variable overrides, and hot-reload callbacks.
type ConfigManager struct {
	mu             sync.RWMutex
	path           string
	config         *AppConfig
	rawYAML        string
	envOverrides   []string
	overriddenVars []string
	callbacks      []func(*AppConfig)
}

// NewConfigManager loads or initializes configuration from path (or ALERT_WEBHOOK_CONFIG / ./config.yaml).
func NewConfigManager(path string) (*ConfigManager, error) {
	resolvedPath := strings.TrimSpace(path)
	if resolvedPath == "" {
		resolvedPath = strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_CONFIG"))
	}
	if resolvedPath == "" {
		resolvedPath = "./config.yaml"
	}

	var rawBytes []byte
	data, err := os.ReadFile(resolvedPath)
	if err != nil {
		if os.IsNotExist(err) {
			rawBytes = []byte(DefaultConfigYAML)
			if writeErr := atomicWriteFile(resolvedPath, rawBytes); writeErr != nil {
				log.Printf("[Warn] 无法创建默认配置文件 %s: %v，将使用内存默认配置启动", resolvedPath, writeErr)
			} else {
				log.Printf("未找到配置文件，已生成默认配置文件: %s", resolvedPath)
			}
		} else {
			return nil, fmt.Errorf("读取配置文件 %s 失败: %w", resolvedPath, err)
		}
	} else {
		rawBytes = data
	}

	cfg := &AppConfig{}
	if err := yaml.Unmarshal(rawBytes, cfg); err != nil {
		return nil, fmt.Errorf("解析配置文件 %s 失败: %w", resolvedPath, err)
	}
	cfg.ApplyDefaults()

	effective := cfg.Clone()
	overrides := applyEnvOverrides(effective)
	effective.ApplyDefaults()
	overriddenVars := diffEnvOverrides(cfg, effective, overrides)

	mgr := &ConfigManager{
		path:           resolvedPath,
		config:         effective,
		rawYAML:        string(rawBytes),
		envOverrides:   overrides,
		overriddenVars: overriddenVars,
	}
	SyncGlobals(effective)
	return mgr, nil
}

// Get returns a deep copy of the current effective configuration.
func (m *ConfigManager) Get() *AppConfig {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Clone()
}

// ConfigPath returns the resolved configuration file path.
func (m *ConfigManager) ConfigPath() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.path
}

// RawYAML returns the YAML text currently on disk (or default template).
func (m *ConfigManager) RawYAML() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.rawYAML
}

// EnvOverrides returns the list of active ALERT_WEBHOOK_* environment variables overriding config.
func (m *ConfigManager) EnvOverrides() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return append([]string{}, m.envOverrides...)
}

// OverriddenEnvVars returns the subset of active environment variables that actually altered
// saved config fields after reload/update.
func (m *ConfigManager) OverriddenEnvVars() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return append([]string{}, m.overriddenVars...)
}

// Validate checks cfg and returns all validation errors and warnings.
func (m *ConfigManager) Validate(cfg *AppConfig) []ValidationIssue {
	return ValidateConfig(cfg)
}

// OnReload registers a callback invoked after Update, UpdateYAML, or Reload succeeds.
func (m *ConfigManager) OnReload(fn func(*AppConfig)) {
	if fn == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.callbacks = append(m.callbacks, fn)
}

// Update validates cfg, saves it atomically as YAML, updates effective config, and triggers reload hooks.
func (m *ConfigManager) Update(cfg *AppConfig) ([]ValidationIssue, bool, error) {
	if cfg == nil {
		issues := []ValidationIssue{{Field: "config", Level: "error", Message: "配置对象不能为空"}}
		return issues, false, &ValidationError{Issues: issues}
	}

	normalized := cfg.Clone()
	normalized.ApplyDefaults()

	issues := ValidateConfig(normalized)
	if HasValidationErrors(issues) {
		return issues, false, &ValidationError{Issues: issues}
	}

	yamlBytes, err := yaml.Marshal(normalized)
	if err != nil {
		return nil, false, fmt.Errorf("序列化 YAML 失败: %w", err)
	}

	return m.commitConfig(normalized, string(yamlBytes), issues)
}

// UpdateYAML parses raw YAML, validates it, saves it atomically, and triggers reload hooks.
func (m *ConfigManager) UpdateYAML(raw string) ([]ValidationIssue, bool, error) {
	if strings.TrimSpace(raw) == "" {
		issues := []ValidationIssue{{Field: "yaml", Level: "error", Message: "YAML 内容不能为空"}}
		return issues, false, &ValidationError{Issues: issues}
	}

	var parsed AppConfig
	if err := yaml.Unmarshal([]byte(raw), &parsed); err != nil {
		issues := []ValidationIssue{{Field: "yaml", Level: "error", Message: fmt.Sprintf("YAML 语法解析失败: %v", err)}}
		return issues, false, &ValidationError{Issues: issues}
	}
	parsed.ApplyDefaults()

	issues := ValidateConfig(&parsed)
	if HasValidationErrors(issues) {
		return issues, false, &ValidationError{Issues: issues}
	}

	return m.commitConfig(&parsed, raw, issues)
}

// Reload re-reads the config file from disk, validates it, and updates the live state.
func (m *ConfigManager) Reload() ([]ValidationIssue, error) {
	m.mu.RLock()
	path := m.path
	m.mu.RUnlock()

	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("读取配置文件失败: %w", err)
	}

	var parsed AppConfig
	if err := yaml.Unmarshal(data, &parsed); err != nil {
		issues := []ValidationIssue{{Field: "yaml", Level: "error", Message: fmt.Sprintf("YAML 语法解析失败: %v", err)}}
		return issues, &ValidationError{Issues: issues}
	}
	parsed.ApplyDefaults()

	issues := ValidateConfig(&parsed)
	if HasValidationErrors(issues) {
		return issues, &ValidationError{Issues: issues}
	}

	effective := parsed.Clone()
	overrides := applyEnvOverrides(effective)
	effective.ApplyDefaults()
	overriddenVars := diffEnvOverrides(&parsed, effective, overrides)
	effectiveIssues := ValidateConfig(effective)

	m.mu.Lock()
	m.config = effective
	m.rawYAML = string(data)
	m.envOverrides = overrides
	m.overriddenVars = overriddenVars
	callbacks := append([]func(*AppConfig){}, m.callbacks...)
	m.mu.Unlock()

	SyncGlobals(effective)
	for _, fn := range callbacks {
		fn(effective.Clone())
	}

	return effectiveIssues, nil
}

func (m *ConfigManager) commitConfig(diskCfg *AppConfig, rawYAML string, _ []ValidationIssue) ([]ValidationIssue, bool, error) {
	m.mu.RLock()
	path := m.path
	m.mu.RUnlock()

	if err := atomicWriteFile(path, []byte(rawYAML)); err != nil {
		return nil, false, fmt.Errorf("写入配置文件失败: %w", err)
	}

	effective := diskCfg.Clone()
	overrides := applyEnvOverrides(effective)
	effective.ApplyDefaults()
	overriddenVars := diffEnvOverrides(diskCfg, effective, overrides)
	effectiveIssues := ValidateConfig(effective)

	m.mu.Lock()
	oldCfg := m.config
	restartRequired := oldCfg != nil && (oldCfg.Server.Port != effective.Server.Port ||
		oldCfg.Server.DataDir != effective.Server.DataDir ||
		oldCfg.Server.LogDir != effective.Server.LogDir)
	m.config = effective
	m.rawYAML = rawYAML
	m.envOverrides = overrides
	m.overriddenVars = overriddenVars
	callbacks := append([]func(*AppConfig){}, m.callbacks...)
	m.mu.Unlock()

	SyncGlobals(effective)
	for _, fn := range callbacks {
		fn(effective.Clone())
	}

	return effectiveIssues, restartRequired, nil
}

// applyEnvOverrides applies supported ALERT_WEBHOOK_* environment variables onto cfg.
// For notifier URLs (WECHAT/DINGTALK/FEISHU), the channel is automatically added to cfg.Clients
// ONLY when cfg.Clients was initially empty (not explicitly populated in config.yaml).
func applyEnvOverrides(cfg *AppConfig) []string {
	if cfg == nil {
		return []string{}
	}
	cfg.ApplyDefaults()
	overrides := make([]string, 0)

	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_CONFIG")); v != "" {
		overrides = append(overrides, "ALERT_WEBHOOK_CONFIG")
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_PORT")); v != "" {
		cfg.Server.Port = v
		overrides = append(overrides, "ALERT_WEBHOOK_PORT")
	}

	// API_KEY takes highest precedence, followed by ALERT_WEBHOOK_API_KEY and ALERT_WEBHOOK_AUTH_TOKEN.
	authCandidates := []string{"API_KEY", "ALERT_WEBHOOK_API_KEY", "ALERT_WEBHOOK_AUTH_TOKEN"}
	var resolvedAuthToken string
	for _, envName := range authCandidates {
		if v := strings.TrimSpace(os.Getenv(envName)); v != "" {
			overrides = append(overrides, envName)
			if resolvedAuthToken == "" {
				resolvedAuthToken = v
			}
		}
	}
	if resolvedAuthToken != "" {
		cfg.Server.AuthToken = resolvedAuthToken
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_DATA_DIR")); v != "" {
		cfg.Server.DataDir = v
		overrides = append(overrides, "ALERT_WEBHOOK_DATA_DIR")
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_LOG_DIR")); v != "" {
		cfg.Server.LogDir = v
		overrides = append(overrides, "ALERT_WEBHOOK_LOG_DIR")
	}

	// Only auto-populate cfg.Clients from env URLs on zero-config setups where client list is empty
	// and no valid notifier target has been saved yet (so disabling the last channel stays disabled).
	clientsWereEmpty := len(cfg.Clients) == 0
	hasExistingConfiguredNotifier := hasAnyConfiguredNotifierURL(cfg)
	notifierEnvMap := []struct {
		singularVar string
		pluralVar   string
		client      string
	}{
		{"ALERT_WEBHOOK_WECHAT_URL", "ALERT_WEBHOOK_WECHAT_URLS", "wechat"},
		{"ALERT_WEBHOOK_DINGTALK_URL", "ALERT_WEBHOOK_DINGTALK_URLS", "dingtalk"},
		{"ALERT_WEBHOOK_FEISHU_URL", "ALERT_WEBHOOK_FEISHU_URLS", "feishu"},
	}
	for _, item := range notifierEnvMap {
		mergedURLs := make([]string, 0)
		seenURLs := make(map[string]bool)
		for _, envVar := range []string{item.singularVar, item.pluralVar} {
			if raw := strings.TrimSpace(os.Getenv(envVar)); raw != "" {
				overrides = append(overrides, envVar)
				for _, u := range parseEnvWebhookURLs(raw) {
					if !seenURLs[u] {
						seenURLs[u] = true
						mergedURLs = append(mergedURLs, u)
					}
				}
			}
		}
		if len(mergedURLs) > 0 {
			existingByURL := make(map[string][]WebhookTarget)
			for _, prev := range cfg.Notifiers[item.client].AllTargets() {
				key := strings.TrimSpace(prev.URL)
				if key != "" {
					existingByURL[key] = append(existingByURL[key], prev)
				}
			}
			targets := make([]WebhookTarget, 0, len(mergedURLs))
			for _, u := range mergedURLs {
				target := WebhookTarget{URL: u}
				if queue := existingByURL[u]; len(queue) > 0 {
					prev := queue[0]
					existingByURL[u] = queue[1:]
					target.Name = strings.TrimSpace(prev.Name)
					if prev.Enabled != nil {
						target.Enabled = boolPtr(*prev.Enabled)
					}
				}
				targets = append(targets, target)
			}
			cfg.Notifiers[item.client] = NotifierConfig{
				WebhookURL: mergedURLs[0],
				Webhooks:   targets,
			}
			if clientsWereEmpty && !hasExistingConfiguredNotifier && !slices.Contains(cfg.Clients, item.client) {
				cfg.Clients = append(cfg.Clients, item.client)
			}
		}
	}

	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_CLICKHOUSE_HOST")); v != "" {
		cfg.ClickHouse.Host = v
		overrides = append(overrides, "ALERT_WEBHOOK_CLICKHOUSE_HOST")
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_CLICKHOUSE_PORT")); v != "" {
		if port, err := strconv.Atoi(v); err == nil && port > 0 && port <= 65535 {
			cfg.ClickHouse.Port = port
			overrides = append(overrides, "ALERT_WEBHOOK_CLICKHOUSE_PORT")
		} else {
			log.Printf("[Warn] 忽略无效的环境变量 ALERT_WEBHOOK_CLICKHOUSE_PORT=%q", v)
		}
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_CLICKHOUSE_DB")); v != "" {
		cfg.ClickHouse.Database = v
		overrides = append(overrides, "ALERT_WEBHOOK_CLICKHOUSE_DB")
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_CLICKHOUSE_USER")); v != "" {
		cfg.ClickHouse.Username = v
		overrides = append(overrides, "ALERT_WEBHOOK_CLICKHOUSE_USER")
	}
	if v, ok := os.LookupEnv("ALERT_WEBHOOK_CLICKHOUSE_PASSWORD"); ok && v != "" {
		cfg.ClickHouse.Password = v
		overrides = append(overrides, "ALERT_WEBHOOK_CLICKHOUSE_PASSWORD")
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_TRAFFIC_ENABLED")); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			cfg.TrafficAlert.Enabled = b
			overrides = append(overrides, "ALERT_WEBHOOK_TRAFFIC_ENABLED")
		} else {
			log.Printf("[Warn] 忽略无效的环境变量 ALERT_WEBHOOK_TRAFFIC_ENABLED=%q", v)
		}
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_KAFKA_ENABLED")); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			cfg.KafkaMonitor.Enabled = b
			overrides = append(overrides, "ALERT_WEBHOOK_KAFKA_ENABLED")
		} else {
			log.Printf("[Warn] 忽略无效的环境变量 ALERT_WEBHOOK_KAFKA_ENABLED=%q", v)
		}
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_KAFKA_UI_URL")); v != "" {
		cfg.KafkaMonitor.KafkaUIURL = v
		overrides = append(overrides, "ALERT_WEBHOOK_KAFKA_UI_URL")
	}
	if v := strings.TrimSpace(os.Getenv("ALERT_WEBHOOK_KAFKA_CLUSTER")); v != "" {
		cfg.KafkaMonitor.ClusterName = v
		overrides = append(overrides, "ALERT_WEBHOOK_KAFKA_CLUSTER")
	}

	return overrides
}

func hasAnyConfiguredNotifierURL(cfg *AppConfig) bool {
	if cfg == nil {
		return false
	}
	for _, n := range cfg.Notifiers {
		for _, t := range n.AllTargets() {
			if IsConfiguredWebhookURL(t.URL) {
				return true
			}
		}
	}
	return false
}

func webhookTargetsEqual(a, b []WebhookTarget) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if strings.TrimSpace(a[i].Name) != strings.TrimSpace(b[i].Name) {
			return false
		}
		if strings.TrimSpace(a[i].URL) != strings.TrimSpace(b[i].URL) {
			return false
		}
		if a[i].IsEnabled() != b[i].IsEnabled() {
			return false
		}
	}
	return true
}

func diffEnvOverrides(diskCfg, effective *AppConfig, activeOverrides []string) []string {
	if diskCfg == nil || effective == nil || len(activeOverrides) == 0 {
		return []string{}
	}
	activeSet := make(map[string]bool, len(activeOverrides))
	for _, v := range activeOverrides {
		activeSet[v] = true
	}

	diff := make([]string, 0, len(activeOverrides))
	addIfActive := func(envName string) {
		if activeSet[envName] && !slices.Contains(diff, envName) {
			diff = append(diff, envName)
		}
	}

	if diskCfg.Server.Port != effective.Server.Port {
		addIfActive("ALERT_WEBHOOK_PORT")
	}
	if diskCfg.Server.AuthToken != effective.Server.AuthToken {
		for _, envName := range []string{"API_KEY", "ALERT_WEBHOOK_API_KEY", "ALERT_WEBHOOK_AUTH_TOKEN"} {
			if activeSet[envName] {
				addIfActive(envName)
				break
			}
		}
	}
	if diskCfg.Server.DataDir != effective.Server.DataDir {
		addIfActive("ALERT_WEBHOOK_DATA_DIR")
	}
	if diskCfg.Server.LogDir != effective.Server.LogDir {
		addIfActive("ALERT_WEBHOOK_LOG_DIR")
	}

	notifierEnvMap := []struct {
		singularVar string
		pluralVar   string
		client      string
	}{
		{"ALERT_WEBHOOK_WECHAT_URL", "ALERT_WEBHOOK_WECHAT_URLS", "wechat"},
		{"ALERT_WEBHOOK_DINGTALK_URL", "ALERT_WEBHOOK_DINGTALK_URLS", "dingtalk"},
		{"ALERT_WEBHOOK_FEISHU_URL", "ALERT_WEBHOOK_FEISHU_URLS", "feishu"},
	}
	for _, item := range notifierEnvMap {
		if !activeSet[item.singularVar] && !activeSet[item.pluralVar] {
			continue
		}
		targetsDiffer := !webhookTargetsEqual(
			diskCfg.Notifiers[item.client].AllTargets(),
			effective.Notifiers[item.client].AllTargets(),
		)
		clientDiffers := slices.Contains(diskCfg.Clients, item.client) != slices.Contains(effective.Clients, item.client)
		if targetsDiffer || clientDiffers {
			addIfActive(item.singularVar)
			addIfActive(item.pluralVar)
		}
	}

	if diskCfg.ClickHouse.Host != effective.ClickHouse.Host {
		addIfActive("ALERT_WEBHOOK_CLICKHOUSE_HOST")
	}
	if diskCfg.ClickHouse.Port != effective.ClickHouse.Port {
		addIfActive("ALERT_WEBHOOK_CLICKHOUSE_PORT")
	}
	if diskCfg.ClickHouse.Database != effective.ClickHouse.Database {
		addIfActive("ALERT_WEBHOOK_CLICKHOUSE_DB")
	}
	if diskCfg.ClickHouse.Username != effective.ClickHouse.Username {
		addIfActive("ALERT_WEBHOOK_CLICKHOUSE_USER")
	}
	if diskCfg.ClickHouse.Password != effective.ClickHouse.Password {
		addIfActive("ALERT_WEBHOOK_CLICKHOUSE_PASSWORD")
	}
	if diskCfg.TrafficAlert.Enabled != effective.TrafficAlert.Enabled {
		addIfActive("ALERT_WEBHOOK_TRAFFIC_ENABLED")
	}
	if diskCfg.KafkaMonitor.Enabled != effective.KafkaMonitor.Enabled {
		addIfActive("ALERT_WEBHOOK_KAFKA_ENABLED")
	}
	if diskCfg.KafkaMonitor.KafkaUIURL != effective.KafkaMonitor.KafkaUIURL {
		addIfActive("ALERT_WEBHOOK_KAFKA_UI_URL")
	}
	if diskCfg.KafkaMonitor.ClusterName != effective.KafkaMonitor.ClusterName {
		addIfActive("ALERT_WEBHOOK_KAFKA_CLUSTER")
	}

	return diff
}

// parseEnvWebhookURLs splits a comma- or newline-delimited env var value into trimmed, deduplicated URLs.
func parseEnvWebhookURLs(raw string) []string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '\n' || r == '\r'
	})
	seen := make(map[string]bool, len(parts))
	urls := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" || seen[trimmed] {
			continue
		}
		seen[trimmed] = true
		urls = append(urls, trimmed)
	}
	return urls
}

// atomicWriteFile writes data via a temporary file + rename, falling back to os.WriteFile on EXDEV/EBUSY.
func atomicWriteFile(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}

	tmpFile, err := os.CreateTemp(dir, ".config-*.tmp")
	if err != nil {
		return os.WriteFile(targetPath, data, 0644)
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, 0644); err != nil {
		return err
	}

	if err := os.Rename(tmpPath, targetPath); err != nil {
		if errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.EBUSY) {
			return os.WriteFile(targetPath, data, 0644)
		}
		return err
	}
	cleanup = false
	return nil
}
