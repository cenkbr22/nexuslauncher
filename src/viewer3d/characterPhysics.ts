import * as THREE from "three";
import type {
  ExportedCosmeticPart,
  PartPhysicsConfig,
  PhysicsBoneDef,
  PhysicsColliderDef,
} from "./types";

interface LoadedPartLike {
  slot: string;
  root: THREE.Object3D;
}

interface ActiveCollider {
  partIdx: number;
  bone: THREE.Object3D;
  boneNameLower: string;
  isBodyHull: boolean;
  /** Compact anatomical Body fallback capsule used ONLY by Back Bling / Cape parts with sparse own colliders. */
  isBackpackBodyCollider: boolean;
  /** Secondary bone endpoint for cross-bone capsules (e.g. spine_02 -> spine_05, thigh_l -> calf_l). */
  endBone?: THREE.Object3D | null;
  type: "capsule" | "sphere" | "plane";
  p0Local: THREE.Vector3;
  p1Local: THREE.Vector3;
  radius: number;
  inner: boolean;
  // Updated once per frame in world space
  p0World: THREE.Vector3;
  p1World: THREE.Vector3;
  worldRadius: number;
  // Broadphase AABB (padded by cullDistance = 0.03m)
  aabbMinX: number;
  aabbMinY: number;
  aabbMinZ: number;
  aabbMaxX: number;
  aabbMaxY: number;
  aabbMaxZ: number;
  active: boolean;
}

interface SimBoneNode {
  partIdx: number;
  isBackpack: boolean;
  bone: THREE.Bone;
  boneNameLower: string;
  parentNameLower: string;
  parentSimIdx: number;
  source: "rb" | "ad" | "spring";
  bindLocalQuat: THREE.Quaternion;
  animRestLocalQuat: THREE.Quaternion;
  lastAppliedLocalQuat: THREE.Quaternion;
  hasAppliedPhysics: boolean;
  localTipDir: THREE.Vector3;
  segLen: number;
  swingLimitRad: number;
  stiffness: number;
  /** UE AnimDynamics frame-rate-independent damping in [0.45..0.95] via Math.pow(1 - ueDamping, dt) */
  ueDamping: number;
  gravityScale: number;
  windScale: number;
  tipRadius: number;
  windPhase: number;
  // XPBD particle state in world space (tip of bone)
  currTipWorld: THREE.Vector3;
  prevTipWorld: THREE.Vector3;
  velWorld: THREE.Vector3;
  rootWorld: THREE.Vector3;
  prevRootWorld: THREE.Vector3;
  restDirWorld: THREE.Vector3;
  restTipWorld: THREE.Vector3;
  parentWorldQ: THREE.Quaternion;
  restWorldQ: THREE.Quaternion;
  // Collision contact accumulation across XPBD iterations (for zero-explosion Coulomb friction!)
  hadCollision: boolean;
  maxPenetration: number;
  contactNormal: THREE.Vector3;
  initialized: boolean;
  // Bound colliders with safe effective push distance (never crushed to 0!)
  colliderIds: number[];
  colliderPushDist: number[];
}

// UE5 AnimDynamics & RBAN XPBD constants (aligned with Unreal Engine & fortnite.bot)
const MAX_PHYSICS_DT = 1 / 30; // 0.0333s max frame step
const MAX_SUBSTEP_DT = 1 / 60; // 0.01667s target substep
const MAX_SUBSTEPS = 4; // Adaptive up to 4 substeps
const XPBD_POS_ITERATIONS = 6; // 6 position solver iterations per substep (RBAN)
const COULOMB_FRICTION = 0.5; // Sliding friction on shoulders/torso/waist (RBAN)
const BROADPHASE_CULL_PAD = 0.03; // 3cm broadphase padding (cullDistance)
const CORIOLIS_ALPHA = 0.5; // UE AnimDynamics fictitious force scaling
const CENTRIFUGAL_ALPHA = 1.0;

function hashStringPhase(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 6283) / 1000;
}

function quatApproximatelyEqual(
  a: THREE.Quaternion,
  b: THREE.Quaternion
): boolean {
  const dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  return Math.abs(dot) > 0.999995;
}

function isHumanoidBodyBoneName(low: string): boolean {
  return (
    low === "head" ||
    low === "pelvis" ||
    low.startsWith("neck_") ||
    low.startsWith("spine_") ||
    low.startsWith("clavicle_") ||
    low.startsWith("upperarm_") ||
    low.startsWith("lowerarm_") ||
    low.startsWith("thigh_") ||
    low.startsWith("calf_")
  );
}

/**
 * Exact 3D closest points between two finite line segments A(p0..p1) and B(q0..q1)
 * (Ericson, Real-Time Collision Detection §5.1.9). Zero heap allocations.
 * Returns parameter s in [0, 1] along segment A and writes closest points to outA / outB.
 */
function closestPointsSegmentSegment(
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  q0: THREE.Vector3,
  q1: THREE.Vector3,
  outA: THREE.Vector3,
  outB: THREE.Vector3
): number {
  const d1x = p1.x - p0.x;
  const d1y = p1.y - p0.y;
  const d1z = p1.z - p0.z;
  const d2x = q1.x - q0.x;
  const d2y = q1.y - q0.y;
  const d2z = q1.z - q0.z;
  const rx = p0.x - q0.x;
  const ry = p0.y - q0.y;
  const rz = p0.z - q0.z;

  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0;
  let t = 0;

  if (a <= 1e-10 && e <= 1e-10) {
    outA.copy(p0);
    outB.copy(q0);
    return 0;
  }
  if (a <= 1e-10) {
    s = 0;
    t = THREE.MathUtils.clamp(f / e, 0, 1);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-10) {
      t = 0;
      s = THREE.MathUtils.clamp(-c / a, 0, 1);
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      if (denom > 1e-10) {
        s = THREE.MathUtils.clamp((b * f - c * e) / denom, 0, 1);
      } else {
        s = 0;
      }
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = THREE.MathUtils.clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = THREE.MathUtils.clamp((b - c) / a, 0, 1);
      }
    }
  }

  outA.set(p0.x + d1x * s, p0.y + d1y * s, p0.z + d1z * s);
  outB.set(q0.x + d2x * t, q0.y + d2y * t, q0.z + d2z * t);
  return s;
}

/**
 * Real-time UE5-authentic RBAN XPBD + AnimDynamics character physics solver.
 *
 * Key upgrades aligned with UE5 / fortnite.bot:
 *  1. Adaptive substepping (maxSubsteps = 4, target 60Hz) + 6-iteration XPBD position solver
 *     so long hair/coat chains stay smooth, supple, and never buckle or stiffen like a carpet.
 *  2. Full Segment-Segment (Capsule-Capsule) collision against UE5 UPhysicsAsset body hulls
 *     + automatic anatomical humanoid body collider fallback if a Body part had sparse hulls.
 *  3. Zero-explosion contact response (maxDepenetrationVelocity = 0) + Coulomb sliding friction (0.5)
 *     so hair glides cleanly over shoulders, back, and waist without EVER exploding 360°.
 *  4. True UE5 frame-rate-independent damping (`pow(1 - damping, dt)`) & component-space
 *     fictitious forces (Coriolis 0.5 / Centrifugal 1.0) during emotes & camera spins.
 */
