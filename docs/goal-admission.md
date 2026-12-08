# Goal admission

VIB-017 keeps goal objectives durable and admits at most one active coding turn per project. The serialized `thread.turn.start` decider check rejects a competing top-level thread with the holder thread id; same-thread steering remains available. Every in-flight coding turn claims the slot, including sidechat and automation-origin turns; only explicitly separate maintenance operations are excluded. A stopped, interrupted, failed, or otherwise terminal turn releases admission because the check uses the projected in-flight lifecycle state. Admission is authoritative and has no default turn, time, or cost cap.

Goal completion and blocked reports must carry agent-reported evidence through the goal command path. Evidence is stored with completion history; legacy achievement rows remain readable when evidence is absent. A blocked goal remains distinct from a user pause, and startup recovery pauses active goals rather than silently continuing them.
