import { Application, Container, FillGradient, Graphics, ParticleContainer, Sprite as PixiSprite, Text as PixiText, Filter, ColorSource, } from "pixi.js";
import { stage } from "../Stage";
import { AppearanceComponent, FilledBox, FilledCircle, FilledPolygon, FilledRoundedBox, JLGradient, JLOffset, JLRect, MAX_Z_INDEX, MIN_Z_INDEX, ParticleComponent, TextSprite, ZIndex } from "../Components/Appearance";
import { RigidBodyComponent, BoxBody, CircleBody, PolygonBody } from "../Components/RigidBody";
import { CameraService } from "../Services/Camera";
import { Sprite } from "../Services/ImageLibrary";
import { CircleShape, JointType, PhysicsShape, PhysicsWorld, Vec2 } from "../Systems/Physics";
import { FilterComponent } from "../Components/FilterComponent"

/** The location of a sprite */
export enum SpriteLocation { WORLD, HUD, OVERLAY, BACKGROUND, FOREGROUND };

/** How a sprite sits with respect to a clip rectangle */
enum Where { INSIDE, CROSSING, OUTSIDE }

/** A clip rectangle, in screen pixels */
type PixelRect = { x: number, y: number, w: number, h: number };

/** The smallest axis-aligned box, in screen pixels, that holds a sprite */
type PixelBounds = { minX: number, minY: number, maxX: number, maxY: number };

/** A container whose mask is a rectangle, used to clip the sprites inside it */
class ClipGroup {
  /** The container that holds the clipped sprites (and the mask itself) */
  readonly container = new Container();

  /** The rectangle that is the mask */
  private readonly mask = new Graphics();

  /** The rectangle that the mask currently covers */
  public rect: PixelRect = { x: 0, y: 0, w: 0, h: 0 };

  /** Make the group's mask cover a rectangle */
  public cover(rect: PixelRect) {
    this.rect = rect;
    this.mask.clear().rect(rect.x, rect.y, rect.w, rect.h).fill(0xffffff);
    this.container.addChild(this.mask);
    this.container.mask = this.mask;
  }

  /** Does the group's mask cover exactly this rectangle? */
  public covers(rect: PixelRect) {
    let r = this.rect;
    return r.x === rect.x && r.y === rect.y && r.w === rect.w && r.h === rect.h;
  }

  /** Forget the sprites (and the mask) so that the group can be reused */
  public empty() { this.container.removeChildren(); }
}

/**
 * FilterableContainer holds a container of renderable Pixi objects and a
 * collection of filters that might be applied to the whole container
 */
class FilterableContainer {
  /** A container for holding Pixi Graphics/Sprites/Text/etc */
  readonly container: Container = new Container();

  /** A set of filters that may be applied to the container */
  private filters: FilterComponent[] = [];

  /** Clip groups made so far; the first `clipsUsed` are in use this frame */
  private clipGroups: ClipGroup[] = [];

  /** How many of `clipGroups` have been used since the last clear */
  private clipsUsed = 0;

  /**
   * The clip group that the most recently added sprite went into, or
   * undefined if that sprite was not clipped.  Consecutive sprites with the
   * same clip share a group, so the order of drawing never changes.
   */
  private openGroup?: ClipGroup;

  /**
   * Add a filter to this container
   *
   * @param filter The filter to add
   */
  public addFilter(filter: FilterComponent) { this.filters.push(filter); }

  /** Clear all the containers at the beginning of a render step */
  public clearForRendering() {
    this.container.removeChildren();
    this.container.filters = [];
    for (let g of this.clipGroups) g.empty();
    this.clipsUsed = 0;
    this.openGroup = undefined;
  }

  /**
   * Add a sprite on top of what is already in the container
   *
   * A sprite that is entirely outside the clip rectangle is not drawn at all.
   * One that is entirely inside it needs no mask, so it is drawn like any
   * other sprite.  Only a sprite that crosses the edge of the rectangle goes
   * through a mask, which is much more work for the graphics hardware.
   *
   * @param graphic The sprite to add
   * @param clip    If given, only the part of the sprite inside this
   *                rectangle is drawn
   */
  public add(graphic: Graphics | PixiSprite | PixiText | ParticleContainer, clip?: PixelRect) {
    if (clip) {
      // A particle container's bounds are not worth asking for, and it is rarely clipped, so it is
      // always treated as crossing the edge: it goes through the mask, even if it is entirely inside
      let where = graphic instanceof ParticleContainer ? Where.CROSSING : this.whereIs(graphic.getBounds(), clip);
      if (where === Where.OUTSIDE) return;
      if (where === Where.CROSSING) {
        if (!this.openGroup || !this.openGroup.covers(clip)) {
          if (this.clipsUsed === this.clipGroups.length) this.clipGroups.push(new ClipGroup());
          this.openGroup = this.clipGroups[this.clipsUsed++];
          this.openGroup.cover(clip);
          this.container.addChild(this.openGroup.container);
        }
        this.openGroup.container.addChild(graphic);
        return;
      }
      // Inside: keep the drawing order by joining the open group, if it has
      // this same clip (the mask can't hurt a sprite that is inside it)
      if (this.openGroup && this.openGroup.covers(clip)) {
        this.openGroup.container.addChild(graphic);
        return;
      }
    }
    this.openGroup = undefined;
    this.container.addChild(graphic);
  }

  /**
   * Work out how a sprite sits with respect to a rectangle
   *
   * @param b     The sprite's bounds on the screen, in pixels
   * @param clip  The rectangle, in screen pixels
   */
  private whereIs(b: PixelBounds, clip: PixelRect) {
    if (b.maxX <= clip.x || b.minX >= clip.x + clip.w || b.maxY <= clip.y || b.minY >= clip.y + clip.h) return Where.OUTSIDE;
    if (b.minX >= clip.x && b.maxX <= clip.x + clip.w && b.minY >= clip.y && b.maxY <= clip.y + clip.h) return Where.INSIDE;
    return Where.CROSSING;
  }

