"""Build-time export of the EfficientTAM Ti-512 checkpoint (Apache-2.0).

Based on yformer/EfficientTAM. Split into four graphs, with real-valued rotary embeddings
and either variable (ONNX) or fixed-size (Core ML) memory.
"""

import argparse
import hashlib
from pathlib import Path
import shutil
import tempfile

import numpy as np
import torch
from efficient_track_anything.build_efficienttam import build_efficienttam_video_predictor

CHECKPOINT = "7d4d652a465f0081391050932f45d8a66768ccc99c8ea393ce8a5927e83f3b9b"


class Base(torch.nn.Module):
    def __init__(self, m):
        super().__init__()
        self.m = m


class Write(Base):
    def forward(self, image, mask):
        return self.m.memory_encoder(image, mask, skip_mask_sigmoid=True)["vision_features"]


class Decode(Base):
    def __init__(self, m):
        super().__init__(m)
        self.register_buffer(
            "dense", m.sam_prompt_encoder.no_mask_embed.weight.reshape(1, 256, 1, 1)
        )
        self.register_buffer("pe", m.sam_prompt_encoder.get_dense_pe())

    def forward(self, image, prompts):
        mask, iou, tokens, score = self.m.sam_mask_decoder.predict_masks(
            image, self.pe, prompts, self.dense, False
        )
        return mask, iou, self.m.obj_ptr_proj(tokens), score


class Attend(Base):
    def __init__(self, m):
        super().__init__(m)
        freq = m.memory_attention.layers[0].self_attn.freqs_cis
        self.register_buffer("cosine", freq.real.contiguous()[None])
        self.register_buffer("sine", freq.imag.contiguous()[None])

    def rotate(self, x, c, s):
        q = x.reshape(1, -1, 128, 2)
        a, b = q[:, :, :, 0], q[:, :, :, 1]
        return torch.stack((a * c - b * s, b * c + a * s), dim=3).reshape(1, -1, 256)

    def compute(self, op, q, k, v, c, s):
        q = self.rotate(op.q_proj(q), self.cosine, self.sine)
        k = self.rotate(op.k_proj(k), c, s)
        z = torch.nn.functional.scaled_dot_product_attention(
            q[:, None], k[:, None], op.v_proj(v)[:, None]
        )
        return op.out_proj(z[:, 0])

    def forward(self, query, history, length=None):
        if length is not None:
            # Trim before the attention kernels to preserve the original FP16 reductions.
            history = history[:, : length[0].to(torch.int32), :]
        k = history[:, :, :64]
        v = history[:, :, 64:128]
        c = history[:, :, 128:256]
        s = history[:, :, 256:]
        x = query
        for layer in self.m.memory_attention.layers:
            y = layer.norm1(x)
            x = x + self.compute(layer.self_attn, y, y, y, self.cosine, self.sine)
            x = x + self.compute(layer.cross_attn_image, layer.norm2(x), k, v, c, s)
            x = x + layer.linear2(torch.relu(layer.linear1(layer.norm3(x))))
        return self.m.memory_attention.norm(x).transpose(1, 2).reshape(1, 256, 32, 32)


class Vision(Base):
    def forward(self, pixels):
        return self.m.image_encoder(pixels)["backbone_fpn"][0]


def export_onnx(path, model, inputs, outputs):
    import onnx

    axes = {"decode": {"prompts": {1: "points"}}, "attend": {"history": {1: "past"}}}
    file = path.with_suffix(".onnx")
    torch.onnx.export(
        model,
        tuple(inputs.values()),
        str(file),
        input_names=list(inputs),
        output_names=outputs,
        dynamic_axes=axes.get(path.name),
        opset_version=17,
        dynamo=False,
        external_data=False,
    )
    if path.name == "vision":
        # Upstream uses bilinear for position embeddings whenever the build host
        # has MPS, even when tracing on CPU. Pin the original CPU operation.
        graph = onnx.load(file)
        (resize,) = (n for n in graph.graph.node if n.op_type == "Resize")
        (mode,) = (a for a in resize.attribute if a.name == "mode")
        if resize.name != "/image_encoder/trunk/Resize" or mode.s not in (b"linear", b"cubic"):
            raise ValueError("Unexpected image encoder resize")
        mode.s = b"cubic"
        onnx.save(graph, file)
    onnx.checker.check_model(str(file))


