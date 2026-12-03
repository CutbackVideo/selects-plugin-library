// One tracker per dedicated Worker. Dropping the Worker releases its entire heap.
#include <opencv2/imgproc.hpp>
#include <opencv2/tracking.hpp>

namespace {
cv::Ptr<cv::TrackerCSRT> tracker;
cv::Mat rgba, bgr;
cv::Rect box;
int result[4];
}

extern "C" {
unsigned char* prepare(int width, int height) {
    rgba.create(height, width, CV_8UC4);
    return rgba.data;
}

void initialize(int x, int y, int width, int height) {
    cv::cvtColor(rgba, bgr, cv::COLOR_RGBA2BGR);
    box = cv::Rect(x, y, width, height);
    tracker = cv::TrackerCSRT::create();
    tracker->init(bgr, box);
}

const int* update() {
    cv::cvtColor(rgba, bgr, cv::COLOR_RGBA2BGR);
    if (!tracker->update(bgr, box)) return nullptr;
    result[0] = box.x;
    result[1] = box.y;
    result[2] = box.width;
    result[3] = box.height;
    return result;
}
}
