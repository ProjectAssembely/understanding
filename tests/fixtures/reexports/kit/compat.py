import time
from urllib.parse import urlparse

clock = time.perf_counter

try:
    import simplejson as json
except ImportError:
    import json

try:
    from fastjson import dumps
except ImportError:

    def dumps(obj):
        return str(obj)


__all__ = ["urlparse", "clock", "dumps"]
