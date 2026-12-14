import { loadFont as loadManrope } from "@remotion/google-fonts/Manrope";
import { loadFont } from "@remotion/google-fonts/Saira";
import { AbsoluteFill, Easing, Interactive, Sequence, interpolate, useCurrentFrame, useVideoConfig, type InteractiveBaseProps, type InteractiveTransformProps, type InteractivitySchema, type SequenceControls } from "remotion";
import React, { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, type ComponentProps } from "react";

// Chrome parks a glyph raster on a whole pixel vertically for as long as the
// matrix that carries it is axis-aligned, so text under a slow transform
// clicks along pixel by pixel. A lean too small to see takes it off that grid.
//
// A transform that carries text is marked, and told when it moves:
//
//   const glide = useGlide();
//   transform: `scale(${s})${glide(moving)}`
//
// The mark changes nothing by itself. After every frame the blocks of text
// under a marked transform get the lean: each about its own centre, and each
// by no more than its size on the screen needs. A card, a hairline or an image
// is fine under a transform as it is, so they stay level.
//
// Text leans while its transform moves, and it keeps the lean at rest when it
// rests off the pixel grid (a scene shown smaller in a player, a camera that
// holds at 1.03): dropping the lean there would snap it to the nearest pixel,
// up to half a pixel in one frame, and picking it up would snap it back. Text
// that rests on the grid loses the lean without moving, so a scene at rest at
// full size is drawn exactly as it would be without any of this.

/**
 * Returns `glide(moving)`: append it to a transform that carries text, with
 * `moving` true on the frames where that transform changes.
 *
 * Everything else lives inside this one closure: the build of Studio
 * elements pastes this file whole into the component that uses it, where a
 * second `LEAN` or `lean` at the top level would collide.
 */
