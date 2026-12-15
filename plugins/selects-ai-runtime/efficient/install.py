"""Install a subset of verified upstream wheels. Never run pip or package installers."""

from pathlib import Path
import sys
from zipfile import ZipFile, ZipInfo


def keep(name):
    parts = name.lower().split("/")
    group, file = parts[0], parts[-1]
    if not file:
        return False
    if (
        file.startswith(("license", "copying", "thirdpartynotices", "notice"))
        or "licenses" in parts
    ):
        return True
    if any(p in parts for p in ("tests", "test", "__pycache__")):
        return False
    if group == "pil":
        if ".dylibs" in parts:
            return file.startswith(
                ("libjpeg.", "libtiff.", "liblzma.", "libz.", "libxcb.", "libxau.", "libopenjp2.")
            )
        return (
            file.endswith(".py") or file.startswith("_imaging.") and file.endswith((".so", ".pyd"))
        )
    if group == "cv2":
        # OpenCV is used only for image operations. Never extract videoio FFmpeg.
        return file.endswith(".py") or file == "cv2.pyd"
    if group in ("numpy", "numpy.libs"):
        return file.endswith((".py", ".so", ".dylib", ".pyd", ".dll"))
    if group == "onnxruntime":
        if len(parts) == 2:
            return file == "__init__.py"
        return parts[1] == "capi" and (
            file.endswith((".py", ".so", ".pyd"))
            or file in ("directml.dll", "onnxruntime_providers_shared.dll")
        )
    return False


def unpack(wheel, modules):
    with ZipFile(wheel) as archive:
        for name in archive.namelist():
            if not keep(name):
                continue
            if any(p in ("", ".", "..") for p in name.split("/")) or ":" in name or "\\" in name:
                raise ValueError("Invalid wheel entry")
            archive.extract(name, modules)


def pack_library(source, destination):
    # Minimal standalone macOS Python. Native stdlib modules are linked into the executable.
    omitted = {
        "site-packages",
        "test",
        "tests",
        "idlelib",
        "tkinter",
        "turtledemo",
        "ensurepip",
        "venv",
        "lib2to3",
    }
    # The installed digest must match across releases of macOS system zlib.
    (destination.parent / "LICENSE.txt").write_bytes((source / "LICENSE.txt").read_bytes())
    with ZipFile(destination, "x") as archive:
        for item in sorted(source.rglob("*.py")):
            relative = item.relative_to(source)
            if not omitted.intersection(relative.parts):
                archive.writestr(ZipInfo(relative.as_posix()), item.read_bytes())


if __name__ == "__main__":
    root = Path(sys.argv[1])
    if sys.platform == "darwin" and (root / "python").is_dir():
        pack_library(
            Path(sys.executable).parents[1] / "lib/python3.12", root / "python/lib/python312.zip"
        )
    for path in sys.argv[2:]:
        unpack(path, root / "modules")
