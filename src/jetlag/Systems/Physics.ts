/// <reference path="./wasm.d.ts" />

import Box2DFactory from "box2d3-wasm/compat";
import defaultWasmUrl from "jetlag2d-physics-wasm";

/**
 * Physics: JetLag's layer over box2d3-wasm (Box2D 3.x compiled to WebAssembly).
 *
 * JetLag was originally designed for a TypeScript port of Box2D.  That port
 * used objects extensively, but Box2D 3 doesn't have objects; it uses plain ID
 * handles for bodies, shapes, joints, and worlds, and it requires the user to
 * free the corresponding wasm objects by hand.
 *
 * This file keeps an object API for Box2D by offering a small set of ordinary
 * classes (`PhysicsWorld`, `PhysicsBody`, `PhysicsFixture`, `PhysicsJoint`)
 * with the methods that the rest of the engine, and the tutorials, call.  It
 * also frees every wasm object that it creates.  No other file should import
 * `box2d3-wasm`.
 *
 * Things that work differently from Box2D 2 are handled here:
 * - Contacts are reported after a step, not during it, so the contact listener
 *   is called at the end of `Step()`.
 * - A shape that is a sensor can't be changed to a solid (or back), so
 *   `SetSensor` rebuilds the shape.
 * - Sensors report overlaps as events of their own.  They are turned back into
 *   begin/end contacts here, and a pair of sensors is reported once.
 * - Contacts between resting bodies are "recycled", which would stop the
 *   pre-solve callback from running every step, so recycling is turned off.
 */

/** The box2d3-wasm module, once `initPhysics()` has finished */
type Box2D = Awaited<ReturnType<typeof Box2DFactory>>;
let b2: Box2D;

/**
 * Load the physics engine.  This has to finish before the first physics world
 * is made.
 *
 * @param wasmUrl Where the `.wasm` file is.  The build puts it next to the
 *                game, and that is where this looks by default.
 */
export async function initPhysics(wasmUrl: string = defaultWasmUrl) {
  if (b2) return;
  b2 = await Box2DFactory({ locateFile: (f: string) => (f.endsWith(".wasm") ? wasmUrl : f) });
}

/**
 * A point or a vector, with a few of the operations that the engine needs.  The
 * operations change the vector.
 */
export class Vec2 {
  /**
   * @param x The horizontal part (to the right is positive)
   * @param y The vertical part (downward is positive)
   */
  constructor(public x = 0, public y = 0) { }
  /** Set both coordinates */
  Set(x: number, y: number) { this.x = x; this.y = y; return this; }
  /** Make a copy */
  Clone() { return new Vec2(this.x, this.y); }
  /** Subtract `v` from this vector */
  Subtract(v: { x: number, y: number }) { this.x -= v.x; this.y -= v.y; return this; }
  /** Multiply this vector by `s` */
  Scale(s: number) { this.x *= s; this.y *= s; return this; }
  /** Make this vector have length 1 (a zero vector stays zero) */
  Normalize() { const l = Math.hypot(this.x, this.y); if (l > 0) { this.x /= l; this.y /= l; } return this; }
  /** The length of this vector */
  Length() { return Math.hypot(this.x, this.y); }
  /** The distance between two points */
  static Distance(a: { x: number, y: number }, b: { x: number, y: number }) { return Math.hypot(a.x - b.x, a.y - b.y); }
}

/** A position and an angle, for `PhysicsBody.SetTransform` */
export class Transform {
  /** The position of the body's center, in meters */
  p = new Vec2();
  /** The rotation of the body, in radians */
  angle = 0;
  /** Set the position and the angle */
  SetPositionAngle(p: { x: number, y: number }, angle: number) { this.p.Set(p.x, p.y); this.angle = angle; return this; }
}

/** How a body moves */
export enum BodyType { STATIC, KINEMATIC, DYNAMIC }

/** The kinds of joint */
export enum JointType { REVOLUTE, WELD, DISTANCE }

/** A circle that can be attached to a body */
export class CircleShape {
  /** The radius, in meters */
  radius = 0;
  /** The center, relative to the body's center */
  center = new Vec2();
}