const useGlide = (() => {
  /** What `glide(false)` adds to a transform: an identity matrix, to find it by. */
  const AT_REST = " matrix(1, 0, 0, 1, 0, 0)";
  /** `glide(true)` adds it twice. */
  const MOVING = AT_REST + AT_REST;
  const MARKED = `[style*="${AT_REST.trim()}"]`;
  // Text leaves the grid once the matrix leans x into y by half of 1/1024 in
  // device pixels (Skia rounds the glyph matrix to 1/1024). A fifth over it.
  const LEAN = 0.6 / 1024;
  // Past this the text is a speck on the screen; it is left alone.
  const STEEPEST = 5;
  // How far from a whole pixel text may rest and still count as on the grid:
  // the jump it makes when the lean goes is no bigger than this.
  const ON_GRID = 0.05;

  /** The linear part of a 2D matrix: x' = a·x + c·y, y' = b·x + d·y. */
  type Lin = [a: number, b: number, c: number, d: number];
  const LEVEL: Lin = [1, 0, 0, 1];
  const times = (m: Lin, n: Lin): Lin => [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
  ];
  const turned = (degrees: number): Lin => {
    const t = (degrees * Math.PI) / 180;
    return [Math.cos(t), Math.sin(t), -Math.sin(t), Math.cos(t)];
  };
  const offWhole = (n: number) => Math.abs(n - Math.round(n));

  type Block = HTMLElement | SVGTextElement | SVGSVGElement;
  let leant: Block[] = [];
  // Fonts arrive after the first pass and change what is laid out where, with
  // no render to follow: a block or a marked element that changes size is read
  // again before the frame is painted.
  let watcher: ResizeObserver | undefined;
  const watched = new WeakSet<Element>();
  const watch = (el: Element) => {
    if (watched.has(el)) return;
    watched.add(el);
    watcher ??= new ResizeObserver(() => lean());
    watcher.observe(el);
  };

  const depthOf = (el: Element) => {
    let depth = 0;
    for (let up = el.parentElement; up; up = up.parentElement) depth += 1;
    return depth;
  };

  /** The nearest box around a text node that a transform applies to. */
  const blockOf = (node: Node): Block | null => {
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (el instanceof SVGElement) {
        const text = el.closest("text");
        if (!(text instanceof SVGTextElement)) return null;
        // Text that only shapes a mask or a clip is not drawn where it stands
        // and cannot turn by itself: its whole drawing leans for it.
        if (!text.closest("defs, mask, clipPath, pattern, symbol, marker"))
          return text;
        let drawing = text.ownerSVGElement;
        while (drawing?.ownerSVGElement) drawing = drawing.ownerSVGElement;
        return drawing;
      }
      if (!(el instanceof HTMLElement)) continue;
      const { display } = getComputedStyle(el);
      if (display !== "inline" && display !== "contents") return el;
    }
    return null;
  };

  /** One pass over the page: what every element's own transforms do. */
  function reader(given: Map<Element, number>) {
    type Own = {
      /** `scale` and `transform`, without the `rotate` property. */
      lin: Lin;
      /** `rotate`, in degrees: a lean given in this pass, or the scene's own. */
      turn: number;
      /** How far down it is moved, and by what whole factor it is scaled from
       * its top left corner; null when it does anything else. */
      carry: { dy: number; k: number } | null;
    };
    const lens = new Map<Element, boolean>();
    /** Whether an element shows its children in perspective. */
    const lensOn = (el: Element | null): boolean => {
      if (!el) return false;
      const seen = lens.get(el);
      if (seen !== undefined) return seen;
      const style = getComputedStyle(el);
      const result =
        style.perspective !== "none" ||
        (style.transformStyle === "preserve-3d" && lensOn(el.parentElement));
      lens.set(el, result);
      return result;
    };
    const own = new Map<Element, Own | null>();
    const ownOf = (el: Element): Own | null => {
      const seen = own.get(el);
      if (seen !== undefined) return seen;
      const style = getComputedStyle(el);
      const m = new DOMMatrixReadOnly(
        style.transform === "none" ? "" : style.transform,
      );
      const scale = style.scale === "none" ? [] : style.scale.split(" ");
      const sx = scale.length ? Number.parseFloat(scale[0]) : 1;
      const sy = scale.length > 1 ? Number.parseFloat(scale[1]) : sx;
      const rotate = style.rotate === "none" ? [] : style.rotate.split(" ");
      let result: Own | null = null;
      // Seen in perspective, text is drawn on a layer of its own: not ours. A
      // turn out of the plane without perspective lands flat on the screen,
      // and text under it snaps like any other.
      // A push along z alone, or a half turn, leaves it flat even under a lens.
      const inPerspective =
        Math.max(Math.abs(m.m14), Math.abs(m.m24), Math.abs(m.m34)) > 1e-9 ||
        (Math.max(
          Math.abs(m.m13),
          Math.abs(m.m31),
          Math.abs(m.m23),
          Math.abs(m.m32),
        ) > 1e-6 &&
          lensOn(el.parentElement));
      if (!inPerspective && rotate.length < 2) {
        // The `scale` property acts on what `transform` has produced.
        const lin: Lin = [m.a * sx, m.b * sy, m.c * sx, m.d * sy];
        const moved =
          style.translate === "none"
            ? 0
            : (style.translate.split(" ")[1] ?? "0px");
        const k = Math.round(lin[0]);
        const whole =
          m.is2D &&
          k >= 1 &&
          Math.abs(lin[0] - k) < 1e-4 &&
          Math.abs(lin[3] - k) < 1e-4 &&
          Math.abs(lin[1]) < 1e-5 &&
          Math.abs(lin[2]) < 1e-5 &&
          rotate.length === 0 &&
          (moved === 0 || moved.endsWith("px")) &&
          // Scaled about its corner, a box stays where layout put it.
          (k === 1 || /^0(px)? 0(px)?/.test(style.transformOrigin));
        result = {
          lin,
          turn: rotate.length ? Number.parseFloat(rotate[0]) : 0,
          carry: whole
            ? { dy: sy * m.f + (moved === 0 ? 0 : Number.parseFloat(moved)), k }
            : null,
        };
      }
      own.set(el, result);
      return result;
    };
    const down = new Map<Element, Lin | null>();
    /** Everything from the page down to and including this element. */
    const linDown = (el: Element | null): Lin | null => {
      if (!el) return LEVEL;
      const seen = down.get(el);
      if (seen !== undefined) return seen;
      const above = linDown(el.parentElement);
      const mine = above && ownOf(el);
      const result =
        above && mine
          ? times(times(above, turned(given.get(el) ?? mine.turn)), mine.lin)
          : null;
      down.set(el, result);
      return result;
    };
    const carried = new Map<Element, { dy: number; k: number } | null>();
    const carryDown = (
      el: Element | null,
    ): { dy: number; k: number } | null => {
      if (!el) return { dy: 0, k: 1 };
      const seen = carried.get(el);
      if (seen !== undefined) return seen;
      const above = carryDown(el.parentElement);
      const mine = above && !given.has(el) ? ownOf(el)?.carry : null;
      const result =
        above && mine
          ? { dy: above.dy + above.k * mine.dy, k: above.k * mine.k }
          : null;
      carried.set(el, result);
      return result;
    };
    return { ownOf, linDown, carryDown };
  }

  /**
   * Whether text in an SVG rests on the grid: it is placed wherever it is told
   * to, so only when it is shown one to one and its baseline happens to land on
   * a whole pixel. `lands` is where its own space lands on the screen.
   */
  function restsOnGrid(text: SVGTextElement, lands: DOMMatrix | null) {
    if (!lands) return false;
    const dpr = window.devicePixelRatio;
    const style = getComputedStyle(text);
    const k = lands.d * dpr;
    const y = text.y.baseVal.numberOfItems
      ? text.y.baseVal.getItem(0).value
      : 0;
    return (
      text.y.baseVal.numberOfItems <= 1 &&
      text.dy.baseVal.numberOfItems === 0 &&
      !text.querySelector("tspan[y], tspan[dy], textPath") &&
      /^(auto|alphabetic)$/.test(style.dominantBaseline) &&
      /^(auto|baseline)$/.test(style.alignmentBaseline) &&
      Math.abs(lands.b) < 1e-6 &&
      Math.abs(lands.c) < 1e-6 &&
      Math.round(k) >= 1 &&
      offWhole(k) < 2e-3 &&
      offWhole((lands.d * y + lands.f) * dpr) < ON_GRID
    );
  }

  /**
   * The angle that takes a block off the grid, given what is above it (`above`)
   * and what its own transform does (`own`), both in device pixels: the lean is
   * a turn between the two. 0 when the block leans enough as it is, null when
   * no sane angle would do.
   */
  function angleFor(above: Lin, own: Lin): number | null {
    // y from x of `above · turn(θ) · own` is p·sin θ + q·cos θ.
    const p = above[3] * own[0] - above[1] * own[1];
    const q = above[1] * own[0] + above[3] * own[1];
    if (Math.abs(q) >= LEAN) return 0;
    if (Math.abs(p) < 1e-9) return null;
    // Along the turn the scene already has, so the two never cancel out.
    const sine = ((q < 0 ? -LEAN : LEAN) - q) / p;
    if (Math.abs(sine) > Math.sin((STEEPEST * Math.PI) / 180)) return null;
    return (Math.asin(sine) * 180) / Math.PI;
  }

  function lean() {
    for (const el of leant) {
      el.style.removeProperty("rotate");
      if (el instanceof SVGElement) el.style.removeProperty("translate");
    }
    leant = [];
    const zones = document.querySelectorAll<HTMLElement | SVGElement>(MARKED);
    if (zones.length === 0) return;
    // Each block of text under a mark, and whether any transform above it moves.
    const blocks = new Map<Block, boolean>();
    // The texts a whole drawing leans for.
    const standsFor = new Map<SVGSVGElement, SVGTextElement[]>();
    for (const zone of zones) {
      const moving = zone.style.transform.includes(MOVING.trim());
      const walker = document.createTreeWalker(zone, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!/\S/.test(node.nodeValue ?? "")) continue;
        const block = blockOf(node);
        // A block that turns by a property of its own is left to the scene.
        if (!block || block.style.rotate) continue;
        blocks.set(block, moving || (blocks.get(block) ?? false));
        const text = node.parentElement?.closest("text");
        if (block instanceof SVGSVGElement && text instanceof SVGTextElement)
          standsFor.set(block, [...(standsFor.get(block) ?? []), text]);
      }
      watch(zone);
    }
    for (const block of blocks.keys()) watch(block);
    const dpr = window.devicePixelRatio;
    const scaled = (m: Lin): Lin => [
      m[0] * dpr,
      m[1] * dpr,
      m[2] * dpr,
      m[3] * dpr,
    ];
    // Outer blocks first: a block inside a leaning one takes only what it
    // still lacks, so leans never pile up. Everything is read before anything
    // is written; `given` stands in for the leans not yet on the page.
    const given = new Map<Element, number>();
    const { ownOf, linDown, carryDown } = reader(given);
    const writes: (() => void)[] = [];
    const ordered = [...blocks.keys()].sort((a, b) => depthOf(a) - depthOf(b));
    for (const el of ordered) {
      const moving = blocks.get(el) === true;
      if (el instanceof HTMLElement) {
        const above = linDown(el.parentElement);
        const mine = ownOf(el);
        if (!above || !mine) continue;
        if (!moving) {
          // Layout puts a baseline on a whole pixel wherever the box itself
          // sits, so text is on the grid when the transforms around it only
          // move it by whole pixels and show it one to one (or two, or three).
          const carry = carryDown(el);
          if (
            carry &&
            offWhole(carry.k * dpr) < 2e-3 &&
            offWhole(carry.dy * dpr) < ON_GRID
          )
            continue;
        }
        const angle = angleFor(scaled(above), mine.lin);
        if (!angle) continue;
        given.set(el, angle);
        writes.push(() => el.style.setProperty("rotate", `${angle}deg`));
        leant.push(el);
        continue;
      }
      if (el instanceof SVGSVGElement) {
        // A whole drawing: what it does itself is its own transform and the
        // scale of its viewBox, read off where it lands on the screen.
        const above = linDown(el.parentElement);
        const lands = el.getScreenCTM();
        const det = above ? above[0] * above[3] - above[1] * above[2] : 0;
        if (!above || !lands || Math.abs(det) < 1e-12) continue;
        if (
          !moving &&
          (standsFor.get(el) ?? []).every((text) =>
            restsOnGrid(text, text.getScreenCTM()),
          )
        )
          continue;
        const mine = times(
          [above[3] / det, -above[1] / det, -above[2] / det, above[0] / det],
          [lands.a, lands.b, lands.c, lands.d],
        );
        const angle = angleFor(scaled(above), mine);
        if (!angle) continue;
        given.set(el, angle);
        writes.push(() => el.style.setProperty("rotate", `${angle}deg`));
        leant.push(el);
        continue;
      }
      // Its drawing leans as a whole already.
      let drawing = el.ownerSVGElement;
      while (drawing?.ownerSVGElement) drawing = drawing.ownerSVGElement;
      if (drawing && given.has(drawing)) continue;
      // Text in an SVG is placed wherever it is told to, so it is on the grid
      // only when its baseline happens to land on a whole pixel.
      const frame = el.parentNode;
      if (!(frame instanceof SVGGraphicsElement) || el.style.translate)
        continue;
      const outer = frame.getScreenCTM();
      const whole = el.getScreenCTM();
      if (
        !outer ||
        !whole ||
        Math.abs(outer.a * outer.d - outer.b * outer.c) < 1e-12
      )
        continue;
      // What the text element itself does, in the space it is placed in.
      const mine = outer.inverse().multiply(whole);
      if (!moving && restsOnGrid(el, whole)) continue;
      const angle = angleFor(scaled([outer.a, outer.b, outer.c, outer.d]), [
        mine.a,
        mine.b,
        mine.c,
        mine.d,
      ]);
      if (!angle) continue;
      // An SVG element turns about the corner of its drawing. A move brings
      // the turn to the middle of the text instead.
      const box = el.getBBox();
      const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
      const [px, py] = [
        mine.a * cx + mine.c * cy + mine.e,
        mine.b * cx + mine.d * cy + mine.f,
      ];
      const [cos, sin] = [turned(angle)[0], turned(angle)[1]];
      const [tx, ty] = [px - (px * cos - py * sin), py - (px * sin + py * cos)];
      writes.push(() => {
        el.style.setProperty("rotate", `${angle}deg`);
        el.style.setProperty("translate", `${tx}px ${ty}px`);
      });
      leant.push(el);
    }
    for (const write of writes) write();
  }

  const useFrameEffect =
    typeof window === "undefined" ? useEffect : useLayoutEffect;

  function useGlide() {
    // No dependencies: the lean follows whatever this frame laid out.
    useFrameEffect(lean);
    return glide;
  }

  const glide = (moving: boolean) => (moving ? MOVING : AT_REST);

  return useGlide;
})();

