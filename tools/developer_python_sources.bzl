# Supported developer implementations and retained fixture models share one inventory.
DEVELOPER_PYTHON_FILES = [
    "tools/auth.py",
    "tools/browser_diagnostic_receipts.py",
    "tools/diagnostic_redaction.py",
    "tools/server_logs.py",
    "tools/web.py",
    "tools/polling_policy.py",
    "tools/product_version.py",
    "tools/prune_policy.py",
    "tools/python_sources.py",
    "tools/statusd_protocol.py",
]

DEVELOPER_PYTHON_GLOBS = [
    "tools/agent_comms/**/*.py",
    "tools/approval/**/*.py",
    "tools/filesystem/**/*.py",
    "tools/infra/**/*.py",
    "tools/local_services/**/*.py",
    "tools/observability/**/*.py",
    "tools/search/**/*.py",
    "tools/stats_current/**/*.py",
    "tools/tmux/**/*.py",
    "tools/workspace/**/*.py",
    "yomux_lib/**/*.py",
]
