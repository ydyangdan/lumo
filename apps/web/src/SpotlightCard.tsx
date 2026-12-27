import type { PointerEvent, PropsWithChildren } from "react";

// Adapted from React Bits SpotlightCard. See /licenses/react-bits.txt.
const spotlightInput =
  "(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)";

function moveSpotlight({
  currentTarget,
  clientX,
  clientY,
  pointerType,
}: PointerEvent<HTMLDivElement>) {
  if (pointerType !== "mouse" || !window.matchMedia(spotlightInput).matches) return;

  const { left, top } = currentTarget.getBoundingClientRect();
  currentTarget.style.setProperty("--spotlight-x", `${clientX - left}px`);
  currentTarget.style.setProperty("--spotlight-y", `${clientY - top}px`);
  currentTarget.toggleAttribute("data-spotlight-active", true);
}

export function SpotlightCard({
  children,
  className = "",
}: PropsWithChildren<{ className?: string }>) {
  return (
    <div
      className={`home-spotlight ${className}`}
      onPointerEnter={moveSpotlight}
      onPointerMove={moveSpotlight}
      onPointerLeave={({ currentTarget }) => currentTarget.removeAttribute("data-spotlight-active")}
    >
      {children}
    </div>
  );
}