  /**
   * Attach any filters that prerender
   *
   * @param elapsedMs The time since the last call to attachFilters
   */
  public attachFilters(elapsedMs: number) {
    let filters = [] as Filter[];
    // [mfs] Rewrite in a functional style
    for (let f of this.filters)
      if (f.preRender(elapsedMs))
        for (let fl of f.getFilters())
          filters.push(fl);
    this.container.filters = filters;
  }

  /** Reset all state */
  public reset() {
    this.clearForRendering();
    this.filters = [];
  }
}

/**
 * FilterableContainerSet has a set of containers for organizing renderables by
 * their Z plane, along with an additional super-container and filters.
 */
class FilterableContainerSet {
  /** One container/filter pair per Z plane (see `MIN_Z_INDEX`/`MAX_Z_INDEX`) */
  private zContainers: FilterableContainer[];

  /** One more container/filter pair, that can hold all of the Z containers */
  private metaContainer: FilterableContainer;

  /** Construct a FilterableContainerSet by initializing all the containers */
  constructor() {
    this.metaContainer = new FilterableContainer();
    this.zContainers = Array.from({ length: MAX_Z_INDEX - MIN_Z_INDEX + 1 }, () => new FilterableContainer());
  }

  /** Clear all the containers at the beginning of a render step */
  public clearForRendering() {
    for (let c of this.zContainers) c.clearForRendering()
    this.metaContainer.clearForRendering();
  }

  /**
   * Add this container set to the renderer, respecting the Z ordering
   *
   * @param pixiStage The renderer's main container
   * @param elapsedMs The time since the last render
   */
  public addToStage(pixiStage: Container, elapsedMs: number) {
    for (let c of this.zContainers) {
      // Attach any z-scoped filters, then add the container
      c.attachFilters(elapsedMs);
      this.metaContainer.container.addChild(c.container);
    }
    // Attach any top-level filters, then add the container
    this.metaContainer.attachFilters(elapsedMs);
    pixiStage.addChild(this.metaContainer.container);
  }

  /**
   * Add a graphic to this FilterableContainerSet, at the appropriate Z index
   *
   * @param asset The Pixi Graphic/Sprite to add to the container
   * @param z     The Z index of the graphic to add
   * @param clip  If given, only the part of the graphic inside this rectangle
   *              (in screen pixels) is drawn
   */
  public addChild(graphic: Graphics | PixiSprite | PixiText | ParticleContainer, z: ZIndex, clip?: PixelRect) {
    this.zContainers[z - MIN_Z_INDEX].add(graphic, clip);
  }

  /**
   * Add a filter to one of the z indices.
   *
   * @param filter The filter to add
   * @param z      The z index on which to add the filter
   */
  public addZFilter(filter: FilterComponent, z: ZIndex) {
    this.zContainers[z - MIN_Z_INDEX].addFilter(filter);
  }

  /**
   * Add a filter to the whole container
   *
   * @param filter The filter to add
   */
  public addFilter(filter: FilterComponent) {
    this.metaContainer.addFilter(filter);
  }

  /** Reset all state when the stage transitions to a new builder */
  public reset() {
    this.zContainers.forEach(c => c.reset());
    this.metaContainer.reset();
  }
}

/**
 * Turn a vector by an angle.  The screen's y axis points down, so a positive
 * angle turns clockwise, the same way Pixi (and `body.rotation`) does.
 *
 * @param v      The vector, as meters to the right (`dx`) and downward (`dy`)
 * @param angle  How far to turn it, in radians
 *
 * @returns The turned vector
 */
function turnVector(v: { dx: number, dy: number }, angle: number) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return { dx: v.dx * c - v.dy * s, dy: v.dx * s + v.dy * c };
}

/**
 * RenderDevice is a wrapper around the PIXI Application object.  It initializes
 * the render loop, which fires at a regular interval to tell the game to
 * advance the simulation by some number of milliseconds.  Doing this many times
 * per second is what makes our game work :)
 *
 * TODO: Pixi prefers when sprites are not removed and re-added to containers on
 *       each tick.  It also has features like "interaction" that can be
 *       disabled.  There's a fair bit of optimization opportunity.
 */
export class RendererDevice {
  /** The pixi application object is responsible for drawing onto a canvas */
  public pixi: Application;

  /**
   * All of the world sprites that will be rendered as part of the currently
   * in-progress render
   */
  private worldContainers: FilterableContainerSet;

  /** The Graphics object that the debug view draws every joint on */
  private jointDebug = new Graphics();

  /** A container for all of the foreground parallax images */
  private foregroundContainer: FilterableContainer;

  /** A container for all of the background parallax images */
  private backgroundContainer: FilterableContainer;

  /**
   * All of the HUD sprites that will be rendered as part of the currently
   * in-progress render
   */
  private hudContainers: FilterableContainerSet;

  /**
   * All of the overlay sprites that will be rendered as part of the currently
   * in-progress render
   */
  private overlayContainers: FilterableContainerSet;

  /**
   * debugContainer holds outlines for sprites that will be rendered during
   * the currently in-progress render, but only if we are in debug mode.
   */
  private debug?: Container;

  /** Are hitbox/debug outlines currently being drawn? */
  public get debugVisible() { return this.debug !== undefined; }

  /**
   * Turn hitbox/debug outline rendering on or off at runtime.
   *
   * NB: When `Config.hitBoxes` is false, this doesn't turn debug boxes on.  It
   * just gives a way to show/hide the boxes when `Config.hitBoxes` is true.
   */
  public setDebugVisible(visible: boolean) {
    if (visible === this.debugVisible) return;
    if (visible) {
      this.debug = new Container();
    } else {
      this.pixi.stage.removeChild(this.debug!);
      this.debug = undefined;
    }
  }

