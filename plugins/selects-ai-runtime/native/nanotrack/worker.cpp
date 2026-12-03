// One process owns one trajectory. Models are resolved relative to the packaged models directory.
#include <opencv2/video/tracking.hpp>
#include <cstdio>
#include <cstdlib>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

int main(int argc, char** argv) {
    if (argc != 8) return 2;
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
#endif
    const int width = std::atoi(argv[1]), height = std::atoi(argv[2]);
    const int count = std::atoi(argv[7]);
    if (width < 1 || height < 1 || width > 1920 || height > 1920 || count < 1) return 2;
    const cv::Rect frameBounds(0, 0, width, height);
    cv::Rect box(std::atoi(argv[3]), std::atoi(argv[4]), std::atoi(argv[5]), std::atoi(argv[6]));
    if (box.empty() || (frameBounds & box) != box) return 2;

    cv::setNumThreads(2);
    cv::TrackerNano::Params params;
    params.backbone = "nanotrack_backbone_sim.onnx";
    params.neckhead = "nanotrack_head_sim.onnx";
    auto tracker = cv::TrackerNano::create(params);
    cv::Mat frame(height, width, CV_8UC3);
    const auto bytes = frame.total() * frame.elemSize();
    for (int index = 0; index < count; ++index) {
        if (std::fread(frame.data, 1, bytes, stdin) != bytes) return 1;
        bool tracked = true;
        if (index == 0) tracker->init(frame, box);
        else tracked = tracker->update(frame, box);
        const auto visibleBox = box & frameBounds;
        if (!tracked || visibleBox.empty()) std::puts("-");
        else std::printf("%d %d %d %d\n", visibleBox.x, visibleBox.y, visibleBox.width, visibleBox.height);
        std::fflush(stdout);
    }
    // Wait for the producer to close the pipe before acknowledging a complete run.
    return std::fgetc(stdin) == EOF && std::feof(stdin) ? 0 : 1;
}
