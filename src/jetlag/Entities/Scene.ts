import { TimerService } from "../Services/Timer"
import { AdvancedCollisionService, BasicCollisionService } from "../Services/Collisions";
import { CameraService } from "../Services/Camera";
import { Vec2 } from "../Systems/Physics";

/**
 * A Scene is a container that represents an interactive, dynamic, visible
 * portion of a game. Every scene has actors inside of it, via its physics
 * world, and also has a timer and a camera.
 *
 * There are three primary uses of Scenes:
 *
 * - World: This is the scene in which all of the action takes place during
 *   gameplay.  It is likely to use an advanced physics world, with a more
 *   robust collision system.
 * - Hud: This is the heads-up display that sits on top of the World scene, and
 *   provides a user interface.
 * - Overlay: We use short-lived scenes that obscure the world for situations
 *   like starting a level, winning/losing a level, and pausing a level.
 */
export class Scene<P extends AdvancedCollisionService | BasicCollisionService = AdvancedCollisionService | BasicCollisionService> {
  /** A camera, for making sure important actors are on screen */
  readonly camera: CameraService;

  /** A timer, for creating time-based events */
  readonly timer = new TimerService();

  /** Events that get processed on the next render, then discarded */
  readonly oneTimeEvents: (() => void)[] = [];

  /**
   * Events that get processed on every render.  Each one is given `dt`, the
   * number of seconds since the previous render.
   */
  readonly repeatEvents: ((dt: number) => void)[] = [];

  /**
   * Run any pending events that should happen during a render
   *
   * @param elapsedMs The time in milliseconds since the previous render
    *
    * @internal
   */
  public runRendertimeEvents(elapsedMs: number) {
    // NB: Must use let-of syntax because a one-time event can insert into the
    // oneTimeEvents, in which case we want that to run, too.
    for (let e of this.oneTimeEvents) e();
    this.oneTimeEvents.length = 0;
    this.repeatEvents.forEach(e => e(elapsedMs / 1000));
  }

  /**
   * Construct a new scene
   *
   * @param physics The physics system for the scene
    *
    * @internal
   */
  constructor(public physics: P) {
    this.camera = new CameraService();
  }

  /** The gravity in this world */
  public get gravity() { return this.physics.world.GetGravity(); }

  /**
   * Set (or reset) the gravity in this world
   */
  public set gravity(g: {
    /** The gravitational force in the x dimension */
    x: number,
    /** The gravitational force in the y dimension (remember up is negative!) */
    y: number
  }) {
    this.physics.world.SetGravity(new Vec2(g.x, g.y));
  }
}
