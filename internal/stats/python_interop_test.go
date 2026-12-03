package stats

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/keivenchang/yomux/internal/testsupport"
	_ "github.com/mattn/go-sqlite3"
)

func TestPythonGeneratedDeclaredFamilyFixtureMaterializesInGo(t *testing.T) {
	python := pythonExecutable(t)
	root := t.TempDir()
	path := filepath.Join(root, "stats-v9.sqlite3")
	script := filepath.Join(root, "families.py")
	const fixture = `import sys
from tools.stats_current import collectors
from tools.stats_current.storage import Store, UsageAtom

path = sys.argv[1]
store = Store.open(path)
context = {
    "epoch_started_at": 0,
    "owner_generation": 1,
}
facts = [
    collectors.cpu_success(
        **context, epoch_id="epoch-cpu", observed_at=1,
        cadence_seconds=1, source_id="host", process_percent=20,
        system_percent=40, process_cpu_percent={"python": 4},
    ),
    collectors.agent_status_success(
        **context, epoch_id="epoch-agent_status", observed_at=2,
        cadence_seconds=10, source_id="host", states={"a": "run", "b": "idle"},
        session_states={"s": "run"},
    ),
    collectors.gpu_devices_success(
        [collectors.GpuDeviceSample("gpu:0", 50, 100, 200, "gpu")],
        **context, epoch_id="epoch-gpu", observed_at=3,
        cadence_seconds=10,
    ),
    collectors.service_load_success(
        [collectors.ServiceLoadSample("statsd", True, 3, 1000)],
        **context, epoch_id="epoch-service_load", observed_at=4,
        cadence_seconds=1,
    ),
    collectors.system_memory_success(
        **context, epoch_id="epoch-system_memory", observed_at=5,
        cadence_seconds=60, source_id="host", used_bytes=100,
        capacity_bytes=200,
    ),
    collectors.browser_event_success(
        **context, epoch_id="epoch-browser", observed_at=6,
        cadence_seconds=1, source_id="client", event_key="api-1",
        kind="api", latency_ms=8, bytes_count=100,
    ),
    collectors.usage_scan_success(
        [UsageAtom("usage-1", "input", "text", "none", "tokens", 3,
                   {"quantity": 10, "agent_id": "a", "model": "m", "provider": "p",
                    "telemetry_complete": False})],
        epoch_id="epoch-agent_tokens", epoch_started_at=0, observed_at=6,
        cadence_seconds=10, owner_generation=1, source_id="host",
    ),
    collectors.collector_unavailable(
        family="gpu", source_id="gpu-gap", epoch_id="epoch-gpu-gap",
        epoch_started_at=0, observed_at=5, cadence_seconds=10,
        owner_generation=1, reason="driver unavailable",
    ),
]
store.append_batch(
    observations=(item for fact in facts for item in fact.observations),
    coverage_epochs=(item for fact in facts for item in fact.coverage_epochs),
    usage_atoms=(item for fact in facts for item in fact.usage_atoms),
    unavailable_spans=(item for fact in facts for item in fact.unavailable_spans),
)
store.close()
`
	if err := os.WriteFile(script, []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	runPython(t, python, script, path)
	database, err := OpenReadOnly(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	observations, err := database.ReadObservations(context.Background(), 0, 20, MaxFactReadLimit)
	if err != nil {
		t.Fatal(err)
	}
	epochs, err := database.ReadCoverageEpochs(context.Background(), 0, 20, MaxFactReadLimit)
	if err != nil {
		t.Fatal(err)
	}
	epochEnd := func(value float64) *float64 { return &value }
	expectedEpochs := []CoverageEpoch{
		{Family: "agent_status", SourceID: "host", EpochID: "epoch-agent_status", StartedAt: 0, EndedAt: epochEnd(12), NativeCadenceSeconds: 10, OwnerGeneration: 1},
		{Family: "agent_tokens", SourceID: "host", EpochID: "epoch-agent_tokens", StartedAt: 0, EndedAt: epochEnd(16), NativeCadenceSeconds: 10, OwnerGeneration: 1},
		{Family: "browser", SourceID: "client", EpochID: "epoch-browser", StartedAt: 0, EndedAt: epochEnd(7), NativeCadenceSeconds: 1, OwnerGeneration: 1},
		{Family: "cpu", SourceID: "host", EpochID: "epoch-cpu", StartedAt: 0, EndedAt: epochEnd(2), NativeCadenceSeconds: 1, OwnerGeneration: 1},
		{Family: "gpu", SourceID: "gpu:0", EpochID: "epoch-gpu", StartedAt: 0, EndedAt: epochEnd(13), NativeCadenceSeconds: 10, OwnerGeneration: 1},
		{Family: "service_load", SourceID: "statsd", EpochID: "epoch-service_load", StartedAt: 0, EndedAt: epochEnd(5), NativeCadenceSeconds: 1, OwnerGeneration: 1},
		{Family: "system_memory", SourceID: "host", EpochID: "epoch-system_memory", StartedAt: 0, EndedAt: epochEnd(65), NativeCadenceSeconds: 60, OwnerGeneration: 1},
	}
	if !reflect.DeepEqual(epochs, expectedEpochs) {
		t.Fatalf("Python collector coverage epochs = %+v, want %+v", epochs, expectedEpochs)
	}
	spans, err := database.ReadUnavailableSpans(context.Background(), 0, 20, MaxFactReadLimit)
	if err != nil {
		t.Fatal(err)
	}
	atoms, err := database.ReadUsageAtoms(context.Background(), 0, 20, MaxFactReadLimit)
	if err != nil {
		t.Fatal(err)
	}
	layer, err := (Materializer{}).Build(MaterializeRequest{Start: 0, End: 20, Resolution: 10}, observations, epochs, spans, atoms)
	if err != nil {
		t.Fatal(err)
	}
	wantNoData := []MaterializedNoData{
		{Family: "agent_status", SourceID: "host", EpochID: "epoch-agent_status", Start: 12, End: 20, NativeCadenceSeconds: 10, Reason: "coverage_gap"},
		{Family: "browser", SourceID: "client", EpochID: "epoch-browser", Start: 7, End: 20, NativeCadenceSeconds: 1, Reason: "coverage_gap"},
		{Family: "cpu", SourceID: "host", EpochID: "epoch-cpu", Start: 2, End: 20, NativeCadenceSeconds: 1, Reason: "coverage_gap"},
		{Family: "gpu", SourceID: "gpu-gap", EpochID: "epoch-gpu-gap", Start: 5, End: 15, NativeCadenceSeconds: 10, Reason: "driver unavailable"},
		{Family: "gpu", SourceID: "gpu:0", EpochID: "epoch-gpu", Start: 13, End: 20, NativeCadenceSeconds: 10, Reason: "coverage_gap"},
		{Family: "service_load", SourceID: "statsd", EpochID: "epoch-service_load", Start: 5, End: 20, NativeCadenceSeconds: 1, Reason: "coverage_gap"},
	}
	if !reflect.DeepEqual(layer.NoData, wantNoData) {
		t.Fatalf("Python collector no-data parity = %+v, want %+v", layer.NoData, wantNoData)
	}
	if got := seriesValue(layer.Buckets[0], "cpu_percent:host"); got != 20 {
		t.Fatalf("CPU parity = %v", got)
	}
	if got := seriesValue(layer.Buckets[0], "process_cpu_percent:python"); got != 4 {
		t.Fatalf("per-binary CPU parity = %v", got)
	}
	if got := seriesValue(layer.Buckets[0], "model_tokens_per_minute:input:m"); got != 60 {
		t.Fatalf("token parity = %v", got)
	}
	for _, check := range []struct {
		series string
		want   float64
	}{
		{series: "run_agents", want: 1},
		{series: "idle_agents", want: 1},
		{series: "run_sessions", want: 1},
		{series: "gpu_util_percent:gpu:0", want: 50},
		{series: "gpu_memory_bytes:gpu:0", want: 100},
		{series: "service_cpu_percent:statsd", want: 3},
		{series: "service_rss_bytes:statsd", want: 1000},
		{series: "system_memory_used_bytes", want: 100},
		{series: "system_memory_capacity_bytes", want: 200},
		{series: "system_cpu_percent", want: 40},
		{series: "browser_api_per_second", want: .1},
		{series: "browser_bandwidth_bytes_per_second", want: 10},
		{series: "browser_latency_ms", want: 8},
	} {
		if got := seriesValue(layer.Buckets[0], check.series); got != check.want {
			t.Errorf("Python collector family %s materialized as %v, want %v", check.series, got, check.want)
		}
	}
}

func stringPayload(payload map[string]any, key string) string {
	value, _ := payload[key].(string)
	return value
}

func pythonExecutable(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is required for the Python interoperability harness")
	}
	return "python3"
}

func runPython(t *testing.T, python, script string, args ...string) string {
	t.Helper()
	cmd := exec.Command(python, append([]string{script}, args...)...)
	cmd.Dir = repositoryRoot(t)
	cmd.Env = testsupport.SyntheticEnvironment("PYTHONDONTWRITEBYTECODE=1", "PYTHONPATH="+repositoryRoot(t))
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("python %s: %v\n%s", strings.Join(args, " "), err, output)
	}
	return string(output)
}

func repositoryRoot(t *testing.T) string {
	t.Helper()
	return testsupport.RepoRoot(t)
}
