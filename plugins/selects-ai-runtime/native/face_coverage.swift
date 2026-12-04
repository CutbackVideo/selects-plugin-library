import AVFoundation
import Darwin
import Foundation
import ImageIO
import Vision

struct FaceHit: Encodable {
    let box: [CGFloat]
    let score: Float
}

struct CoverageSample: Encodable {
    let sourceTimeSeconds: Double
    let faces: [FaceHit]
}

func orientation(_ transform: CGAffineTransform) -> CGImagePropertyOrientation {
    if transform.b > 0.5 { return transform.c < 0 ? .right : .leftMirrored }
    if transform.b < -0.5 { return transform.c > 0 ? .left : .rightMirrored }
    if transform.a < 0 { return transform.d < 0 ? .down : .upMirrored }
    return transform.d < 0 ? .downMirrored : .up
}

func readCoverage(path: String, start: Double, end: Double) async throws -> [CoverageSample] {
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    guard let track = try await asset.loadTracks(withMediaType: .video).first else {
        throw CocoaError(.fileReadCorruptFile)
    }
    let rotation = orientation(try await track.load(.preferredTransform))
    let naturalSize = try await track.load(.naturalSize)
    let sourceStart = try await track.load(.timeRange).start
    let reader = try AVAssetReader(asset: asset)
    let duration = CMTime(seconds: end - start, preferredTimescale: 600_000)
    reader.timeRange = CMTimeRange(
        start: sourceStart + CMTime(seconds: start, preferredTimescale: 600_000),
        duration: duration
    )
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
    ])
    output.alwaysCopiesSampleData = false
    reader.add(output)
    guard reader.startReading() else { throw reader.error ?? CocoaError(.fileReadUnknown) }

    let request = VNDetectFaceRectanglesRequest()
    // Overlapping views preserve the context of faces near a tile boundary.
    let fullFrame = CGRect(x: 0, y: 0, width: 1, height: 1)
    let views = max(naturalSize.width, naturalSize.height) < 960 ? [fullFrame] : [
        fullFrame,
        CGRect(x: 0, y: 0.39, width: 0.43, height: 0.61),
        CGRect(x: 0.29, y: 0.39, width: 0.43, height: 0.61),
        CGRect(x: 0.57, y: 0.39, width: 0.43, height: 0.61),
        CGRect(x: 0, y: 0, width: 0.58, height: 0.54),
        CGRect(x: 0.42, y: 0, width: 0.58, height: 0.54),
    ]
    var samples: [CoverageSample] = []
    while let sample = output.copyNextSampleBuffer() {
        guard let pixels = CMSampleBufferGetImageBuffer(sample) else { continue }
        let time = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample) - sourceStart)
        let hits: [FaceHit] = try autoreleasepool {
            let context = VNImageRequestHandler(cvPixelBuffer: pixels, orientation: rotation, options: [:])
            var candidates: [FaceHit] = []
            for view in views {
                request.regionOfInterest = view
                try context.perform([request])
                for face in request.results ?? [] where face.confidence >= 0.55 {
                    let box = face.boundingBox.intersection(fullFrame)
                    if box.isEmpty { continue }
                    candidates.append(FaceHit(
                        box: [box.minX, 1 - box.maxY, box.maxX, 1 - box.minY],
                        score: face.confidence
                    ))
                }
            }
            return candidates
        }
        samples.append(CoverageSample(sourceTimeSeconds: time, faces: hits))
        if samples.count > 4096 { throw CocoaError(.coderInvalidValue) }
    }
    guard reader.status == .completed else { throw reader.error ?? CocoaError(.fileReadUnknown) }
    return samples
}

// Independent runtime processes share four advisory locks. Keep the slot files
// in place: closing the descriptor (including on process death) releases the lock.
func acquireVisionSlot() throws -> Int32 {
    let caches = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask,
                                             appropriateFor: nil, create: true)
    let directory = caches.appendingPathComponent("Selects/vision-slots", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    while true {
        for i in 0..<4 {
            let fd = open(directory.appendingPathComponent(String(i)).path,
                          O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
            guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            if flock(fd, LOCK_EX | LOCK_NB) == 0 { return fd }
            let error = errno
            close(fd)
            if error != EWOULDBLOCK && error != EINTR {
                throw POSIXError(POSIXErrorCode(rawValue: error) ?? .EIO)
            }
        }
        usleep(80_000)
    }
}

let args = CommandLine.arguments
guard args.count == 4, let start = Double(args[2]), let end = Double(args[3]),
    start.isFinite, end.isFinite, start >= 0, end > start, end - start <= 12 else {
    throw CocoaError(.coderInvalidValue)
}
let slot = try acquireVisionSlot()
defer { close(slot) }
alarm(90)
let samples = try await readCoverage(path: args[1], start: start, end: end)
try FileHandle.standardOutput.write(contentsOf: JSONEncoder().encode(samples))
