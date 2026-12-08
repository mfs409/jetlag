import { Actor } from "../Entities/Actor";
import { Scene } from "../Entities/Scene";
import { Stage } from "../Stage";

/** A touch that moves farther than this many pixels is a pan, not a tap */
const PAN_THRESHOLD = 10;
/** A tap must stay within this many pixels of where it began */
const TAP_DISTANCE = 9;
/** A tap must be over in less than this many milliseconds */
const TAP_TIME = 250;
/** A swipe must cover more than this many pixels */
const SWIPE_THRESHOLD = 10;
/** A swipe must be faster than this, in pixels per millisecond */
const SWIPE_VELOCITY = 0.3;

/**
 * GestureDevice routes gesture events (taps, pans, swipes, and touches) to a
 * Stage
 */
export class GestureDevice {
  /**
   * The DOM element that receives gesture events
   *
   * NB:  We always have a game with a single div that fills the screen, so
   *      this is kind of trivial.
   */
  private elt: HTMLElement;

  /** Should gestures go to the HUD first, or to the WORLD first? */
  public gestureHudFirst = true;

  /** All the actors who had a mouseHover in the last tick */
  private mouseHoverActors = new Set<Actor>();

  /**
   * Pointer events are page-relative, and the game needs canvas-relative
   * coordinates.  This helper converts.
   *
   * @param clientX The x coordinate on the page
   * @param clientY The y coordinate on the page
   */
  private canvasCoords(clientX: number, clientY: number) {
    const canvas = this.elt as HTMLCanvasElement;
    const box = canvas.getBoundingClientRect();
    return { x: clientX - box.left, y: clientY - box.top };
  }

