"""Four exported EfficientTAM blocks with a shared NumPy interface."""

import sys
from collections import defaultdict
from time import monotonic

import cv2
import numpy as np


class PredictionError(RuntimeError):
    pass


class OnnxModel:
    def __init__(self, path, directml):
        import onnxruntime as ort

        # DirectML graph fusion and the DML mask decoder each produced plausible
        # but wrong boxes on Intel Arc. Keep only the other blocks on the GPU.
        gpu = directml and path.stem != "decode"
        provider = "DmlExecutionProvider" if gpu else "CPUExecutionProvider"
        if provider not in ort.get_available_providers():
            raise RuntimeError("Tracking provider is unavailable")
        options = ort.SessionOptions()
        options.intra_op_num_threads = 4 if sys.platform == "win32" else 8
        options.inter_op_num_threads = 1
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        options.enable_mem_pattern = False
        options.enable_cpu_mem_arena = False
        if directml:
            options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
        self.session = ort.InferenceSession(str(path), sess_options=options, providers=[provider])
        if self.session.get_providers()[0] != provider:
            raise RuntimeError("Unexpected tracking provider")
        self.session.disable_fallback()
        self.names = [output.name for output in self.session.get_outputs()]

    def predict(self, feed):
        return dict(zip(self.names, self.session.run(None, feed)))


class Engine:
    def __init__(self, root, provider):
        cv2.setNumThreads(2)
        self.provider = provider
        self.models = {}
        self.seconds = defaultdict(float)
        with np.load(root / "constants.npz", allow_pickle=False) as arrays:
            c = self.constants = dict(arrays)
        c["no_pointer"] = np.load(root / "no_pointer.npy", allow_pickle=False).reshape(-1)
        c["rope"] = np.concatenate((c["freq"].real, c["freq"].imag), 1)
        c["pos"] = np.ascontiguousarray(c["pos"].reshape(256, -1).T * 0.1)
        c["mempos"] = np.ascontiguousarray(c["mempos"].reshape(64, -1).T)
        for name in ("vision", "attend", "decode", "write"):
            if provider == "coreml":
                from core_model import CoreModel

                model = CoreModel(root / (name + ".mlmodelc"))
            elif provider in ("directml", "cpu"):
                model = OnnxModel(root / (name + ".onnx"), provider == "directml")
            else:
                raise ValueError("Unknown tracking provider")
            self.models[name] = model

    def run(self, name, **inputs):
        start = monotonic()
        feed = {key: np.ascontiguousarray(x, dtype=np.float32) for key, x in inputs.items()}
        try:
            outputs = self.models[name].predict(feed)
        except Exception as exc:
            raise PredictionError("Prediction failed in " + name) from exc
        if not all(np.isfinite(value).all() for value in outputs.values()):
            raise PredictionError("Non-finite tracking output from " + name)
        self.seconds[name] += monotonic() - start
        return outputs