  /** The "time" in milliseconds, where 0 is when the game started */
  private elapsed = 0;

  /**
   * The "time" in milliseconds, where 0 is when the game started.  Unlike
   * `Scene.timer`/`TimedEvent` (which only advance while their own scene is
   * actually being stepped), this keeps ticking every render frame no matter
   * what's currently showing.
   */
  public get now() { return this.elapsed; }

  /** The most recently-taken screenshot */
  public get mostRecentScreenShot() { return this._mostRecentScreenShot; }

  /** The most recently-taken screenshot */
  public set mostRecentScreenShot(s: PixiSprite | undefined) {
    this._mostRecentScreenShot?.destroy(true);
    this._mostRecentScreenShot = s;
  }

  /** The most recently-taken screenshot */
  private _mostRecentScreenShot?: PixiSprite;

  /** Is someone requesting that a new screenshot be taken? */
  public screenshotRequested = false;

  /** FilterComponents to attach to the whole renderer */
  private filters: FilterComponent[] = [];

  /**
   * Reset the renderer's container state when the stage transitions to a new
   * builder
   */
  public reset() {
    this.worldContainers.reset();
    this.foregroundContainer.reset();
    this.backgroundContainer.reset();
    this.hudContainers.reset();
    this.overlayContainers.reset();
    this.filters = [];
  }

  /**
   * Reset the renderer's overlay container state
   *
   * @internal
   */
  public resetOverlay() { this.overlayContainers.reset(); }

  /**
   * Initialize the renderer.
   *
   * @param screenWidth   The width of the screen
   * @param screenHeight  The height of the screen
   * @param domId         The ID of the DOM element into which we will render
   * @param debugMode     True if debug outlines should be drawn
    *
    * @internal
   */
  constructor(private screenWidth: number, private screenHeight: number, private domId: string, debugMode: boolean) {
    // Create the Application object.  Pixi v8 requires an async `init()` call
    // before the renderer is usable, so the real setup happens in
    // `initialize()`, which must be awaited before this device is used.
    this.pixi = new Application();

    // Set up the containers we will use when rendering
    this.backgroundContainer = new FilterableContainer();
    this.worldContainers = new FilterableContainerSet();
    this.foregroundContainer = new FilterableContainer();
    this.hudContainers = new FilterableContainerSet();
    this.overlayContainers = new FilterableContainerSet();
    if (debugMode) this.debug = new Container();
  }

  /**
   * Finish initializing the Pixi Application and attach it to the DOM.  This
   * must be awaited before the renderer is used.
    *
    * @internal
   */
  public async initialize() {
    await this.pixi.init({ width: this.screenWidth, height: this.screenHeight, antialias: false, resolution: window.devicePixelRatio, autoDensity: true });
    document.getElementById(this.domId)!.appendChild(this.pixi.canvas);
  }

  /**
   * Change the size of the canvas, because the window changed size.  The
   * canvas is drawn with one real pixel per screen pixel (or more, on a
   * high-density display), so the game stays sharp at any size.
   *
   * @param screenWidth   The new width of the screen
   * @param screenHeight  The new height of the screen
   */
  public resize(screenWidth: number, screenHeight: number) {
    this.screenWidth = screenWidth;
    this.screenHeight = screenHeight;
    this.pixi.renderer.resize(screenWidth, screenHeight);
  }

  /**
   * Start the render loop, which will cause the game simulation to start
   * running.
    *
    * @internal
   */
  public startRenderLoop() {
    this.pixi.ticker.add(() => {
      // Remove all state from the renderer
      this.pixi.stage.removeChildren();
      this.worldContainers.clearForRendering();
      this.foregroundContainer.clearForRendering();
      this.backgroundContainer.clearForRendering();
      this.hudContainers.clearForRendering();
      this.overlayContainers.clearForRendering();
      this.debug?.removeChildren();
      this.pixi.stage.filters = [];

      // Advance either the overlay or the world
      let x = this.pixi.ticker.elapsedMS;
      this.elapsed += x;
      // Gamepads are polled unconditionally, every tick, regardless of
      // whether the overlay, world, or HUD is what's currently active --
      // see `Stage.pollGamepads` for why.
      stage.pollGamepads();
      stage.renderOverlay(x);
      this.overlayContainers.addToStage(this.pixi.stage, x);
      stage.renderWorld(x);
      // NB: We manually add the foreground and background containers to the
      // stage
      this.backgroundContainer.attachFilters(x);
      this.pixi.stage.addChild(this.backgroundContainer.container);
      this.worldContainers.addToStage(this.pixi.stage, x);
      this.foregroundContainer.attachFilters(x);
      this.pixi.stage.addChild(this.foregroundContainer.container);

      // Grab a screenshot (pre HUD) if we don't have one yet
      if (this.screenshotRequested) {
        this.screenshotRequested = false;
        this.mostRecentScreenShot = new PixiSprite(this.pixi.renderer.generateTexture({ target: this.pixi.stage, resolution: 1, frame: this.pixi.renderer.screen, textureSourceOptions: { scaleMode: 'linear' } }));
      }

      // Advance the HUD and render it
      stage.renderHud(x);
      this.hudContainers.addToStage(this.pixi.stage, x);

      // Render the debug container?
      if (this.debug) this.pixi.stage.addChild(this.debug);

      // Top-level filters?
      let topLevelFilters: Filter[] = [];
      for (let c of this.filters) {
        if (c.preRender(x))
          for (let f of c.getFilters())
            topLevelFilters.push(f);
      }
      this.pixi.stage.filters = topLevelFilters;
    });
  }

