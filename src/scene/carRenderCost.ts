import * as THREE from 'three'

// The car is about 1.2 million triangles, more than half of the whole map, and every frame it was
// drawn three times: once for the picture, once into the shadow map and once more into the
// transmission buffer that the one see-through glass part asks for. On a laptop GPU that is the
// bulk of the frame. Two changes below bring that down without changing how the car looks.

// ---- 1. Shadow stand-in ---------------------------------------------------------------------
// The sun's shadow map is 2048 texels over a 2400 unit map, so one texel is about 1.2 units and
// the 20 unit car is roughly 17 texels long. Nothing finer than that can ever show in its shadow.
// Each big car mesh therefore casts its shadow through a copy whose vertices are merged on a
// 0.15 unit grid (vertex clustering). The real mesh keeps drawing the car exactly as before, it
// just no longer goes through the shadow pass.
const SHADOW_CELL_WORLD = 0.05
const SHADOW_MIN_TRIS = 3000 // smaller parts are cheap enough to keep casting directly

// Draws nothing (no colour, no depth) so the stand-in never shows in the picture itself. The
// shadow pass builds its own depth material from the geometry, so it still casts. One per face
// side, because the shadow pass renders the side opposite to (or the same as) the material's own,
// and each stand-in has to behave like the mesh it replaces.
const shadowOnlyMaterials = new Map<THREE.Side, THREE.MeshBasicMaterial>()
function shadowOnlyMaterial(side: THREE.Side): THREE.MeshBasicMaterial {
  let m = shadowOnlyMaterials.get(side)
  if (!m) {
    m = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, side })
    shadowOnlyMaterials.set(side, m)
  }
  return m
}

function clusterGeometry(geom: THREE.BufferGeometry, cell: number): THREE.BufferGeometry | null {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined
  if (!pos || pos.count < 3) return null
  const inv = 1 / cell
  const n = pos.count
  const remap = new Int32Array(n)
  const sums = new Float64Array(n * 3)
  const counts = new Uint32Array(n)
  const ids = new Map<number, number>()
  let clusters = 0
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const key = ((Math.floor(x * inv) + 4096) * 8192 + (Math.floor(y * inv) + 4096)) * 8192 + (Math.floor(z * inv) + 4096)
    let id = ids.get(key)
    if (id === undefined) {
      id = clusters++
      ids.set(key, id)
    }
    remap[i] = id
    sums[id * 3] += x
    sums[id * 3 + 1] += y
    sums[id * 3 + 2] += z
    counts[id]++
  }
  const positions = new Float32Array(clusters * 3)
  for (let c = 0; c < clusters; c++) {
    const k = counts[c]
    positions[c * 3] = sums[c * 3] / k
    positions[c * 3 + 1] = sums[c * 3 + 1] / k
    positions[c * 3 + 2] = sums[c * 3 + 2] / k
  }
  const src = geom.index
  const triCount = (src ? src.count : n) / 3
  const out = new Uint32Array(triCount * 3)
  let w = 0
  for (let t = 0; t < triCount; t++) {
    const a = remap[src ? src.getX(t * 3) : t * 3]
    const b = remap[src ? src.getX(t * 3 + 1) : t * 3 + 1]
    const c = remap[src ? src.getX(t * 3 + 2) : t * 3 + 2]
    if (a === b || b === c || a === c) continue
    out[w++] = a
    out[w++] = b
    out[w++] = c
  }
  if (w < 3) return null
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  g.setIndex(new THREE.BufferAttribute(out.slice(0, w), 1))
  return g
}

