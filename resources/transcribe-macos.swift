import Foundation
import Speech
import AVFAudio

/// Optional macOS 26+ SpeechAnalyzer accelerator for StudyDesk.
/// Prints one `RESULT:{...}` JSON line with the whole text plus per-character
/// audio time ranges so the TypeScript side can split lines on speech pauses.
@main
struct StudyDeskTranscribe {
    struct Unit: Codable {
        let start: Double
        let end: Double
        let text: String
    }

    struct Output: Codable {
        let text: String
        let units: [Unit]
    }

    static func main() async {
        let args = CommandLine.arguments
        if args.count >= 2 && args[1] == "--status" {
            let available = SpeechTranscriber.isAvailable
            let installed = await SpeechTranscriber.installedLocales.map { $0.identifier }
            print("AVAILABLE:\(available)")
            print("INSTALLED:\(installed.joined(separator: ","))")
            exit(0)
        }

        // A14: `--prepare-only [locale]` downloads/installs the speech model
        // and exits without transcribing. Both modes emit `[preparing-model]`
        // lines on stderr so the host can pause its recognition timeout while
        // a slow first-run model download is in progress.
        let prepareOnly = args.contains("--prepare-only")
        let positional = args.dropFirst().filter { !$0.hasPrefix("--") }
        if !prepareOnly && positional.isEmpty {
            print("ERR:usage transcribe-macos <wav-path> [locale] [--prepare-only]")
            exit(2)
        }

        let audioPath = prepareOnly ? "" : positional[0]
        let localeIdentifier = prepareOnly
            ? (positional.first ?? "zh-CN")
            : (positional.count >= 2 ? positional[1] : "zh-CN")

        do {
            guard let locale = await SpeechTranscriber.supportedLocale(
                equivalentTo: Locale(identifier: localeIdentifier)
            ) else {
                print("ERR:unsupported locale \(localeIdentifier)")
                exit(3)
            }

            let transcriber = SpeechTranscriber(
                locale: locale,
                transcriptionOptions: [],
                reportingOptions: [],
                attributeOptions: [.audioTimeRange]
            )

            if let installationRequest = try await AssetInventory.assetInstallationRequest(
                supporting: [transcriber]
            ) {
                fputs("[preparing-model] installing locale \(locale.identifier)\n", stderr)
                fflush(stderr)
                try await installationRequest.downloadAndInstall()
                fputs("[preparing-model] done\n", stderr)
                fflush(stderr)
            }

            if prepareOnly {
                print("PREPARED:\(locale.identifier)")
                exit(0)
            }

            let analyzer = SpeechAnalyzer(modules: [transcriber])
            let audioFile = try AVAudioFile(forReading: URL(fileURLWithPath: audioPath))

            let collector = Task { () -> (String, [Unit]) in
                var fullText = ""
                var units: [Unit] = []
                for try await result in transcriber.results {
                    guard result.isFinal else { continue }
                    let attributed = result.text
                    fullText += String(attributed.characters)
                    var timedRuns = 0
                    for run in attributed.runs {
                        let piece = String(attributed[run.range].characters)
                        if piece.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
                        if let timeRange = run.audioTimeRange {
                            let start = timeRange.start.seconds
                            let end = (timeRange.start + timeRange.duration).seconds
                            if start.isFinite && end.isFinite {
                                units.append(Unit(start: max(0, start), end: max(start, end), text: piece))
                                timedRuns += 1
                            }
                        }
                    }
                    if timedRuns == 0 {
                        let start = result.range.start.seconds
                        let end = (result.range.start + result.range.duration).seconds
                        let text = String(attributed.characters)
                        if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            units.append(
                                Unit(
                                    start: start.isFinite ? max(0, start) : 0,
                                    end: end.isFinite ? max(0, end) : 0,
                                    text: text
                                )
                            )
                        }
                    }
                }
                return (fullText, units)
            }

            try await analyzer.start(inputAudioFile: audioFile, finishAfterFile: true)
            let (finalText, units) = try await collector.value
            let cleaned = finalText
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let output = Output(text: cleaned, units: units)
            let data = try JSONEncoder().encode(output)
            print("RESULT:" + String(decoding: data, as: UTF8.self))
        } catch {
            print("ERR:\(error)")
            exit(1)
        }
    }
}