/** A convex polygon that can be attached to a body */
export class PolygonShape {
  /** The corners, relative to the body's center */
  vertices: Vec2[] = [];
  /** Make a box that is centered on the body */
  SetAsBox(halfWidth: number, halfHeight: number) {
    this.vertices = [new Vec2(-halfWidth, -halfHeight), new Vec2(halfWidth, -halfHeight), new Vec2(halfWidth, halfHeight), new Vec2(-halfWidth, halfHeight)];
    return this;
  }
  /** Make a polygon from points */
  Set(points: { x: number, y: number }[]) { this.vertices = points.map(p => new Vec2(p.x, p.y)); return this; }
}

/** What a fixture is made of */
export type PhysicsShape = CircleShape | PolygonShape;

/** Something that wants to hear about contacts.  Every method is optional. */
export interface ContactListener {
  /** Two shapes started touching (or a sensor started overlapping a shape) */
  BeginContact?(contact: PhysicsContact): void;
  /** Two shapes stopped touching */
  EndContact?(contact: PhysicsContact): void;
  /**
   * Two solid shapes are touching.  Call `contact.SetEnabled(false)` to make
   * them pass through each other this step.
   */
  PreSolve?(contact: PhysicsContact): void;
}

/** A contact between two fixtures, as it is reported to a `ContactListener` */
export class PhysicsContact {
  /** @internal The first fixture in the contact */ fixA!: PhysicsFixture;
  /** @internal The second fixture in the contact */ fixB!: PhysicsFixture;
  /** @internal Did the listener call `SetEnabled(false)`? */ disabled = false;
  /** @internal Box2D's description of where the shapes touch (only in `PreSolve`) */ manifold: any = undefined;
  /** One of the two fixtures that are touching */
  GetFixtureA() { return this.fixA; }
  /** The other of the two fixtures that are touching */
  GetFixtureB() { return this.fixB; }
  /** Turn the contact off for this step (only in `PreSolve`) */
  SetEnabled(enabled: boolean) { if (!enabled) this.disabled = true; }
  /** The point where the shapes touch, in world coordinates (only in `PreSolve`) */
  GetContactPoint(): Vec2 | undefined {
    const m = this.manifold;
    if (!m || m.pointCount < 1) return undefined;
    const mp = m.GetPoint(0);
    const pa = this.fixA.body.GetPosition();
    const r = new Vec2(pa.x + mp.anchorA.x, pa.y + mp.anchorA.y);
    mp.delete();
    return r;
  }
}

/** The settings for a fixture */
export interface FixtureDef {
  /** The shape */
  shape: PhysicsShape;
  /** Is this a sensor, which detects overlaps but doesn't push anything? */
  isSensor?: boolean;
  /** Density.  Defaults to 1. */
  density?: number;
  /** Friction.  Defaults to 0.2. */
  friction?: number;
  /** Elasticity.  Defaults to 0. */
  restitution?: number;
}

/** A shape attached to a body, with its material and whether it is a sensor */
export class PhysicsFixture {
  /** @internal Box2D's ID for the shape (it changes when the shape is rebuilt) */ shapeId: any;
  /** @internal A number that is on the Box2D shape, so a shape can be turned back into this fixture */ key: number;
  /** How heavy the shape is for its size */
  private density: number;
  /** How much the shape resists sliding */
  private friction: number;
  /** How bouncy the shape is */
  private restitution: number;
  /** Is this a sensor? */
  private sensor: boolean;
  /** The shape, as it was when the fixture was made */
  private shape: PhysicsShape;
  /**
   * @internal
   *
   * @param body The body to attach to
   * @param def  What the fixture is made of
   * @param key  A number that is not used by any other fixture in the world
   */
  constructor(readonly body: PhysicsBody, def: FixtureDef, key: number) {
    this.key = key;
    this.shape = def.shape;
    this.sensor = !!def.isSensor;
    this.density = def.density ?? 1;
    this.friction = def.friction ?? 0.2;
    this.restitution = def.restitution ?? 0;
    this.build();
  }