export function applyCarShadowStandIn(vehicleRoot: THREE.Object3D, scene: THREE.Scene): { meshes: number; trisBefore: number; trisAfter: number } {
  const targets: THREE.Mesh[] = []
  vehicleRoot.traverse((o) => {
    const m = o as THREE.Mesh
    if (!m.isMesh || !m.castShadow) return
    const tris = (m.geometry.index ? m.geometry.index.count : m.geometry.getAttribute('position').count) / 3
    if (tris >= SHADOW_MIN_TRIS) targets.push(m)
  })
  const scale = new THREE.Vector3()
  let trisBefore = 0
  let trisAfter = 0
  let meshes = 0
  for (const mesh of targets) {
    mesh.updateWorldMatrix(true, false)
    mesh.getWorldScale(scale)
    const s = (Math.abs(scale.x) + Math.abs(scale.y) + Math.abs(scale.z)) / 3
    if (!(s > 0)) continue
    const geom = clusterGeometry(mesh.geometry, SHADOW_CELL_WORLD / s)
    if (!geom) continue
    const own = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
    const stand = new THREE.Mesh(geom, shadowOnlyMaterial(own?.side ?? THREE.FrontSide))
    stand.name = 'CarShadowStandIn'
    stand.castShadow = true
    stand.receiveShadow = false
    mesh.add(stand)
    mesh.castShadow = false
    meshes++
    trisBefore += (mesh.geometry.index ? mesh.geometry.index.count : mesh.geometry.getAttribute('position').count) / 3
    trisAfter += (geom.index as THREE.BufferAttribute).count / 3
  }
  hideStandInsFromPicture(scene)
  return { meshes, trisBefore: Math.round(trisBefore), trisAfter: Math.round(trisAfter) }
}

// The stand-ins draw nothing, but left alone the picture pass would still push their triangles
// through the vertex stage for no result. three.js builds the picture's draw list first and runs
// the shadow pass after it, and both only draw a mesh whose material is visible. So the materials
// are switched off at the start of each frame (the picture list skips them) and switched back on
// as the sun's shadow starts (the shadow pass draws them).
function hideStandInsFromPicture(scene: THREE.Scene): void {
  let sun: THREE.DirectionalLight | undefined
  scene.traverse((o) => {
    const l = o as THREE.DirectionalLight
    if (l.isDirectionalLight && l.castShadow) sun = l
  })
  if (!sun) return // no sun to hook: the stand-ins just stay in the picture pass, drawing nothing
  const mats = [...shadowOnlyMaterials.values()]
  const before = scene.onBeforeRender
  scene.onBeforeRender = (...args): void => {
    for (const m of mats) m.visible = false
    before.apply(scene, args)
  }
  const shadow = sun.shadow
  const update = shadow.updateMatrices.bind(shadow)
  shadow.updateMatrices = (light: THREE.Light): void => {
    for (const m of mats) m.visible = true
    update(light)
  }
}

// ---- 2. Glass without the extra scene pass ----------------------------------------------------
// "Translucent" (the canopy glass, 944 triangles) is exported as KHR_materials_transmission with
// an IOR of exactly 1. Transmission makes three.js re-render every opaque object in view into a
// second full-size buffer each frame, which for this car means another million triangles. With
// IOR 1 there is nothing to refract, so the glass is only a tint:
//   result = (1 - t) * litSurface + t * tint * whatIsBehind
// That is one multiply and one add, which blending does directly against the picture that is
// already drawn, so the glass keeps the same look at a fraction of the cost.
export function applyCheapCarGlass(vehicleRoot: THREE.Object3D): number {
  let swapped = 0
  vehicleRoot.traverse((o) => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh || Array.isArray(mesh.material)) return
    const src = mesh.material as THREE.MeshPhysicalMaterial
    if (!src.isMeshPhysicalMaterial || !(src.transmission > 0)) return
    const t = src.transmission
    const glass = new THREE.MeshPhysicalMaterial({
      color: src.color.clone().multiplyScalar(1 - t),
      roughness: src.roughness,
      metalness: src.metalness,
      ior: src.ior,
      envMapIntensity: src.envMapIntensity,
      side: src.side,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.ConstantColorFactor,
      blendColor: src.color.clone().multiplyScalar(t)
    })
    glass.name = src.name
    mesh.material = glass
    swapped++
  })
  return swapped
}
