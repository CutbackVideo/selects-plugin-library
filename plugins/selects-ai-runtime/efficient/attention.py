"""Bounded cross-attention for the pinned Ti-512 predictor (single object, one head)."""
from math import ceil

import torch
from torch.nn.functional import scaled_dot_product_attention
from efficient_track_anything.modeling.position_encoding import apply_rotary_enc


class MemoryProjections:
    """Reuse only the unchanged prefix of spatial memories from the previous step."""

    def __init__(self):
        self.previous = ()
        self.buffers = {}
        self.prefix = 0
        self.reused = 0
        self.total = 0

    def advance(self, memory):
        # Age changes the additive key encoding. Identity alone is insufficient.
        # Retain the actual entries, not their ids, which Python can recycle.
        self.prefix = 0
        for (age, entry), (old_age, old_entry) in zip(memory, self.previous):
            if age != old_age or entry is not old_entry:
                break
            self.prefix += 1
        self.reused += self.prefix
        self.total += len(memory)
        self.previous = memory

    def update(self, layer, length, offset, key, value, capacity):
        # Reserve a fixed buffer per layer. Reallocating it as pointer counts
        # change fragments the MPS allocator even when the model is small.
        if length > capacity:
            raise ValueError('Memory attention capacity exceeded')
        if layer not in self.buffers:
            shape = (*key.shape[:2], capacity, key.size(3))
            self.buffers[layer] = key.new_empty(shape), value.new_empty(shape)
        keys, values = self.buffers[layer]
        keys[:, :, offset:length].copy_(key)
        values[:, :, offset:length].copy_(value)
        return keys[:, :, :length], values[:, :, :length]


def install_cross_attention(model, chunk):
    for layer in model.memory_attention.layers:
        attention = layer.cross_attn_image
        if attention.num_heads != 1 or not attention.rope_k_repeat:
            raise ValueError('Unexpected EfficientTAM attention layout')
        attention.forward = _cross_attention(model, attention, chunk)


def _cross_attention(model, attention, chunk):
    # The conditioning entries and recent history can each contribute object
    # pointers. Each pointer is split into hidden_dim / mem_dim tokens.
    pointer_bound = (model.num_maskmem + model.max_obj_ptrs_in_encoder) * (model.hidden_dim // model.mem_dim)
    full_history = model.max_obj_ptrs_in_encoder * (model.hidden_dim // model.mem_dim)
    capacity = model.num_maskmem * attention.freqs_cis.size(0) + ceil(pointer_bound / chunk) * chunk

    def forward(q, k, v, num_k_exclude_rope=0):
        cache = model.projections
        length = k.size(1)
        tokens = q.size(1)
        spatial = length - num_k_exclude_rope
        if spatial != len(cache.previous) * tokens or tokens != attention.freqs_cis.size(0):
            raise ValueError('Invalid spatial memory size')
        offset = cache.prefix * tokens
        query = attention.q_proj(q).unsqueeze(1)
        key = attention.k_proj(k[:, offset:]).unsqueeze(1)
        value = attention.v_proj(v[:, offset:]).unsqueeze(1)
        attention.freqs_cis = attention.freqs_cis.to(q.device)
        # RoPE repeats once per spatial frame, so a complete prefix can be skipped.
        rotated = key[:, :, :spatial - offset]
        query, rotated_key = apply_rotary_enc(query, rotated, attention.freqs_cis, True)
        rotated.copy_(rotated_key)
        key, value = cache.update(attention, length, offset, key, value, capacity)
        # Split only queries. Each query still attends to the complete history.
        if length < 2000:
            out = scaled_dot_product_attention(query, key, value)
        else:
            # Wider queries save dispatches on the common full-history shapes.
            # Keep small tiles for the many different shapes at startup and
            # during occlusion to bound the MPS graph cache.
            tile = chunk * 2 if num_k_exclude_rope >= full_history else chunk
            out = torch.cat([scaled_dot_product_attention(part, key, value)
                             for part in query.split(tile, dim=2)], dim=2)
        return attention.out_proj(out.squeeze(1))
    return forward