  /** Make (or remake) the Box2D shape from what this object remembers */
  private build() {
    const world = this.body.world;
    const sd = b2.b2DefaultShapeDef();
    sd.isSensor = this.sensor;
    sd.enableSensorEvents = true;
    sd.enableContactEvents = true;
    sd.enablePreSolveEvents = world.wantsPreSolve && !this.sensor;
    sd.density = this.density;
    sd.material.friction = this.friction;
    sd.material.restitution = this.restitution;
    const s = this.shape;
    if (s instanceof CircleShape) {
      const c = new b2.b2Circle();
      c.radius = s.radius; c.center.x = s.center.x; c.center.y = s.center.y;
      this.shapeId = b2.b2CreateCircleShape(this.body.id, sd, c);
      c.delete();
    } else {
      const pts = s.vertices.map(v => new b2.b2Vec2(v.x, v.y));
      const hull = b2.b2ComputeHull(pts);
      const poly = b2.b2MakePolygon(hull, 0);
      this.shapeId = b2.b2CreatePolygonShape(this.body.id, sd, poly);
      poly.delete(); hull.delete(); pts.forEach(p => p.delete());
    }
    sd.delete();
    b2.b2Shape_SetUserData(this.shapeId, this.key);
  }

  /** @internal Remove the Box2D shape */
  destroy() { b2.b2DestroyShape(this.shapeId, true); }

  /** The body this fixture is on */
  GetBody() { return this.body; }
  /** The shape, as it was when the fixture was made */
  GetShape() { return this.shape; }
  /** Is this a sensor? */
  IsSensor() { return this.sensor; }
  /** Make this a sensor, or a solid shape.  (Box2D 3 can't change this, so the shape is rebuilt.) */
  SetSensor(sensor: boolean) {
    if (sensor === this.sensor) return;
    this.sensor = sensor;
    b2.b2DestroyShape(this.shapeId, true);
    this.build();
    this.body.world.sensorChanged(this);
  }
  /** How heavy the shape is for its size */
  GetDensity() { return this.density; }
  /** Change the density.  Call `PhysicsBody.ResetMassData()` afterward, to update the body's mass. */
  SetDensity(d: number) { this.density = d; b2.b2Shape_SetDensity(this.shapeId, d, false); }
  /** How much the shape resists sliding */
  GetFriction() { return this.friction; }
  /** Change the friction */
  SetFriction(f: number) { this.friction = f; b2.b2Shape_SetFriction(this.shapeId, f); }
  /** How bouncy the shape is */
  GetRestitution() { return this.restitution; }
  /** Change the bounciness */
  SetRestitution(r: number) { this.restitution = r; b2.b2Shape_SetRestitution(this.shapeId, r); }
}

/** A body: a thing with a position, a speed, and some shapes */
export class PhysicsBody {
  /** @internal Box2D's ID for the body */ id: any;
  /** Whatever the engine wants to remember about this body (the Actor that it belongs to) */
  private userData: any;
  /** The shapes on this body */
  private fixtures: PhysicsFixture[] = [];
  /**
   * @internal
   *
   * @param world The world to make the body in
   * @param type  How the body moves
   * @param x     Where the body's center starts, horizontally
   * @param y     Where the body's center starts, vertically
   */
  constructor(readonly world: PhysicsWorld, type: BodyType, x: number, y: number) {
    const bd = b2.b2DefaultBodyDef();
    bd.type = toB2Type(type);
    bd.position.x = x; bd.position.y = y;
    this.id = b2.b2CreateBody(world.id, bd);
    bd.delete();
  }

  /** The world that this body is in */
  GetWorld() { return this.world; }
  /** The joints that touch this body, as a linked list of `{ joint, next }` (`null` if there are none) */
  GetJointList(): { joint: PhysicsJoint, next: any } | null {
    let head: { joint: PhysicsJoint, next: any } | null = null;
    for (const j of [...this.world.GetJoints()].reverse()) if (j.GetBodyA() === this || j.GetBodyB() === this) head = { joint: j, next: head };
    return head;
  }
  /** Whatever was given to `SetUserData` (the engine keeps the body's Actor here) */
  GetUserData(): any { return this.userData; }
  /** Attach any object to the body, so it can be found from the body later */
  SetUserData(d: any) { this.userData = d; }