// Every timing in remocn is written in frames of a 30 fps timeline: a delay
// of 12, a rise over 20, a spring fed `fps`. Read straight from Remotion,
// those numbers mean something else in a 60 fps composition: a tween runs
// twice as fast, while a spring keeps its length, so a scene does not even
// speed up evenly.
//
// These two hooks stand in for Remotion's and answer on that 30 fps timeline
// whatever rate the composition runs at. At 60 fps the frame goes 0, 0.5, 1,
// 1.5: the scene lasts the same number of seconds and every frame in between
// is a new picture. At 30 fps they return exactly what Remotion does.
//
//   const frame = useSceneFrame();
//   const { fps, width } = useSceneConfig();
//
// What a component hands back to Remotion is still counted in the
// composition's own frames: `from` and `durationInFrames` of a `<Sequence>`,
// the length of a transition. `useCompositionFrames()` converts those.

/** The frame rate remocn timings are written in. */
const SCENE_FPS = 30;

/** `useCurrentFrame()` in 30 fps frames; fractional above 30 fps. */
function useSceneFrame(): number {
  const { fps } = useVideoConfig();
  return (useCurrentFrame() * SCENE_FPS) / fps;
}

/**
 * `useVideoConfig()` on the 30 fps timeline: `fps` is 30 and
 * `durationInFrames` counts 30 fps frames. Size and the rest are untouched.
 */
function useSceneConfig(): ReturnType<typeof useVideoConfig> {
  const config = useVideoConfig();
  return useMemo(
    () => ({
      ...config,
      fps: SCENE_FPS,
      durationInFrames: (config.durationInFrames * SCENE_FPS) / config.fps,
    }),
    [config],
  );
}

/**
 * Turns a count of 30 fps frames into the composition's own, for what
 * Remotion itself reads: `<Sequence from={frames(24)}>`. Whole frames only,
 * as Remotion requires.
 */
function useCompositionFrames(): (sceneFrames: number) => number {
  const { fps } = useVideoConfig();
  return useMemo(
    () => (sceneFrames: number) => Math.round((sceneFrames * fps) / SCENE_FPS),
    [fps],
  );
}

/**
 * The other way round: a count Remotion gives a component in the
 * composition's own frames, in 30 fps frames. A transition's presentation
 * gets its length that way (`presentationDurationInFrames`).
 */
function useSceneFrameCount(): (compositionFrames: number) => number {
  const { fps } = useVideoConfig();
  return useMemo(
    () => (compositionFrames: number) => (compositionFrames * SCENE_FPS) / fps,
    [fps],
  );
}

// A component's schedule, kept apart from its drawing: which elements the
// animation has (an entry, a word, a finale), when each starts and how long
// it runs. The schedule is a pure function of the props, so it can be read
// without rendering anything, and a `timing` prop can move, trim or stretch
// single elements without touching the code that draws them.
//
//   // timeline.ts, next to the component
//   export const titleTimeline = defineTimeline<TitleElementId, TitleProps>(
//     ({ words = WORDS }, { length }) =>
//       words.map((word, k) => ({
//         id: `word:${k}`,
//         lane: "Words",
//         label: word,
//         start: k * 8,
//         length: 8,
//         follows: k > 0 ? `word:${k - 1}` : undefined,
//         beats: { rise: 12 },
//       })),
//   );
//
//   // index.tsx
//   const tl = useTimeline(titleTimeline, props, length, timing);
//   const word = tl.get("word:0");
//   interpolate(t, [word.start, word.start + word.beat("rise")], [0, 1]);
//
// Every number is in frames of the 30 fps scene timeline, after `delay` and
// `speed`: those still apply to the whole animation, `timing` works inside it.
// Element ids are public API: a saved `timing` refers to them, so an id once
// shipped keeps its meaning.

