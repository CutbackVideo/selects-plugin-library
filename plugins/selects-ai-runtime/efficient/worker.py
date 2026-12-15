"""Serial model cache over a private, per-install Unix socket. No video is cached between jobs."""
import fcntl
import json
import os
from pathlib import Path
import socket
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))


def serve(address, ffmpeg):
    model = None
    with socket.socket(socket.AF_UNIX) as listener:
        Path(address).unlink(missing_ok=True)
        listener.bind(address)
        listener.listen(4)
        listener.settimeout(40)
        while True:
            try:
                conn, _ = listener.accept()
            except TimeoutError:
                return
            with conn, conn.makefile('rb') as stream:
                def send(value):
                    conn.sendall(json.dumps(value, allow_nan=False, separators=(',', ':')).encode() + b'\n')
                    if value.get('confirm'):
                        return json.loads(stream.readline(65536))

                try:
                    conn.settimeout(10)
                    data = stream.readline(65536)
                    if not data:
                        continue
                    job = json.loads(data)
                    # Only the runtime that starts the worker chooses the executable.
                    job['ffmpeg'] = ffmpeg
                    started = time.monotonic()
                    cold = model is None
                    if cold:
                        from inference import load, track
                        from cocoa_memory import autorelease_pool
                        model = load()
                    load_time = time.monotonic() - started
                    with autorelease_pool():
                        profile = track(model, job, send)
                    send({'profile': dict(profile, loadSeconds=load_time, cold=cold, pid=os.getpid())})
                except (BrokenPipeError, ConnectionResetError):
                    # The runtime closes the connection on cancellation. Release the model too.
                    return
                except Exception as exc:
                    send({'error': f'{type(exc).__name__}: {exc}'[:512]})
                    return


if __name__ == '__main__':
    address = sys.argv[1]
    os.umask(0o077)
    with open(address + '.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(0)
        try:
            serve(address, sys.argv[2])
        finally:
            Path(address).unlink(missing_ok=True)