  /** Where the body's center is */
  GetPosition() { const p = b2.b2Body_GetPosition(this.id); const r = new Vec2(p.x, p.y); p.delete(); return r; }
  /** Where the body's center of mass is */
  GetWorldCenter() { const p = b2.b2Body_GetWorldCenter(this.id); const r = new Vec2(p.x, p.y); p.delete(); return r; }
  /** The body's rotation, in radians */
  GetAngle() { const q = b2.b2Body_GetRotation(this.id); const a = q.GetAngle(); q.delete(); return a; }
  /** Move and turn the body, instantly */
  SetTransform(t: Transform) {
    const p = new b2.b2Vec2(t.p.x, t.p.y); const q = new b2.b2Rot(); q.SetAngle(t.angle);
    b2.b2Body_SetTransform(this.id, p, q);
    p.delete(); q.delete();
  }
  /** How fast the body is moving, in meters per second */
  GetLinearVelocity() { const v = b2.b2Body_GetLinearVelocity(this.id); const r = new Vec2(v.x, v.y); v.delete(); return r; }
  /** Change how fast the body is moving, in meters per second */
  SetLinearVelocity(v: { x: number, y: number }) { const w = new b2.b2Vec2(v.x, v.y); b2.b2Body_SetLinearVelocity(this.id, w); w.delete(); }
  /** How fast the body is turning, in radians per second */
  GetAngularVelocity() { return b2.b2Body_GetAngularVelocity(this.id); }
  /** Change how fast the body is turning, in radians per second */
  SetAngularVelocity(w: number) { b2.b2Body_SetAngularVelocity(this.id, w); }
  /** Push the body, through its center, so that it speeds up a bit (so it does not turn) */
  ApplyForceToCenter(f: { x: number, y: number }) { const w = new b2.b2Vec2(f.x, f.y); b2.b2Body_ApplyForceToCenter(this.id, w, true); w.delete(); }
  /** Is the body static, kinematic, or dynamic? */
  GetType() { return fromB2Type(b2.b2Body_GetType(this.id)); }
  /** Make the body static, kinematic, or dynamic */
  SetType(t: BodyType) { b2.b2Body_SetType(this.id, toB2Type(t)); }
  /** Is the body taking part in the simulation?  A disabled body is not seen or touched by anything. */
  IsEnabled() { return b2.b2Body_IsEnabled(this.id); }
  /** Take the body out of the simulation, or put it back */
  SetEnabled(e: boolean) { if (e) b2.b2Body_Enable(this.id); else b2.b2Body_Disable(this.id); }
  /** Make the body use the more careful (and slower) check for passing through thin things, which a fast body needs */
  SetBullet(b: boolean) { b2.b2Body_SetBullet(this.id, b); }
  /** Wake the body up (or put it to sleep).  A body that is asleep does not move until something touches it. */
  SetAwake(a: boolean) { b2.b2Body_SetAwake(this.id, a); }
  /** Can the body fall asleep when it stops moving?  Turn this off for a body that has to stay awake. */
  SetSleepingAllowed(a: boolean) { b2.b2Body_EnableSleeping(this.id, a); }
  /** Stop the body from turning (or let it turn again) */
  SetFixedRotation(fixed: boolean) {
    const m = new b2.b2MotionLocks(); m.angularZ = fixed;
    b2.b2Body_SetMotionLocks(this.id, m); m.delete();
  }
  /** Change how much the body slows down as it moves (0 means not at all) */
  SetLinearDamping(d: number) { b2.b2Body_SetLinearDamping(this.id, d); }
  /** Change how much the body slows its turning (0 means not at all) */
  SetAngularDamping(d: number) { b2.b2Body_SetAngularDamping(this.id, d); }
  /** Change how strongly gravity pulls on the body: 1 is normal, 0 is not at all, and negative is upward */
  SetGravityScale(s: number) { b2.b2Body_SetGravityScale(this.id, s); }
  /** Work out the mass again, after a density has changed */
  ResetMassData() { b2.b2Body_UpdateMassFromShapes(this.id); }
  /** Convert a point on the body (relative to its center) to world coordinates */
  GetWorldPoint(local: { x: number, y: number }, out: Vec2 = new Vec2()) {
    const l = new b2.b2Vec2(local.x, local.y); const p = b2.b2Body_GetWorldPoint(this.id, l);
    out.Set(p.x, p.y); l.delete(); p.delete(); return out;
  }