export class CharacterPhysicsController {
  private nodes: SimBoneNode[] = [];
  private colliders: ActiveCollider[] = [];
  private gravity = 9.8;
  private elapsed = 0;
  private enabled = true;
  private needsInit = true;

  // Smooth rotational inertia injected from user camera orbit drags
  private orbitAngVelY = 0;
  private orbitAngAccY = 0;
  private prevOrbitAngVelY = 0;

  // Scratch math objects (zero per-frame heap allocations)
  private tmpParentWorldQInv = new THREE.Quaternion();
  private tmpAccel = new THREE.Vector3();
  private tmpDir = new THREE.Vector3();
  private tmpDeltaQ = new THREE.Quaternion();
  private tmpTargetWorldQ = new THREE.Quaternion();
  private tmpTargetLocalQ = new THREE.Quaternion();
  private tmpSegStart = new THREE.Vector3();
  private tmpClosestA = new THREE.Vector3();
  private tmpClosestB = new THREE.Vector3();
  private tmpPush = new THREE.Vector3();
  private tmpAxis = new THREE.Vector3();
  private tmpScale = new THREE.Vector3();
  private tmpNormalMat = new THREE.Matrix3();
  private tmpRootDelta = new THREE.Vector3();
  private tmpSegAB = new THREE.Vector3();
  private tmpSegAP = new THREE.Vector3();
  private tmpVelNew = new THREE.Vector3();
  private tmpBackDir = new THREE.Vector3(0, 0, -1);
  private tmpCharQ = new THREE.Quaternion();
  private tmpVecA = new THREE.Vector3();
  private tmpVecB = new THREE.Vector3();
  private spineBackRef: THREE.Object3D | null = null;
  private attachBackRef: THREE.Object3D | null = null;

  public get activeBoneCount(): number {
    return this.nodes.length;
  }

  public get activeColliderCount(): number {
    return this.colliders.length;
  }

  public clear(): void {
    this.restoreBindPoses();
    this.nodes = [];
    this.colliders = [];
    this.spineBackRef = null;
    this.attachBackRef = null;
    this.orbitAngVelY = 0;
    this.orbitAngAccY = 0;
    this.prevOrbitAngVelY = 0;
    this.needsInit = true;
  }