  /**
   * Set the background color of the next frame.  Accepts any PIXI
   * `ColorSource`, but we only use CSS hex strings.
   *
   * @param color The new background color, as a CSS hex string (e.g. "#ff0000")
    *
    * @internal
   */
  public setFrameColor(color: ColorSource) {
    this.pixi.renderer.background.color = color;
  }

  /**
   * Draw a rectangle.  You can think of this as a "hit box"
   *
   * @param x     The center x coordinate
   * @param y     The center y coordinate
   * @param w     The width, in pixels
   * @param h     The height, in pixels
   * @param rot   The rotation, in radians
   * @param rect  The PIXI graphics object to (re) use to make the rectangle
   * @param color The color for the outline of the rectangle
   */
  private drawDebugBox(x: number, y: number, w: number, h: number, rot: number, rect: Graphics, color: number) {
    rect.clear();
    rect.rect(x, y, w, h).stroke({ width: 1, color });
    rect.position.set(x, y);
    rect.pivot.set(x + w / 2, y + h / 2);
    rect.rotation = rot;
    this.debug!.addChild(rect);
  }

  /**
   * Draw a circle.  You can think of this as a "hit box"
   *
   * @param x       The center x coordinate
   * @param y       The center y coordinate
   * @param radius  The radius, in pixels
   * @param rot     The rotation, in radians
   * @param circ    The PIXI graphics object to (re) use to make the circle
   * @param line    The PIXI graphics object to (re) use to draw the radius
   * @param color   The color for the outline of the circle
   */
  private drawDebugCircle(x: number, y: number, radius: number, rot: number, circ: Graphics, line: Graphics, color: number) {
    // Draw the circle
    circ.clear();
    circ.circle(x, y, radius).stroke({ width: 1, color });
    this.debug!.addChild(circ);
    // Also draw a radial line, to indicate rotation
    line.clear();
    line.position.set(x, y);
    line.moveTo(0, 0).lineTo(radius * Math.cos(rot), radius * Math.sin(rot)).stroke({ width: 1, color });
    this.debug!.addChild(line);
  }

  /**
   * Convert a polygon's vertices (0-relative, as Box2D stores them) into a
   * flat array of PIXI-ready absolute points, scaled and translated to
   * (x,y), with the start point repeated at the end (PIXI requires this to
   * close the loop).  Shared by `drawDebugPoly` and `addFilledSpriteToFrame`'s
   * FilledPolygon case.
   *
   * @param x     The center x coordinate
   * @param y     The center y coordinate
   * @param s     The scaling factor for pixels-to-meters
   * @param verts The vertices of the polygon
   */
  private polygonPoints(x: number, y: number, s: number, verts: { x: number, y: number }[]) {
    let pts: number[] = [];
    for (let pt of verts) {
      pts.push(s * pt.x + x);
      pts.push(s * pt.y + y);
    }
    // NB: must repeat start point of polygon in PIXI
    pts.push(pts[0]);
    pts.push(pts[1]);
    return pts;
  }

  /**
   * Draw a polygon.  You can think of this as a "hit box"
   *
   * @param x     The center x coordinate
   * @param y     The center y coordinate
   * @param rot   The rotation, in radians
   * @param s     The scaling factor for pixels-to-meters
   * @param verts The vertices of the polygon
   * @param poly  The PIXI graphics object to (re) use to make the polygon
   */
  private drawDebugPoly(x: number, y: number, rot: number, s: number, verts: Vec2[], poly: Graphics) {
    // For polygons, we need to translate the points (they are 0-relative in
    // Box2d, we need them to be relative to (x,y))
    poly.clear();
    let pts = this.polygonPoints(x, y, s, verts);
    poly.poly(pts).stroke({ width: 1, color: 0xff00ff });
    // rotation
    poly.position.set(x, y);
    poly.pivot.set(x, y);
    poly.rotation = rot;
    this.debug!.addChild(poly);
  }

  /**
   * Add a child (of whichever Pixi type) to the appropriate container for
   * `location`, at Z index `z`.  Shared by every `add*ToFrame` method that
   * can render to WORLD, OVERLAY, or HUD.
   *
   * @param child     The Pixi object to add
   * @param z         The Z index at which to add it
   * @param location  Where is this being drawn (WORLD, OVERLAY, or HUD)?
   * @param clip      If given, only the part of the child inside this
   *                  rectangle, in screen pixels, is drawn
   */
  private addToLocation(child: Graphics | PixiSprite | PixiText | ParticleContainer, z: ZIndex, location: SpriteLocation, clip?: PixelRect) {
    switch (location) {
      case SpriteLocation.WORLD: this.worldContainers.addChild(child, z, clip); break;
      case SpriteLocation.OVERLAY: this.overlayContainers.addChild(child, z, clip); break;
      case SpriteLocation.HUD: this.hudContainers.addChild(child, z, clip); break;
    }
  }

  /**
   * Turn a clip rectangle from meters into whole screen pixels, the same way
   * that positions are turned from meters into pixels.  The result is rounded
   * outward to whole pixels, because a clip has hard edges.
   *
   * @param clip    The rectangle, in meters, or undefined for "no clip"
   * @param camera  The camera (and by extension, the world)
   *
   * @returns The rectangle in pixels, or undefined if there is no clip
   */
  private clipInPixels(clip: JLRect | undefined, camera: CameraService): PixelRect | undefined {
    if (!clip) return undefined;
    let s = camera.scale;
    let left = Math.floor(s * (clip.x - camera.getLeft()));
    let top = Math.floor(s * (clip.y - camera.getTop()));
    let right = Math.ceil(s * (clip.x + clip.width - camera.getLeft()));
    let bottom = Math.ceil(s * (clip.y + clip.height - camera.getTop()));
    return { x: left, y: top, w: right - left, h: bottom - top };
  }