/** One timed part of an animation, as its schedule lays it out. */
interface TimelineElement<Id extends string = string> {
  /** Stable name a `timing` override refers to: `entry:0`, `finale`. */
  id: Id;
  /** Row the element sits on in a timeline view. */
  lane: string;
  /** What the element shows, for people reading the timeline. */
  label: string;
  /** First frame of the element. */
  start: number;
  /** Frames until the next element of the lane takes over, or the end. */
  length: number;
  /**
   * The element this one comes after. When that element's end moves, this
   * one moves with it, keeping the gap between them.
   */
  follows?: Id;
  /**
   * Named frame counts inside the element, measured from its start: how long
   * a roll takes, when a second part begins. `stretch` scales them.
   */
  beats?: Record<string, number>;
}

/** A change to one element, made from outside the component. */
interface TimingOverride {
  /** New first frame. Wins over the shift from `follows`. */
  start?: number;
  /** New length, trimming or extending the element. Wins over `stretch`. */
  length?: number;
  /** Multiplies the length and every beat: 2 plays the element half as fast. */
  stretch?: number;
  /** Stops following: the element keeps its own start when the one before moves. */
  detach?: boolean;
}

/** Overrides by element id: the `timing` prop of a component. */
type Timing<Id extends string = string> = Partial<
  Record<Id, TimingOverride>
>;

/** A component's schedule: props and the scene length in, elements out. */
type Schedule<Id extends string, Props> = (
  props: Props,
  scene: { length: number },
) => TimelineElement<Id>[];

/** An element after `timing` has been applied. */
interface ResolvedElement<Id extends string = string>
  extends TimelineElement<Id> {
  /** `start + length`. */
  end: number;
  beats: Record<string, number>;
  /** A beat by name, stretched. Throws on a name the schedule didn't set. */
  beat(name: string): number;
  /**
   * 0 → 1 over the element, or over its first `beat` frames when a beat is
   * named. Clamped on both sides.
   */
  progress(frame: number, beat?: string): number;
}

interface ResolvedTimeline<Id extends string = string> {
  /** All elements, in the order the schedule returned them. */
  elements: ResolvedElement<Id>[];
  /** An element by id. Throws on an id the schedule didn't return. */
  get(id: Id): ResolvedElement<Id>;
  /** The elements of one lane, in order. */
  lane(name: string): ResolvedElement<Id>[];
}

/** Declares a schedule. Elements come back in time order. */
function defineTimeline<Id extends string, Props>(
  schedule: Schedule<Id, Props>,
): Schedule<Id, Props> {
  return schedule;
}

/** Applies `timing` to a schedule's elements and carries the `follows` chains. */
function resolve<Id extends string>(
  elements: TimelineElement<Id>[],
  timing: Timing<Id> = {},
): ResolvedTimeline<Id> {
  const byId = new Map<Id, TimelineElement<Id>>(elements.map((e) => [e.id, e]));
  const done = new Map<Id, ResolvedElement<Id>>();
  const visiting = new Set<Id>();

  const place = (element: TimelineElement<Id>): ResolvedElement<Id> => {
    const known = done.get(element.id);
    if (known) return known;
    if (visiting.has(element.id)) {
      throw new Error(`timeline: "${element.id}" follows itself`);
    }
    visiting.add(element.id);

    const override: TimingOverride = timing[element.id] ?? {};
    const stretch = override.stretch ?? 1;
    const beats: Record<string, number> = {};
    for (const [name, frames] of Object.entries(element.beats ?? {})) {
      beats[name] = frames * stretch;
    }

    let start = element.start;
    const leader = element.follows ? byId.get(element.follows) : undefined;
    if (leader && !override.detach) {
      // The leader's end moved by this much; this element moves as far.
      start += place(leader).end - (leader.start + leader.length);
    }
    if (override.start !== undefined) start = override.start;
    const length = override.length ?? element.length * stretch;

    const beat = (name: string) => {
      const frames = beats[name];
      if (frames === undefined) {
        throw new Error(`timeline: "${element.id}" has no beat "${name}"`);
      }
      return frames;
    };
    const resolved: ResolvedElement<Id> = {
      ...element,
      start,
      length,
      end: start + length,
      beats,
      beat,
      progress: (frame, name) => {
        const span = name === undefined ? length : beat(name);
        if (span <= 0) return frame >= start ? 1 : 0;
        return Math.min(1, Math.max(0, (frame - start) / span));
      },
    };
    visiting.delete(element.id);
    done.set(element.id, resolved);
    return resolved;
  };

  const all = elements.map(place);
  return {
    elements: all,
    get: (id) => {
      const element = done.get(id);
      if (!element) throw new Error(`timeline: no element "${id}"`);
      return element;
    },
    lane: (name) => all.filter((e) => e.lane === name),
  };
}

/**
 * The component side: runs the schedule and applies `timing`, once per
 * change of its inputs. `length` is the scene length the schedule fits into,
 * in the same frames the component counts.
 */
function useTimeline<Id extends string, Props>(
  schedule: Schedule<Id, Props>,
  props: Props,
  length: number,
  timing?: Timing<Id>,
): ResolvedTimeline<Id> {
  return useMemo(
    () => resolve(schedule(props, { length }), timing),
    [schedule, props, length, timing],
  );
}

// A highlight-reel title card: light bars streak in and park at the frame
// edges, the banner slices open with the title, the player slams in (the
// impact flashes and shakes the scene) with the role badge, the role label
// wipes in, the stat plate flashes on and wide bars sweep behind it all.
// Frames on the 30 fps scene timeline, after `delay` and `speed`. The ids
// are public: a saved `timing` prop refers to them.

type PlayOfTheGameElementId =
  | "bars"
  | "banner"
  | "player"
  | "badge"
  | "role"
  | "stat"
  | "sweep";

/** The scene starts this far into its choreography: frame 0 already moves. */
const PREROLL = 4;
const BARS_LEN = 12;
const BANNER_AT = 3;
const BANNER_LEN = 7;
const NAME_AT = 18;
const NAME_LEN = 5;
const GLYPH_AT = 20;
const ROLE_AT = 28;
const STAT_AT = 38;
const SWEEP_AT = 44;
const SWEEP_LEN = 18;

