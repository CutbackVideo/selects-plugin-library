"""Thin synchronous wrapper for Core ML. All tensor storage is copied at the boundary."""

import ctypes as c
import os
import sys
from pathlib import Path
import numpy as np


class Tensor(c.Structure):
    _fields_ = [
        ("name", c.c_char_p),
        ("data", c.c_void_p),
        ("count", c.c_size_t),
        ("rank", c.c_int),
        ("shape", c.c_int * 4),
    ]


def tensors(values):
    return (Tensor * len(values))(
        *(
            Tensor(k.encode(), a.ctypes.data, a.size, a.ndim, (c.c_int * 4)(*a.shape))
            for k, a in values.items()
        )
    )


bridge = c.CDLL(str(Path(sys.executable).resolve().parents[2] / "modules" / "CoreTracking.dylib"))
bridge.tracker_open.argtypes = [c.c_char_p, c.c_int]
bridge.tracker_open.restype = c.c_void_p
bridge.tracker_close.argtypes = [c.c_void_p]
bridge.tracker_close.restype = None
bridge.tracker_predict.argtypes = [
    c.c_void_p,
    c.POINTER(Tensor),
    c.c_int,
    c.POINTER(Tensor),
    c.c_int,
]
bridge.tracker_predict.restype = c.c_int
HISTORY_TOKENS = 7264
SHAPES = {
    "vision": {"features": (1, 256, 32, 32)},
    "attend": {"fused": (1, 256, 32, 32)},
    "decode": {
        "masks": (1, 4, 128, 128),
        "score": (1, 1),
        "pointers": (1, 4, 256),
        "quality": (1, 4),
    },
    "write": {"spatial": (1, 64, 32, 32)},
}


class CoreModel:
    handle = None

    def __init__(self, path):
        self.name = Path(path).stem
        if self.name == "attend":
            # A fixed input keeps Core ML from retaining buffers for each new length.
            self.history = np.zeros((1, HISTORY_TOKENS, 384), dtype=np.float32)
        # The FP16 encoder needs MLComputeUnitsAll. CPU + GPU can give non-finite features.
        self.handle = bridge.tracker_open(os.fsencode(path), 2 if self.name == "vision" else 1)
        if not self.handle:
            raise RuntimeError("Cannot open Core ML model " + self.name)

    def __del__(self):
        if self.handle:
            bridge.tracker_close(self.handle)

    def predict(self, feed):
        if self.name == "attend":
            # The graph slices to the valid prefix before attention. Never use stale rows.
            count = feed["history"].shape[1]
            self.history[:, :count] = feed["history"]
            feed = {**feed, "history": self.history, "length": np.array([count], np.float32)}
        outputs = {k: np.empty(shape, dtype=np.float32) for k, shape in SHAPES[self.name].items()}
        if any(v.dtype != np.float32 or not v.flags.c_contiguous for v in feed.values()):
            raise ValueError("Expected contiguous float32 arrays")
        err = bridge.tracker_predict(
            self.handle, tensors(feed), len(feed), tensors(outputs), len(outputs)
        )
        if err:
            raise RuntimeError(f"Core ML prediction failed ({self.name}, {err})")
        return outputs