  /**
   * Compute the on-screen (pixel) scale and position of a body-anchored
   * appearance, or `undefined` if the body is off-screen.  Shared by every
   * `add*ToFrame` method that draws something anchored to a `RigidBodyComponent`.
   *
   * WARNING: The bounds check does not take into account offsets, or that
   *          the hit box can be smaller than the appearance.
   *
   * @param body    The rigid body the appearance is anchored to
   * @param offset  The appearance's offset from the body's center
   * @param camera  The camera (and by extension, the world)
   * @param usePivot Should the offset's pivot be used?  (A particle system turns
   *                 about its origin, so it doesn't)
   */
  private screenPos(body: RigidBodyComponent, offset: JLOffset, camera: CameraService, usePivot = true) {
    // An offset that turns with the body (see JLOffset.rotate) is measured
    // along the body's axes
    let { dx, dy } = offset.rotate ? turnVector(offset, body.rotation) : offset;
    // Count the offset when deciding whether the actor is on the screen, or a
    // far-off sprite would pop in late
    let reach = offset.rotate ? Math.hypot(offset.dx, offset.dy) : 0;
    // A pivot (see JLOffset.pivot) puts a point of the appearance, not its
    // center, at the offset.  The appearance turns with the body, so the center
    // is wherever the body's rotation carries it, relative to that point.
    if (usePivot && offset.pivot) {
      const t = turnVector(offset.pivot, body.rotation);
      dx -= t.dx;
      dy -= t.dy;
      reach += Math.hypot(offset.pivot.dx, offset.pivot.dy);
    }
    if (!camera.inBounds(body.getCenter().x, body.getCenter().y, body.radius + reach)) return undefined;
    let s = camera.scale;
    let x = s * (body.getCenter().x + dx - camera.getLeft());
    let y = s * (body.getCenter().y + dy - camera.getTop());
    return { s, x, y };
  }

  /**
   * Turn the width of a line, in meters, into a whole number of pixels.  Lines
   * are drawn without antialiasing, so a line that is 1.2 pixels wide comes out
   * as one pixel for some lines, and two for others, depending on where each
   * one happens to fall.  A whole number of pixels looks the same everywhere.
   * A line is never thinner than one pixel, so it can't disappear.
   *
   * @param meters The width of the line, in meters
   *
   * @returns The width of the line, in pixels
   */
  private lineWidthInPixels(meters: number) {
    return Math.max(1, Math.round(meters * stage.pixelMeterRatio));
  }

  /**
   * The gradients that we have built, by the shape that uses them.  Building
   * one makes a texture, so we keep it until the shape's gradient changes.  A
   * gradient is laid out over the shape's own box (not the screen), so it is the
   * same at every zoom level.
   */
  private readonly gradients = new WeakMap<object, { key: string, gradient: FillGradient }>();

  /**
   * Fill the shape that is in a graphic with the appearance's color or its
   * gradient
   *
   * @param graphic     The graphic, which has a shape that is ready to fill
   * @param appearance  The appearance that says how to fill
   */
  private applyFill(graphic: Graphics, appearance: FilledBox | FilledCircle | FilledPolygon | FilledRoundedBox) {
    const f = appearance.fill;
    if (typeof f === "string") graphic.fill(f);
    else if (f && f.stops.length >= 2) graphic.fill(this.gradientFor(appearance, f));
  }

  /**
   * Get the Pixi gradient for an appearance, making it if need be
   *
   * @param appearance  The appearance that has the gradient
   * @param g           The gradient description
   */
  private gradientFor(appearance: object, g: JLGradient) {
    const key = JSON.stringify(g);
    const have = this.gradients.get(appearance);
    if (have?.key === key) return have.gradient;
    const colorStops = g.stops.map(st => ({ offset: st.offset, color: st.color }));
    let gradient: FillGradient;
    if (g.type === "radial") {
      gradient = new FillGradient({ type: "radial", center: { x: 0.5, y: 0.5 }, innerRadius: 0, outerCenter: { x: 0.5, y: 0.5 }, outerRadius: 0.5, colorStops, textureSpace: "local" });
    } else {
      // A line through the middle of the box, in the direction of the angle,
      // that is as long as the box is wide in that direction, so the first
      // color is in one corner and the last color is in the opposite corner
      const dx = Math.cos(g.angle ?? 0), dy = Math.sin(g.angle ?? 0);
      const half = (Math.abs(dx) + Math.abs(dy)) / 2;
      gradient = new FillGradient({ type: "linear", start: { x: 0.5 - dx * half, y: 0.5 - dy * half }, end: { x: 0.5 + dx * half, y: 0.5 + dy * half }, colorStops, textureSpace: "local" });
    }
    this.gradients.set(appearance, { key, gradient });
    return gradient;
  }

