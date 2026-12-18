import XCTest
@testable import NoteFableCore

/// 与 Android CharactersTest 共用的状态优先级、静帧、道具和动画时间线检查。
/// Android 那条经 ChatUiState 的用例在这里直接喂同样的回合信号给 deriveTurnCharacterState。
final class CharactersTests: XCTestCase {
    func testAllSevenCharactersAreRegisteredWithQuillAsTheDefaultAndContrastFixed() {
        XCTAssertEqual(CharacterId.allCases.map(\.id), ["quill", "foldie", "piko", "velo", "sora", "loop", "orbit"])
        XCTAssertEqual(CharacterId.default, .quill)
        XCTAssertEqual(CharacterId.allCases.filter(\.isDefault), [.quill])
        XCTAssertEqual(CharacterId.fromId("piko"), .piko)
        XCTAssertNil(CharacterId.fromId("unknown"))
        XCTAssertNil(CharacterId.fromId(nil))
        XCTAssertEqual(CharacterId.quill.displayName, "Quill")
        XCTAssertEqual(Set(CharacterCatalog.specs.keys), Set(CharacterId.allCases))

        let quill = CharacterCatalog.spec(.quill)
        let bodyFill = quill.bodyPaths.first?.fillArgb
        // 对比度修正：Quill 的身体是暖色羊皮纸（不是奶油色 0xFFF7F6F2 或白色），轮廓线 >= 8。
        XCTAssertNotNil(bodyFill)
        XCTAssertNotEqual(bodyFill, 0xFFF7_F6F2)
        XCTAssertNotEqual(bodyFill, 0xFFFF_FFFF)
        let contour = quill.bodyPaths.first { $0.strokeArgb == 0xFF0F_172A }
        XCTAssertNotNil(contour)
        XCTAssertGreaterThanOrEqual(contour?.strokeWidth ?? 0, 8)
        XCTAssertEqual(contour?.strokeJoin, .round)

        for id in CharacterId.allCases {
            let spec = CharacterCatalog.spec(id)
            XCTAssertEqual(spec.id, id)
            XCTAssertFalse(spec.bodyPaths.isEmpty)
            XCTAssertGreaterThanOrEqual(spec.eyes.count, 2)
            XCTAssertGreaterThanOrEqual(spec.motion.floatDurationMs, 3000)
            for layer in spec.backAccentPaths + spec.bodyPaths + spec.frontAccentPaths {
                XCTAssertTrue(layer.d.hasPrefix("M"))
                XCTAssertTrue(layer.fillArgb != nil || layer.strokeArgb != nil)
            }
            for state in CharacterState.allCases {
                let pose = CharacterCatalog.pose(id, state)
                XCTAssertTrue(pose.bodyScale.isFinite)
                XCTAssertTrue(pose.eyeScaleY.isFinite)
            }
            XCTAssertGreaterThan(CharacterCatalog.pose(id, .typing).gazeY, 0)
            XCTAssertGreaterThan(CharacterCatalog.pose(id, .thinking).gazeX, 0)
            XCTAssertGreaterThan(CharacterCatalog.pose(id, .error).bodyOffsetY, 0)
        }

        // 网页的两个 viewBox：图标 "16 14 208 212"，大形象 "12 10 216 229.5"（64:68）。
        XCTAssertEqual(CharacterCatalog.iconViewBox, CharacterViewBox(x: 16, y: 14, width: 208, height: 212))
        XCTAssertEqual(CharacterCatalog.heroViewBox, CharacterViewBox(x: 12, y: 10, width: 216, height: 229.5))
        // Velo 的眼睛是多边形，其余是胶囊。
        if case .polygon(let eye) = CharacterCatalog.spec(.velo).eyes[0] {
            XCTAssertEqual(eye.cx, 100.5)
        } else {
            XCTFail("Velo's eyes are polygons")
        }
        if case .capsule(let eye) = CharacterCatalog.spec(.sora).eyes[0] {
            XCTAssertEqual(eye.rotation, -5)
            XCTAssertEqual(eye.fillArgb, 0xFF0F_172A)
        } else {
            XCTFail("Sora's eyes are capsules")
        }
    }