  /** Convert a point in world coordinates to one relative to the body's center */
  GetLocalPoint(world: { x: number, y: number }, out: Vec2 = new Vec2()) {
    const w = new b2.b2Vec2(world.x, world.y); const p = b2.b2Body_GetLocalPoint(this.id, w);
    out.Set(p.x, p.y); w.delete(); p.delete(); return out;
  }

  /** Attach a shape to the body */
  CreateFixture(def: FixtureDef) {
    const f = new PhysicsFixture(this, def, this.world.nextKey());
    this.fixtures.push(f);
    this.world.register(f);
    return f;
  }
  /** Remove a shape from the body */
  DestroyFixture(f: PhysicsFixture) {
    const i = this.fixtures.indexOf(f);
    if (i < 0) return;
    this.fixtures.splice(i, 1);
    this.world.unregister(f);
    f.destroy();
  }
  /** The shapes attached to the body */
  GetFixtures() { return this.fixtures; }
}

/** The settings for a revolute joint */
export interface RevoluteJointDef {
  /** The first body */
  bodyA: PhysicsBody;
  /** The second body */
  bodyB: PhysicsBody;
  /** Where the joint is, relative to body A's center */
  localAnchorA: { x: number, y: number };
  /** Where the joint is, relative to body B's center */
  localAnchorB: { x: number, y: number };
  /** If given, the smallest and largest angle (in radians) that body B can turn to, relative to body A */
  limits?: { lower: number, upper: number };
  /** If given, a motor that turns the joint: the speed it aims for (radians per second) and the most torque it may use */
  motor?: { speed: number, torque: number };
}

/** The settings for a weld joint */
export interface WeldJointDef {
  /** The first body */
  bodyA: PhysicsBody;
  /** The second body */
  bodyB: PhysicsBody;
  /** Where the joint is, relative to body A's center */
  localAnchorA: { x: number, y: number };
  /** Where the joint is, relative to body B's center */
  localAnchorB: { x: number, y: number };
  /** The angle between the bodies that the joint holds */
  referenceAngle: number;
}

/** The settings for a distance joint */
export interface DistanceJointDef {
  /** The first body */
  bodyA: PhysicsBody;
  /** The second body */
  bodyB: PhysicsBody;
  /** Where the joint is, relative to body A's center */
  localAnchorA: { x: number, y: number };
  /** Where the joint is, relative to body B's center */
  localAnchorB: { x: number, y: number };
  /** How far apart the anchors are held */
  length: number;
  /** If given, the joint is a spring with this frequency; otherwise it is rigid */
  frequencyHz?: number;
  /** For a spring, how quickly it stops bouncing: 0 never stops, and 1 stops without any overshoot.  Defaults to 1. */
  dampingRatio?: number;
  /** Do the two bodies collide with each other? */
  collideConnected?: boolean;
}

/** A joint between two bodies */
export class PhysicsJoint {
  /** @internal Box2D's ID for the joint */ id: any;
  /** @internal False once the joint has been destroyed */ alive = true;
  /**
   * @internal
   *
   * @param type  What kind of joint this is
   * @param bodyA The first body
   * @param bodyB The second body
   * @param id    Box2D's ID for the joint
   */
  constructor(readonly type: JointType, readonly bodyA: PhysicsBody, readonly bodyB: PhysicsBody, id: any) { this.id = id; }
  /** Is this a revolute, weld, or distance joint? */
  GetType() { return this.type; }
  /** The first body that the joint holds */
  GetBodyA() { return this.bodyA; }
  /** The second body that the joint holds */
  GetBodyB() { return this.bodyB; }
  /** Where the joint is on body A, in world coordinates */
  GetAnchorA(out = new Vec2()) { return out.Set(...this.anchor(this.bodyA, "A")); }
  /** Where the joint is on body B, in world coordinates */
  GetAnchorB(out = new Vec2()) { return out.Set(...this.anchor(this.bodyB, "B")); }
  /** Where one end of the joint is, in world coordinates, as an [x, y] pair */
  private anchor(body: PhysicsBody, which: "A" | "B"): [number, number] {
    const f = which === "A" ? b2.b2Joint_GetLocalFrameA(this.id) : b2.b2Joint_GetLocalFrameB(this.id);
    const r = body.GetWorldPoint({ x: f.p.x, y: f.p.y });
    f.delete();
    return [r.x, r.y];
  }
  /** Turn a revolute joint's motor on or off */
  EnableMotor(on: boolean) { b2.b2RevoluteJoint_EnableMotor(this.id, on); }
  /** Change the speed (radians per second) that a revolute joint's motor tries to reach */
  SetMotorSpeed(speed: number) { b2.b2RevoluteJoint_SetTargetMotorSpeed(this.id, speed); }
  /** Change the most torque that a revolute joint's motor can use.  Infinity means "as much as it takes". */
  SetMaxMotorTorque(torque: number) { b2.b2RevoluteJoint_SetMaxMotorTorque(this.id, clampTorque(torque)); }
}

