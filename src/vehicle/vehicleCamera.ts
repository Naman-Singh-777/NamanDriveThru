import * as THREE from 'three'
import type { Vehicle } from './vehicle'

// Fixed third-person chase camera: above/behind the car, looking forward along
// its travel direction. No orbit, no free look — only smooth follow + a simple
// obstruction check so it doesn't clip through pillars/railings/terrain.
// The follow smoothing used to be `pos.lerp(target, 1 - a^dt)` once per frame. That lags the car by
// a different distance at every frame time (about 10.1 units behind at 16.7 ms and 9.3 at 33 ms, at
// 100 units/s, and far closer after one long frame), so with uneven frame times the camera-to-car
// distance flipped from frame to frame and the car seemed to jump back and forth on screen. The
// follow below solves the same first-order filter exactly for a target that moves in a straight line
// over the frame, so the lag is the same at any frame time. The rates are the ones that give exactly
// the old lag at a steady 60 fps, so the feel at 60 fps is unchanged.
const REF_DT = 1 / 60
const POS_RATE = (Math.pow(0.0001, -REF_DT) - 1) / REF_DT // 1/s, about 9.96
const LOOK_RATE = (Math.pow(0.00005, -REF_DT) - 1) / REF_DT // 1/s, about 10.8

// y <- the filtered value after `dt` seconds, x0 -> x1 being how the target moved over that time.
function follow(y: THREE.Vector3, x0: THREE.Vector3, x1: THREE.Vector3, rate: number, dt: number): void {
  if (dt <= 1e-6) return
  const e = Math.exp(-rate * dt)
  const k = (1 - e) / (rate * dt) // moving-target lag term
  y.x = x1.x - (x1.x - x0.x) * k + (y.x - x0.x) * e
  y.y = x1.y - (x1.y - x0.y) * k + (y.y - x0.y) * e
  y.z = x1.z - (x1.z - x0.z) * k + (y.z - x0.z) * e
}

export class VehicleCamera {
  private camera: THREE.PerspectiveCamera
  private raycaster = new THREE.Raycaster()
  private currentPos = new THREE.Vector3()
  private currentLookAt = new THREE.Vector3()
  private initialized = false

  // Scratch objects: update() runs every frame, so it allocates nothing (no GC hitches).
  private readonly forward = new THREE.Vector3()
  private readonly desired = new THREE.Vector3()
  private readonly rayOrigin = new THREE.Vector3()
  private readonly toCam = new THREE.Vector3()
  private readonly rayDir = new THREE.Vector3()
  private readonly lookTarget = new THREE.Vector3()
  private readonly prevDesired = new THREE.Vector3()
  private readonly prevLookTarget = new THREE.Vector3()
  private readonly hitPoint = new THREE.Vector3()
  private readonly ray = new THREE.Ray()
  private readonly candidates: THREE.Object3D[] = []
  // Per-obstacle world bounds, refreshed only when that obstacle's transform changes. The ray
  // test below uses them to leave out meshes the ray cannot touch (about 600 obstacles, most
  // of them far away), so the exact triangle test runs on a handful instead of all of them.
  private bounds: { obj: THREE.Object3D; box: THREE.Box3; m: Float32Array }[] = []
  private boundsFor: THREE.Object3D[] | null = null

  private readonly rearDistance: number
  private readonly height: number
  private readonly lookAhead: number

  constructor(camera: THREE.PerspectiveCamera, vehicleLength: number) {
    this.camera = camera
    // Pulled back further than the original "6-9m behind" figure — at the tighter
    // distance the car filled almost the whole frame and hid the road ahead. This
    // keeps the same fixed rear/above framing, just further out.
    this.rearDistance = vehicleLength * 1.7
    this.height = vehicleLength * 0.95
    this.lookAhead = vehicleLength * 2.4
  }