  /**
   * Add a filled sprite (a Pixi Graphic) to the main container
   *
   * @param appearance  The filled sprite to draw
   * @param body        The rigid body that accompanies the filled sprite
   * @param graphic     The graphic context
   * @param camera      The camera (and by extension, the world)
   * @param z           The Z index of the sprite
   * @param location    Where is this being drawn (WORLD, OVERLAY, or HUD)?
    *
    * @internal
   */
  public addFilledSpriteToFrame(appearance: FilledBox | FilledCircle | FilledPolygon | FilledRoundedBox, body: RigidBodyComponent, graphic: Graphics, camera: CameraService, z: ZIndex, location: SpriteLocation) {
    graphic.clear();
    // If the actor isn't on screen, skip it
    let pos = this.screenPos(body, appearance.offset, camera);
    if (!pos) return;
    let { s, x, y } = pos;
    if (appearance instanceof FilledBox) {
      let w = s * appearance.width;
      let h = s * appearance.height;
      graphic.rect(x, y, w, h);
      this.applyFill(graphic, appearance);
      if (appearance.lineWidth && appearance.lineColor)
        graphic.stroke({ width: this.lineWidthInPixels(appearance.lineWidth), color: appearance.lineColor });
      graphic.position.set(x, y);
      graphic.pivot.set(x + w / 2, y + h / 2);
      graphic.rotation = body.rotation;
    }
    else if (appearance instanceof FilledRoundedBox) {
      let w = s * appearance.width;
      let h = s * appearance.height;
      let r = s * appearance.radius;
      graphic.roundRect(x, y, w, h, r);
      this.applyFill(graphic, appearance);
      if (appearance.lineWidth && appearance.lineColor)
        graphic.stroke({ width: this.lineWidthInPixels(appearance.lineWidth), color: appearance.lineColor });
      graphic.position.set(x, y);
      graphic.pivot.set(x + w / 2, y + h / 2);
      graphic.rotation = body.rotation;
    }
    else if (appearance instanceof FilledCircle) {
      let radius = s * appearance.radius;
      graphic.circle(x, y, radius);
      this.applyFill(graphic, appearance);
      if (appearance.lineWidth && appearance.lineColor)
        graphic.stroke({ width: this.lineWidthInPixels(appearance.lineWidth), color: appearance.lineColor });
    }
    else if (appearance instanceof FilledPolygon) {
      // For polygons, we need to translate the points (they are 0-relative in
      // Box2d, we need them to be relative to (x,y))
      let pts = this.polygonPoints(x, y, s, appearance.vertices);
      graphic.poly(pts);
      this.applyFill(graphic, appearance);
      if (appearance.lineWidth && appearance.lineColor)
        graphic.stroke({ width: this.lineWidthInPixels(appearance.lineWidth), color: appearance.lineColor });
      graphic.position.set(x, y);
      graphic.pivot.set(x, y);
      graphic.rotation = body.rotation;
    }
    else {
      throw "Error: unrecognized FilledSprite?"
    }
    this.addToLocation(graphic, z, location, this.clipInPixels(appearance.clip, camera));

    // Debug render?
    if (this.debug != undefined)
      this.debugDraw(body, camera);
  }

  /**
   * Position and rotate a ParticleComponent's whole ParticleContainer to
   * match its Actor's RigidBody, and add it to the next frame.
   *
   * Unlike `addFilledSpriteToFrame`/`addBodyToFrame`, this doesn't transform
   * each visual element individually -- it transforms the *container* once,
   * and every particle inside it (positioned in meters, relative to the
   * container's own origin) inherits that position/rotation/scale for free,
   * because that's how a Pixi scene graph works.
   *
   * @param appearance  The ParticleComponent to draw
   * @param body        The rigid body that determines where (and which way)
   *                    the particle system is anchored
   * @param camera      The camera (and by extension, the world)
   * @param z           The Z index of the particle system
   * @param location    Where is this being drawn (WORLD, OVERLAY, or HUD)?
    *
    * @internal
   */
  public addParticlesToFrame(appearance: ParticleComponent, body: RigidBodyComponent, camera: CameraService, z: ZIndex, location: SpriteLocation) {
    // If the anchor isn't on screen, skip it.
    //
    // WARNING: like addFilledSpriteToFrame, this does not account for the
    // possibility that particles have traveled beyond the anchor's own
    // radius while the anchor itself is off-screen.
    let pos = this.screenPos(body, appearance.offset, camera, false);
    if (!pos) return;
    let { s, x, y } = pos;
    appearance.container.position.set(x, y);
    // Individual particles live in meters, relative to this origin; scaling
    // the container by the camera's meters-to-pixels ratio converts all of
    // them at once
    appearance.container.scale.set(s);
    appearance.container.rotation = body.rotation;

    this.addToLocation(appearance.container, z, location, this.clipInPixels(appearance.clip, camera));
  }

  /**
   * Add an actor (physics+image) to the next frame
   *
   * @param appearance  The AppearanceComponent for the actor
   * @param body        The rigidBody of the actor
   * @param sprite      The sprite, from `appearance`
   * @param camera      The camera that determines which actors to show, and
   *                    where
   * @param z           The Z index of the sprite
   * @param location    Where is this being drawn (WORLD, OVERLAY, or HUD)?
    *
    * @internal
   */
  public addBodyToFrame(appearance: AppearanceComponent, body: RigidBodyComponent, sprite: Sprite, camera: CameraService, z: ZIndex, location: SpriteLocation) {
    // If the actor isn't on screen, skip it
    let pos = this.screenPos(body, appearance.offset, camera);
    if (!pos) return;
    let { s, x, y } = pos;

    // Add the sprite
    sprite.setAnchoredPosition(0.5, 0.5, x, y); // (.5, .5) == anchor at center
    sprite.sprite.width = s * appearance.width;
    sprite.sprite.height = s * appearance.height;
    sprite.sprite.rotation = body.rotation;
    this.addToLocation(sprite.sprite, z, location, this.clipInPixels(appearance.clip, camera));

    // Debug render?
    if (this.debug != undefined)
      this.debugDraw(body, camera);
  }