/** Box2D 3 refuses an infinite torque, so "as much as it takes" is a very large number instead */
function clampTorque(t: number) { return Math.min(t, 1e30); }

/** Turn our kind of body into Box2D's */
function toB2Type(t: BodyType) {
  return t === BodyType.DYNAMIC ? b2.b2BodyType.b2_dynamicBody : t === BodyType.KINEMATIC ? b2.b2BodyType.b2_kinematicBody : b2.b2BodyType.b2_staticBody;
}
/** Turn Box2D's kind of body into ours */
function fromB2Type(t: any) {
  return t === b2.b2BodyType.b2_dynamicBody ? BodyType.DYNAMIC : t === b2.b2BodyType.b2_kinematicBody ? BodyType.KINEMATIC : BodyType.STATIC;
}

/** An axis-aligned box, for `QueryAABB` */
export interface Aabb { lowerBound: { x: number, y: number }, upperBound: { x: number, y: number } }

/** A world: the bodies, the joints, gravity, and the clock */
export class PhysicsWorld {
  /** @internal Box2D's ID for the world */ id: any;
  /** Who hears about contacts */
  private listener?: ContactListener;
  /** Every fixture in the world, by its key, so a Box2D shape can be turned back into a fixture */
  private byKey = new Map<number, PhysicsFixture>();
  /** Every joint in the world */
  private joints = new Set<PhysicsJoint>();
  /** The last key that was given out */
  private keys = 0;
  /** The one contact object that is reused for every report, so that reporting does not make garbage */
  private contact = new PhysicsContact();
  /** The current gravity (Box2D has it, but making a copy for every `GetGravity` is slower) */
  private gravity = new Vec2();
  /** @internal Do solid shapes need to ask for pre-solve callbacks?  (True once the listener has a `PreSolve`.) */
  wantsPreSolve = false;

  /**
   * Make an empty world
   *
   * @param gravity The acceleration due to gravity, in meters per second per second.  Downward is positive y.
   */
  constructor(gravity: { x: number, y: number }) {
    const wd = b2.b2DefaultWorldDef();
    wd.gravity.x = gravity.x; wd.gravity.y = gravity.y;
    this.gravity.Set(gravity.x, gravity.y);
    this.id = b2.b2CreateWorld(wd);
    wd.delete();
    // Without this, a body that rests on another is not asked about again, so
    // the pre-solve rules would not run every step
    b2.b2World_SetContactRecycleDistance(this.id, 0);
  }

  /** Free everything in the world.  The world can't be used afterward. */
  destroy() { b2.b2DestroyWorld(this.id); this.byKey.clear(); this.joints.clear(); }

  /** Choose who hears about contacts */
  SetContactListener(l: ContactListener) {
    this.listener = l;
    if (l.PreSolve) {
      this.wantsPreSolve = true;
      b2.b2World_SetPreSolveCallback(this.id, (a: any, b: any, manifold: any) => this.preSolve(a, b, manifold), null);
    }
  }

  /** The acceleration due to gravity, in meters per second per second */
  GetGravity() { return this.gravity.Clone(); }
  /** Change gravity */
  SetGravity(g: { x: number, y: number }) {
    this.gravity.Set(g.x, g.y);
    const v = new b2.b2Vec2(g.x, g.y); b2.b2World_SetGravity(this.id, v); v.delete();
  }