  /**
   * Create the device from the name of an HTML element (typically a DIV) that
   * should begin receiving gestures, by attaching handlers to it.
   *
   * @param domId The Id of the DOM element that will receive gesture events
   * @param stage The stage that should receive the events
    *
    * @internal
   */
  constructor(domId: string, stage: Stage) {
    let tmp = document.getElementById(domId);
    if (tmp === null) throw `Element ${domId} cannot be found`;
    this.elt = tmp.getElementsByTagName("canvas")[0];

    // Since we are using gestures, turn off left clicking of the whole page
    this.elt.oncontextmenu = () => false;

    let mouseFunc = (ev: MouseEvent) => {
      let world_coords = stage.world.camera.screenToMeters(this.canvasCoords(ev.clientX, ev.clientY));
      let hud_coords = stage.hud.camera.screenToMeters(this.canvasCoords(ev.clientX, ev.clientY));
      // If we have an overlay scene right now, let it handle the hover
      if (stage.overlay) {
        let overlay_coords = stage.overlay.camera.screenToMeters(this.canvasCoords(ev.clientX, ev.clientY));
        this.mouseHover(stage.overlay, overlay_coords);
      }
      // Handle in hud or world
      else if (this.gestureHudFirst) {
        if (this.mouseHover(stage.hud, hud_coords)) return;
        this.mouseHover(stage.world, world_coords);
      } else {
        if (this.mouseHover(stage.world, world_coords)) return;
        this.mouseHover(stage.hud, hud_coords);
      }
    }

    this.elt.onmouseover = mouseFunc;
    this.elt.onmousemove = mouseFunc;

    // Gestures come from the browser's pointer events (mouse, touch and pen all
    // look alike).  The thresholds below are the ones that hammerjs used, so
    // games feel the same as they did before.
    //
    // We only follow one pointer, the first to touch the screen.  Left clicks
    // only, for a mouse.
    //
    // `touch-action: none` tells touch screens that the game, not the page,
    // gets the finger's movement (otherwise the page scrolls and zooms).
    this.elt.style.touchAction = "none";
    this.elt.style.userSelect = "none";
    this.elt.style.setProperty("-webkit-tap-highlight-color", "transparent");

    /**
     * Where on the screen (page coordinates), and when, did the touch begin?
     */
    let start: { x: number, y: number, time: number } | undefined;
    /** Which pointer are we following? */
    let pointerId = -1;
    /**
     * The farthest, in pixels, that the pointer has been from where it started
     */
    let farthest = 0;
    /** Has the touch turned into a pan? */
    let panning = false;

    /** Convert a pointer event into coordinates in each of the scenes */
    const coords = (e: PointerEvent) => {
      const c = this.canvasCoords(e.clientX, e.clientY);
      return {
        overlay: stage.overlay?.camera.screenToMeters(c),
        hud: stage.hud.camera.screenToMeters(c),
        world: stage.world.camera.screenToMeters(c),
      };
    };

    this.elt.addEventListener("pointerdown", (e: PointerEvent) => {
      if (start || (e.pointerType === "mouse" && e.button !== 0)) return;
      pointerId = e.pointerId;
      start = { x: e.clientX, y: e.clientY, time: e.timeStamp };
      farthest = 0;
      panning = false;
      // keep getting events if the pointer leaves the canvas
      this.elt.setPointerCapture(e.pointerId);
      const c = coords(e);
      if (stage.overlay) this.touchDown(stage.overlay, c.overlay!);
      else this.touchDown(stage.hud, c.hud);
    });

    this.elt.addEventListener("pointermove", (e: PointerEvent) => {
      if (!start || e.pointerId !== pointerId) return;
      const dist = Math.hypot(e.clientX - start.x, e.clientY - start.y);
      farthest = Math.max(farthest, dist);
      const c = coords(e);
      if (!panning && dist > PAN_THRESHOLD) {
        panning = true;
        if (stage.overlay) this.panStart(stage.overlay, c.overlay!);
        else this.panStart(stage.hud, c.hud);
      } else if (panning) {
        if (stage.overlay) this.panMove(stage.overlay, c.overlay!);
        else this.panMove(stage.hud, c.hud);
      }
    });

    this.elt.addEventListener("pointerup", (e: PointerEvent) => {
      if (!start || e.pointerId !== pointerId) return;
      const began = start;
      start = undefined;
      const c = coords(e);
      // release
      if (stage.overlay) this.touchUp(stage.overlay, c.overlay!);
      else this.touchUp(stage.hud, c.hud);
      // end of a pan
      if (panning) {
        if (stage.overlay) this.panStop(stage.overlay, c.overlay!);
        else this.panStop(stage.hud, c.hud);
      }
      // a swipe is a pan that was fast enough
      const dx = e.clientX - began.x, dy = e.clientY - began.y, time = e.timeStamp - began.time;
      if (Math.hypot(dx, dy) > SWIPE_THRESHOLD && time > 0 && Math.max(Math.abs(dx), Math.abs(dy)) / time > SWIPE_VELOCITY) {
        const startCoord = stage.hud.camera.screenToMeters(this.canvasCoords(began.x, began.y));
        this.swipe(stage.hud, startCoord, c.hud, time);
      }
      // a tap is a short, quick touch (this is not a pan or a swipe)
      if (!panning && farthest < TAP_DISTANCE && time < TAP_TIME) {
        // Log the coordinates, to aid in debugging
        stage.console.log("World Touch: (" + c.world.x + ", " + c.world.y + ")");
        stage.console.log("HUD Touch: (" + c.hud.x + ", " + c.hud.y + ")");
        if (stage.overlay) {
          this.tap(stage.overlay, c.overlay!);
        } else if (this.gestureHudFirst) {
          if (this.tap(stage.hud, c.hud)) return;
          this.tap(stage.world, c.world);
        } else {
          if (this.tap(stage.world, c.world)) return;
          this.tap(stage.hud, c.hud);
        }
      }
    });

    // The system took the pointer (a call, an alert, the browser's own gesture)
    this.elt.addEventListener("pointercancel", (e: PointerEvent) => {
      if (!start || e.pointerId !== pointerId) return;
      start = undefined;
      if (panning) {
        const c = coords(e);
        if (stage.overlay) this.panStop(stage.overlay, c.overlay!);
        else this.panStop(stage.hud, c.hud);
      }
    });
  }

