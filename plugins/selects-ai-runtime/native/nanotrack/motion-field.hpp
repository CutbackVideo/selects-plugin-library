#pragma once
#include <opencv2/core.hpp>
#include <opencv2/video/tracking.hpp>
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <vector>

namespace selects {
inline int writeMotionField(int width, int height, int count) {
    if (width < 8 || height < 8 || width > 288 || height > 288 || count < 2) return 2;
    cv::Mat older(height, width, CV_8U), newer(height, width, CV_8U), dense;
    const auto bytes = older.total();
    if (std::fread(older.data, 1, bytes, stdin) != bytes) return 1;
    auto estimator = cv::DISOpticalFlow::create(cv::DISOpticalFlow::PRESET_ULTRAFAST);
    std::vector<std::int16_t> vectors;
    vectors.reserve(2 * ((width + 1) / 4) * ((height + 1) / 4));
    for (int frame = 1; frame < count; ++frame) {
        if (std::fread(newer.data, 1, bytes, stdin) != bytes) return 1;
        for (int reverse = 0; reverse < 2; ++reverse) {
            // An empty output prevents DIS from using a previous pair as an initial guess.
            dense.release();
            estimator->calc(reverse ? newer : older, reverse ? older : newer, dense);
            vectors.clear();
            for (int y = 2; y < height; y += 4) {
                const auto* row = dense.ptr<cv::Vec2f>(y);
                for (int x = 2; x < width; x += 4)
                    for (int axis = 0; axis < 2; ++axis)
                        vectors.push_back(static_cast<std::int16_t>(
                            std::clamp(cvRound(16 * row[x][axis]), -32767, 32767)));
            }
            if (std::fwrite(vectors.data(), sizeof(std::int16_t), vectors.size(), stdout) != vectors.size()) return 1;
        }
        std::swap(older, newer);
    }
    return std::fflush(stdout) == 0 ? 0 : 1;
}
}