  /** Make a body */
  CreateBody(def: { type: BodyType, position: { x: number, y: number } }) { return new PhysicsBody(this, def.type, def.position.x, def.position.y); }

  /** Join two bodies so that one turns around a point on the other */
  CreateRevoluteJoint(def: RevoluteJointDef) {
    const d = b2.b2DefaultRevoluteJointDef();
    this.frames(d, def);
    if (def.limits) { d.enableLimit = true; d.lowerAngle = def.limits.lower; d.upperAngle = def.limits.upper; }
    if (def.motor) { d.enableMotor = true; d.motorSpeed = def.motor.speed; d.maxMotorTorque = clampTorque(def.motor.torque); }
    d.base.collideConnected = false;
    return this.finishJoint(JointType.REVOLUTE, def, b2.b2CreateRevoluteJoint(this.id, d), d);
  }

  /** Fuse two bodies together */
  CreateWeldJoint(def: WeldJointDef) {
    const d = b2.b2DefaultWeldJointDef();
    this.frames(d, def, def.referenceAngle);
    d.base.collideConnected = false;
    return this.finishJoint(JointType.WELD, def, b2.b2CreateWeldJoint(this.id, d), d);
  }

  /** Hold two points on two bodies a distance apart (rigidly, or like a spring) */
  CreateDistanceJoint(def: DistanceJointDef) {
    const d = b2.b2DefaultDistanceJointDef();
    this.frames(d, def);
    // Box2D 3 does not allow a length of zero
    d.length = Math.max(def.length, 0.02);
    d.minLength = 0.02; d.maxLength = 1e6;
    if (def.frequencyHz) { d.enableSpring = true; d.hertz = def.frequencyHz; d.dampingRatio = def.dampingRatio ?? 1; }
    else { d.enableLimit = true; d.minLength = d.length; d.maxLength = d.length; }
    d.base.collideConnected = !!def.collideConnected;
    return this.finishJoint(JointType.DISTANCE, def, b2.b2CreateDistanceJoint(this.id, d), d);
  }

  /** Fill in the two bodies and the anchors of a joint definition */
  private frames(d: any, def: { bodyA: PhysicsBody, bodyB: PhysicsBody, localAnchorA: { x: number, y: number }, localAnchorB: { x: number, y: number } }, refAngle = 0) {
    d.base.bodyIdA = def.bodyA.id; d.base.bodyIdB = def.bodyB.id;
    d.base.localFrameA.p.x = def.localAnchorA.x; d.base.localFrameA.p.y = def.localAnchorA.y;
    d.base.localFrameB.p.x = def.localAnchorB.x; d.base.localFrameB.p.y = def.localAnchorB.y;
    if (refAngle) d.base.localFrameB.q.SetAngle(refAngle);
  }

  /** Check the new joint, free the definition, and remember the joint */
  private finishJoint(type: JointType, def: { bodyA: PhysicsBody, bodyB: PhysicsBody }, id: any, d: any) {
    d.delete();
    if (!b2.b2Joint_IsValid(id)) throw new Error("Box2D refused to make the joint (see the console for why)");
    const j = new PhysicsJoint(type, def.bodyA, def.bodyB, id);
    this.joints.add(j);
    return j;
  }

  /** Remove a joint.  It is fine to remove a joint twice. */
  DestroyJoint(j: PhysicsJoint) {
    if (!j.alive) return;
    j.alive = false;
    this.joints.delete(j);
    if (b2.b2Joint_IsValid(j.id)) b2.b2DestroyJoint(j.id);
  }

  /** The joints in the world */
  GetJoints() { return this.joints; }

  /**
   * Call `callback` for every shape whose bounding box overlaps `box`.  The
   * callback returns true to keep looking.
   */
  QueryAABB(box: Aabb, callback: (f: PhysicsFixture) => boolean) {
    const a = new b2.b2AABB();
    a.lowerBound.x = box.lowerBound.x; a.lowerBound.y = box.lowerBound.y;
    a.upperBound.x = box.upperBound.x; a.upperBound.y = box.upperBound.y;
    const filter = b2.b2DefaultQueryFilter(); const origin = new b2.b2Vec2(0, 0);
    const found: PhysicsFixture[] = [];
    b2.b2World_OverlapAABB(this.id, origin, a, filter, (arg: any) => {
      const f = this.byKey.get(b2.b2Shape_GetUserData(arg.shapeId));
      if (f) found.push(f);
      return true;
    });
    a.delete(); filter.delete(); origin.delete();
    // The callbacks run after the search, so that they can safely change the world
    for (const f of found) if (!callback(f)) break;
  }