  /** Reset the gesture system to its default state */
  public reset() {
    this.gestureHudFirst = true;
    this.mouseHoverActors.clear();
  }

  /**
   * Handle a tap action
   *
   * @param scene   The scene that should receive the gesture
   * @param coords  The coordinates (within the scene) of the gesture
   */
  private tap(scene: Scene, coords: { x: number, y: number }) {
    // NB: some() stops after the first thing that returns true
    return scene.physics!.actorsAt(coords).some(actor => actor.gestures?.onTap?.(actor, coords));
  }

  /**
   * Handle a mouse over or mouse move action
   *
   * @param scene   The scene that should receive the gesture
   * @param coords  The coordinates (within the scene) of the gesture
   */
  private mouseHover(scene: Scene, coords: { x: number, y: number }) {
    // NB: Be sure to call the stop handlers for things that are no longer being
    // hovered, then save those that are hovered so they can be un-hovered later
    const found = new Set(scene.physics!.actorsAt(coords).filter(actor => actor.gestures?.onMouseHover?.(actor, coords)));
    this.mouseHoverActors.forEach(a => { if (!found.has(a)) a.gestures?.onMouseUnHover?.(a); });
    this.mouseHoverActors = found;
    return found.size > 0;
  }

  /**
   * Run this when a pan event starts
   *
   * @param scene   The scene that should receive the gesture
   * @param coords  The coordinates (within the scene) of the gesture
   */
  private panStart(scene: Scene, coords: { x: number, y: number }) {
    return scene.physics!.actorsAt(coords).some(actor => actor.gestures?.onPanStart?.(actor, coords));
  }

  /**
   * This runs when a pan produces a "move" event
   *
   * @param scene   The scene that should receive the gesture
   * @param coords  The coordinates (within the scene) of the gesture
   */
  private panMove(scene: Scene, coords: { x: number, y: number }) {
    return scene.physics!.actorsAt(coords).some(actor => actor.gestures?.onPanMove?.(actor, coords));
  }

  /**
   * This runs when a pan event stops
   *
   * @param scene   The scene that should receive the gesture
   * @param coords  The coordinates (within the scene) of the gesture
   */
  private panStop(scene: Scene, coords: { x: number, y: number }) {
    return scene.physics!.actorsAt(coords).some(actor => actor.gestures?.onPanStop?.(actor, coords));
  }

  /**
   * This runs in response to a down-press
   *
   * @param scene   The scene that should receive the gesture
   * @param coords  The coordinates (within the scene) of the gesture
   */
  private touchDown(scene: Scene, coords: { x: number, y: number }) {
    return scene.physics!.actorsAt(coords).some(actor => actor.gestures.onTouchDown?.(actor, coords));
  }

  /**
   * This runs when a down-press is released
   *
   * @param scene   The scene that should receive the gesture
   * @param coords  The coordinates (within the scene) of the gesture
   */
  private touchUp(scene: Scene, coords: { x: number, y: number }) {
    return scene.physics!.actorsAt(coords).some(actor => actor.gestures.onTouchUp?.(actor, coords));
  }

  /**
   * This runs in response to a screen swipe event
   *
   * @param scene         The scene that should receive the gesture
   * @param start_coords  The coordinates (within the scene) where the swipe
   *                      began
   * @param end_coords    The coordinates (within the scene) where the swipe
   *                      ended
   * @param time          The time it took for the swipe to happen
   */
  private swipe(scene: Scene, start_coord: { x: number, y: number }, end_coord: { x: number, y: number }, time: number) {
    const eActors = scene.physics!.actorsAt(end_coord);
    return scene.physics!.actorsAt(start_coord).some(sActor =>
      sActor.gestures?.onSwipe && eActors.includes(sActor) && sActor.gestures.onSwipe(sActor, start_coord, end_coord, time)
    );
  }
}
