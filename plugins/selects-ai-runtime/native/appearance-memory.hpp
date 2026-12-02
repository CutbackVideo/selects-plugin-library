#pragma once

#include <opencv2/imgproc.hpp>
#include <algorithm>
#include <cmath>

// The seed stays immutable. Refresh the second view only when the seed match
// and CSRT independently agree, so tracker drift cannot train both references.
class AppearanceMemory {
    struct View { cv::Mat patch; cv::Size boxSize; cv::Rect inset; };
    struct Match { cv::Rect box; double score = 0; };
    View seed, stable;
    static constexpr int interval = 12;

    static View capture(const cv::Mat& gray, cv::Rect box) {
        const int dx = box.width / 6, dy = box.height / 6;
        cv::Rect inset(dx, dy, box.width - 2 * dx, box.height - 2 * dy);
        return {gray(inset + box.tl()).clone(), box.size(), inset};
    }

    static double overlap(cv::Rect a, cv::Rect b) {
        const int both = (a & b).area();
        return double(both) / std::max(1, a.area() + b.area() - both);
    }

    static Match locate(const cv::Mat& gray, const View& view, cv::Rect near) {
        Match best;
        if (view.patch.empty()) return best;
        const cv::Rect bounds(0, 0, gray.cols, gray.rows);
        const cv::Rect search = cv::Rect(near.x - near.width / 2, near.y - near.height / 2,
                                         near.width * 2, near.height * 2) & bounds;
        if (search.empty()) return best;
        // Match at reduced resolution. Include the reference scale as well as
        // the current estimate, because CSRT's scale can drift with its center.
        const double down = std::min(1.0, 64.0 / std::max(view.patch.cols, view.patch.rows));
        if (search.width * down < 6 || search.height * down < 6) return best;
        cv::Mat roi;
        cv::resize(gray(search), roi, {}, down, down, cv::INTER_AREA);
        for (double scale : {1.0, double(near.width) / view.boxSize.width, 0.85, 1.15}) {
            const cv::Size size(cvRound(view.patch.cols * scale * down),
                                cvRound(view.patch.rows * scale * down));
            if (size.width < 6 || size.height < 6 || size.width > roi.cols || size.height > roi.rows) continue;
            cv::Mat patch, scores;
            cv::resize(view.patch, patch, size, 0, 0, cv::INTER_AREA);
            cv::Scalar mean, deviation;
            cv::meanStdDev(patch, mean, deviation);
            if (deviation[0] < 5) continue;
            cv::matchTemplate(roi, patch, scores, cv::TM_CCOEFF_NORMED);
            cv::Point peak;
            double score, runnerUp;
            cv::minMaxLoc(scores, nullptr, &score, nullptr, &peak);
            if (score < 0.70 || score <= best.score) continue;
            // Reject a similar-looking second object rather than switching targets.
            const int rx = std::max(1, size.width / 3), ry = std::max(1, size.height / 3);
            scores(cv::Rect(peak.x-rx, peak.y-ry, 2*rx+1, 2*ry+1) &
                   cv::Rect(0, 0, scores.cols, scores.rows)).setTo(-1);
            cv::minMaxLoc(scores, nullptr, &runnerUp);
            if (score - runnerUp < 0.07) continue;
            cv::Rect found(search.x + cvRound(peak.x / down - view.inset.x * scale),
                           search.y + cvRound(peak.y / down - view.inset.y * scale),
                           cvRound(view.boxSize.width * scale), cvRound(view.boxSize.height * scale));
            if ((found & bounds) == found) best = {found, score};
        }
        return best;
    }

public:
    void initialize(const cv::Mat& frame, cv::Rect box) {
        cv::Mat gray;
        cv::cvtColor(frame, gray, cv::COLOR_BGR2GRAY);
        seed = capture(gray, box);
    }

    bool correct(const cv::Mat& frame, int index, bool tracked, cv::Rect& box, bool& unconfirmed, bool lastFrame) {
        if (index % interval != 0 && !lastFrame) return false;
        cv::Mat gray;
        cv::cvtColor(frame, gray, cv::COLOR_BGR2GRAY);
        const Match original = locate(gray, seed, box);
        const Match learned = locate(gray, stable, box);
        unconfirmed = true;
        if (original.score && learned.score && overlap(original.box, learned.box) < 0.6) return false;
        const Match& best = original.score >= learned.score ? original : learned;
        if (!best.score) return false;
        unconfirmed = false;
        if (tracked && original.score >= 0.80 && overlap(original.box, box) >= 0.8 &&
            index % (interval * 8) == 0) stable = capture(gray, original.box);
        if (tracked && overlap(best.box, box) >= 0.82) return false;
        box = best.box;
        return true;
    }
};