// `bars` streaks each parked bar in over `streak`, a few frames apart.
// `banner` slices the banner open over its length; the title slides in from
// `titleAt` over `title`. `player` slams the player in over its length,
// fading over `fade`; its end is the impact, which shakes the scene for
// `shake` frames. `badge` slams the role badge in, fading over `fade`.
// `role` wipes the role label in. `stat` brings the stat plate in over its
// length, flashing twice, with a smaller shake from `shakeAt` for `shake`
// frames. `sweep` passes the wide bars across.
const playOfTheGameTimeline = defineTimeline<
  PlayOfTheGameElementId,
  object
>((): TimelineElement<PlayOfTheGameElementId>[] => [
  {
    id: "bars",
    lane: "Bars",
    label: "Bars in",
    start: 0 - PREROLL,
    length: BARS_LEN,
    beats: { streak: BARS_LEN - 2 },
  },
  {
    id: "banner",
    lane: "Banner",
    label: "Banner",
    start: BANNER_AT - PREROLL,
    length: BANNER_LEN,
    beats: { titleAt: 2, title: 14 },
  },
  {
    id: "player",
    lane: "Player",
    label: "Slam",
    start: NAME_AT - PREROLL,
    length: NAME_LEN,
    beats: { fade: 2, shake: 11 },
  },
  {
    id: "badge",
    lane: "Badge",
    label: "Badge",
    start: GLYPH_AT - PREROLL,
    length: NAME_LEN,
    follows: "player",
    beats: { fade: 2 },
  },
  {
    id: "role",
    lane: "Player",
    label: "Role",
    start: ROLE_AT - PREROLL,
    length: 9,
    follows: "player",
  },
  {
    id: "stat",
    lane: "Stat",
    label: "Stat",
    start: STAT_AT - PREROLL,
    length: 12,
    follows: "role",
    beats: { shakeAt: 6, shake: 6 },
  },
  {
    id: "sweep",
    lane: "Bars",
    label: "Sweep",
    start: SWEEP_AT - PREROLL,
    length: SWEEP_LEN,
    follows: "stat",
  },
]);

const { fontFamily: saira } = loadFont("normal", {
  weights: ["500"],
  subsets: ["latin"],
});
// the italic face of the same family, for the title and stat
loadFont("italic", {
  weights: ["500"],
  subsets: ["latin"],
});
const manrope = loadManrope("normal", {
  weights: ["600"],
  subsets: ["latin"],
});

const REMOCN_R_PATH =
  "M 0.01 0.81 C 0.01 1.73, 0.36 2.79, 1.09 4.13 C 4.91 11.04, 13.45 17.16, 21.7 18.9 C 22.94 19.16, 23.18 19.16, 51.39 19.27 C 76.07 19.36, 80.02 19.4, 81.32 19.57 C 89.89 20.69, 96.2 24.68, 99.38 31.01 C 103.19 38.56, 102.53 50.1, 97.91 57.07 C 94.66 61.96, 89.68 64.99, 83.26 66 C 82.81 66.07, 70.18 66.83, 55.2 67.69 C 24.82 69.43, 27.03 69.23, 24.18 70.4 C 19.9 72.15, 14.84 75.7, 10.65 79.89 C 4.86 85.68, 1.3 91.91, 0.25 98.13 C 0.12 98.85, 0.08 103.13, 0.04 116.66 L 0 134.26 9.5 134.26 L 19 134.26 19.05 119.41 C 19.1 103.27, 19.08 103.82, 19.82 101.04 C 21.79 93.65, 27.86 88.75, 36.45 87.63 C 37.23 87.53, 39.41 87.5, 43.57 87.53 C 50.12 87.59, 50.75 87.65, 53.22 88.45 C 56.61 89.56, 59.67 91.86, 62.02 95.07 C 62.52 95.76, 69.35 103.85, 77.2 113.07 C 85.04 122.28, 91.63 130.04, 91.85 130.32 C 92.07 130.59, 92.5 131.34, 92.82 131.97 C 93.52 133.35, 94.11 133.93, 95.06 134.13 C 95.5 134.23, 98.97 134.26, 106.36 134.23 L 117.01 134.19 100.82 113.07 C 91.91 101.45, 84.52 91.78, 84.39 91.57 C 83.36 89.89, 83.66 87.53, 85.09 86 C 85.79 85.25, 86.36 84.94, 88.07 84.38 C 96.18 81.72, 104.15 76.62, 109.97 70.36 C 120.59 58.93, 124.06 44.32, 119.44 30.43 C 114.59 15.81, 101.93 4.02, 87.64 0.83 C 83.93 0.01, 88.09 0.08, 41.85 0.04 L 0.01 0 0.01 0.81 Z";

/** Full logo as on remocn.dev: R mark (0.76em tall, baseline-aligned) + "emocn" in Manrope 600. */
function RemocnLogo({ fontSize, color }: { fontSize: number; color: string }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "baseline",
        color,
        fontFamily: manrope.fontFamily,
        fontWeight: 600,
        fontSize,
        letterSpacing: "-0.025em",
        lineHeight: 1,
      }}
    >
      <svg
        viewBox="0 0 124.06 134.26"
        style={{ height: "0.76em", width: "auto" }}
        aria-hidden
      >
        <path fill="currentColor" d={REMOCN_R_PATH} />
      </svg>
      <span style={{ marginLeft: "0.04em" }}>emocn</span>
    </div>
  );
}

/** Role badge: a hexagon with two rank-up chevrons. */
function RoleGlyph({ size, color }: { size: number; color: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden>
      <path
        d="M50 5 L89 27.5 L89 72.5 L50 95 L11 72.5 L11 27.5 Z"
        fill="none"
        stroke={color}
        strokeWidth="6.5"
        strokeLinejoin="miter"
      />
      <path
        d="M29 55 L50 36 L71 55 M29 73 L50 54 L71 73"
        fill="none"
        stroke={color}
        strokeWidth="8"
        strokeLinecap="square"
      />
    </svg>
  );
}

interface PlayOfTheGameProps {
  /** The banner call that slices in first. */
  title?: string;
  /** Small role label under the player (the player is always the remocn logo). */
  role?: string;
  /** The highlight stat, flashed in on its own plate. */
  stat?: string;
  /** The part of the stat filled with the gradient. Must appear inside `stat`. */
  highlight?: string;
  /** Small markers: the role tick. */
  accent?: string;
  /** Color of the player and the role badge; overrides the theme ink. */
  ink?: string;
  background?: string;
  /** Typeface for the title, role and stat. Load it yourself; Saira by default. */
  fontFamily?: string;
  /** Replaces the remocn logo as the player. */
  logo?: React.ReactNode;
  /** Camera shake on impact, in px at 720p. */
  impact?: number;
  /** The hexagon role badge next to the player. */
  badge?: boolean;
  /** Size of the banner, player and stat, around the frame's center. */
  scale?: number;
  /** Frames to hold the first frame before anything moves. */
  delay?: number;
  theme?: "dark" | "light";
  speed?: number;
  /**
   * Moves, trims or stretches the bars, the banner, the player's slam, the
   * badge, the role, the stat plate and the sweep, by the ids in
   * `./timeline`. Frames on the scene timeline, after `delay` and `speed`.
   */
  timing?: Timing<PlayOfTheGameElementId>;
}

