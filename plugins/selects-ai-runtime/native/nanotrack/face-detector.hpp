#pragma once
#include <opencv2/imgproc.hpp>
#include <opencv2/objdetect/face.hpp>
#include <cstdio>
#include <future>
#include <system_error>
#include <thread>
#include <memory>
#include <vector>

namespace {
struct FaceView {
    cv::Size size, paddedSize;
    cv::Ptr<cv::FaceDetectorYN> detector;
    cv::Mat resized, padded, faces;

    FaceView(cv::Size size, const std::vector<unsigned char>& model, float threshold)
        : size(size), paddedSize((size.width + 31) / 32 * 32, (size.height + 31) / 32 * 32),
          detector(cv::FaceDetectorYN::create("onnx", model, {}, paddedSize, threshold, 0.3f, 5000)) {}

    void measure(const cv::Mat& image) {
        const cv::Mat* source = &image;
        if (size != image.size()) {
            cv::resize(image, resized, size, 0, 0, cv::INTER_LINEAR);
            source = &resized;
        }
        cv::copyMakeBorder(*source, padded, 0, paddedSize.height - size.height,
                           0, paddedSize.width - size.width, cv::BORDER_CONSTANT);
        detector->detect(padded, faces);
    }

    void write(bool supplemental, int& emitted) const {
        for (int i = 0; i < faces.rows; i++) {
            if (emitted++) std::putchar(',');
            const auto* face = faces.ptr<float>(i);
            std::putchar('[');
            for (int j = 0; j < 15; j++) {
                const double scale = j == 14 ? 1.0 : j % 2 ? size.height : size.width;
                std::printf(j ? ",%.9g" : "%.9g", face[j] / scale);
            }
            std::printf(",%d]", supplemental ? 1 : 0);
        }
    }
};

int detectFaces(int width, int height, int modelBytes) {
    if (width < 4 || height < 4 || width > 960 || height > 960 ||
        modelBytes < 1 || modelBytes > 8 * 1024 * 1024) return 2;
    std::vector<unsigned char> model(modelBytes);
    if (std::fread(model.data(), 1, model.size(), stdin) != model.size()) return 1;
    const cv::Size size(width, height);
    const double ratio = std::min(1.0, 640.0 / std::max(width, height));
    const cv::Size small(std::max(4, cvRound(width * ratio)), std::max(4, cvRound(height * ratio)));
    FaceView primary(size, model, 0.4f);
    std::unique_ptr<FaceView> supplemental;
    if (small != size) supplemental = std::make_unique<FaceView>(small, model, 0.48f);
    bool parallelViews = supplemental && std::thread::hardware_concurrency() >= 4;
    cv::Mat rgb(size, CV_8UC3), bgr;
    const auto bytes = rgb.total() * rgb.elemSize();
    for (;;) {
        const auto read = std::fread(rgb.data, 1, bytes, stdin);
        if (read == 0 && std::feof(stdin) && !std::ferror(stdin)) return 0;
        if (read != bytes) return 1;
        cv::cvtColor(rgb, bgr, cv::COLOR_RGB2BGR);
        // Each view owns its detector and scratch buffers. The input stays
        // read-only until both measurements finish. Emit primary faces first.
        std::future<void> smallFaces;
        if (parallelViews) {
            try {
                smallFaces = std::async(std::launch::async, [&] { supplemental->measure(bgr); });
            } catch (const std::system_error&) {
                parallelViews = false;
            }
        }
        primary.measure(bgr);
        if (smallFaces.valid()) smallFaces.get();
        else if (supplemental) supplemental->measure(bgr);
        int emitted = 0;
        std::putchar('[');
        primary.write(false, emitted);
        if (supplemental) supplemental->write(true, emitted);
        std::puts("]");
        if (std::fflush(stdout) != 0) return 1;
    }
}
}
