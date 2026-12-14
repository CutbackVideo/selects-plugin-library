"""Single-object, forward-only port of DAM memory selection to EfficientTAM.

Policy and thresholds follow Videnovic et al. (IJCV 2026) and the authors' DAM4SAM
repository (aad389b). EfficientTAM supplies the visual and memory encoders and decoder.
"""

from collections import OrderedDict, deque

import cv2
import numpy as np
import torch
from torch.nn import functional as F

from efficient_track_anything.efficienttam_video_predictor import EfficientTAMVideoPredictor
from efficient_track_anything.modeling.efficienttam_utils import get_1d_sine_pe

from attention import MemoryProjections

MEMORY_STRIDE = 5
DRM_CAPACITY = 3
IOU_GATE = 0.8
AREA_MIN, AREA_MAX = 0.8, 1.2
HYPOTHESIS_RATIO = 0.7


def ram_indices(frame, visible, anchors, budget):
    """Pick the last visible non-anchor frame, then earlier stride-aligned frames."""
    samples = []
    nearest = next((i for i in reversed(visible) if i < frame and i not in anchors), None)
    if nearest is not None and budget:
        samples.append(nearest)
        for index in reversed(visible):
            if len(samples) >= budget:
                break
            if 0 < index < nearest and index % MEMORY_STRIDE == 0 and index not in anchors:
                samples.append(index)
    return list(reversed(samples))


def _expands(bounds, extra):
    x, y, w, h = bounds
    u, v, a, b = extra
    union_w = max(x + w, u + a) - min(x, u)
    union_h = max(y + h, v + b) - min(y, v)
    return (w * h) / (union_w * union_h) <= HYPOTHESIS_RATIO


def diverges(selected, alternative, bounds):
    """Only label components when their combined extent could pass the gate."""
    distinct = (alternative & ~selected).view(np.uint8)
    total = cv2.boundingRect(distinct)
    if not total[2] or not _expands(bounds, total):
        return False
    _, _, areas, _ = cv2.connectedComponentsWithStats(distinct, connectivity=8)
    largest = 1 + int(np.argmax(areas[1:, cv2.CC_STAT_AREA]))
    return _expands(bounds, areas[largest, :4])