  update(vehicle: Vehicle, colliders: THREE.Object3D[], dt: number): void {
    // Follow the pose the car is actually drawn at (interpolated), not the stepped physics pose.
    const pos = vehicle.visualPosition
    const quat = vehicle.visualQuaternion
    const forward = this.forward.set(0, 0, 1).applyQuaternion(quat)

    const desired = this.desired
      .copy(pos)
      .addScaledVector(forward, -this.rearDistance)
    desired.y += this.height

    // obstruction check: ray from just above the car (not the car's own center,
    // which sits right at/near road height and was causing false-positive hits on
    // ground/road geometry) toward the desired camera position.
    const rayOrigin = this.rayOrigin.copy(pos)
    rayOrigin.y += this.height * 0.35
    const toCam = this.toCam.copy(desired).sub(rayOrigin)
    const dist = toCam.length()
    // never let an obstruction pull the camera closer than this — keeps us outside the car
    const minDist = Math.max(this.rearDistance * 0.6, this.height * 0.6)
    if (dist > 0.01 && colliders.length) {
      this.rayDir.copy(toCam).normalize()
      this.raycaster.set(rayOrigin, this.rayDir)
      this.raycaster.far = dist
      const hits = this.raycaster.intersectObjects(this.reachable(colliders, rayOrigin, this.rayDir, dist), true)
      if (hits.length && hits[0].distance < dist) {
        const pullback = Math.max(hits[0].distance - 1.5, minDist)
        desired.copy(rayOrigin).add(toCam.normalize().multiplyScalar(pullback))
      }
    }

    const lookTarget = this.lookTarget.copy(pos).addScaledVector(forward, this.lookAhead)
    lookTarget.y += this.height * 0.25

    if (!this.initialized) {
      this.currentPos.copy(desired)
      this.currentLookAt.copy(lookTarget)
      this.initialized = true
    } else {
      follow(this.currentPos, this.prevDesired, desired, POS_RATE, dt)
      follow(this.currentLookAt, this.prevLookTarget, lookTarget, LOOK_RATE, dt)
    }
    this.prevDesired.copy(desired)
    this.prevLookTarget.copy(lookTarget)

    this.camera.position.copy(this.currentPos)
    this.camera.up.set(0, 1, 0)
    this.camera.lookAt(this.currentLookAt)
  }

  // The obstacles whose bounds the ray segment origin -> origin + dir * dist can reach. Bounds
  // only ever over-estimate a mesh, so this never drops a mesh the exact test would have hit.
  private reachable(colliders: THREE.Object3D[], origin: THREE.Vector3, dir: THREE.Vector3, dist: number): THREE.Object3D[] {
    if (this.boundsFor !== colliders) {
      this.boundsFor = colliders
      this.bounds = colliders.map((obj) => ({ obj, box: new THREE.Box3(), m: new Float32Array(16).fill(NaN) }))
    }
    this.ray.set(origin, dir)
    const out = this.candidates
    out.length = 0
    const limit = (dist + 0.05) * (dist + 0.05)
    for (const e of this.bounds) {
      const me = e.obj.matrixWorld.elements
      let moved = false
      for (let i = 0; i < 16; i++) {
        if (e.m[i] !== me[i]) {
          moved = true
          break
        }
      }
      if (moved) {
        e.obj.updateWorldMatrix(true, false)
        e.box.setFromObject(e.obj)
        e.box.expandByScalar(0.05)
        for (let i = 0; i < 16; i++) e.m[i] = e.obj.matrixWorld.elements[i]
      }
      if (e.box.isEmpty()) {
        out.push(e.obj) // no bounds to judge by: keep it for the exact test
        continue
      }
      if (e.box.containsPoint(origin)) {
        out.push(e.obj)
        continue
      }
      const hit = this.ray.intersectBox(e.box, this.hitPoint)
      if (hit && hit.distanceToSquared(origin) <= limit) out.push(e.obj)
    }
    return out
  }

  // WEB-FIX-08: called once when switching back from the diagnostic camera (see
  // diagnosticCamera.ts) so this camera re-anchors at its current desired position
  // instead of lerping across the map from wherever it was last left off. Does not
  // change update()'s normal per-frame behavior at all.
  reset(): void {
    this.initialized = false
  }
}
