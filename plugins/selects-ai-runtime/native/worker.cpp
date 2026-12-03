// Read packed BGR24 frames from FFmpeg. One process owns one CSRT trajectory.
#include <opencv2/tracking.hpp>
#include "appearance-memory.hpp"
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
    if (width < 1 || height < 1 || width > 1920 || height > 1920) return 2;
    const int frameCount = std::atoi(argv[7]);
    if (frameCount < 1) return 2;
    cv::Rect box(std::atoi(argv[3]), std::atoi(argv[4]),
                 std::atoi(argv[5]), std::atoi(argv[6]));
    if (box.empty() || (box & cv::Rect(0, 0, width, height)) != box) return 2;
    cv::setNumThreads(2);
    auto tracker = cv::TrackerCSRT::create();
    cv::Mat frame(height, width, CV_8UC3);
    const auto bytes = frame.total() * frame.elemSize();
    AppearanceMemory memory;
    int index = 0;
    while (true) {
        const auto n = std::fread(frame.data, 1, bytes, stdin);
        if (n == 0 && std::feof(stdin)) return index ? 0 : 1;
        if (n != bytes) return 1;
        bool tracked = true, unconfirmed = false;
        if (index == 0) {
            memory.initialize(frame, box);
            tracker->init(frame, box);
        } else {
            cv::Rect candidate = box;
            tracked = tracker->update(frame, candidate);
            if (tracked) box = candidate;
            if (memory.correct(frame, index, tracked, box, unconfirmed, index == frameCount - 1)) {
                tracker = cv::TrackerCSRT::create();
                tracker->init(frame, box);
                tracked = true;
            }
        }
        ++index;
        if (!tracked) {
            std::puts("-");
            std::fflush(stdout);
            continue;
        }
        std::printf("%s%d %d %d %d\n", unconfirmed ? "? " : "", box.x, box.y, box.width, box.height);
        std::fflush(stdout);
    }
}
