import Foundation

@main
enum TrackingStartGateTests {
    static func main() {
        let gate = TrackingStartGate<Int>()
        let first = gate.begin(1)!
        precondition(gate.isPending)
        precondition(gate.begin(2) == nil)
        guard case .started(1) = gate.created() else { fatalError("Missing creation") }
        precondition(!gate.isPending)
        precondition(gate.finish() == nil)

        // A late timeout cannot reject a newer request. A permission refusal
        // consumes it exactly once, even if the SDK sends another failure.
        _ = gate.begin(2)!
        precondition(gate.expire(first, stopRequested: false) == nil)
        precondition(gate.finish() == 2)
        precondition(gate.finish() == nil)

        let late = gate.begin(3)!
        precondition(gate.expire(late, stopRequested: false) == 3)
        guard case .cancel = gate.created() else { fatalError("Late start left running") }
        guard case .ignore = gate.created() else { fatalError("Duplicate stop") }

        let stopped = gate.begin(4)!
        precondition(gate.expire(stopped, stopRequested: true) == 4)
        guard case .ignore = gate.created() else { fatalError("Stop was already queued") }

        // Invalid create responses (22000) and the second ODA readiness check
        // (10000/10001) can fail after the microphone has started.
        for code in [10000, 10001, 12000, 12001, 12002, 12003, 21000, 22000] {
            precondition(gate.failedCreation(code: code) == nil)
            let id = gate.begin(code)!
            precondition(gate.failedCreation(code: 23000) == nil)
            precondition(gate.failedCreation(code: code)?.pending == code)
            precondition(gate.failedCreation(code: code) == nil)
            precondition(gate.expire(id, stopRequested: true) == nil)
            precondition(gate.begin(42) == nil)
            var stops = 0
            precondition(!gate.cleanUp(id, alive: true, lastProbe: false) { stops += 1 })
            precondition(stops == 0)
            precondition(gate.cleanUp(id, alive: false, lastProbe: false) { stops += 1 })
            precondition(gate.begin(42) != nil)
            precondition(gate.cleanUp(id, alive: false, lastProbe: true) { stops += 1 })
            precondition(stops == 1 && gate.finish() == 42)
        }

        let lateCreate = gate.begin(9)!
        precondition(gate.failedCreation(code: 12001)?.pending == 9)
        guard case .cancel = gate.created() else { fatalError("Failed creation left a recorder active") }
        precondition(gate.cleanUp(lateCreate, alive: false, lastProbe: false) { fatalError("Duplicate cleanup") })
        guard case .ignore = gate.created() else { fatalError("Duplicate late creation") }

        let busy = gate.begin(10)!
        precondition(gate.failedCreation(code: 12000)?.pending == 10)
        precondition(gate.cleanUp(busy, alive: true, lastProbe: true) { fatalError("Stopped a live session") })
        precondition(!gate.isPending)
        guard case .cancel = gate.created() else { fatalError("Creation after final probe left running") }

        let expired = gate.begin(11)!
        precondition(gate.failedCreation(code: 21000)?.pending == 11)
        precondition(gate.cleanUp(expired, alive: true, lastProbe: true) { fatalError("Unverified owner") })
        precondition(gate.begin(12) != nil)
        guard case .started(12) = gate.created() else { fatalError("Cancelled a new session") }
        precondition(gate.cleanUp(expired, alive: false, lastProbe: true) { fatalError("Stopped a new session") })

        DispatchQueue.concurrentPerform(iterations: 100) { _ in
            let gate = TrackingStartGate<Int>()
            _ = gate.begin(5)!
            DispatchQueue.concurrentPerform(iterations: 2) { index in
                if index == 0 { _ = gate.created() } else { _ = gate.finish() }
            }
            precondition(!gate.isPending)
            precondition(gate.finish() == nil)
        }
    }
}
