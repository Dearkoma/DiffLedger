import importlib.util
import json
import sys
import urllib.request

request = json.load(sys.stdin)
side_effects = []
original_urlopen = urllib.request.urlopen


def observed_urlopen(url, *args, **kwargs):
    side_effects.append({
        "kind": "fetch",
        "value": {
            "url": str(url),
            "method": getattr(url, "get_method", lambda: "GET")(),
        },
    })
    return original_urlopen(url, *args, **kwargs)


urllib.request.urlopen = observed_urlopen

try:
    spec = importlib.util.spec_from_file_location("impactdiff_target", request["module"])
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load module: {request['module']}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    function = getattr(module, request["exportName"])
    value = function(*request["args"])
    print(json.dumps({"ok": True, "value": value, "sideEffects": side_effects}))
except Exception as error:
    print(json.dumps({
        "ok": False,
        "error": {"name": type(error).__name__, "message": str(error)},
        "sideEffects": side_effects,
    }))
