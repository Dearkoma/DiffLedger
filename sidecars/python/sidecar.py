import importlib.util
import json
import sys
import time
import urllib.request

if len(sys.argv) < 2:
    sys.stderr.write("module path is required\n")
    sys.exit(1)

module_path = sys.argv[1]
module = None
load_error = None
try:
    spec = importlib.util.spec_from_file_location("diffledger_target", module_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load module: {module_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
except Exception as error:  # reported per request
    load_error = error

side_effects = []
original_urlopen = urllib.request.urlopen


def observed_urlopen(url, *args, **kwargs):
    side_effects.append({
        "kind": "external-request",
        "value": {
            "url": str(url),
            "method": getattr(url, "get_method", lambda: "GET")(),
        },
    })
    return original_urlopen(url, *args, **kwargs)


urllib.request.urlopen = observed_urlopen

for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue
    try:
        request = json.loads(line)
        export_name = request["exportName"]
        call_args = request["args"]
        if not isinstance(export_name, str) or not isinstance(call_args, list):
            raise TypeError("invalid request")
    except Exception:
        print(json.dumps({"ok": False, "error": {"name": "TypeError", "message": "invalid sidecar request"}, "sideEffects": [], "durationMs": 0}), flush=True)
        continue
    side_effects.clear()
    started = time.perf_counter()
    try:
        if load_error is not None:
            raise load_error
        function = getattr(module, export_name)
        value = function(*call_args)
        duration_ms = (time.perf_counter() - started) * 1000
        print(json.dumps({"ok": True, "value": value, "sideEffects": list(side_effects), "durationMs": duration_ms}), flush=True)
    except Exception as error:
        duration_ms = (time.perf_counter() - started) * 1000
        print(json.dumps({
            "ok": False,
            "error": {"name": type(error).__name__, "message": str(error)},
            "sideEffects": list(side_effects),
            "durationMs": duration_ms,
        }), flush=True)