  /**
   * Move time forward, and then tell the contact listener what happened
   *
   * @param dt The number of seconds
   */
  Step(dt: number) {
    b2.b2World_Step(this.id, dt, 4);
    if (!this.listener) return;
    this.dispatchContacts();
  }

  /** @internal Give out a key that no other fixture in this world has */ nextKey() { return ++this.keys; }
  /** @internal Remember a fixture, so a Box2D shape can be turned back into it */ register(f: PhysicsFixture) { this.byKey.set(f.key, f); }
  /** @internal Forget a fixture that was destroyed */ unregister(f: PhysicsFixture) { this.byKey.delete(f.key); }
  /** @internal A fixture was rebuilt as (or no longer as) a sensor */ sensorChanged(_f: PhysicsFixture) { /* the key is kept, so nothing to update */ }

  /** The fixture for a Box2D shape ID, or undefined if the shape is gone */
  private fixtureOf(shapeId: any) {
    if (!b2.b2Shape_IsValid(shapeId)) return undefined;
    return this.byKey.get(b2.b2Shape_GetUserData(shapeId));
  }

  /** Turn what happened in the last step into calls to the listener */
  private dispatchContacts() {
    const l = this.listener!;
    const c = this.contact;
    const send = (a: PhysicsFixture | undefined, b: PhysicsFixture | undefined, f?: (c: PhysicsContact) => void) => {
      if (!a || !b || !f) return;
      c.fixA = a; c.fixB = b; c.disabled = false; c.manifold = undefined;
      f.call(l, c);
    };
    // Solid shapes that began or stopped touching
    const ce = b2.b2World_GetContactEvents(this.id);
    for (let i = 0; i < ce.beginCount; i++) { const e = ce.GetBeginEvent(i); send(this.fixtureOf(e.shapeIdA), this.fixtureOf(e.shapeIdB), l.BeginContact); e.delete?.(); }
    for (let i = 0; i < ce.endCount; i++) { const e = ce.GetEndEvent(i); send(this.fixtureOf(e.shapeIdA), this.fixtureOf(e.shapeIdB), l.EndContact); }
    ce.delete?.();
    // Sensors.  Two sensors each see the other, but that is one contact
    const se = b2.b2World_GetSensorEvents(this.id);
    const seen = new Set<number>();
    const once = (a: PhysicsFixture, b: PhysicsFixture) => {
      if (!a.IsSensor() || !b.IsSensor()) return true;
      const k = Math.min(a.key, b.key) * 4294967296 + Math.max(a.key, b.key);
      if (seen.has(k)) return false;
      seen.add(k); return true;
    };
    for (let i = 0; i < se.beginCount; i++) {
      const e = se.GetBeginEvent(i); const a = this.fixtureOf(e.sensorShapeId), b = this.fixtureOf(e.visitorShapeId);
      if (a && b && once(a, b)) send(a, b, l.BeginContact);
    }
    seen.clear();
    for (let i = 0; i < se.endCount; i++) {
      const e = se.GetEndEvent(i); const a = this.fixtureOf(e.sensorShapeId), b = this.fixtureOf(e.visitorShapeId);
      if (a && b && once(a, b)) send(a, b, l.EndContact);
    }
    se.delete?.();
  }

  /** Box2D is asking whether two solid shapes should collide this step */
  private preSolve(shapeA: any, shapeB: any, manifold: any) {
    const a = this.fixtureOf(shapeA), b = this.fixtureOf(shapeB);
    const l = this.listener;
    if (!a || !b || !l?.PreSolve) return true;
    const c = this.contact;
    c.fixA = a; c.fixB = b; c.disabled = false; c.manifold = manifold;
    l.PreSolve(c);
    if (c.disabled) manifold.pointCount = 0;
    c.manifold = undefined;
    return true;
  }
}