// Beat sheet (internal clock = frame + 4, 30fps, speed 1):
//   0–12   angled "swirl" light bars streak in from the left and park at the
//          frame edges
//   3–10   the angled banner slices open left to right behind a hot edge; the
//          title slides in inside it
//  18–23   the player (the logo) slams in from 1.5× with echoes; frame 23 is
//          the impact (white flash, shake); the role badge slams 2f later
//  28–36   role label wipes in under the player
//  38–45   the stat plate flashes twice, then holds with the gradient word
//  44–62   wide light bars sweep across behind everything; poster hold

const SLAM = Easing.bezier(0.12, 0.9, 0.25, 1);
const OUT = Easing.bezier(0.22, 1, 0.36, 1);
const INOUT = Easing.bezier(0.6, 0, 0.3, 1);
const CLAMP = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
} as const;

// gradients.sh "swirl": bg #07060a, [#ffe2c4, #ff9a4d, #d2456b, #3a1f6b].
const SWIRL = ["#FFE2C4", "#FF9A4D", "#D2456B", "#3A1F6B"] as const;
const BANNER = `linear-gradient(100deg, ${SWIRL[3]} 0%, ${SWIRL[2]} 34%, ${SWIRL[1]} 72%, #FFB676 100%)`;
const BAR = `linear-gradient(180deg, ${SWIRL[0]} 0%, ${SWIRL[1]} 30%, ${SWIRL[2]} 62%, ${SWIRL[3]} 100%)`;
const WORD = `linear-gradient(100deg, ${SWIRL[1]} 0%, #F06A5A 50%, ${SWIRL[2]} 100%)`;

const THEMES = {
  dark: {
    stage: "#08080A",
    ink: "#F3F2EF",
    dim: "#8A8990",
    plate: "#17161B",
    plateEdge: "#2A2830",
    plateInk: "#F3F2EF",
    flash: "#FFF4EA",
    word: WORD,
  },
  light: {
    stage: "#F5F4F0",
    ink: "#121214",
    dim: "#7E7D77",
    plate: "#121214",
    plateEdge: "#121214",
    plateInk: "#F3F2EF",
    flash: "#121214",
    word: WORD,
  },
} as const;

// Parked bars, as fractions of the width at mid-height.
const BARS = [
  { x: 0.03, w: 52, delay: 0 },
  { x: 0.082, w: 14, delay: 2 },
  { x: 0.108, w: 5, delay: 3 },
  { x: 0.885, w: 6, delay: 1 },
  { x: 0.91, w: 16, delay: 3 },
  { x: 0.965, w: 60, delay: 2 },
];
// Wide translucent bars for the late sweep.
const SWEEP = [
  { off: 0, w: 120, op: 1 },
  { off: 0.12, w: 26, op: 1 },
  { off: 0.2, w: 64, op: 1 },
  { off: 0.27, w: 8, op: 1 },
];

function ramp(t: number, from: number, len: number) {
  return interpolate(t, [from, from + len], [0, 1], CLAMP);
}

/** Decaying camera shake that starts at `at`, stepped per frame. */
function shake(t: number, at: number, len: number, amp: number) {
  const d = Math.floor(t - at);
  if (d < 0 || d >= len) return { x: 0, y: 0 };
  const k = (1 - d / len) ** 2;
  return {
    x: amp * k * Math.sin(d * 2.4 + 0.6),
    y: amp * 0.6 * k * Math.cos(d * 3.1 + 0.3),
  };
}

/** The foreground at `scale`, around the frame's center; nothing extra at 1. */
function ScaleLayer({
  scale,
  children,
}: {
  scale: number;
  children: React.ReactNode;
}) {
  if (scale === 1) return children;
  return (
    <AbsoluteFill style={{ transform: `scale(${scale})` }}>
      {children}
    </AbsoluteFill>
  );
}