  /**
   * Draw an outline for a rigid body
   * 
   * @param body    The rigid body whose outline we'll draw
   * @param camera  The camera related to where we're drawing
   */
  private debugDraw(body: RigidBodyComponent, camera: CameraService) {
    let s = camera.scale;
    let r = body.rotation;
    let x = s * (body.getCenter().x - camera.getLeft());
    let y = s * (body.getCenter().y - camera.getTop());
    let w = s * body.w;
    let h = s * body.h;
    if (!this.debug || !body.debug) return;
    if (body instanceof BoxBody)
      this.drawDebugBox(x, y, w, h, r, body.debug.shape, 0x00ff00);
    else if (body instanceof CircleBody)
      this.drawDebugCircle(x, y, body.radius * s, r, body.debug.shape, body.debug.line, 0x0000ff);
    else if (body instanceof PolygonBody)
      this.drawDebugPoly(x, y, r, s, body.vertArray, body.debug.shape);

    // Proximity and punch fixtures are extra sensor-only fixtures on the
    // same body, drawn as their own circles (in distinct colors) since
    // they're not the main shape that the code above already covers.
    if (body.proximityFixture && body.proximityDebug) {
      const radius = (body.proximityFixture.GetShape() as CircleShape).radius;
      const cx = s * (body.getCenter().x - camera.getLeft());
      const cy = s * (body.getCenter().y - camera.getTop());
      this.drawDebugCircle(cx, cy, radius * s, r, body.proximityDebug.shape, body.proximityDebug.line, 0xffff00);
    }
    if (body.punchFixture && body.punchDebug) {
      const shape = body.punchFixture.GetShape() as CircleShape;
      const worldCenter = body.body.GetWorldPoint(shape.center, new Vec2());
      const cx = s * (worldCenter.x - camera.getLeft());
      const cy = s * (worldCenter.y - camera.getTop());
      this.drawDebugCircle(cx, cy, shape.radius * s, r, body.punchDebug.shape, body.punchDebug.line, 0xff8800);
    }

    // A body can have fixtures beyond the three above, if code added them
    // straight to the Box2D body.  Draw those too.
    this.drawExtraFixtures(body, camera);
  }

  /**
   * Draw the outline of every fixture on a body that isn't its main shape, its
   * proximity sensor, or its punch hitbox: solid ones in cyan, and sensors in
   * gray.  They are all drawn into one Graphics object, in screen coordinates,
   * so any number of fixtures (of any shape) can be shown.
   *
   * @param body   The rigid body whose extra fixtures we'll draw
   * @param camera The camera related to where we're drawing
   */
  private drawExtraFixtures(body: RigidBodyComponent, camera: CameraService) {
    const g = body.debug!.extra;
    g.clear();
    let any = false;
    for (const f of body.body.GetFixtures()) {
      if (f === body.primaryFixture || f === body.proximityFixture || f === body.punchFixture) continue;
      any = true;
      this.strokeShape(f.GetShape(), body, camera, g, f.IsSensor() ? 0x999999 : 0x00ffff);
    }
    if (any) this.debug!.addChild(g);
  }

  /**
   * Stroke the outline of a Box2D shape, whose points are relative to its
   * body, onto a Graphics object
   *
   * @param shape  The shape
   * @param body   The rigid body that the shape belongs to
   * @param camera The camera related to where we're drawing
   * @param g      The Graphics object to draw on
   * @param color  The color for the outline
   */
  private strokeShape(shape: PhysicsShape, body: RigidBodyComponent, camera: CameraService, g: Graphics, color: number) {
    const s = camera.scale;
    const tmp = new Vec2();
    /** Turn a point on the shape into pixels on the screen */
    const toScreen = (p: { x: number, y: number }) => {
      body.body.GetWorldPoint(p, tmp);
      return { x: s * (tmp.x - camera.getLeft()), y: s * (tmp.y - camera.getTop()) };
    };
    if (shape instanceof CircleShape) {
      const c = toScreen(shape.center);
      g.circle(c.x, c.y, shape.radius * s).stroke({ width: 1, color });
    }
    else {
      const pts: number[] = [];
      for (const p of shape.vertices) { const v = toScreen(p); pts.push(v.x, v.y); }
      g.poly(pts, true).stroke({ width: 1, color });
    }
  }

  /**
   * Pick the color that a joint is drawn in
   *
   * @param type The kind of joint
   */
  private jointColor(type: JointType) {
    switch (type) {
      case JointType.REVOLUTE: return 0xff66cc;
      case JointType.WELD: return 0xffffff;
      case JointType.DISTANCE: return 0x66ffcc;
      default: return 0xcccccc;
    }
  }

  /**
   * Debug draw every joint in a physics world.  The picture consists of a small
   * circle at each of the joint's two anchor points, a line between them, and a
   * faint line from each anchor to the center of the body that it is attached
   * to. The color says what kind of joint it is.
   *
   * @param world  The physics world whose joints we'll draw
   * @param camera The camera related to where we're drawing
    *
    * @internal
   */
  public debugDrawJoints(world: PhysicsWorld, camera: CameraService) {
    if (!this.debug) return;
    const g = this.jointDebug;
    g.clear();
    const s = camera.scale;
    const a = new Vec2(), b = new Vec2();
    let any = false;
    for (const j of world.GetJoints()) {
      any = true;
      j.GetAnchorA(a);
      j.GetAnchorB(b);
      const color = this.jointColor(j.GetType());
      const ax = s * (a.x - camera.getLeft()), ay = s * (a.y - camera.getTop());
      const bx = s * (b.x - camera.getLeft()), by = s * (b.y - camera.getTop());
      const pa = j.GetBodyA().GetPosition(), pb = j.GetBodyB().GetPosition();
      // Which bodies it holds together
      g.moveTo(s * (pa.x - camera.getLeft()), s * (pa.y - camera.getTop())).lineTo(ax, ay).stroke({ width: 1, color, alpha: 0.4 });
      g.moveTo(s * (pb.x - camera.getLeft()), s * (pb.y - camera.getTop())).lineTo(bx, by).stroke({ width: 1, color, alpha: 0.4 });
      // The anchors, and the span between them
      g.circle(ax, ay, 4).stroke({ width: 2, color });
      if (Math.hypot(ax - bx, ay - by) > 1) {
        g.circle(bx, by, 4).stroke({ width: 2, color });
        g.moveTo(ax, ay).lineTo(bx, by).stroke({ width: 1, color });
      }
    }
    if (any) this.debug.addChild(g);
  }