    /// 角色的路径都要能被共用的 SVG 解析器（界面层画图用的那个）完整读出来，而且落在 240×240 的画布里。
    func testEveryLayerAndPolygonEyeIsValidSvgPathDataInsideTheArtboard() {
        for id in CharacterId.allCases {
            let spec = CharacterCatalog.spec(id)
            var paths = (spec.backAccentPaths + spec.bodyPaths + spec.frontAccentPaths).map(\.d)
            for eye in spec.eyes {
                if case .polygon(let polygon) = eye { paths.append(polygon.d) }
            }
            for d in paths {
                XCTAssertTrue(SVGPathData.isValid(d), "\(id): \(d)")
                let commands = SVGPathData.parse(d)
                XCTAssertGreaterThanOrEqual(commands.count, 2, "\(id): \(d)")
                guard case .move = commands.first else {
                    XCTFail("\(id): path must start with a move: \(d)")
                    continue
                }
                for command in commands {
                    let point: (x: Double, y: Double)?
                    switch command {
                    case .move(let x, let y), .line(let x, let y): point = (x, y)
                    case .cubic(_, _, _, _, let x, let y): point = (x, y)
                    case .close: point = nil
                    }
                    if let point {
                        XCTAssertTrue((0...240).contains(point.x) && (0...240).contains(point.y), "\(id): \(d)")
                    }
                }
            }
        }
    }

    func testStateMachineEnforcesPriorityHiddenErrorRespondingThinkingCompletedTypingIdle() {
        XCTAssertEqual(resolveCharacterState(), .idle)
        XCTAssertEqual(resolveCharacterState(isTyping: true), .typing)
        XCTAssertEqual(resolveCharacterState(isCompleted: true, isTyping: true), .completed)
        XCTAssertEqual(resolveCharacterState(isThinking: true, isCompleted: true, isTyping: true), .thinking)
        XCTAssertEqual(resolveCharacterState(isResponding: true, isThinking: true, isTyping: true), .responding)
        XCTAssertEqual(
            resolveCharacterState(hasError: true, isResponding: true, isThinking: true, isCompleted: true, isTyping: true),
            .error
        )
        XCTAssertEqual(
            resolveCharacterState(hidden: true, hasError: true, isResponding: true, isThinking: true, isTyping: true),
            .hidden
        )
    }

    func testTurnSignalsMapToCharacterStatesAndExitThinkingImmediatelyOnStop() {
        XCTAssertEqual(deriveTurnCharacterState(isBusy: false), .idle)
        XCTAssertEqual(deriveTurnCharacterState(isBusy: false, isTyping: true), .typing)

        // 等第一个字 -> thinking（盖过 typing）。
        XCTAssertEqual(deriveTurnCharacterState(isBusy: true, hasOutput: false, isTyping: true), .thinking)
        // 正在输出 -> responding。
        XCTAssertEqual(deriveTurnCharacterState(isBusy: true, hasOutput: true), .responding)

        // 按了停止 -> 立刻离开 thinking / responding。
        XCTAssertEqual(deriveTurnCharacterState(isBusy: true, isStopping: true, hasOutput: false), .idle)
        XCTAssertEqual(deriveTurnCharacterState(isBusy: true, isStopping: true, hasOutput: true, isTyping: true), .typing)

        // 正常结束 -> completed，之后回到 idle。
        XCTAssertEqual(deriveTurnCharacterState(isBusy: false, hasOutput: true, outcome: .completed), .completed)
        XCTAssertEqual(deriveTurnCharacterState(isBusy: false, hasOutput: true, outcome: nil), .idle)

        // 出错盖过 typing（例如 429 把草稿还回输入框）；hidden 盖过一切。
        XCTAssertEqual(deriveTurnCharacterState(isBusy: false, outcome: .error, isTyping: true), .error)
        XCTAssertEqual(deriveTurnCharacterState(isBusy: false, outcome: .error, isTyping: true, hidden: true), .hidden)

        XCTAssertEqual(CharacterOutcome.completed.durationMs, 1000)
        XCTAssertEqual(CharacterOutcome.error.durationMs, 1100)
    }

