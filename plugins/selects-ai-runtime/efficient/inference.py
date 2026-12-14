"""One forward pass in the requested direction, with fresh state per seed."""
from functools import lru_cache
import hashlib
import math
from pathlib import Path
import resource
import time
import sys

import cv2
import numpy as np
import torch
from efficient_track_anything import efficienttam_video_predictor
from efficient_track_anything.build_efficienttam import build_efficienttam_video_predictor

from attention import install_cross_attention
from cocoa_memory import scope_model_temporaries
from dam import DamEfficientPredictor, prune_history
from adaptive import AdaptiveFrames
from visibility import Identity
from frames import streaming_frames
from package import DIGEST

MPS_CAP = 1_500_000_000


def load_frames(video_path, image_size, **kwargs):
    if video_path.image_size != image_size:
        raise ValueError('Unexpected model resolution')
    return video_path, *video_path.frame_shape


def load():
    checkpoint = Path(sys.prefix).parent / 'efficienttam.pt'
    with checkpoint.open('rb') as fp:
        if hashlib.file_digest(fp, 'sha256').hexdigest() != DIGEST:
            raise ValueError('Invalid EfficientTAM model')
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    cv2.setNumThreads(2)
    torch.mps.set_per_process_memory_fraction(MPS_CAP / torch.mps.recommended_max_memory())
    efficienttam_video_predictor.load_video_frames = load_frames
    model = build_efficienttam_video_predictor('configs/efficienttam/efficienttam_ti_512x512.yaml',
                                              str(checkpoint), device='mps')
    model.fill_hole_area = 0
    model.__class__ = DamEfficientPredictor
    install_cross_attention(model, 128)
    scope_model_temporaries(model)
    # The prompt grid depends only on the frozen weights and fixed 512px input.
    encoder = model.sam_prompt_encoder
    encoder.get_dense_pe = lru_cache(maxsize=1)(encoder.get_dense_pe)
    import exact_window
    exact_window.install(model.image_encoder.trunk)
    return model


def sampling(count, fps):
    # Round absolute sample times to avoid cumulative drift at fractional rates.
    if fps <= 12:
        return range(count)
    indices = [round(i * fps / 12) for i in range(math.ceil((count - 1) * 12 / fps))]
    if indices[-1] != count - 1:
        indices.append(count - 1)
    return indices


@torch.inference_mode()
def track(model, job, send):
    start = time.monotonic()
    w, h = job['displayWidth'], job['displayHeight']
    first = job['startSeconds'] * job['fps']
    n = job['frameCount']
    if not (2 <= n <= 1_000_000 and 0 < job['fps'] <= 1000 and first >= 0
            and abs(first - round(first)) < .001 and w * h <= 1280 * 720):
        raise ValueError('Unsupported tracker range')
    indices = sampling(n, job['fps'])
    first = round(first)
    positions = (range(first + n - 1, first - 1, -1) if job['reverse'] else range(first, first + n))
    seed = np.asarray(job['rect'], dtype=np.float32) * np.asarray([w, h, w, h], dtype=np.float32)
    peak = records = tensor = 0
    model.start_dam_session()
    with streaming_frames(job['path'], model.image_size, {**job, 'frameCount': first + n}) as video:
        data = AdaptiveFrames(video.reader, model.image_size, positions, indices, job['fps'], job['rect'])
        identity = Identity(video.reader, job['fps'], n, send) if job.get('confirm') else None
        state = model.init_state(data, offload_video_to_cpu=True, offload_state_to_cpu=True)
        model.add_new_points_or_box(state, frame_idx=0, obj_id=1, box=seed)
        # Commit the seed before reading it back from CPU-offloaded state.
        # Without this fence, the second MPS mask can cover the entire image.
        torch.mps.synchronize()
        iterator = model.propagate_in_video(state, start_frame_idx=0, max_frame_num_to_track=len(indices) - 1)
        try:
            # The predictor receives an upper bound. Only real samples advance
            # its memory, and the last source frame always terminates the pass.
            for i in range(len(indices)):
                index, ids, logits = next(iterator)
                frame = data.frame
                if index != i or ids != [1]:
                    raise RuntimeError('Invalid tracking order')
                mask = (logits[0, 0] > 0).cpu().numpy()
                bounds = cv2.boundingRect(mask.view(np.uint8))
                model.finish_memory(state, i, bool(bounds[2]))
                box = None
                if bounds[2]:
                    if frame < n - 1:
                        model.accept_frame(state, i, mask, bounds)
                    x, y, width, height = bounds
                    box = [x / w, y / h, (x + width) / w, (y + height) / h]
                torch.mps.synchronize()
                records = max(records, prune_history(model, state, i))
                peak = max(peak, torch.mps.driver_allocated_memory())
                tensor = max(tensor, torch.mps.current_allocated_memory())
                if peak > MPS_CAP:
                    raise MemoryError('MPS allocation limit')
                data.observe(i, box)
                sample = {'frame': frame, 'box': box}
                if identity and frame:
                    sample['confirm'] = True
                proposals = send(sample)
                if identity:
                    rec = model._dam_outputs(state)['non_cond_frame_outputs'].get(i)
                    score = round(float(rec['object_score_logits'].item()), 3) if rec else None
                    quality = round(float(model.last_candidates[2].max().item()), 3)
                    identity.submit(frame, proposals, 8 if score is None else score, quality)
                if frame == n - 1:
                    break
        finally:
            skipped = model.memory_skipped
            reused, total = model.projections.reused, model.projections.total
            iterator.close()
            model.start_dam_session()
        diagnostics = {'identity': identity.finish()} if identity else {}
        return dict(**diagnostics, samples=i + 1, denseStart=data.protected, skippedMemory=skipped,
                    reusedImages=data.repeats, decodedFramesPeak=video.reader.peak_cached, damRecordsPeak=records,
                    reusedSpatialEntries=reused, totalSpatialEntries=total,
                    mpsDriverBytes=peak, mpsTensorBytes=tensor, sourceFirstFrame=first, inputSize=[w, h],
                    workerPeakRss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
                    decodeSeconds=video.reader.seconds, wallSeconds=time.monotonic() - start)