function PlayOfTheGameBase(props: PlayOfTheGameProps) {
  const {
    title = "Play of the game",
    role = "Solo builder",
    stat = "Shipped in 6 hours",
    highlight = "6 hours",
    accent = "#3B5BFD",
    ink,
    background,
    fontFamily = saira,
    logo,
    impact = 14,
    badge = true,
    scale = 1,
    delay = 0,
    theme = "dark",
    speed = 1,
    timing,
  } = props;
  const glide = useGlide();
  const t = Math.max(0, useSceneFrame() - delay) * speed + PREROLL;
  const { width: W, height: H, durationInFrames } = useSceneConfig();
  const tl = useTimeline(
    playOfTheGameTimeline,
    props,
    durationInFrames * speed,
    timing,
  );
  // The schedule counts scene frames; `t` runs `PREROLL` ahead of them.
  const barsEl = tl.get("bars");
  const bannerEl = tl.get("banner");
  const player = tl.get("player");
  const badgeEl = tl.get("badge");
  const roleEl = tl.get("role");
  const statEl = tl.get("stat");
  const sweepEl = tl.get("sweep");
  const BARS_AT = barsEl.start + PREROLL;
  const BANNER_AT = bannerEl.start + PREROLL;
  const NAME_AT = player.start + PREROLL;
  const GLYPH_AT = badgeEl.start + PREROLL;
  const ROLE_AT = roleEl.start + PREROLL;
  const STAT_AT = statEl.start + PREROLL;
  const SWEEP_AT = sweepEl.start + PREROLL;
  const c = THEMES[theme];
  const fg = ink ?? c.ink;
  const stage =
    background === "transparent" ? "transparent" : (background ?? c.stage);
  const u = Math.min(W / 1280, H / 720);

  const SLANT = Math.tan((14 * Math.PI) / 180);
  /** Full-height slanted bar centred on x at mid-height. */
  const barPoly = (x: number, w: number) => {
    const l = (H / 2) * SLANT;
    return `polygon(${x - w / 2 + l}px 0, ${x + w / 2 + l}px 0, ${x + w / 2 - l}px ${H}px, ${x - w / 2 - l}px ${H}px)`;
  };

  // ── Impact ────────────────────────────────────────────────────────────────
  const hitAt = NAME_AT + player.length;
  const sh = shake(t, hitAt, player.beat("shake"), impact * u);
  const sh2 = shake(
    t,
    STAT_AT + statEl.beat("shakeAt"),
    statEl.beat("shake"),
    5 * u * (impact / 14),
  );
  const flash = t >= hitAt && t < hitAt + speed ? 1 : 0;

  // ── Banner ────────────────────────────────────────────────────────────────
  const banH = 128 * u;
  const banW = 0.8 * W;
  const banX = (W - banW) / 2;
  const banY = 0.12 * H;
  const banLean = banH * SLANT;
  const banP = OUT(ramp(t, BANNER_AT, bannerEl.length));
  const titleP = OUT(
    ramp(t, BANNER_AT + bannerEl.beat("titleAt"), bannerEl.beat("title")),
  );
  const banEdge = banX - banLean + banP * (banW + 2 * banLean);
  const banTitleFs = 94 * u;

  // ── Player row ────────────────────────────────────────────────────────────
  const logoFs = 204 * u;
  const rowCy = 0.465 * H;
  const glyphSize = 150 * u;
  const nameScale = (d: number) =>
    1.5 - 0.5 * SLAM(ramp(d, NAME_AT, player.length));
  const glyphP = SLAM(ramp(t, GLYPH_AT, badgeEl.length));
  const roleP = OUT(ramp(t, ROLE_AT, roleEl.length));

  // ── Stat plate ────────────────────────────────────────────────────────────
  const statFs = 64 * u;
  const plateH = 108 * u;
  const plateY = 0.8 * H;
  const sd = t - STAT_AT;
  const blink =
    sd < 0
      ? "off"
      : sd < 2
        ? "flash"
        : sd < 4
          ? "off"
          : sd < 6
            ? "flash"
            : "on";
  const statP = OUT(ramp(t, STAT_AT, statEl.length));
  const hiAt = stat.toLowerCase().indexOf(highlight.toLowerCase());
  const before = hiAt >= 0 ? stat.slice(0, hiAt) : stat;
  const hi = hiAt >= 0 ? stat.slice(hiAt, hiAt + highlight.length) : "";
  const after = hiAt >= 0 ? stat.slice(hiAt + highlight.length) : "";
  const plateW = Math.min(0.8 * W, (stat.length * 0.62 + 2.6) * statFs);
  const plateLean = plateH * SLANT;

  const sweep = INOUT(ramp(t, SWEEP_AT, sweepEl.length));
  const shaking = sh.x !== 0 || sh.y !== 0 || sh2.x !== 0 || sh2.y !== 0;

  return (
    <AbsoluteFill style={{ background: stage, overflow: "hidden" }}>
      <div
        style={{
          position: "absolute",
          inset: 0,
          // The tail of a shake is a fraction of a pixel, which would land
          // the text a whole pixel off for a frame.
          transform: `translate(${sh.x + sh2.x}px, ${sh.y + sh2.y}px)${glide(shaking)}`,
        }}
      >
        {/* Late sweep: wide light bars pass behind everything. */}
        {sweep > 0 && sweep < 1
          ? SWEEP.map((b) => {
              const x = interpolate(
                sweep,
                [0, 1],
                [-0.25 * W - b.off * W, 1.3 * W - b.off * W],
              );
              return (
                <div
                  key={b.off}
                  style={{
                    position: "absolute",
                    inset: 0,
                    clipPath: barPoly(x, b.w * u),
                    background: BAR,
                    opacity: b.op,
                  }}
                />
              );
            })
          : null}

        {/* Parked bars at the frame edges, streaking in at the start. */}
        {BARS.map((b) => {
          const p = OUT(ramp(t, BARS_AT + b.delay, barsEl.beat("streak")));
          const x = interpolate(p, [0, 1], [-0.3 * W, b.x * W]);
          return (
            <div
              key={b.x}
              style={{
                position: "absolute",
                inset: 0,
                clipPath: barPoly(x, b.w * u * (1 + 1.4 * (1 - p))),
                background: BAR,
                opacity: p > 0 ? 1 : 0,
              }}
            />
          );
        })}

        <ScaleLayer scale={scale}>
          {/* Banner: slices open behind a hot edge. */}
          {banP > 0 ? (
            <div
              style={{
                position: "absolute",
                left: 0,
                top: banY,
                width: W,
                height: banH,
                clipPath: `polygon(${banX + banLean}px 0, ${Math.min(banEdge + banLean, banX + banW + banLean)}px 0, ${Math.min(banEdge - banLean, banX + banW - banLean)}px 100%, ${banX - banLean}px 100%)`,
              }}
            >
              <div
                style={{ position: "absolute", inset: 0, background: BANNER }}
              />
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  width: W,
                  top: 0,
                  height: banH,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transform: `translateX(${(1 - titleP) * -60 * u}px)`,
                  opacity: titleP,
                  fontFamily,
                  fontStyle: "italic",
                  fontWeight: 500,
                  fontSize: banTitleFs,
                  lineHeight: 1,
                  letterSpacing: "-0.01em",
                  textTransform: "uppercase",
                  color: "#FFFFFF",
                  whiteSpace: "nowrap",
                  paddingTop: 4 * u,
                }}
              >
                {title}
              </div>
              {banP < 1 ? (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    clipPath: `polygon(${banEdge + banLean - 18 * u}px 0, ${banEdge + banLean}px 0, ${banEdge - banLean}px 100%, ${banEdge - banLean - 18 * u}px 100%)`,
                    background: SWIRL[0],
                  }}
                />
              ) : null}
            </div>
          ) : null}

          {/* Player row: role badge + the logo. */}
          <div
            style={{
              position: "absolute",
              left: 0,
              width: W,
              top: rowCy - logoFs * 0.5,
              height: logoFs,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 40 * u,
            }}
          >
            {badge ? (
              <div
                style={{
                  width: glyphSize,
                  height: glyphSize,
                  opacity: ramp(t, GLYPH_AT, badgeEl.beat("fade")),
                  transform: `rotate(${(1 - glyphP) * -40}deg) scale(${1.4 - 0.4 * glyphP})`,
                }}
              >
                <RoleGlyph size={glyphSize} color={fg} />
              </div>
            ) : null}
            <div style={{ position: "relative" }}>
              {[4, 2, 0].map((lag) => {
                const ghost = lag > 0;
                if (ghost && t >= hitAt + lag) return null;
                const tt = t - lag;
                const op =
                  ramp(tt, NAME_AT, player.beat("fade")) *
                  (ghost ? 0.2 / lag : 1);
                return (
                  <div
                    key={lag}
                    style={{
                      position: ghost ? "absolute" : "relative",
                      left: 0,
                      top: 0,
                      // Once the hit shakes the scene, the shake's tilt
                      // covers the slam: one tilt per chain.
                      transform: `scale(${nameScale(tt)})${glide(
                        !shaking &&
                          (nameScale(tt + speed) !== nameScale(tt) ||
                            nameScale(tt - speed) !== nameScale(tt)),
                      )}`,
                      opacity: op,
                      paddingTop: logoFs * 0.04,
                    }}
                  >
                    {logo ?? <RemocnLogo fontSize={logoFs} color={fg} />}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Role label under the player. */}
          {roleP > 0 ? (
            <div
              style={{
                position: "absolute",
                left: 0,
                width: W,
                top: rowCy + logoFs * 0.5,
                display: "flex",
                justifyContent: "center",
                alignItems: "center",
                gap: 14 * u,
                clipPath: `inset(-30% ${50 - 50 * roleP}% -30% ${50 - 50 * roleP}%)`,
                fontFamily,
                fontWeight: 500,
                fontSize: 22 * u,
                letterSpacing: "0.3em",
                textTransform: "uppercase",
                color: c.dim,
              }}
            >
              <div
                style={{
                  width: 26 * u,
                  height: 5 * u,
                  background: accent,
                  transform: "skewX(-14deg)",
                }}
              />
              {role}
              <div
                style={{
                  width: 26 * u,
                  height: 5 * u,
                  background: accent,
                  transform: "skewX(-14deg)",
                }}
              />
            </div>
          ) : null}

          {/* Stat plate: two flashes, then holds. */}
          {blink !== "off" ? (
            <div
              style={{
                position: "absolute",
                left: (W - plateW) / 2,
                top: plateY - plateH / 2,
                width: plateW,
                height: plateH,
                clipPath: `polygon(${plateLean}px 0, 100% 0, calc(100% - ${plateLean}px) 100%, 0 100%)`,
                background: blink === "flash" ? c.flash : c.plate,
                boxShadow: `inset 0 0 0 ${2 * u}px ${c.plateEdge}`,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "baseline",
                  transform: `translateX(${(1 - statP) * 30 * u}px)`,
                  fontFamily,
                  fontStyle: "italic",
                  fontWeight: 500,
                  fontSize: statFs,
                  lineHeight: 1,
                  letterSpacing: "0.01em",
                  textTransform: "uppercase",
                  color: blink === "flash" ? c.stage : c.plateInk,
                  whiteSpace: "pre",
                  paddingTop: 3 * u,
                }}
              >
                <span>{before}</span>
                <span
                  style={{
                    backgroundImage: blink === "flash" ? undefined : c.word,
                    WebkitBackgroundClip:
                      blink === "flash" ? undefined : "text",
                    backgroundClip: blink === "flash" ? undefined : "text",
                    color: blink === "flash" ? c.stage : "transparent",
                    paddingRight: 4 * u,
                  }}
                >
                  {hi}
                </span>
                <span>{after}</span>
              </div>
            </div>
          ) : null}
        </ScaleLayer>
      </div>

      {/* Impact flash. */}
      {flash > 0 ? (
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: theme === "dark" ? "#FFFFFF" : SWIRL[0],
            opacity: 0.9 * flash,
          }}
        />
      ) : null}
    </AbsoluteFill>
  );
}

