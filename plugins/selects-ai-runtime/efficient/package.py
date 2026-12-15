"""Assemble the optional Apple silicon worker from a standalone CPython and local, pinned assets."""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

DIGEST = '7d4d652a465f0081391050932f45d8a66768ccc99c8ea393ce8a5927e83f3b9b'
REVISION = 'abcd061ebd3cc6e7527d152d75b890126aaa53f6'
OPENCV_DIGEST = '8b738389cede219405f6f3880b851efa3415ccd674752219377353f017d2994d'
HERE = Path(__file__).resolve().parent


def build_opencv(archive, python, packages):
    # The standard wheels ship an additional FFmpeg build. Only link the
    # image operations used by DAM and appearance verification.
    with archive.open('rb') as fp:
        if hashlib.file_digest(fp, 'sha256').hexdigest() != OPENCV_DIGEST:
            raise ValueError('Expected opencv-python-4.12.0.88.tar.gz')
    with tempfile.TemporaryDirectory(dir=python.parent.parent) as tmp:
        with tarfile.open(archive) as source:
            source.extractall(tmp, filter='data')
        src = Path(tmp) / 'opencv-python-4.12.0.88/opencv'
        build = Path(tmp) / 'build'
        subprocess.run([
            'cmake', '-S', src, '-B', build, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release',
            '-DBUILD_LIST=core,imgproc,python3', '-DBUILD_SHARED_LIBS=OFF',
            '-DWITH_FFMPEG=OFF', '-DBUILD_opencv_videoio=OFF', '-DWITH_AVFOUNDATION=OFF',
            '-DWITH_OPENCL=OFF', '-DWITH_IPP=OFF', '-DWITH_ITT=OFF', '-DWITH_EIGEN=OFF',
            '-DWITH_LAPACK=OFF', '-DWITH_PROTOBUF=OFF', '-DWITH_ADE=OFF',
            '-DBUILD_TESTS=OFF', '-DBUILD_PERF_TESTS=OFF', '-DBUILD_EXAMPLES=OFF',
            '-DBUILD_opencv_apps=OFF', '-DBUILD_JAVA=OFF', '-DOPENCV_SKIP_PYTHON_LOADER=ON',
            '-DBUILD_opencv_python3=ON', f'-DPYTHON3_EXECUTABLE={python}/bin/python3.12',
            f'-DPYTHON3_INCLUDE_DIR={python}/include/python3.12',
            f'-DPYTHON3_LIBRARY={python}/lib/libpython3.12.dylib',
            f'-DPYTHON3_NUMPY_INCLUDE_DIRS={packages}/numpy/_core/include',
            f'-DPYTHON3_PACKAGES_PATH={packages}',
        ], check=True)
        subprocess.run(['cmake', '--build', build, '--target', 'opencv_python3', '--parallel', '2'], check=True)
        extension, = (build / 'lib').rglob('cv2*.so')
        shutil.copy2(extension, packages)
        shutil.copyfile(src / 'LICENSE', packages / 'OpenCV-LICENSE.txt')
        shutil.copyfile(src / '3rdparty/zlib/LICENSE', packages / 'zlib-LICENSE.txt')
        notices = {p.read_text().split('*/', 1)[0] + '*/' for p in (src / 'hal/carotene').rglob('*.cpp')
                   if p.read_text().startswith('/*')}
        (packages / 'Carotene-NOTICES.txt').write_text('\n'.join(sorted(notices)))


def assemble(args, stage):
    with (args.python / 'bin/python3.12').open('rb') as exe:
        if hashlib.file_digest(exe, 'sha256').hexdigest() != '6520e7641f42d4a2922f3e3663f75a2049b38c5dc5d740a3e66ecbb2ebef13e7':
            raise ValueError('Expected the pinned standalone macOS arm64 Python 3.12.16')
    with args.checkpoint.open('rb') as handle:
        if hashlib.file_digest(handle, 'sha256').hexdigest() != DIGEST:
            raise ValueError('Unexpected EfficientTAM checkpoint')
    git = ['git', '-C', str(args.source)]
    if subprocess.check_output(git + ['rev-parse', 'HEAD'], text=True).strip() != REVISION:
        raise ValueError('Unexpected EfficientTAM revision')
    subprocess.run(git + ['diff', '--exit-code', 'HEAD', '--', 'efficient_track_anything'], check=True)
    shutil.copyfile(args.checkpoint, stage / 'efficienttam.pt')
    shutil.copyfile(args.source / 'LICENSE', stage / 'LICENSE')
    python = stage / 'python'
    shutil.copytree(args.python.resolve(), python, symlinks=True,
                    ignore=shutil.ignore_patterns('__pycache__', 'site-packages'))
    packages = python / 'lib/python3.12/site-packages'
    subprocess.run([args.uv, 'pip', 'install', '--python', str(python / 'bin/python3.12'),
                    '--target', str(packages), '-r', str(HERE / 'requirements.txt')], check=True)
    build_opencv(args.opencv, python, packages)
    # Export tracked upstream files only, excluding local caches and build products.
    for name in subprocess.check_output(git + ['ls-files', 'efficient_track_anything'], text=True).splitlines():
        dest = packages / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(args.source / name, dest)
    subprocess.run([str(python / 'bin/python3.12'), '-IBc',
                    'import cv2, torch, efficient_track_anything.efficienttam_video_predictor; assert torch.backends.mps.is_available(); assert not hasattr(cv2, "VideoCapture")'], check=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for key in ('source', 'checkpoint', 'python', 'opencv', 'output'):
        parser.add_argument('--' + key, type=Path, required=True)
    parser.add_argument('--uv', default='uv')
    args = parser.parse_args()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    if args.output.exists():
        parser.error('Destination already exists')
    with tempfile.TemporaryDirectory(dir=args.output.parent) as root:
        stage = Path(root) / 'apple-silicon'
        stage.mkdir(mode=0o700)
        assemble(args, stage)
        stage.rename(args.output)
