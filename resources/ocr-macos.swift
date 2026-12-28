import Foundation
import Vision
import ImageIO
import CoreGraphics

/// Optional zero-key local OCR helper for StudyDesk (macOS 10.15+).
/// Uses Apple Vision's VNRecognizeTextRequest: no network, no model download,
/// no Keychain and no GUI window. Prints exactly one JSON object to stdout.
///
/// Usage: ocr-macos <imagePath> [--langs zh-Hans,zh-Hant,en-US] [--fast]
@main
struct StudyDeskOcr {
    struct Line: Codable {
        let text: String
        let confidence: Double
        let box: [Double]
    }

    struct SuccessOutput: Codable {
        let ok: Bool
        let engine: String
        let model: String
        let text: String
        let lines: [Line]
        let width: Int
        let height: Int
        let elapsed_ms: Int
    }

    struct ErrorOutput: Codable {
        let ok: Bool
        let error: String
    }

    struct CliOptions {
        let imagePath: String
        let langs: [String]
        let fast: Bool
    }

    struct RawLine {
        let text: String
        let confidence: Double
        let x: Double
        let y: Double
        let width: Double
        let height: Double
    }

    static let defaultLangs = ["zh-Hans", "zh-Hant", "en-US"]

    static func emit<T: Encodable>(_ value: T) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let data = try? encoder.encode(value) else {
            print("{\"ok\":false,\"error\":\"failed to encode JSON output\"}")
            return
        }
        print(String(decoding: data, as: UTF8.self))
    }

    static func fail(_ message: String) -> Never {
        emit(ErrorOutput(ok: false, error: message))
        exit(1)
    }

    static func parseLangs(_ raw: String) -> [String]? {
        let parsed = raw
            .split(separator: ",")
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parsed.isEmpty ? nil : parsed
    }

    static func parseArguments(_ arguments: [String]) -> CliOptions? {
        var imagePath: String?
        var langs = defaultLangs
        var fast = false
        var index = 0

        while index < arguments.count {
            let argument = arguments[index]
            if argument == "--fast" {
                fast = true
            } else if argument == "--langs" {
                index += 1
                guard index < arguments.count, let parsed = parseLangs(arguments[index]) else {
                    return nil
                }
                langs = parsed
            } else if argument.hasPrefix("--langs=") {
                let raw = String(argument.dropFirst("--langs=".count))
                guard let parsed = parseLangs(raw) else { return nil }
                langs = parsed
            } else if argument.hasPrefix("--") {
                return nil
            } else if imagePath == nil {
                imagePath = argument
            } else {
                return nil
            }
            index += 1
        }

        guard let imagePath else { return nil }
        return CliOptions(imagePath: imagePath, langs: langs, fast: fast)
    }

    static func clamp01(_ value: Double) -> Double {
        if value.isNaN { return 0 }
        return min(1.0, max(0.0, value))
    }

    static func round4(_ value: Double) -> Double {
        (value * 10_000).rounded() / 10_000
    }

    /// Orders observations top-to-bottom, then left-to-right within the same
    /// visual row (rows are grouped with a small normalized y tolerance).
    static func orderLines(_ lines: [RawLine]) -> [RawLine] {
        let sorted = lines.sorted { $0.y < $1.y }
        var ordered: [RawLine] = []
        ordered.reserveCapacity(sorted.count)
        let rowTolerance = 0.02
        var index = 0
        while index < sorted.count {
            let anchorY = sorted[index].y
            var row: [RawLine] = []
            while index < sorted.count && abs(sorted[index].y - anchorY) <= rowTolerance {
                row.append(sorted[index])
                index += 1
            }
            row.sort { $0.x < $1.x }
            ordered.append(contentsOf: row)
        }
        return ordered
    }

    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        guard let options = parseArguments(arguments) else {
            fail("usage: ocr-macos <imagePath> [--langs zh-Hans,zh-Hant,en-US] [--fast]")
        }

        let startedAt = Date()
        let imageURL = URL(fileURLWithPath: options.imagePath)
        var isDirectory: ObjCBool = false
        guard
            FileManager.default.fileExists(
                atPath: options.imagePath,
                isDirectory: &isDirectory
            ), !isDirectory.boolValue
        else {
            fail("image file not found: \(options.imagePath)")
        }

        guard let source = CGImageSourceCreateWithURL(imageURL as CFURL, nil) else {
            fail("cannot open image: \(options.imagePath)")
        }
        guard let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            fail("cannot decode image: \(options.imagePath)")
        }

        let request = VNRecognizeTextRequest()
        request.recognitionLevel = options.fast ? .fast : .accurate
        request.usesLanguageCorrection = true

        var effectiveLangs = options.langs
        if #available(macOS 12.0, *) {
            if let supported = try? request.supportedRecognitionLanguages(), !supported.isEmpty {
                let supportedSet = Set(supported)
                let filtered = options.langs.filter { supportedSet.contains($0) }
                if !filtered.isEmpty {
                    effectiveLangs = filtered
                } else if let fallback = supported.first {
                    effectiveLangs = [fallback]
                }
            }
        }
        request.recognitionLanguages = effectiveLangs

        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        var performError: Error?
        do {
            try handler.perform([request])
        } catch {
            performError = error
            // Older systems may reject the requested language list; retry with
            // the always-supported English model instead of failing outright.
            if effectiveLangs != ["en-US"] {
                request.recognitionLanguages = ["en-US"]
                do {
                    try handler.perform([request])
                    performError = nil
                } catch {
                    performError = error
                }
            }
        }
        if let performError {
            fail("Vision OCR failed: \(performError.localizedDescription)")
        }

        let observations = request.results ?? []
        var rawLines: [RawLine] = []
        rawLines.reserveCapacity(observations.count)
        for observation in observations {
            guard let candidate = observation.topCandidates(1).first else { continue }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }

            let rect = observation.boundingBox
            let x = round4(clamp01(Double(rect.origin.x)))
            let y = round4(clamp01(1.0 - Double(rect.origin.y) - Double(rect.size.height)))
            let width = round4(clamp01(Double(rect.size.width)))
            let height = round4(clamp01(Double(rect.size.height)))
            rawLines.append(
                RawLine(
                    text: text,
                    confidence: round4(clamp01(Double(candidate.confidence))),
                    x: x,
                    y: y,
                    width: width,
                    height: height
                )
            )
        }

        let ordered = orderLines(rawLines)
        let lines = ordered.map {
            Line(
                text: $0.text,
                confidence: $0.confidence,
                box: [$0.x, $0.y, $0.width, $0.height]
            )
        }
        let elapsedMs = max(0, Int((Date().timeIntervalSince(startedAt) * 1000).rounded()))
        let output = SuccessOutput(
            ok: true,
            engine: "macos-vision",
            model: options.fast ? "VNRecognizeTextRequest-fast" : "VNRecognizeTextRequest-accurate",
            text: lines.map { $0.text }.joined(separator: "\n"),
            lines: lines,
            width: cgImage.width,
            height: cgImage.height,
            elapsed_ms: elapsedMs
        )
        emit(output)
    }
}