const elementSchema = {
  ...Interactive.baseSchema,
  theme: {
    type: "enum",
    default: "dark",
    variants: {
      dark: {},
      light: {},
    },
    description: "Theme",
  },
  title: {
    type: "text-content",
    default: "Play of the game",
    description: "Title",
  },
  role: {
    type: "text-content",
    default: "Solo builder",
    description: "Role",
  },
  stat: {
    type: "text-content",
    default: "Shipped in 6 hours",
    description: "Stat",
  },
  highlight: {
    type: "text-content",
    default: "6 hours",
    description: "Highlight",
  },
  impact: {
    type: "number",
    default: 14,
    min: 0,
    max: 40,
    step: 1,
    description: "Impact shake",
    hiddenFromList: false,
  },
  badge: {
    type: "boolean",
    default: true,
    description: "Role badge",
  },
  accent: {
    type: "color",
    default: "#3B5BFD",
    description: "Accent",
  },
  fontFamily: {
    type: "font-family",
    default: "Saira",
    description: "Font",
  },
  ink: {
    type: "color",
    default: undefined,
    description: "Text color",
  },
  background: {
    type: "color",
    default: undefined,
    description: "Background",
  },
  scale: {
    type: "number",
    default: 1,
    min: 0.5,
    max: 1.5,
    step: 0.05,
    description: "Scale",
    hiddenFromList: false,
  },
  delay: {
    type: "number",
    default: 0,
    min: 0,
    max: 60,
    step: 1,
    description: "Delay (frames)",
    hiddenFromList: false,
  },
  speed: {
    type: "number",
    default: 1,
    min: 0.25,
    max: 4,
    step: 0.25,
    description: "Speed",
    hiddenFromList: false,
  },
  ...Interactive.transformSchema,
} as const satisfies InteractivitySchema;

const ELEMENT_PROP_KEYS = new Set(["theme","logo","title","role","stat","highlight","impact","badge","accent","fontFamily","ink","background","scale","delay","speed"]);

const ELEMENT_PROP_DEFAULTS: Record<string, unknown> = {
  theme: "dark",
  title: "Play of the game",
  role: "Solo builder",
  stat: "Shipped in 6 hours",
  highlight: "6 hours",
  impact: 14,
  badge: true,
  accent: "#3B5BFD",
  fontFamily: "Saira",
  scale: 1,
  delay: 0,
  speed: 1,
};

type PlayOfTheGameElementProps = InteractiveBaseProps &
  InteractiveTransformProps &
  ComponentProps<typeof PlayOfTheGameBase>;

const PlayOfTheGameInner = forwardRef<
  HTMLDivElement,
  PlayOfTheGameElementProps & { readonly controls: SequenceControls | undefined }
>(({ controls, name, style, ...rest }, ref) => {
  const outlineRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(ref, () => outlineRef.current as HTMLDivElement, []);
  const componentProps: Record<string, unknown> = { ...ELEMENT_PROP_DEFAULTS };
  const sequenceProps: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (ELEMENT_PROP_KEYS.has(key)) {
      if (value !== undefined) componentProps[key] = value;
    } else {
      sequenceProps[key] = value;
    }
  }
  return (
    <Sequence
      layout="none"
      {...sequenceProps}
      controls={controls}
      name={name ?? "<PlayOfTheGame>"}
      outlineRef={outlineRef}
    >
      <div
        ref={outlineRef}
        style={{
          position: "relative",
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          ...style,
        }}
      >
        <PlayOfTheGameBase
          {...(componentProps as unknown as ComponentProps<typeof PlayOfTheGameBase>)}
        />
      </div>
    </Sequence>
  );
});

export const PlayOfTheGame = Interactive.withSchema({
  Component: PlayOfTheGameInner,
  componentName: "<PlayOfTheGame>",
  componentIdentity: null,
  schema: elementSchema,
  supportsEffects: false,
});
