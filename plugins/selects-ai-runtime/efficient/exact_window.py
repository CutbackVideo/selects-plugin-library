"""Avoid projecting padded tokens for the frozen, fixed-size Ti-512 ViT."""
import torch
from torch.nn.functional import scaled_dot_product_attention as attend
from efficient_track_anything.modeling.backbones.utils import window_partition, window_unpartition


def install(trunk):
    grid = torch.arange(1, 1025, dtype=torch.int32).reshape(1, 32, 32, 1)
    indices, padded = window_partition(grid, 14)
    indices = indices.flatten().to(trunk.pos_embed.device)
    for layer in trunk.blocks:
        if layer.window_size:
            if (layer.window_size != 14 or layer.attn.num_heads != 3 or layer.attn.use_rel_pos
                    or layer.training or not isinstance(layer.ls1, torch.nn.Identity)
                    or not isinstance(layer.ls2, torch.nn.Identity)):
                raise ValueError('Unexpected Ti-512 encoder block')
            layer.forward = _local_block(layer, indices, padded)


def _local_block(layer, indices, padded):
    def forward(x):
        if x.shape != (1, 32, 32, 192):
            raise ValueError('Unexpected single-frame feature size')
        # Projection is affine. A zero padding token always projects to
        # the bias, and must still participate in the softmax as a key.
        linear = layer.attn.qkv
        tokens = linear(layer.norm1(x)).reshape(1024, 576)
        with_pad = torch.cat((linear.bias[None], tokens))
        windows = with_pad.index_select(0, indices)
        q,k,v = windows.view(9, 196, 3, 3, 64).permute(2, 0, 3, 1, 4).unbind()
        values = attend(q, k, v).transpose(1, 2).reshape(9, 14, 14, 192)
        # Cropping before the pointwise output projection leaves valid rows intact.
        valid = window_unpartition(values, 14, padded, (32, 32))
        x = x + layer.attn.proj(valid)
        return x + layer.mlp(layer.norm2(x))
    return forward