    func testPropsAndReducedMotionForEveryCharacter() {
        for paths in CharacterCatalog.paths.values {
            for path in paths { XCTAssertTrue(SVGPathData.isValid(path.d), path.d) }
        }
        for id in CharacterId.allCases {
            let poses = CharacterState.allCases.filter { $0 != .hidden }.map { CharacterCatalog.pose(id, $0) }
            XCTAssertEqual(Set(poses).count, 9)
            for state in CharacterState.allCases {
                let frame = CharacterMotionTimeline.frame(id, state)
                XCTAssertEqual(!frame.parts.isEmpty, state.hasProps)
                XCTAssertTrue(frame.parts.allSatisfy { CharacterCatalog.paths[$0.name] != nil })
                if let ms = state.burstMs {
                    let end = CharacterMotionTimeline.frame(id, state, seconds: Double(ms) / 1000)
                    XCTAssertEqual(end.pose, poses[0])
                    XCTAssertTrue(end.parts.allSatisfy { $0.opacity == 0 })
                    XCTAssertEqual(CharacterMotionTimeline.frame(id, state, seconds: 4.9).pose, poses[0])
                }
            }
            XCTAssertEqual(CharacterMotionTimeline.frame(id, .drafting).parts.first?.x, 240)
            XCTAssertEqual(CharacterMotionTimeline.frame(id, .completed).joy, 1)
        }
    }

    func testActivityOverridesOutputAndDwellOnlyAppliesMidTurn() {
        let web = ActivityStep.web(id: "a", done: false)
        let read = ActivityStep.tool(id: "b", done: false, name: "read_note")
        XCTAssertEqual(deriveRunningCharacterActivity([web]), .searching)
        XCTAssertEqual(deriveRunningCharacterActivity([web, read, .web(id: "c", done: true)]), .reading)
        for name in ["finish_page_draft", "propose_note_edit"] {
            let write = ActivityStep.tool(id: "c", done: false, name: name)
            let activity = deriveRunningCharacterActivity([web, read, write])
            XCTAssertEqual(deriveTurnCharacterState(isBusy: true, hasOutput: true, activityState: activity), .drafting)
            XCTAssertEqual(deriveTurnCharacterState(isBusy: true, isStopping: true, activityState: activity), .idle)
        }
        XCTAssertEqual(characterDwellMs(from: .thinking, to: .reading, elapsedMs: 70), 250)
        for state in CharacterState.allCases where !state.active {
            XCTAssertEqual(characterDwellMs(from: .reading, to: state, elapsedMs: 10), 0)
            XCTAssertEqual(characterDwellMs(from: state, to: .reading, elapsedMs: 10), 0)
        }
    }

    func testPureImageHeader() {
        var message = UiMessage("a", .assistant, "", generatingImage: true)
        XCTAssertTrue(message.hideAssistantHeader(body: ""))
        message.generatingImage = false
        XCTAssertTrue(message.hideAssistantHeader(body: " "))
        message.activity = [.thought(id: "t", text: "Thinking")]
        XCTAssertTrue(message.hideAssistantHeader(body: ""))
        message.generatingImage = true
        XCTAssertTrue(message.drawingImage)
        XCTAssertFalse(message.hideAssistantHeader(body: "Text"))
        message.errorDetail = "Failed"
        XCTAssertFalse(message.hideAssistantHeader(body: ""))
    }

    func testPostcardAndBodyTransitions() {
        let still = PostcardPose(seconds: nil)
        XCTAssertEqual(still.u, 0.681)
        XCTAssertFalse(still.hills)
        XCTAssertEqual(still.intro, 0)
        XCTAssertEqual(PostcardPose(seconds: 0).u, 0.05)
        XCTAssertTrue(PostcardPose(seconds: 8.6).hills)
        for path in PostcardArt.paths.values { XCTAssertTrue(SVGPathData.isValid(path), path) }
        let from = CharacterMotionTimeline.frame(.loop, .searching, seconds: 0.8)
        let to = CharacterMotionTimeline.frame(.loop, .reading, seconds: 0.4)
        XCTAssertEqual(to.blending(from: from, elapsed: 0).pose, from.pose)
        XCTAssertEqual(to.blending(from: from, elapsed: 0.14).pose, to.pose)
    }

    func testRestingPencilOnlyAppliesInIdleWithoutAlteringActiveStates() {
        for id in CharacterId.allCases {
            let idlePencil = CharacterMotionTimeline.frame(id, .idle, restingPencil: true)
            XCTAssertEqual(idlePencil.parts.map(\.name), ["pencil"])
            XCTAssertTrue(CharacterMotionTimeline.frame(id, .idle).parts.isEmpty)
            for state in CharacterState.allCases where state != .idle {
                XCTAssertEqual(
                    CharacterMotionTimeline.frame(id, state, seconds: 0.5),
                    CharacterMotionTimeline.frame(id, state, seconds: 0.5, restingPencil: true)
                )
            }
        }
    }
}