class DamMemoryPolicy:
    def start_dam_session(self):
        self.memory_skipped = 0
        self.pending_memory = None
        self.visible = {}
        self.projections = MemoryProjections()
        self.anchors = OrderedDict()
        self.recent_areas = deque(maxlen=10)
        self.last_anchor = None
        self.last_candidates = None

    def _track_step(self, frame_idx, is_init_cond_frame, *args, **kwargs):
        result = super()._track_step(frame_idx, is_init_cond_frame, *args, **kwargs)
        low_res_masks, _, ious, *_ = result[1]
        self.last_candidates = (frame_idx, low_res_masks, ious)
        return result

    def _get_image_feature(self, inference_state, frame_idx, batch_size):
        cached = inference_state['cached_features']
        if (frame_idx not in cached and frame_idx - 1 in cached
                and inference_state['images'].reuse_identical(frame_idx)):
            # Only reuse the image embedding. Time and DAM history still advance.
            inference_state['cached_features'] = {frame_idx: cached[frame_idx - 1]}
        return super()._get_image_feature(inference_state, frame_idx, batch_size)

    def track_step(self, *, frame_idx, num_frames, run_mem_encoder=True, **kwargs):
        # Keep the usual pipelining while visible. During gaps, defer encoding
        # until the mask is available. Never drop the first reappearance.
        self.defer_memory = run_mem_encoder and (
            frame_idx == num_frames - 1 or (frame_idx > 1 and frame_idx - 1 not in self.visible))
        return super().track_step(frame_idx=frame_idx, num_frames=num_frames,
                                  run_mem_encoder=run_mem_encoder, **kwargs)

    def _encode_memory_in_output(self, current_vision_feats, feat_sizes, point_inputs, run_mem_encoder,
                                 high_res_masks, object_score_logits, current_out):
        # Delay single-object propagation memory until the final mask is known.
        # The prompt is encoded separately by the predictor before propagation.
        if not self.defer_memory:
            return super()._encode_memory_in_output(current_vision_feats, feat_sizes, point_inputs,
                                                    run_mem_encoder, high_res_masks, object_score_logits,
                                                    current_out)
        if run_mem_encoder:
            if self.pending_memory is not None or point_inputs is not None:
                raise RuntimeError('Unexpected pending memory or prompt')
            self.pending_memory = (current_vision_feats, feat_sizes, high_res_masks, object_score_logits)
        current_out.update(maskmem_features=None, maskmem_pos_enc=None)

    def finish_memory(self, state, index, visible):
        if not index or self.pending_memory is None:
            return
        args, self.pending_memory = self.pending_memory, None
        if not visible or index == state['num_frames'] - 1:
            # Neither RAM nor pointer selection ever reads a missing frame.
            self.memory_skipped += 1
            return
        feature, position = self._encode_new_memory(*args, is_mask_from_pts=False)
        out = self._dam_outputs(state)['non_cond_frame_outputs'][index]
        out['maskmem_features'] = feature.to(torch.bfloat16).to(state['storage_device'], non_blocking=True)
        out['maskmem_pos_enc'] = self._get_maskmem_pos_enc(state, {'maskmem_pos_enc': position})

    def accept_frame(self, state, index, mask, bounds):
        if index == 0:
            return
        area = cv2.countNonZero(mask.view(np.uint8))
        if area == 0:
            return

        self.visible[index] = None
        self.recent_areas.append(area)
        if len(self.recent_areas) < 2:
            return
        if self.last_anchor is not None and index - self.last_anchor <= MEMORY_STRIDE:
            return
        relative_area = area / np.median(self.recent_areas)
        if not AREA_MIN <= relative_area <= AREA_MAX:
            return
        candidate_index, low_res, ious = self.last_candidates
        assert candidate_index == index and ious.shape[0] == 1
        candidate_scores = ious[0].detach().cpu().tolist()
        winner = int(np.argmax(candidate_scores))
        if len(candidate_scores) < 2 or candidate_scores[winner] <= IOU_GATE:
            return

        alternatives = [i for i in range(len(candidate_scores)) if i != winner]
        _, resized = self._get_orig_video_res_output(state, low_res[:, alternatives])
        candidate_masks = (resized[0] > 0).cpu().numpy()
        if not any(diverges(mask, other, bounds) for other in candidate_masks):
            return

        # A promoted DAM frame is re-encoded as a conditioning mask, as in DAM4SAM.
        out = self._dam_outputs(state)['non_cond_frame_outputs'][index]
        high_res = F.interpolate(out['pred_masks'].to(state['device']),
                                 size=(self.image_size, self.image_size), mode='bilinear', align_corners=False)
        features, pos = self._run_memory_encoder(state, index, 1, high_res, out['object_score_logits'], True)
        self.anchors[index] = {**out, 'maskmem_features': features, 'maskmem_pos_enc': pos}
        if len(self.anchors) > DRM_CAPACITY:
            self.anchors.popitem(last=False)
        self.last_anchor = index

    def _prepare_memory_conditioned_features(self, frame_idx, is_init_cond_frame, current_vision_feats,
                                             current_vision_pos_embeds, feat_sizes, output_dict,
                                             num_frames, track_in_reverse=False):
        if is_init_cond_frame:
            return super()._prepare_memory_conditioned_features(
                frame_idx, True, current_vision_feats, current_vision_pos_embeds, feat_sizes,
                output_dict, num_frames, track_in_reverse,
            )
        assert not track_in_reverse and not self.training
        cond = {**output_dict['cond_frame_outputs'], **self.anchors}
        assert 0 in cond
        recent = output_dict['non_cond_frame_outputs']
        ram = ram_indices(frame_idx, self.visible, cond, self.num_maskmem - len(cond))
        memory = [(self.num_maskmem - 1, out) for out in cond.values()]
        memory.extend((len(ram) - i - 1, recent[frame]) for i, frame in enumerate(ram))

        self.projections.advance(memory)
        batch = current_vision_feats[-1].size(1)
        device = current_vision_feats[-1].device
        features, encoding = [], []
        for age, entry in memory:
            feature = entry['maskmem_features'].to(device, non_blocking=True)
            pos = entry['maskmem_pos_enc'][-1].to(device)
            features.append(self._dam_tokens(feature))
            encoding.append(self._dam_tokens(pos) + self.maskmem_tpos_enc[age])

        n_spatial = len(features)
        n_ptrs = 0
        if self.use_obj_ptrs_in_encoder:
            pointers = self._dam_pointers(frame_idx, num_frames, cond, recent)
            if pointers:
                pts, vals = zip(*pointers)
                ptr = torch.stack(vals)
                if self.add_tpos_enc_to_obj_ptrs:
                    max_dist = min(num_frames, self.max_obj_ptrs_in_encoder) - 1
                    dim = self.hidden_dim if self.proj_tpos_enc_in_obj_ptrs else self.mem_dim
                    distances = torch.tensor(pts, device=device) / max(1, max_dist)
                    pos = self.obj_ptr_tpos_proj(get_1d_sine_pe(distances, dim=dim))
                    pos = pos.unsqueeze(1).expand(-1, batch, self.mem_dim)
                else:
                    pos = ptr.new_zeros(len(pts), batch, self.mem_dim)
                if self.mem_dim < self.hidden_dim:
                    split = self.hidden_dim // self.mem_dim
                    ptr = ptr.reshape(-1, batch, split, self.mem_dim).permute(0, 2, 1, 3).flatten(0, 1)
                    pos = pos.repeat_interleave(split, dim=0)
                features.append(ptr)
                encoding.append(pos)
                n_ptrs = ptr.shape[0]

        fused = self._dam_attention(current_vision_feats, current_vision_pos_embeds,
                                    torch.cat(features), torch.cat(encoding), n_ptrs, n_spatial)
        return fused.permute(1, 2, 0).view(batch, self.hidden_dim, *feat_sizes[-1])

    def _dam_pointers(self, frame, num_frames, cond, recent):
        pointers = [(frame - i, out['obj_ptr']) for i, out in cond.items() if i <= frame]
        limit = min(frame + 1, num_frames, self.max_obj_ptrs_in_encoder)
        for dist in range(1, limit):
            index = frame - dist
            if index in self.visible and index not in cond:
                pointers.append((dist, recent[index]['obj_ptr']))
        return pointers


