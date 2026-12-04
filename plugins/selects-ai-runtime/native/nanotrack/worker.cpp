// Models are resolved relative to the packaged models directory.
#include <opencv2/dnn.hpp>
#include "motion-field.hpp"
#include "face-detector.hpp"
#include <opencv2/video/tracking.hpp>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

static int track(cv::TrackerNano& tracker, const int* request, std::FILE* pixels = stdin, int first = 0, int step = 1) {
    const int width = request[0], height = request[1], count = request[6];
    if (width < 1 || height < 1 || width > 1920 || height > 1920 || count < 1) return 2;
    const cv::Rect frameBounds(0, 0, width, height);
    cv::Rect box(request[2], request[3], request[4], request[5]);
    if (box.empty() || (frameBounds & box) != box) return 2;

    cv::Mat frame(height, width, CV_8UC3);
    const auto bytes = frame.total() * frame.elemSize();
    for (int index = 0; index < count; ++index) {
        if (pixels != stdin && (index == 0 || step < 0)) {
            const auto offset = (std::int64_t(first) + std::int64_t(index) * step) * bytes;
#ifdef _WIN32
            if (_fseeki64(pixels, offset, SEEK_SET) != 0) return 1;
#else
            if (fseeko(pixels, offset, SEEK_SET) != 0) return 1;
#endif
        }
        if (std::fread(frame.data, 1, bytes, pixels) != bytes) return 1;
        bool tracked = true;
        if (index == 0) tracker.init(frame, box);
        else tracked = tracker.update(frame, box);
        const auto visibleBox = box & frameBounds;
        if (!tracked || visibleBox.empty()) std::puts("-");
        else std::printf("%d %d %d %d\n", visibleBox.x, visibleBox.y, visibleBox.width, visibleBox.height);
        std::fflush(stdout);
    }
    return 0;
}

int main(int argc, char** argv) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
#endif
    cv::setNumThreads(2);
    if (argc == 5 && std::strcmp(argv[1], "--detect-faces") == 0) {
        return detectFaces(std::atoi(argv[2]), std::atoi(argv[3]), std::atoi(argv[4]));
    }
    if (argc == 5 && std::strcmp(argv[1], "--motion-field") == 0) {
#ifdef _WIN32
        _setmode(_fileno(stdout), _O_BINARY);
#endif
        return selects::writeMotionField(std::atoi(argv[2]), std::atoi(argv[3]), std::atoi(argv[4]));
    }
    cv::TrackerNano::Params params;
    params.backbone = "nanotrack_backbone_sim.onnx";
    params.neckhead = "nanotrack_head_sim.onnx";
    const bool indexed = argc == 2 && std::strcmp(argv[1], "--indexed-stream") == 0;
    if (argc == 2 && (indexed || std::strcmp(argv[1], "--stream") == 0)) {
        std::FILE* pixels = stdin;
        if (indexed) {
#ifdef _WIN32
            const auto path = _wgetenv(L"SELECTS_NANOTRACK_FRAME_FILE");
            pixels = path ? _wfopen(path, L"rb") : nullptr;
#else
            const auto path = std::getenv("SELECTS_NANOTRACK_FRAME_FILE");
            pixels = path ? std::fopen(path, "rb") : nullptr;
#endif
            if (!pixels) return 1;
        }
        // Reuse the networks sequentially. Each request gets a fresh tracker and template.
        const auto backbone = cv::dnn::readNet(params.backbone);
        const auto neckhead = cv::dnn::readNet(params.neckhead);
        char header[128];
        while (std::fgets(header, sizeof(header), stdin)) {
            int request[7], first = 0, step = 1;
            if (std::sscanf(header, "%d %d %d %d %d %d %d %d %d", &request[0], &request[1],
                &request[2], &request[3], &request[4], &request[5], &request[6], &first, &step) != (indexed ? 9 : 7)) return 2;
            if (first < 0 || (step != 1 && step != -1) || (step < 0 && first < request[6] - 1)) return 2;
            const int result = track(*cv::TrackerNano::create(backbone, neckhead), request, pixels, first, step);
            if (result != 0) return result;
            std::puts("done");
            std::fflush(stdout);
        }
        return std::feof(stdin) ? 0 : 1;
    }
    if (argc != 8) return 2;
    int request[7];
    for (int i = 0; i < 7; ++i) request[i] = std::atoi(argv[i + 1]);
    const int result = track(*cv::TrackerNano::create(params), request);
    if (result != 0) return result;
    return std::fgetc(stdin) == EOF && std::feof(stdin) ? 0 : 1;
}
