import { useResolvedTheme } from "@lumo/web-shared/theme";
import { useEffect, useRef, type PropsWithChildren } from "react";

// Perspective and wave layout adapted from the React Bits homepage HeroDots.
// https://github.com/DavidHDev/react-bits/tree/7b3b7c299dcb84a213443be19245cbdf9df617a4/src/components/landingnew/Hero
// License: /licenses/react-bits.txt
const frameInterval = 1000 / 32;
const fullCircle = Math.PI * 2;

function smoothstep(value: number) {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
}

function layoutDots(width: number, height: number, mobile: boolean) {
  const spacing = mobile ? 8 : Math.max(11, width / 360);
  const columns = Math.ceil((width + 40) / spacing);
  const rows = mobile ? 22 : 32;
  const reach = width / 2;
  const dots = [];

  for (let column = 0; column < columns; column++) {
    const offset = (column - (columns - 1) / 2) * spacing;
    const side = offset / reach;
    const lift = smoothstep((Math.abs(side) - 0.14) / 0.86);
    const center = mobile ? 0.65 - 0.3 * lift : 0.86 - (0.25 + 0.08 * side) * lift;
    for (let row = 1; row < rows - 1; row++) {
      const depth = (2 * row) / (rows - 1) - 1;
      const x = reach + offset * (1 + depth * 0.052);
      if (x < -2 || x > width + 2) continue;
      const mask = mobile
        ? smoothstep((x / width - 0.4) / 0.43)
        : smoothstep((Math.abs(x - reach) / width - 0.18) / 0.24);
      if (mask === 0) continue;
      dots.push({
        x,
        y: height * (center + 0.29 * depth),
        fold: (mobile ? 5 : 9.2) * side + depth * 1.6,
        swell: 5.3 * side - 0.7 * depth,
        fade: mask * smoothstep((1 - Math.abs(depth)) / 0.82),
        radius: (mobile ? 0.78 : 1.04) + depth * 0.26,
      });
    }
  }

  return dots;
}

export function HeroParticleWaves({ children }: PropsWithChildren) {
  const heroRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const theme = useResolvedTheme();

  useEffect(() => {
    const hero = heroRef.current;
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!hero || !canvas || !context) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    const color = theme === "dark" ? "#91b1fd" : "#4872c7";
    const alpha = theme === "dark" ? 0.55 : 0.43;
    let dots: ReturnType<typeof layoutDots> = [];
    let width = 0;
    let height = 0;
    let phase = 0;
    let lastDraw = 0;
    let frame = 0;
    let onscreen = false;
    let pointer: { x: number; y: number } | undefined;

    const draw = (time: number) => {
      if (!width || !height) return;
      context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = color;
      const layers = Array.from({ length: 8 }, () => new Path2D());
      for (const dot of dots) {
        const fold = dot.fold + time;
        const ridge = 0.5 - 0.5 * Math.cos(fold);
        const y = dot.y + height * (0.155 * Math.sin(fold) + 0.09 * Math.cos(dot.swell - time));
        const edge = smoothstep(y / 54) * smoothstep((height - y) / 52);
        const glow = pointer
          ? smoothstep(1 - Math.hypot(pointer.x - dot.x, pointer.y - y) / 154)
          : 0;
        const strength = dot.fade * edge * (0.28 + 0.51 * ridge + 0.28 * glow);
        const level = Math.min(layers.length, Math.round(strength * layers.length));
        if (level === 0) continue;
        const radius = dot.radius + 0.24 * ridge + 0.17 * glow;
        const layer = layers[level - 1];
        layer.moveTo(dot.x + radius, y);
        layer.arc(dot.x, y, radius, 0, fullCircle);
      }
      layers.forEach((layer, index) => {
        context.globalAlpha = (alpha * (index + 1)) / layers.length;
        context.fill(layer);
      });
    };

    const animate = (now: number) => {
      if (!lastDraw || now - lastDraw >= frameInterval) {
        if (lastDraw) phase += Math.min(now - lastDraw, 60) * 0.0004;
        lastDraw = now;
        draw(phase);
      }
      frame = window.requestAnimationFrame(animate);
    };

    const syncAnimation = () => {
      const shouldAnimate = onscreen && !document.hidden && !reducedMotion.matches;
      if (shouldAnimate && !frame) {
        lastDraw = 0;
        frame = window.requestAnimationFrame(animate);
      } else if (!shouldAnimate) {
        window.cancelAnimationFrame(frame);
        frame = 0;
        pointer = undefined;
        if (reducedMotion.matches && onscreen && !document.hidden) draw(0);
      }
    };

    const resize = () => {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      if (!width || !height) return;
      const mobile = width <= 768;
      const ratio = Math.min(
        window.devicePixelRatio || 1,
        mobile ? 1.25 : 1.5,
        Math.sqrt(2_700_000 / (width * height)),
      );
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      dots = layoutDots(width, height, mobile);
      draw(reducedMotion.matches ? 0 : phase);
    };

    const move = (event: PointerEvent) => {
      if (!finePointer.matches || reducedMotion.matches || event.pointerType === "touch") return;
      const { left, top } = canvas.getBoundingClientRect();
      pointer = { x: event.clientX - left, y: event.clientY - top };
    };
    const leave = () => {
      pointer = undefined;
    };
    const observer = new IntersectionObserver(([entry]) => {
      onscreen = entry.isIntersecting;
      syncAnimation();
    });
    const sizeObserver = new ResizeObserver(resize);

    resize();
    sizeObserver.observe(canvas);
    observer.observe(hero);
    reducedMotion.addEventListener("change", syncAnimation);
    finePointer.addEventListener("change", leave);
    document.addEventListener("visibilitychange", syncAnimation);
    hero.addEventListener("pointermove", move, { passive: true });
    hero.addEventListener("pointerleave", leave);

    return () => {
      window.cancelAnimationFrame(frame);
      sizeObserver.disconnect();
      observer.disconnect();
      reducedMotion.removeEventListener("change", syncAnimation);
      finePointer.removeEventListener("change", leave);
      document.removeEventListener("visibilitychange", syncAnimation);
      hero.removeEventListener("pointermove", move);
      hero.removeEventListener("pointerleave", leave);
    };
  }, [theme]);

  return (
    <div className="home-hero" ref={heroRef}>
      <div className="hero-backdrop" aria-hidden="true">
        <canvas className="hero-waves" ref={canvasRef} />
      </div>
      <div className="hero-content">{children}</div>
    </div>
  );
}