class DamEfficientPredictor(DamMemoryPolicy, EfficientTAMVideoPredictor):
    @staticmethod
    def _dam_outputs(state):
        assert len(state['output_dict_per_obj']) == 1
        return state['output_dict_per_obj'][0]

    @staticmethod
    def _dam_tokens(tensor):
        assert tensor.ndim == 4
        return tensor.flatten(2).permute(2, 0, 1)

    def _dam_attention(self, current, position, memory, memory_position, pointers, spatial):
        return self.memory_attention(curr=current, curr_pos=position, memory=memory, memory_pos=memory_position,
                                     num_obj_ptr_tokens=pointers)


def prune_history(model, state, frame):
    """Retain every previous entry that a future single-seed DAM step can read."""
    outputs = model._dam_outputs(state)['non_cond_frame_outputs']
    pointer_start = frame + 2 - model.max_obj_ptrs_in_encoder
    keep = {i for i in outputs if i >= pointer_start}
    keep.update(model.anchors)
    # Anchors can later be demoted. Count them in both tails to retain the
    # nearest ordinary visible frame and the older stride-aligned fallback frames.
    aligned_limit = model.num_maskmem + DRM_CAPACITY
    latest_visible = tuple(model.visible)
    keep.update(latest_visible[-(DRM_CAPACITY + 1):])
    aligned = [i for i in latest_visible if i % MEMORY_STRIDE == 0]
    keep.update(aligned[-aligned_limit:])
    for i in set(outputs).difference(keep):
        del outputs[i]
        model.visible.pop(i, None)
    # Single-seed propagation never revisits a processed frame in this direction.
    if frame > 0:
        state['frames_tracked_per_obj'][0].pop(frame - 1, None)
    return len(outputs)