  /**
   * Add a Parallax Image to the next frame.  Note that pictures are never
   * rotated or offset, because we only use this for Parallax images (which have
   * no rigid body, and hence no rotation).
   *
   * @param anchor      The center x/y at which to draw the image
   * @param appearance  The AppearanceComponent for the actor
   * @param sprite      The sprite, from `appearance`
   * @param camera      The camera that determines which actors to show, and
   *                    where
   * @param foreground  Should this go in the foreground (true) or background
   *                    (false)?
    *
    * @internal
   */
  public addParallaxToFrame(anchor: { cx: number, cy: number }, appearance: AppearanceComponent, sprite: Sprite, camera: CameraService, foreground: boolean) {
    // If the picture isn't on screen, skip it
    let radius = Math.sqrt(Math.pow(appearance.width / 2, 2) + Math.pow(appearance.height / 2, 2))
    if (!camera.inBounds(anchor.cx, anchor.cy, radius)) return;

    // Convert from meters to pixels
    let s = camera.scale;
    let x = s * (anchor.cx - camera.getLeft());
    let y = s * (anchor.cy - camera.getTop());
    let w = s * appearance.width;
    let h = s * appearance.height;

    // Put it on screen
    sprite.setAnchoredPosition(0.5, 0.5, x, y); // (.5, .5) == anchor at center
    sprite.sprite.width = w;
    sprite.sprite.height = h;
    sprite.sprite.rotation = 0;
    if (foreground)
      this.foregroundContainer.container.addChild(sprite.sprite);
    else
      this.backgroundContainer.container.addChild(sprite.sprite);

    // Debug rendering: draw a box around the image
    if (this.debug)
      this.drawDebugBox(x, y, w, h, appearance.actor?.rigidBody.rotation ?? 0, sprite.debug, 0xff0000);
  }

  /**
   * Add text to the frame
   *
   * @param text     The text object to display
   * @param body     The rigidBody of the actor
   * @param camera   The camera that determines which text to show, and where
   * @param center   Should we center the text at its x/y coordinate?
   * @param z        The Z index of the sprite
   * @param location Where is this being drawn (WORLD, OVERLAY, or HUD)?
    *
    * @internal
   */
  public addTextToFrame(text: TextSprite, body: RigidBodyComponent, camera: CameraService, center: boolean, z: ZIndex, location: SpriteLocation) {
    // If the actor isn't on screen, skip it
    let pos = this.screenPos(body, text.offset, camera);
    if (!pos) return;
    let { x, y } = pos;

    // NB:  Changing the text's anchor handles top-left vs center
    text.text.text.anchor.set(.5, .5);
    if (!center)
      text.text.text.anchor.set(0, 0);

    text.text.text.position.x = x;
    text.text.text.position.y = y;
    text.text.text.rotation = body.rotation;
    this.addToLocation(text.text.text, z, location, this.clipInPixels(text.clip, camera));

    // Draw a debug box around the text?
    if (this.debug != undefined) {
      // bounds tells us the bounding box in world coords.  For rotated text,
      // it'll be too big, so we use local bounds to get the bounding box dims.
      let bounds = text.text.text.getBounds();
      let lBounds = text.text.text.getLocalBounds();
      this.drawDebugBox(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, lBounds.width, lBounds.height, text.text.text.rotation, text.text.debug, 0xFF00FF);
    }

    // Debug render?
    if (this.debug != undefined)
      this.debugDraw(body, camera);
  }

  /**
   * Return the current Frames-Per-Second of the renderer.  This can be useful
   * when debugging
   */
  public getFPS() { return this.pixi.ticker.FPS; }

  /**
   * Add a filter to one of the z indices.
   *
   * @param filter   The filter to add
   * @param z        The z index on which to add the filter
   * @param location Where to put the filter (WORLD, OVERLAY, or HUD)
   */
  public addZFilter(filter: FilterComponent, z: ZIndex, location: SpriteLocation.HUD | SpriteLocation.OVERLAY | SpriteLocation.WORLD) {
    switch (location) {
      case SpriteLocation.HUD: this.hudContainers.addZFilter(filter, z); break;
      case SpriteLocation.OVERLAY: this.overlayContainers.addZFilter(filter, z); break;
      case SpriteLocation.WORLD: this.worldContainers.addZFilter(filter, z); break;
    }
  }

  /**
   * Add a filter to the whole container
   *
   * @param filter   The filter to add
   * @param location Where to put the filter (WORLD, OVERLAY, HUD, BACKGROUND,
   *                 or FOREGROUND)
   */
  public addFilter(filter: FilterComponent, location: SpriteLocation) {
    switch (location) {
      case SpriteLocation.HUD: this.hudContainers.addFilter(filter); break;
      case SpriteLocation.OVERLAY: this.overlayContainers.addFilter(filter); break;
      case SpriteLocation.WORLD: this.worldContainers.addFilter(filter); break;
      case SpriteLocation.BACKGROUND: this.backgroundContainer.addFilter(filter); break;
      case SpriteLocation.FOREGROUND: this.foregroundContainer.addFilter(filter); break;
    }
  }

  /**
   * Add a filter to the entire rendered frame, instead of to one specific
   * `SpriteLocation` container.  This applies to the whole PIXI stage
   * (world, hud, overlay, background, and foreground, all composited
   * together), unlike `addFilter`/`addZFilter`, which scope to one
   * container or Z index.
   *
   * @param filter The filter to add
   */
  public addFilterToMain(filter: FilterComponent) {
    this.filters.push(filter);
  }
}