  public setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.restoreBindPoses();
    } else {
      this.needsInit = true;
    }
  }

  public resetMotion(): void {
    this.orbitAngVelY = 0;
    this.orbitAngAccY = 0;
    this.prevOrbitAngVelY = 0;
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      n.initialized = false;
      n.velWorld.set(0, 0, 0);
    }
    this.needsInit = true;
  }

  /**
   * Injects smooth horizontal angular velocity (rad/s) when the user rotates
   * the character with the mouse so hair, ponytails, earrings, and coats react
   * with authentic centrifugal & tangential inertia just like Fortnite's Locker.
   */
  public injectOrbitDelta(deltaAzimuthRad: number, dt: number): void {
    if (!this.enabled || this.nodes.length === 0 || dt <= 0.0001) return;
    if (!Number.isFinite(deltaAzimuthRad)) return;
    const clampedD = THREE.MathUtils.clamp(deltaAzimuthRad, -0.45, 0.45);
    const instantVel = THREE.MathUtils.clamp(clampedD / Math.max(dt, 0.008), -12, 12);
    this.orbitAngVelY = THREE.MathUtils.lerp(this.orbitAngVelY, instantVel, 0.45);
  }

  public mount(
    loadedParts: LoadedPartLike[],
    payloadParts: ExportedCosmeticPart[]
  ): void {
    this.clear();

    // Build global bone lookup across all loaded parts (preferring Body for body colliders)
    const perPartBones: Array<Map<string, THREE.Bone>> = [];
    const globalBones = new Map<string, THREE.Bone>();

    for (let pIdx = 0; pIdx < loadedParts.length; pIdx++) {
      const bMap = new Map<string, THREE.Bone>();
      const isBody = loadedParts[pIdx].slot.toLowerCase().includes("body");
      loadedParts[pIdx].root.traverse((obj) => {
        const b = obj as THREE.Bone;
        if (!b.isBone || !b.name) return;
        const low = b.name.toLowerCase();
        if (!bMap.has(low)) bMap.set(low, b);
        if (!globalBones.has(low) || isBody) {
          globalBones.set(low, b);
        }
      });
      perPartBones.push(bMap);
    }

    let maxGrav = 0;
    const seenBoneObjects = new Set<THREE.Bone>();
    const seenColliderKeys = new Set<string>();

    // Pass 1: Mount UE5 colliders strictly per-part (matching UE5 AnimGraphNode_RigidBody /
    // AnimDynamics, where each part's simulated hair/cloth collides ONLY against its own
    // tailored OverridePhysicsAsset capsules & Spherical/PlanarLimits — NEVER against another
    // part's oversized ragdoll/bullet-hitbox capsules or synthetic balloon spheres!).
    let needsBackpackBodyFallback = false;
    for (let pIdx = 0; pIdx < loadedParts.length; pIdx++) {
      const partPayload = payloadParts[pIdx];
      const phys: PartPhysicsConfig | null | undefined = partPayload?.physics;
      if (!phys || !Array.isArray(phys.bones) || phys.bones.length === 0) continue;

      if (typeof phys.gravity === "number" && Number.isFinite(phys.gravity) && phys.gravity > 1) {
        maxGrav = Math.max(maxGrav, phys.gravity);
      }

      const isBackpackPart = loadedParts[pIdx].slot.toLowerCase().includes("backpack");
      const ownColliderCount = Array.isArray(phys.colliders) ? phys.colliders.length : 0;
      if (isBackpackPart && ownColliderCount < 3) {
        needsBackpackBodyFallback = true;
      }

      const partBoneMap = perPartBones[pIdx];
      if (Array.isArray(phys.colliders) && phys.colliders.length > 0) {
        for (const cDef of phys.colliders) {
          this.addColliderDef(cDef, pIdx, partBoneMap, globalBones, seenColliderKeys);
        }
      }
    }

    // Track Body back-reference bones so cape-vs-body collisions always eject out the back (-Z)
    this.spineBackRef = globalBones.get("spine_05") || globalBones.get("spine_03") || null;
    this.attachBackRef = globalBones.get("attach_cape") || globalBones.get("attach_backpack") || null;

    if (needsBackpackBodyFallback) {
      this.mountBackpackBodyColliders(globalBones);
    }

    // Pass 2: Mount ALL UE5 simulated bones in topological parent->child order
    for (let pIdx = 0; pIdx < loadedParts.length; pIdx++) {
      const partPayload = payloadParts[pIdx];
      const phys: PartPhysicsConfig | null | undefined = partPayload?.physics;
      if (!phys || !Array.isArray(phys.bones) || phys.bones.length === 0) continue;

      const isBackpackPart = loadedParts[pIdx].slot.toLowerCase().includes("backpack");
      const partBoneMap = perPartBones[pIdx];
      const simNamesInPart = new Set<string>(
        phys.bones.map((b) => (b.bone || "").toLowerCase())
      );

      for (const bDef of phys.bones) {
        this.addSimBoneDef(bDef, pIdx, isBackpackPart, partBoneMap, simNamesInPart, seenBoneObjects);
      }
    }

    // Resolve parentSimIdx for fast parent->child chain awareness
    const nodeIdxByBone = new Map<THREE.Bone, number>();
    for (let i = 0; i < this.nodes.length; i++) {
      nodeIdxByBone.set(this.nodes[i].bone, i);
    }
    for (let i = 0; i < this.nodes.length; i++) {
      const p = this.nodes[i].bone.parent;
      if (p && (p as THREE.Bone).isBone) {
        const pi = nodeIdxByBone.get(p as THREE.Bone);
        this.nodes[i].parentSimIdx = pi !== undefined ? pi : -1;
      }
    }

    this.gravity = maxGrav > 1 ? THREE.MathUtils.clamp(maxGrav, 6.0, 14.0) : 9.8;
    this.needsInit = true;
  }

  private mountBackpackBodyColliders(globalBones: Map<string, THREE.Bone>): void {
    const pushSeg = (nameA: string, nameB: string, radius: number) => {
      const a = globalBones.get(nameA);
      const b = globalBones.get(nameB);
      if (!a || !b) return;
      this.colliders.push({
        partIdx: -1,
        bone: a,
        endBone: b,
        boneNameLower: nameA,
        isBodyHull: true,
        isBackpackBodyCollider: true,
        type: "capsule",
        p0Local: new THREE.Vector3(),
        p1Local: new THREE.Vector3(),
        radius,
        inner: false,
        p0World: new THREE.Vector3(),
        p1World: new THREE.Vector3(),
        worldRadius: radius,
        aabbMinX: 0,
        aabbMinY: 0,
        aabbMinZ: 0,
        aabbMaxX: 0,
        aabbMaxY: 0,
        aabbMaxZ: 0,
        active: true,
      });
    };
    const pushSphere = (name: string, radius: number) => {
      const b = globalBones.get(name);
      if (!b) return;
      this.colliders.push({
        partIdx: -1,
        bone: b,
        boneNameLower: name,
        isBodyHull: true,
        isBackpackBodyCollider: true,
        type: "sphere",
        p0Local: new THREE.Vector3(),
        p1Local: new THREE.Vector3(),
        radius,
        inner: false,
        p0World: new THREE.Vector3(),
        p1World: new THREE.Vector3(),
        worldRadius: radius,
        aabbMinX: 0,
        aabbMinY: 0,
        aabbMinZ: 0,
        aabbMaxX: 0,
        aabbMaxY: 0,
        aabbMaxZ: 0,
        active: true,
      });
    };

    // Compact anatomical silhouette matching Fortnite Body proportions (glutes/torso/thighs/calves)
    pushSeg("spine_02", "spine_05", 0.118);
    pushSphere("pelvis", 0.130);
    pushSeg("thigh_l", "calf_l", 0.088);
    pushSeg("thigh_r", "calf_r", 0.088);
    pushSeg("calf_l", "foot_l", 0.068);
    pushSeg("calf_r", "foot_r", 0.068);
  }

  private addColliderDef(
    cDef: PhysicsColliderDef,
    partIdx: number,
    partBoneMap: Map<string, THREE.Bone>,
    globalBones: Map<string, THREE.Bone>,
    seenKeys: Set<string>
  ): void {
    const low = (cDef.bone || "").toLowerCase();
    if (!low) return;
    const isBodyHull = cDef.type !== "plane" && !cDef.inner && isHumanoidBodyBoneName(low);
    // Prefer global Body bone for body hulls so Head/FaceAcc hair collides with the live animated Body!
    const bone = isBodyHull
      ? globalBones.get(low) || partBoneMap.get(low)
      : partBoneMap.get(low) || globalBones.get(low);
    if (!bone) return;

    const p0 = Array.isArray(cDef.p0) && cDef.p0.length >= 3 ? cDef.p0 : [0, 0, 0];
    const p1 = Array.isArray(cDef.p1) && cDef.p1.length >= 3 ? cDef.p1 : p0;
    const rad = typeof cDef.radius === "number" && Number.isFinite(cDef.radius) ? cDef.radius : 0.04;

    const key = `${partIdx}|${low}|${cDef.type}|${p0[0].toFixed(3)}|${p0[1].toFixed(3)}|${p0[2].toFixed(3)}|${rad.toFixed(3)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);

    this.colliders.push({
      partIdx,
      bone,
      boneNameLower: low,
      isBodyHull,
      isBackpackBodyCollider: false,
      type: cDef.type || "capsule",
      p0Local: new THREE.Vector3(p0[0], p0[1], p0[2]),
      p1Local: new THREE.Vector3(p1[0], p1[1], p1[2]),
      radius: Math.max(0, Math.min(0.45, rad)),
      inner: Boolean(cDef.inner),
      p0World: new THREE.Vector3(),
      p1World: new THREE.Vector3(),
      worldRadius: rad,
      aabbMinX: 0,
      aabbMinY: 0,
      aabbMinZ: 0,
      aabbMaxX: 0,
      aabbMaxY: 0,
      aabbMaxZ: 0,
      active: true,
    });
  }

  private addSimBoneDef(
    bDef: PhysicsBoneDef,
    partIdx: number,
    isBackpack: boolean,
    partBoneMap: Map<string, THREE.Bone>,
    simNamesInPart: Set<string>,
    seenBoneObjects: Set<THREE.Bone>
  ): void {
    const low = (bDef.bone || "").toLowerCase();
    if (!low) return;
    const bone = partBoneMap.get(low);
    if (!bone || seenBoneObjects.has(bone)) return;
    seenBoneObjects.add(bone);

    // Determine exact bone-local tip offset & segment length
    const tipVec = new THREE.Vector3();
    let foundTip = false;

    const simChildren: THREE.Bone[] = [];
    const otherChildren: THREE.Bone[] = [];
    for (const ch of bone.children) {
      const cb = ch as THREE.Bone;
      if (!cb.isBone) continue;
      const len = cb.position.length();
      if (len < 0.008 || len > 0.45) continue;
      if (simNamesInPart.has(cb.name.toLowerCase())) simChildren.push(cb);
      else otherChildren.push(cb);
    }

    const chosenChildren = simChildren.length > 0 ? simChildren : otherChildren;
    if (chosenChildren.length > 0) {
      for (const ch of chosenChildren) tipVec.add(ch.position);
      tipVec.divideScalar(chosenChildren.length);
      if (tipVec.length() > 0.008) foundTip = true;
    }

    if (!foundTip && Array.isArray(bDef.localTipOffset) && bDef.localTipOffset.length >= 3) {
      tipVec.set(bDef.localTipOffset[0], bDef.localTipOffset[1], bDef.localTipOffset[2]);
      const l = tipVec.length();
      if (l > 0.008) {
        if (l < 0.045) tipVec.setLength(0.065);
        else if (l > 0.22) tipVec.setLength(0.16);
        foundTip = true;
      }
    }

    if (!foundTip) {
      const parentPosLen = bone.position.length();
      if (parentPosLen > 0.01 && parentPosLen < 0.35) {
        const invQ = bone.quaternion.clone().invert();
        tipVec
          .copy(bone.position)
          .applyQuaternion(invQ)
          .setLength(Math.max(0.055, Math.min(0.11, parentPosLen)));
        foundTip = true;
      } else {
        bone.updateWorldMatrix(true, false);
        const wq = new THREE.Quaternion();
        bone.getWorldQuaternion(wq);
        tipVec.set(0, -1, 0).applyQuaternion(wq.invert()).setLength(0.075);
      }
    }

    const segLen = THREE.MathUtils.clamp(tipVec.length(), 0.032, 0.26);
    const localTipDir = tipVec.clone().normalize();

    const swingDeg = THREE.MathUtils.clamp(
      typeof bDef.swingLimitDeg === "number" && Number.isFinite(bDef.swingLimitDeg)
        ? bDef.swingLimitDeg
        : 28,
      4,
      68
    );
    const stiffness = THREE.MathUtils.clamp(
      typeof bDef.stiffness === "number" && Number.isFinite(bDef.stiffness)
        ? bDef.stiffness
        : 0.22,
      0.05,
      0.94
    );

    // Map authentic UE AnimDynamics damping (default 0.70 -> ~pow(1 - ueDamping, dt))
    let ueDamping = 0.76;
    if (
      typeof bDef.angularDamping === "number" &&
      Number.isFinite(bDef.angularDamping)
    ) {
      ueDamping = THREE.MathUtils.clamp(bDef.angularDamping, 0.45, 0.94);
    } else if (typeof bDef.damping === "number" && Number.isFinite(bDef.damping)) {
      // Legacy exporter stored 0.72..0.94; map smoothly to UE AnimDynamics per-second damping
      ueDamping = THREE.MathUtils.clamp(
        0.55 + (bDef.damping - 0.72) * 1.35,
        0.55,
        0.92
      );
    }

    const gravityScale = THREE.MathUtils.clamp(
      typeof bDef.gravityScale === "number" && Number.isFinite(bDef.gravityScale)
        ? bDef.gravityScale
        : 0.9,
      0,
      1.6
    );
    const windScale = THREE.MathUtils.clamp(
      typeof bDef.windScale === "number" && Number.isFinite(bDef.windScale)
        ? bDef.windScale
        : 0.75,
      0,
      1.5
    );
    const tipRadius = THREE.MathUtils.clamp(
      typeof bDef.radius === "number" && Number.isFinite(bDef.radius)
        ? bDef.radius * 0.65
        : 0.015,
      0.008,
      0.028
    );

    const parentNameLower = (bDef.parent || bone.parent?.name || "").toLowerCase();

    this.nodes.push({
      partIdx,
      isBackpack,
      bone,
      boneNameLower: low,
      parentNameLower,
      parentSimIdx: -1,
      source: bDef.source || "rb",
      bindLocalQuat: bone.quaternion.clone(),
      animRestLocalQuat: bone.quaternion.clone(),
      lastAppliedLocalQuat: bone.quaternion.clone(),
      hasAppliedPhysics: false,
      localTipDir,
      segLen,
      swingLimitRad: THREE.MathUtils.degToRad(swingDeg),
      stiffness,
      ueDamping,
      gravityScale,
      windScale,
      tipRadius,
      windPhase: hashStringPhase(low),
      currTipWorld: new THREE.Vector3(),
      prevTipWorld: new THREE.Vector3(),
      velWorld: new THREE.Vector3(),
      rootWorld: new THREE.Vector3(),
      prevRootWorld: new THREE.Vector3(),
      restDirWorld: new THREE.Vector3(),
      restTipWorld: new THREE.Vector3(),
      parentWorldQ: new THREE.Quaternion(),
      restWorldQ: new THREE.Quaternion(),
      hadCollision: false,
      maxPenetration: 0,
      contactNormal: new THREE.Vector3(),
      initialized: false,
      colliderIds: [],
      colliderPushDist: [],
    });
  }

  private restoreBindPoses(): void {
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      if (n.hasAppliedPhysics) {
        if (quatApproximatelyEqual(n.bone.quaternion, n.lastAppliedLocalQuat)) {
          n.bone.quaternion.copy(n.bindLocalQuat);
        }
        n.hasAppliedPhysics = false;
      }
    }
  }

  private updateCollidersWorld(): void {
    for (let i = 0; i < this.colliders.length; i++) {
      const col = this.colliders[i];
      col.bone.updateWorldMatrix(false, false);
      const mw = col.bone.matrixWorld;
      if (col.endBone && col.type === "capsule") {
        col.p0World.setFromMatrixPosition(mw);
        col.endBone.updateWorldMatrix(false, false);
        col.p1World.setFromMatrixPosition(col.endBone.matrixWorld);
        col.worldRadius = col.radius;
        const pad = col.worldRadius + BROADPHASE_CULL_PAD;
        col.aabbMinX = Math.min(col.p0World.x, col.p1World.x) - pad;
        col.aabbMinY = Math.min(col.p0World.y, col.p1World.y) - pad;
        col.aabbMinZ = Math.min(col.p0World.z, col.p1World.z) - pad;
        col.aabbMaxX = Math.max(col.p0World.x, col.p1World.x) + pad;
        col.aabbMaxY = Math.max(col.p0World.y, col.p1World.y) + pad;
        col.aabbMaxZ = Math.max(col.p0World.z, col.p1World.z) + pad;
        continue;
      }
      col.p0World.copy(col.p0Local).applyMatrix4(mw);
      if (col.type === "capsule") {
        col.p1World.copy(col.p1Local).applyMatrix4(mw);
        this.tmpScale.setFromMatrixScale(mw);
        const s =
          (Math.abs(this.tmpScale.x) +
            Math.abs(this.tmpScale.y) +
            Math.abs(this.tmpScale.z)) /
          3;
        col.worldRadius = col.radius * (s > 0.01 ? s : 1);
        const pad = col.worldRadius + BROADPHASE_CULL_PAD;
        col.aabbMinX = Math.min(col.p0World.x, col.p1World.x) - pad;
        col.aabbMinY = Math.min(col.p0World.y, col.p1World.y) - pad;
        col.aabbMinZ = Math.min(col.p0World.z, col.p1World.z) - pad;
        col.aabbMaxX = Math.max(col.p0World.x, col.p1World.x) + pad;
        col.aabbMaxY = Math.max(col.p0World.y, col.p1World.y) + pad;
        col.aabbMaxZ = Math.max(col.p0World.z, col.p1World.z) + pad;
      } else if (col.type === "sphere") {
        this.tmpScale.setFromMatrixScale(mw);
        const s =
          (Math.abs(this.tmpScale.x) +
            Math.abs(this.tmpScale.y) +
            Math.abs(this.tmpScale.z)) /
          3;
        col.worldRadius = col.radius * (s > 0.01 ? s : 1);
        const pad = col.worldRadius + BROADPHASE_CULL_PAD;
        col.aabbMinX = col.p0World.x - pad;
        col.aabbMinY = col.p0World.y - pad;
        col.aabbMinZ = col.p0World.z - pad;
        col.aabbMaxX = col.p0World.x + pad;
        col.aabbMaxY = col.p0World.y + pad;
        col.aabbMaxZ = col.p0World.z + pad;
      } else {
        this.tmpNormalMat.getNormalMatrix(mw);
        col.p1World.copy(col.p1Local).applyMatrix3(this.tmpNormalMat).normalize();
        col.worldRadius = 0;
      }
    }
  }

  private distanceSegmentToCollider(
    root: THREE.Vector3,
    tip: THREE.Vector3,
    col: ActiveCollider
  ): number {
    this.tmpSegStart.lerpVectors(root, tip, 0.2);
    if (col.type === "sphere") {
      this.tmpSegAB.subVectors(tip, this.tmpSegStart);
      const abSq = this.tmpSegAB.lengthSq();
      let t = 1;
      if (abSq > 1e-8) {
        this.tmpSegAP.subVectors(col.p0World, this.tmpSegStart);
        t = THREE.MathUtils.clamp(this.tmpSegAP.dot(this.tmpSegAB) / abSq, 0, 1);
      }
      this.tmpClosestA.copy(this.tmpSegStart).addScaledVector(this.tmpSegAB, t);
      return this.tmpClosestA.distanceTo(col.p0World);
    }
    if (col.type === "capsule") {
      closestPointsSegmentSegment(
        this.tmpSegStart,
        tip,
        col.p0World,
        col.p1World,
        this.tmpClosestA,
        this.tmpClosestB
      );
      return this.tmpClosestA.distanceTo(this.tmpClosestB);
    }
    this.tmpSegAP.subVectors(tip, col.p0World);
    return this.tmpSegAP.dot(col.p1World);
  }

  private initializeRestState(characterGroup: THREE.Object3D): void {
    characterGroup.updateMatrixWorld(true);
    this.updateCollidersWorld();

    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      n.bone.updateWorldMatrix(true, false);
      n.rootWorld.setFromMatrixPosition(n.bone.matrixWorld);
      n.bone.getWorldQuaternion(n.restWorldQ);
      n.restDirWorld.copy(n.localTipDir).applyQuaternion(n.restWorldQ).normalize();
      n.currTipWorld.copy(n.rootWorld).addScaledVector(n.restDirWorld, n.segLen);
      n.prevTipWorld.copy(n.currTipWorld);
      n.prevRootWorld.copy(n.rootWorld);
      n.velWorld.set(0, 0, 0);
      n.initialized = true;

      // Bind ONLY colliders authored for THIS part's PhysicsAsset / AnimDynamics node,
      // and calibrate rest clearance so hair/capes NEVER flare or balloon outward at rest!
      n.colliderIds = [];
      n.colliderPushDist = [];
      for (let cIdx = 0; cIdx < this.colliders.length; cIdx++) {
        const col = this.colliders[cIdx];
        if (col.isBackpackBodyCollider) {
          // Cross-part anatomical Body capsules are ONLY bound by Back Bling / Cape parts!
          if (!n.isBackpack) continue;
        } else {
          // Strict UE5 per-part collider isolation: Body ragdoll hitboxes NEVER push FaceAcc/Hat hair!
          if (col.partIdx !== n.partIdx) continue;
        }
        if (col.boneNameLower === n.boneNameLower) continue;

        const d0 = this.distanceSegmentToCollider(n.rootWorld, n.currTipWorld, col);
        if (col.type === "plane") {
          if (d0 >= -0.04) {
            n.colliderIds.push(cIdx);
            n.colliderPushDist.push(Math.min(n.tipRadius, Math.max(-0.02, d0 - 0.002)));
          }
        } else if (col.inner) {
          if (d0 <= col.worldRadius + 0.14) {
            n.colliderIds.push(cIdx);
            n.colliderPushDist.push(Math.max(col.worldRadius, d0 + 0.005));
          }
        } else if (col.isBackpackBodyCollider) {
          // For cape-vs-body fallback capsules, ALWAYS use the full anatomical radius even if the
          // cape started clipped inside the pelvis/thighs at rest (otherwise it stays trapped!).
          const ideal = col.worldRadius + n.tipRadius;
          if (d0 > ideal + 0.85) continue;
          n.colliderIds.push(cIdx);
          n.colliderPushDist.push(ideal);
        } else {
          const ideal = col.worldRadius + n.tipRadius;
          if (d0 > ideal + 0.65) continue;
          // Zero-balloon rest calibration: NEVER push outward past the artist-authored rest distance d0!
          // If the strand rests outside the capsule (d0 >= ideal), keep full ideal radius;
          // if it hugs the surface closely at rest (d0 < ideal), cap push strictly at d0 - 0.001
          // so rest silhouette stays 100% authentic while deeper inward clipping is still blocked!
          const safePush = d0 < ideal ? Math.max(0, d0 - 0.001) : ideal;
          if (safePush > 0.008) {
            n.colliderIds.push(cIdx);
            n.colliderPushDist.push(safePush);
          }
        }
      }
    }

    this.needsInit = false;
  }

  private refreshNodeRestTransform(n: SimBoneNode): void {
    const bone = n.bone;
    const parent = bone.parent;
    if (!parent) return;
    bone.quaternion.copy(n.animRestLocalQuat);
    bone.updateMatrix();
    bone.matrixWorld.multiplyMatrices(parent.matrixWorld, bone.matrix);
    n.rootWorld.setFromMatrixPosition(bone.matrixWorld);
    parent.getWorldQuaternion(n.parentWorldQ);
    n.restWorldQ.copy(n.parentWorldQ).multiply(n.animRestLocalQuat);
    n.restDirWorld.copy(n.localTipDir).applyQuaternion(n.restWorldQ).normalize();
    n.restTipWorld.copy(n.rootWorld).addScaledVector(n.restDirWorld, n.segLen);
  }

  private applySolvedBoneTransform(n: SimBoneNode): void {
    const bone = n.bone;
    const parent = bone.parent;
    if (!parent) return;

    this.tmpDir.subVectors(n.currTipWorld, n.rootWorld);
    const len = this.tmpDir.length();
    if (len < 1e-6 || !Number.isFinite(len)) {
      this.tmpDir.copy(n.restDirWorld);
    } else {
      this.tmpDir.multiplyScalar(1 / len);
    }

    this.tmpDeltaQ.setFromUnitVectors(n.restDirWorld, this.tmpDir);
    this.tmpTargetWorldQ.copy(this.tmpDeltaQ).multiply(n.restWorldQ);
    this.tmpParentWorldQInv.copy(n.parentWorldQ).invert();
    this.tmpTargetLocalQ
      .copy(this.tmpParentWorldQInv)
      .multiply(this.tmpTargetWorldQ)
      .normalize();

    if (
      Number.isFinite(this.tmpTargetLocalQ.x) &&
      Number.isFinite(this.tmpTargetLocalQ.y) &&
      Number.isFinite(this.tmpTargetLocalQ.z) &&
      Number.isFinite(this.tmpTargetLocalQ.w)
    ) {
      bone.quaternion.copy(this.tmpTargetLocalQ);
      n.lastAppliedLocalQuat.copy(this.tmpTargetLocalQ);
      n.hasAppliedPhysics = true;
      bone.updateMatrix();
      bone.matrixWorld.multiplyMatrices(parent.matrixWorld, bone.matrix);
    }
  }

  public update(rawDt: number, characterGroup: THREE.Object3D): void {
    if (this.nodes.length === 0) return;

    if (!this.enabled) {
      this.restoreBindPoses();
      return;
    }

    const dt = Math.min(MAX_PHYSICS_DT, Math.max(0.001, rawDt));
    this.elapsed += dt;

    // Smoothly decay camera orbit angular velocity & compute angular acceleration
    const decay = Math.exp(-dt * 8.5);
    const nextAngVel = this.orbitAngVelY * decay;
    this.orbitAngAccY = THREE.MathUtils.clamp(
      (nextAngVel - this.prevOrbitAngVelY) / dt,
      -40,
      40
    );
    this.prevOrbitAngVelY = nextAngVel;
    this.orbitAngVelY = Math.abs(nextAngVel) < 0.005 ? 0 : nextAngVel;

    // 1. Capture live animated rest quaternions BEFORE overwriting with physics
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      if (n.hasAppliedPhysics) {
        if (quatApproximatelyEqual(n.bone.quaternion, n.lastAppliedLocalQuat)) {
          n.bone.quaternion.copy(n.bindLocalQuat);
        } else {
          n.bindLocalQuat.copy(n.bone.quaternion);
        }
      }
      n.animRestLocalQuat.copy(n.bone.quaternion);
    }

    if (this.needsInit) {
      this.initializeRestState(characterGroup);
      return;
    }

    // Update animated world transforms once (body, head, spine, arms, colliders)
    characterGroup.updateMatrixWorld(true);
    this.updateCollidersWorld();

    // Live horizontal back direction (-Z in character space) so cape-vs-body collisions always eject backward
    if (this.spineBackRef && this.attachBackRef) {
      this.spineBackRef.updateWorldMatrix(false, false);
      this.attachBackRef.updateWorldMatrix(false, false);
      this.tmpVecA.setFromMatrixPosition(this.spineBackRef.matrixWorld);
      this.tmpVecB.setFromMatrixPosition(this.attachBackRef.matrixWorld);
      this.tmpBackDir.subVectors(this.tmpVecB, this.tmpVecA);
      this.tmpBackDir.y = 0;
      if (this.tmpBackDir.lengthSq() > 1e-6) {
        this.tmpBackDir.normalize();
      } else {
        characterGroup.getWorldQuaternion(this.tmpCharQ);
        this.tmpBackDir.set(0, 0, -1).applyQuaternion(this.tmpCharQ).setY(0).normalize();
      }
    } else {
      characterGroup.getWorldQuaternion(this.tmpCharQ);
      this.tmpBackDir.set(0, 0, -1).applyQuaternion(this.tmpCharQ);
      this.tmpBackDir.y = 0;
      if (this.tmpBackDir.lengthSq() > 1e-6) this.tmpBackDir.normalize();
      else this.tmpBackDir.set(0, 0, -1);
    }

    // Adaptive substepping aligned with UE AnimDynamics (up to 4 substeps at 60Hz)
    const subSteps = THREE.MathUtils.clamp(
      Math.max(2, Math.ceil(dt / MAX_SUBSTEP_DT)),
      1,
      MAX_SUBSTEPS
    );
    const subDt = dt / subSteps;
    const tNow = this.elapsed;

    const omegaY = this.orbitAngVelY;
    const alphaY = this.orbitAngAccY;
    const hasOrbitMotion = Math.abs(omegaY) > 0.015 || Math.abs(alphaY) > 0.05;

    for (let step = 0; step < subSteps; step++) {
      // ── STAGE A: XPBD Velocity Prediction (External Forces + UE Damping) ──
      for (let i = 0; i < this.nodes.length; i++) {
        const n = this.nodes[i];
        if (!n.bone.parent) continue;

        this.refreshNodeRestTransform(n);

        if (!n.initialized) {
          n.currTipWorld.copy(n.restTipWorld);
          n.prevTipWorld.copy(n.restTipWorld);
          n.prevRootWorld.copy(n.rootWorld);
          n.velWorld.set(0, 0, 0);
          n.initialized = true;
          continue;
        }

        // Teleport guard (emote switch / pose jump > 0.28m)
        if (step === 0) {
          this.tmpRootDelta.subVectors(n.rootWorld, n.prevRootWorld);
          if (this.tmpRootDelta.lengthSq() > 0.08) {
            n.currTipWorld.add(this.tmpRootDelta);
            n.prevTipWorld.add(this.tmpRootDelta);
            n.velWorld.multiplyScalar(0.35);
          }
          n.prevRootWorld.copy(n.rootWorld);
        }

        // Save pre-step tip for XPBD velocity derivation
        n.prevTipWorld.copy(n.currTipWorld);
        n.hadCollision = false;
        n.maxPenetration = 0;
        n.contactNormal.set(0, 0, 0);

        // 1. Pose-restoring angular spring (smooth UE AngularSpringConstant response)
        const stiffCurve = Math.pow(n.stiffness, 1.45);
        const springK = THREE.MathUtils.lerp(20, 420, stiffCurve);
        this.tmpAccel.subVectors(n.restTipWorld, n.currTipWorld).multiplyScalar(springK);

        // 2. Balanced UE5 gravity drape (rest pose already reflects equilibrium silhouette,
        //    so gentle gravity keeps natural downward hang without distorting idle poses)
        const gravWeight = (n.source === "rb" ? 0.24 : 0.18) * (1 - n.stiffness * 0.72);
        this.tmpAccel.y -= this.gravity * n.gravityScale * gravWeight;

        // 3. Subtle organic studio air breeze (prevents frozen look on idle poses)
        if (n.windScale > 0.01 && n.stiffness < 0.75) {
          const ph = n.windPhase;
          const wAmp = n.windScale * (1 - n.stiffness * 0.85) * 0.78;
          this.tmpAccel.x +=
            (Math.sin(tNow * 1.42 + ph) * 0.65 +
              Math.sin(tNow * 2.87 + ph * 1.7) * 0.35) *
            wAmp;
          this.tmpAccel.y += Math.sin(tNow * 1.13 + ph * 0.9) * 0.12 * wAmp;
          this.tmpAccel.z +=
            (Math.cos(tNow * 1.27 + ph * 1.3) * 0.55 +
              Math.cos(tNow * 2.41 + ph) * 0.25) *
            wAmp;
        }

        // 4. Component-space fictitious forces on camera spin (Coriolis 0.5 + Centrifugal 1.0)
        if (hasOrbitMotion) {
          const rx = n.currTipWorld.x;
          const rz = n.currTipWorld.z;
          const rHoriz = Math.sqrt(rx * rx + rz * rz);
          const tanScale = (1 - n.stiffness * 0.68) * 1.15;
          const effR = Math.max(rHoriz, 0.16);
          const dirX = rHoriz > 0.02 ? rx / rHoriz : Math.cos(n.windPhase);
          const dirZ = rHoriz > 0.02 ? rz / rHoriz : Math.sin(n.windPhase);
          const tanX = -dirZ * effR;
          const tanZ = dirX * effR;
          this.tmpAccel.x += (tanX * omegaY * 3.4 + tanX * alphaY * 0.24) * tanScale;
          this.tmpAccel.z += (tanZ * omegaY * 3.4 + tanZ * alphaY * 0.24) * tanScale;
          // Outward centrifugal flare proportional to omega^2 * CENTRIFUGAL_ALPHA
          const centMag =
            Math.min(omegaY * omegaY, 14) *
            0.22 *
            CENTRIFUGAL_ALPHA *
            (1 - n.stiffness * 0.72);
          this.tmpAccel.x += dirX * centMag;
          this.tmpAccel.z += dirZ * centMag;
          // Coriolis term: -2 * alpha * (omega x v)
          this.tmpAccel.x += 2 * CORIOLIS_ALPHA * omegaY * n.velWorld.z * 0.35;
          this.tmpAccel.z -= 2 * CORIOLIS_ALPHA * omegaY * n.velWorld.x * 0.35;
        }

        // Clamp external acceleration for unconditional stability
        const accLen = this.tmpAccel.length();
        if (accLen > 110) {
          this.tmpAccel.multiplyScalar(110 / accLen);
        }

        // Semi-implicit Euler velocity update + true UE frame-rate-independent damping
        // `Math.pow(1 - ueDamping, subDt)` plus mild quadratic aerodynamic drag
        n.velWorld.addScaledVector(this.tmpAccel, subDt);
        const ueDecay = Math.pow(1 - n.ueDamping, subDt * 2.2);
        const speed = n.velWorld.length();
        const aeroDrag = 1 / (1 + speed * 0.65 * subDt);
        n.velWorld.multiplyScalar(ueDecay * aeroDrag);

        // Clamp predicted linear velocity so fast dance whips stay silky
        const maxSpeed = Math.min(3.8, n.segLen * 24);
        const clampedSpeed = n.velWorld.length();
        if (clampedSpeed > maxSpeed) {
          n.velWorld.multiplyScalar(maxSpeed / clampedSpeed);
        }

        // Predict unconstrained tip position
        n.currTipWorld.addScaledVector(n.velWorld, subDt);
      }

      // ── STAGE B: 6-Iteration Coupled XPBD Constraint Solver (Distance + Capsule Collision + Swing Cone) ──
      for (let iter = 0; iter < XPBD_POS_ITERATIONS; iter++) {
        for (let i = 0; i < this.nodes.length; i++) {
          const n = this.nodes[i];
          if (!n.bone.parent) continue;

          // Re-sync bone root & rest pose from its parent's latest solved quaternion in this iteration!
          if (iter > 0 || n.parentSimIdx >= 0) {
            this.refreshNodeRestTransform(n);
          }

          // 1. Exact bone-length distance constraint (pre-collision)
          this.tmpDir.subVectors(n.currTipWorld, n.rootWorld);
          let dLen = this.tmpDir.length();
          if (dLen < 1e-6 || !Number.isFinite(dLen)) {
            this.tmpDir.copy(n.restDirWorld);
          } else {
            this.tmpDir.multiplyScalar(1 / dLen);
          }
          n.currTipWorld.copy(n.rootWorld).addScaledVector(this.tmpDir, n.segLen);

          // 2. Capsule-Capsule (Segment-Segment) + Sphere + Plane collision constraints
          //    Testing the bone segment [20%..100%] stops mid-hair penetration into shoulders/chest/waist!
          this.tmpSegStart.lerpVectors(n.rootWorld, n.currTipWorld, 0.2);
          const tipX = n.currTipWorld.x;
          const tipY = n.currTipWorld.y;
          const tipZ = n.currTipWorld.z;
          const segMinX = Math.min(this.tmpSegStart.x, tipX) - n.tipRadius;
          const segMinY = Math.min(this.tmpSegStart.y, tipY) - n.tipRadius;
          const segMinZ = Math.min(this.tmpSegStart.z, tipZ) - n.tipRadius;
          const segMaxX = Math.max(this.tmpSegStart.x, tipX) + n.tipRadius;
          const segMaxY = Math.max(this.tmpSegStart.y, tipY) + n.tipRadius;
          const segMaxZ = Math.max(this.tmpSegStart.z, tipZ) + n.tipRadius;

          let iterCollided = false;

          for (let ci = 0; ci < n.colliderIds.length; ci++) {
            const col = this.colliders[n.colliderIds[ci]];
            const pushDist = n.colliderPushDist[ci];

            if (col.type === "capsule") {
              // Fast AABB broadphase reject
              if (
                segMaxX < col.aabbMinX ||
                segMinX > col.aabbMaxX ||
                segMaxY < col.aabbMinY ||
                segMinY > col.aabbMaxY ||
                segMaxZ < col.aabbMinZ ||
                segMinZ > col.aabbMaxZ
              ) {
                continue;
              }
              const sSeg = closestPointsSegmentSegment(
                this.tmpSegStart,
                n.currTipWorld,
                col.p0World,
                col.p1World,
                this.tmpClosestA,
                this.tmpClosestB
              );
              this.tmpPush.subVectors(this.tmpClosestA, this.tmpClosestB);
              const dist = this.tmpPush.length();
              if (dist < pushDist && dist > 1e-6) {
                const pen = pushDist - dist;
                this.tmpPush.multiplyScalar(1 / dist);
                if (n.isBackpack && col.isBackpackBodyCollider) {
                  const backDot =
                    this.tmpPush.x * this.tmpBackDir.x + this.tmpPush.z * this.tmpBackDir.z;
                  if (backDot < 0.0) {
                    const deflect = 0.22 - backDot;
                    this.tmpPush.x += this.tmpBackDir.x * deflect;
                    this.tmpPush.z += this.tmpBackDir.z * deflect;
                    this.tmpPush.normalize();
                  }
                }
                // Leverage factor converts mid-segment penetration cleanly into tip displacement
                const lever = 1 / Math.max(0.45, 0.2 + 0.8 * sSeg);
                const maxPushFrac = n.isBackpack && col.isBackpackBodyCollider ? 0.65 : 0.55;
                const pushMag = Math.min(pen * lever, n.segLen * maxPushFrac);
                n.currTipWorld.addScaledVector(this.tmpPush, pushMag);
                iterCollided = true;
                n.hadCollision = true;
                if (pen > n.maxPenetration) n.maxPenetration = pen;
                n.contactNormal.addScaledVector(this.tmpPush, pen);
              }
            } else if (col.type === "sphere") {
              if (!col.inner) {
                if (
                  segMaxX < col.aabbMinX ||
                  segMinX > col.aabbMaxX ||
                  segMaxY < col.aabbMinY ||
                  segMinY > col.aabbMaxY ||
                  segMaxZ < col.aabbMinZ ||
                  segMinZ > col.aabbMaxZ
                ) {
                  continue;
                }
              }
              // Segment vs sphere closest point
              this.tmpSegAB.subVectors(n.currTipWorld, this.tmpSegStart);
              const abSq = this.tmpSegAB.lengthSq();
              let sSeg = 1;
              if (abSq > 1e-8) {
                this.tmpSegAP.subVectors(col.p0World, this.tmpSegStart);
                sSeg = THREE.MathUtils.clamp(this.tmpSegAP.dot(this.tmpSegAB) / abSq, 0, 1);
              }
              this.tmpClosestA.copy(this.tmpSegStart).addScaledVector(this.tmpSegAB, sSeg);
              this.tmpPush.subVectors(this.tmpClosestA, col.p0World);
              const dist = this.tmpPush.length();

              if (col.inner) {
                if (dist > pushDist && dist > 1e-6) {
                  const pen = dist - pushDist;
                  this.tmpPush.multiplyScalar(-1 / dist);
                  n.currTipWorld.addScaledVector(this.tmpPush, Math.min(pen, n.segLen * 0.5));
                  iterCollided = true;
                  n.hadCollision = true;
                  if (pen > n.maxPenetration) n.maxPenetration = pen;
                  n.contactNormal.addScaledVector(this.tmpPush, pen);
                }
              } else if (dist < pushDist && dist > 1e-6) {
                const pen = pushDist - dist;
                this.tmpPush.multiplyScalar(1 / dist);
                if (n.isBackpack && col.isBackpackBodyCollider) {
                  const backDot =
                    this.tmpPush.x * this.tmpBackDir.x + this.tmpPush.z * this.tmpBackDir.z;
                  if (backDot < 0.0) {
                    const deflect = 0.22 - backDot;
                    this.tmpPush.x += this.tmpBackDir.x * deflect;
                    this.tmpPush.z += this.tmpBackDir.z * deflect;
                    this.tmpPush.normalize();
                  }
                }
                const lever = 1 / Math.max(0.45, 0.2 + 0.8 * sSeg);
                const maxPushFrac = n.isBackpack && col.isBackpackBodyCollider ? 0.65 : 0.55;
                const pushMag = Math.min(pen * lever, n.segLen * maxPushFrac);
                n.currTipWorld.addScaledVector(this.tmpPush, pushMag);
                iterCollided = true;
                n.hadCollision = true;
                if (pen > n.maxPenetration) n.maxPenetration = pen;
                n.contactNormal.addScaledVector(this.tmpPush, pen);
              }
            } else if (col.type === "plane") {
              this.tmpSegAP.subVectors(n.currTipWorld, col.p0World);
              const sd = this.tmpSegAP.dot(col.p1World);
              if (sd < pushDist) {
                const pen = pushDist - sd;
                n.currTipWorld.addScaledVector(col.p1World, Math.min(pen, n.segLen * 0.5));
                iterCollided = true;
                n.hadCollision = true;
                if (pen > n.maxPenetration) n.maxPenetration = pen;
                n.contactNormal.addScaledVector(col.p1World, pen);
              }
            }
          }

          // 3. Post-collision length normalization + UE5 Swing Cone Constraint
          this.tmpDir.subVectors(n.currTipWorld, n.rootWorld);
          dLen = this.tmpDir.length();
          if (dLen < 1e-6 || !Number.isFinite(dLen)) {
            this.tmpDir.copy(n.restDirWorld);
          } else {
            this.tmpDir.multiplyScalar(1 / dLen);
          }

          // When actively deflected by a body collider, allow gentle extra cone compliance (+22%, max 82°)
          // so the body hull cleanly wins over the cone limit instead of trapping/jittering the strand!
          const effectiveLimit = iterCollided
            ? Math.min(1.43, n.swingLimitRad * 1.22 + 0.08)
            : n.swingLimitRad;

          const dotRest = THREE.MathUtils.clamp(n.restDirWorld.dot(this.tmpDir), -1, 1);
          const angle = Math.acos(dotRest);
          if (angle > effectiveLimit && angle > 1e-5) {
            this.tmpAxis.crossVectors(n.restDirWorld, this.tmpDir);
            const axLen = this.tmpAxis.length();
            if (axLen > 1e-5) {
              this.tmpAxis.multiplyScalar(1 / axLen);
              this.tmpDeltaQ.setFromAxisAngle(this.tmpAxis, effectiveLimit);
              this.tmpDir
                .copy(n.restDirWorld)
                .applyQuaternion(this.tmpDeltaQ)
                .normalize();
            } else {
              this.tmpDir.copy(n.restDirWorld);
            }
          }

          // Re-project tip strictly onto bone-length sphere & update bone matrix for child chain links!
          n.currTipWorld.copy(n.rootWorld).addScaledVector(this.tmpDir, n.segLen);
          this.applySolvedBoneTransform(n);
        }
      }

      // ── STAGE C: XPBD Velocity Derivation + Zero-Explosion Contact Friction ──
      //    Matches UE5 RBAN `maxDepenetrationVelocity = 0` & `friction = 0.5`:
      //    Depenetration push-out NEVER injects explosive bounce velocity (zero 360° flips!),
      //    and hair smoothly slides along shoulders, back, and waist while swaying naturally!
      const invSubDt = 1 / subDt;
      for (let i = 0; i < this.nodes.length; i++) {
        const n = this.nodes[i];
        if (!n.initialized) continue;

        this.tmpVelNew.subVectors(n.currTipWorld, n.prevTipWorld).multiplyScalar(invSubDt);

        if (n.hadCollision && n.contactNormal.lengthSq() > 1e-10) {
          n.contactNormal.normalize();
          const vn = this.tmpVelNew.dot(n.contactNormal);
          // maxDepenetrationVelocity = 0: strip outward velocity injected purely by depenetration
          if (vn > 0) {
            this.tmpVelNew.addScaledVector(n.contactNormal, -vn);
          }
          // Coulomb tangential sliding friction (friction = 0.5)
          const fricBlend = COULOMB_FRICTION * Math.min(1, n.maxPenetration / 0.012 + 0.25);
          const vnAfter = this.tmpVelNew.dot(n.contactNormal);
          // Tangential component = tmpVelNew - vnAfter * contactNormal
          const tx = this.tmpVelNew.x - vnAfter * n.contactNormal.x;
          const ty = this.tmpVelNew.y - vnAfter * n.contactNormal.y;
          const tz = this.tmpVelNew.z - vnAfter * n.contactNormal.z;
          const keep = Math.max(0.25, 1 - fricBlend);
          this.tmpVelNew.set(
            vnAfter * n.contactNormal.x + tx * keep,
            vnAfter * n.contactNormal.y + ty * keep,
            vnAfter * n.contactNormal.z + tz * keep
          );
        }

        // Strict post-solve velocity cap (prevents any numeric blow-up across extreme emote jumps)
        const maxV = Math.min(3.6, n.segLen * 22);
        const vLen = this.tmpVelNew.length();
        if (vLen > maxV) {
          this.tmpVelNew.multiplyScalar(maxV / vLen);
        }

        n.velWorld.copy(this.tmpVelNew);
      }
    }
  }

  /**
   * Diagnostic snapshot of live physics displacement angles (degrees from bind pose)
   * used by automated verification checks.
   */
  public getDiagnostics(): {
    enabled: boolean;
    bones: number;
    colliders: number;
    maxAngleDeg: number;
    avgAngleDeg: number;
    sampleBones: Array<{ name: string; angleDeg: number; limitDeg: number }>;
  } {
    let maxDeg = 0;
    let sumDeg = 0;
    const samples: Array<{ name: string; angleDeg: number; limitDeg: number }> = [];
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      const dot = THREE.MathUtils.clamp(
        Math.abs(n.bone.quaternion.dot(n.animRestLocalQuat)),
        0,
        1
      );
      const deg = THREE.MathUtils.radToDeg(2 * Math.acos(dot));
      if (deg > maxDeg) maxDeg = deg;
      sumDeg += deg;
      if (samples.length < 12) {
        samples.push({
          name: n.bone.name,
          angleDeg: Math.round(deg * 100) / 100,
          limitDeg: Math.round(THREE.MathUtils.radToDeg(n.swingLimitRad) * 10) / 10,
        });
      }
    }
    return {
      enabled: this.enabled,
      bones: this.nodes.length,
      colliders: this.colliders.length,
      maxAngleDeg: Math.round(maxDeg * 100) / 100,
      avgAngleDeg:
        this.nodes.length > 0 ? Math.round((sumDeg / this.nodes.length) * 100) / 100 : 0,
      sampleBones: samples,
    };
  }
}