def export_coreml(path, model, inputs, outputs):
    import coremltools as ct

    if not torch.mps.is_available() or torch.cuda.is_available():
        raise RuntimeError("Build the Core ML encoder on an MPS-capable Mac for bilinear positions")

    sizes = {
        "prompts": (1, ct.RangeDim(2, 3, default=2), 256),
    }
    dtype = None if path.name == "vision" else np.float32
    graph = torch.jit.trace(model, tuple(inputs.values()), strict=False, check_trace=False)
    converted = ct.convert(
        graph,
        inputs=[
            ct.TensorType(name=k, shape=sizes.get(k, tuple(v.shape)), dtype=dtype)
            for k, v in inputs.items()
        ],
        outputs=[ct.TensorType(name=k, dtype=dtype) for k in outputs],
        minimum_deployment_target=ct.target.macOS15,
        compute_precision=ct.precision.FLOAT16,
        convert_to="mlprogram",
        skip_model_load=True,
    )
    with tempfile.TemporaryDirectory() as work:
        package = Path(work) / (path.name + ".mlpackage")
        converted.save(str(package))
        compiled = ct.models.utils.compile_model(str(package))
        shutil.move(compiled, path.with_suffix(".mlmodelc"))


@torch.no_grad()
def export(kind, checkpoint, out):
    if hashlib.sha256(checkpoint.read_bytes()).hexdigest() != CHECKPOINT:
        raise ValueError("Unexpected EfficientTAM Ti-512 checkpoint")
    torch.set_num_threads(2)
    m = build_efficienttam_video_predictor(
        "configs/efficienttam/efficienttam_ti_512x512.yaml", str(checkpoint), device="cpu"
    ).eval()
    if m.use_high_res_features_in_sam or m.image_size != 512:
        raise ValueError("Unexpected image encoder")
    out.mkdir(parents=True, exist_ok=False)
    image = torch.zeros(1, 256, 32, 32)
    v = m.image_encoder(torch.zeros(1, 3, 512, 512))
    w = m.memory_encoder(image, torch.zeros(1, 1, 512, 512), skip_mask_sigmoid=True)
    enc = m.sam_prompt_encoder
    freq = m.memory_attention.layers[0].self_attn.freqs_cis
    np.savez_compressed(
        out / "constants.npz",
        pos=v["vision_pos_enc"][-1].numpy(),
        mempos=w["vision_pos_enc"][-1].numpy(),
        age=m.maskmem_tpos_enc.numpy(),
        no=m.no_mem_embed.numpy(),
        freq=freq.numpy(),
        gauss=enc.pe_layer.positional_encoding_gaussian_matrix.numpy(),
        corners=torch.cat([p.weight for p in enc.point_embeddings[2:]]).numpy(),
        pad=enc.not_a_point_embed.weight.numpy(),
    )

    np.save(out / "no_pointer.npy", m.no_obj_ptr.detach().cpu().numpy())
    make = export_coreml if kind == "coreml" else export_onnx
    make(out / "vision", Vision(m).eval(), {"pixels": torch.zeros(1, 3, 512, 512)}, ["features"])
    length = 7264 if kind == "coreml" else 1028
    attention = {"query": torch.zeros(1, 1024, 256), "history": torch.zeros(1, length, 384)}
    if kind == "coreml":
        attention["length"] = torch.tensor([1028.0])
    make(out / "attend", Attend(m).eval(), attention, ["fused"])
    make(
        out / "decode",
        Decode(m).eval(),
        {"image": image, "prompts": torch.zeros(1, 2, 256)},
        ["masks", "quality", "pointers", "score"],
    )
    make(
        out / "write",
        Write(m).eval(),
        {"image": image, "mask": torch.zeros(1, 1, 512, 512)},
        ["spatial"],
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("format", choices=["coreml", "onnx"])
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    export(args.format, args.checkpoint, args.out)
