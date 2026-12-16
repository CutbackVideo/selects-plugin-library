"""One supervised worker per pass. No user media or model memory outlives the child."""

import json
import os
from pathlib import Path
import sys
from time import monotonic


def peak_rss():
    if sys.platform != "win32":
        import resource

        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    import ctypes

    # PROCESS_MEMORY_COUNTERS starts with two DWORDs, then PeakWorkingSetSize.
    counters = (ctypes.c_size_t * 10)()
    if ctypes.windll.psapi.GetProcessMemoryInfo(
        ctypes.c_void_p(-1), ctypes.byref(counters), ctypes.sizeof(counters)
    ):
        return counters[1]
    return None


def send(value):
    print(json.dumps(value, allow_nan=False, separators=(",", ":")), flush=True)
    if value.get("confirm"):
        return json.loads(sys.stdin.buffer.readline(65536))


def main():
    started = monotonic()
    root, model, provider, ffmpeg = sys.argv[1:]
    sys.path[:0] = [
        str(Path(__file__).resolve().parent),
        str(Path(root) / "modules"),
        str(Path(model) / "modules"),
    ]
    from engines import Engine, PredictionError
    from inference import track, check_acceleration

    job = json.loads(sys.stdin.buffer.readline(262144))
    job["ffmpeg"] = ffmpeg
    try:
        engine = Engine(Path(model) / "models", provider)
        if provider != "cpu":
            check_acceleration(engine)
    except Exception as error:
        send({"providerError": f"{type(error).__name__}: {error}"[:512]})
        sys.exit(1)
    loaded = monotonic() - started
    send({"ready": True})
    try:
        profile = track(engine, job, send)
    except PredictionError as error:
        send({"providerError": str(error)})
        sys.exit(1)
    send({"profile": dict(profile, loadSeconds=loaded, pid=os.getpid(), workerPeakRss=peak_rss())})


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, ConnectionResetError):
        sys.exit(1)
    except Exception as error:
        send({"error": f"{type(error).__name__}: {error}"[:512]})
        sys.exit(1)
