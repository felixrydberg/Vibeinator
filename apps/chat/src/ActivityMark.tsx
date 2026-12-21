import { useEffect, useState } from "react";

const frames = ["·", "✢", "✳︎", "✶", "✻", "✽"];

export function ActivityMark() {
  return (
    <span
      aria-hidden="true"
      className="activity-mark inline-block size-[18px] shrink-0 overflow-hidden align-middle text-center text-base leading-[18px]"
    >
      <span className="block">
        {frames.map((glyph) => (
          <span className="grid h-[18px] place-items-center leading-none" key={glyph}>
            {glyph}
          </span>
        ))}
      </span>
    </span>
  );
}

export function ElapsedTime({ start }: { start: number }) {
  const [seconds, setSeconds] = useState(() => Math.floor((performance.now() - start) / 1000));
  useEffect(() => {
    const timer = window.setInterval(
      () => setSeconds(Math.floor((performance.now() - start) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [start]);
  if (!seconds) return null;
  return (
    <span role="timer" className="tabular-nums">
      {seconds >= 60 && Math.floor(seconds / 60) + "m "}
      {seconds % 60}s
    </span>
  );
}
