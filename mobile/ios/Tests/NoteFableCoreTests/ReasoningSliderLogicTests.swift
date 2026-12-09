import XCTest
@testable import NoteFableCore

final class ReasoningSliderLogicTests: XCTestCase {
    private let allEfforts = ["none", "low", "medium", "high", "xhigh", "max"]

    func testSpreadsEffortsAcrossFullRange() {
        let six = ReasoningSliderLogic.positions(for: allEfforts)
        XCTAssertEqual(allEfforts.map { six[$0] ?? -1 }, [0, 20, 40, 60, 80, 100])

        let deepSeek = ["low", "high", "max"]
        let three = ReasoningSliderLogic.positions(for: deepSeek)
        XCTAssertEqual(deepSeek.map { three[$0] ?? -1 }, [0, 50, 100])
        XCTAssertEqual(ReasoningSliderLogic.snap(position: 20, efforts: deepSeek, positions: three), "low")
        XCTAssertEqual(ReasoningSliderLogic.snap(position: 80, efforts: deepSeek, positions: three), "max")
    }

    func testMapsPointerCoordinateToThumbCenterTravelRange() {
        XCTAssertEqual(ReasoningSliderLogic.position(fromX: 15, trackWidth: 230, thumbDiameter: 30), 0, accuracy: 0.001)
        XCTAssertEqual(ReasoningSliderLogic.position(fromX: 115, trackWidth: 230, thumbDiameter: 30), 50, accuracy: 0.001)
        XCTAssertEqual(ReasoningSliderLogic.position(fromX: 215, trackWidth: 230, thumbDiameter: 30), 100, accuracy: 0.001)
        XCTAssertEqual(ReasoningSliderLogic.position(fromX: -20, trackWidth: 230, thumbDiameter: 30), 0, accuracy: 0.001)
        XCTAssertEqual(ReasoningSliderLogic.position(fromX: 300, trackWidth: 230, thumbDiameter: 30), 100, accuracy: 0.001)
        XCTAssertEqual(ReasoningSliderLogic.position(fromX: 10, trackWidth: 20, thumbDiameter: 30), 0, accuracy: 0.001)
    }

    func testSnapsToNearestAndResolvesTiesDownward() {
        let positions = ReasoningSliderLogic.positions(for: allEfforts)
        XCTAssertEqual(ReasoningSliderLogic.snap(position: 0, efforts: allEfforts, positions: positions), "none")
        XCTAssertEqual(ReasoningSliderLogic.snap(position: 10, efforts: allEfforts, positions: positions), "none")
        XCTAssertEqual(ReasoningSliderLogic.snap(position: 11, efforts: allEfforts, positions: positions), "low")
        XCTAssertEqual(ReasoningSliderLogic.snap(position: 40, efforts: allEfforts, positions: positions), "medium")
        XCTAssertEqual(ReasoningSliderLogic.snap(position: 100, efforts: allEfforts, positions: positions), "max")
        XCTAssertNil(ReasoningSliderLogic.snap(position: 50, efforts: []))
    }

    func testStepsWithinBounds() {
        XCTAssertEqual(ReasoningSliderLogic.step(current: "medium", efforts: allEfforts, delta: 1), "high")
        XCTAssertEqual(ReasoningSliderLogic.step(current: "medium", efforts: allEfforts, delta: -1), "low")
        XCTAssertEqual(ReasoningSliderLogic.step(current: "none", efforts: allEfforts, delta: -1), "none")
        XCTAssertEqual(ReasoningSliderLogic.step(current: "max", efforts: allEfforts, delta: 1), "max")
        XCTAssertNil(ReasoningSliderLogic.step(current: "low", efforts: [], delta: 1))
    }

    func testEvaluatesHorizontalVsVerticalDragStart() {
        XCTAssertEqual(ReasoningSliderLogic.evaluateDragStart(dx: 3, dy: 2), .undecided)
        XCTAssertEqual(ReasoningSliderLogic.evaluateDragStart(dx: 6, dy: 2), .begin)
        XCTAssertEqual(ReasoningSliderLogic.evaluateDragStart(dx: -8, dy: 4), .begin)
        XCTAssertEqual(ReasoningSliderLogic.evaluateDragStart(dx: 6, dy: 6), .begin)
        XCTAssertEqual(ReasoningSliderLogic.evaluateDragStart(dx: 2, dy: 6), .fail)
        XCTAssertEqual(ReasoningSliderLogic.evaluateDragStart(dx: 4, dy: -9), .fail)
    }

    func testParticlesAreDeterministicAndNormalized() {
        XCTAssertEqual(ReasoningSliderLogic.particles.count, 14)
        for spec in ReasoningSliderLogic.particles {
            XCTAssertGreaterThan(spec.duration, 0)
            XCTAssertGreaterThanOrEqual(spec.opacity, 0.4)
            XCTAssertLessThanOrEqual(spec.opacity, 1.0)
            XCTAssertGreaterThanOrEqual(spec.topFraction, 0.12)
            XCTAssertLessThanOrEqual(spec.topFraction, 0.88)

            let frame = ReasoningSliderLogic.particleFrame(spec: spec, sliderPosition: 60, elapsed: 1.25)
            XCTAssertGreaterThanOrEqual(frame.xFraction, 0)
            XCTAssertLessThanOrEqual(frame.xFraction, 1)
            XCTAssertGreaterThanOrEqual(frame.alphaScale, 0)
            XCTAssertLessThanOrEqual(frame.alphaScale, 1)
        }
    }
}
