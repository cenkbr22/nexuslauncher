import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { SMAAPass } from "three/examples/jsm/postprocessing/SMAAPass.js";
import type { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { createUeAcesPass } from "./ueAcesPass";
import { CharacterPhysicsController } from "./characterPhysics";
import { EmoteAudioPlayer } from "./emoteAudio";
import {
  type ActiveEmoteVfxInstance,
  CharacterVfxController,
  createEmoteVfxInstance,
  disposeSharedVfxTextures,
  updateEmoteVfxInstance,
} from "./emoteVfx";
import {
  type AnimCurvesEntry,
  collectFacialRig,
  FacialExpressionDriver,
  type FacialRig,
} from "./facialRig";
import {
  applyMaterialFixes,
  clearSharedTextureCaches,
  disposeObject3D,
  downscaleEmbeddedSceneTextures,
  resolveSidecarUrl,
  setGlobalTextureAnisotropy,
  sharedCelLightDirView,
  sharedHoloTime,
} from "./fortniteShaders";
import type {
  EmotePropDef,
  ExportedAnimData,
  ExportedCosmeticPart,
  ExportedCosmeticPayload,
  ExportedEmotePayload,
  ExportedPickaxePayload,
  FacialRigData,
} from "./types";

export type ViewerQualityMode = "ultra" | "balanced";
export type ViewerBackdropTheme = "locker" | "studio";

export interface ViewerRenderStats {
  fps: number;
  cpuMs: number;
  drawCalls: number;
  triangles: number;
  width: number;
  height: number;
  dpr: number;
  quality: ViewerQualityMode;
  smaaActive: boolean;
  physicsBones: number;
  physicsColliders: number;
}

interface LoadedPart {
  slot: string;
  root: THREE.Object3D;
  attachTo: ExportedCosmeticPart["attachTo"];
  mountWrapper: THREE.Group | null;
  facialRig: FacialRig | null;
  proxyBones: Array<{ proxy: THREE.Bone; source: THREE.Bone }>;
  restLockedBones: Array<{ bone: THREE.Bone; restQuat: THREE.Quaternion; restPos: THREE.Vector3 }>;
  mixer: THREE.AnimationMixer;
  lobbyAction: THREE.AnimationAction | null;
  emoteAction: THREE.AnimationAction | null;
  emoteLoopAction: THREE.AnimationAction | null;
  // UE5 SetLeaderPoseComponent: follower bones that copy the Body (leader) bone transforms by name
  leaderPairs: Array<{ follower: THREE.Bone; leader: THREE.Bone }>;
}

const _lpInvParent = new THREE.Matrix4();
const _lpLocal = new THREE.Matrix4();

function applyPartMorphWeights(
  root: THREE.Object3D,
  morphWeights: Record<string, number> | null | undefined
): void {
  if (!morphWeights) return;
  const entries = Object.entries(morphWeights);
  if (entries.length === 0) return;

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.morphTargetDictionary || !mesh.morphTargetInfluences) return;
    const dict = mesh.morphTargetDictionary;
    const lowerMap = new Map<string, number>();
    for (const [k, idx] of Object.entries(dict)) {
      lowerMap.set(k.toLowerCase(), idx);
    }
    for (const [mName, weight] of entries) {
      if (!Number.isFinite(weight)) continue;
      const idx = dict[mName] ?? lowerMap.get(mName.toLowerCase());
      if (idx !== undefined && idx >= 0 && idx < mesh.morphTargetInfluences.length) {
        mesh.morphTargetInfluences[idx] = weight;
      }
    }
  });
}

function buildShoeMatrix(
  tr: { pos: number[]; rot: number[]; scale: number[] } | null | undefined,
  fallbackScale: number
): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  if (!tr) {
    const s = Number.isFinite(fallbackScale) && fallbackScale > 0.05 ? fallbackScale : 1;
    m.makeScale(s, s, s);
    return m;
  }
  const pos = new THREE.Vector3(tr.pos?.[0] ?? 0, tr.pos?.[1] ?? 0, tr.pos?.[2] ?? 0);
  const quat = new THREE.Quaternion(
    tr.rot?.[0] ?? 0,
    tr.rot?.[1] ?? 0,
    tr.rot?.[2] ?? 0,
    tr.rot?.[3] ?? 1
  ).normalize();
  const scl = new THREE.Vector3(
    tr.scale?.[0] || fallbackScale || 1,
    tr.scale?.[1] || fallbackScale || 1,
    tr.scale?.[2] || fallbackScale || 1
  );
  m.compose(pos, quat, scl);
  return m;
}

/**
 * Applies Fortnite Cobbler/Mutable per-character LeftShoeTransform & RightShoeTransform
 * to shoe/sock mesh vertices, normals, and morph deltas in bind-pose space before skinning.
 */
function applyShoeFittingGeometry(
  root: THREE.Object3D,
  fitting: ExportedCosmeticPart["shoeFitting"]
): void {
  if (!fitting) return;
  const fallbackScale =
    typeof fitting.scale === "number" && Number.isFinite(fitting.scale) && fitting.scale > 0.05
      ? fitting.scale
      : 1.0;
  const matL = buildShoeMatrix(fitting.leftTransform, fallbackScale);
  const matR = buildShoeMatrix(fitting.rightTransform, fallbackScale);
  const linL = new THREE.Matrix3().setFromMatrix4(matL);
  const linR = new THREE.Matrix3().setFromMatrix4(matR);
  const normL = new THREE.Matrix3().getNormalMatrix(matL);
  const normR = new THREE.Matrix3().getNormalMatrix(matR);

  const tmp = new THREE.Vector3();
  root.traverse((obj) => {
    const sm = obj as THREE.SkinnedMesh;
    if (!sm.isMesh || !sm.geometry) return;
    const geom = sm.geometry;
    const posAttr = geom.attributes.position as THREE.BufferAttribute | undefined;
    if (!posAttr) return;
    const normAttr = geom.attributes.normal as THREE.BufferAttribute | undefined;
    const skinIdxAttr = geom.attributes.skinIndex as THREE.BufferAttribute | undefined;
    const skinWtAttr = geom.attributes.skinWeight as THREE.BufferAttribute | undefined;
    const bones = sm.isSkinnedMesh && sm.skeleton ? sm.skeleton.bones : null;

    // Pre-classify skeleton bone side (+1 = left, -1 = right, 0 = neutral)
    const boneSide: number[] = [];
    if (bones) {
      for (let bi = 0; bi < bones.length; bi++) {
        const low = (bones[bi]?.name || "").toLowerCase();
        if (low.endsWith("_l") || low.includes("_l_")) boneSide[bi] = 1;
        else if (low.endsWith("_r") || low.includes("_r_")) boneSide[bi] = -1;
        else boneSide[bi] = 0;
      }
    }

    const vCount = posAttr.count;
    const isLeftArr = new Uint8Array(vCount);
    for (let i = 0; i < vCount; i++) {
      let sideScore = 0;
      if (skinIdxAttr && skinWtAttr && boneSide.length > 0) {
        const i0 = skinIdxAttr.getX(i);
        const i1 = skinIdxAttr.getY(i);
        const i2 = skinIdxAttr.getZ(i);
        const i3 = skinIdxAttr.getW(i);
        sideScore =
          (boneSide[i0] || 0) * skinWtAttr.getX(i) +
          (boneSide[i1] || 0) * skinWtAttr.getY(i) +
          (boneSide[i2] || 0) * skinWtAttr.getZ(i) +
          (boneSide[i3] || 0) * skinWtAttr.getW(i);
      }
      const isLeft = sideScore > 0.01 ? true : sideScore < -0.01 ? false : posAttr.getX(i) >= 0;
      isLeftArr[i] = isLeft ? 1 : 0;

      tmp.fromBufferAttribute(posAttr, i).applyMatrix4(isLeft ? matL : matR);
      posAttr.setXYZ(i, tmp.x, tmp.y, tmp.z);

      if (normAttr) {
        tmp.fromBufferAttribute(normAttr, i).applyMatrix3(isLeft ? normL : normR).normalize();
        normAttr.setXYZ(i, tmp.x, tmp.y, tmp.z);
      }
    }
    posAttr.needsUpdate = true;
    if (normAttr) normAttr.needsUpdate = true;

    const morphPosList = geom.morphAttributes?.position;
    if (Array.isArray(morphPosList)) {
      for (const mAttr of morphPosList) {
        const count = Math.min(vCount, mAttr.count);
        for (let i = 0; i < count; i++) {
          tmp.fromBufferAttribute(mAttr, i).applyMatrix3(isLeftArr[i] ? linL : linR);
          mAttr.setXYZ(i, tmp.x, tmp.y, tmp.z);
        }
        mAttr.needsUpdate = true;
      }
    }
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
  });
}

/**
 * Mirrors UE5 Leader Pose (SetLeaderPoseComponent): every CharacterPart (Head, FaceAcc, Hat...)
 * renders with the Body skeleton's component-space bone transforms, matched by bone name.
 * Copying WORLD transforms (not local values) makes this immune to differing reference poses,
 * missing intermediate bones, or animation tracks that fail to bind on a part's own skeleton.
 */
function collectLeaderPairs(
  follower: THREE.Object3D,
  leaderBones: Map<string, THREE.Bone>
): Array<{ follower: THREE.Bone; leader: THREE.Bone }> {
  const pairs: Array<{ follower: THREE.Bone; leader: THREE.Bone }> = [];
  // Parent-first walk skipping part_socket_* wrappers so socket-mounted hats/masks/tails
  // never have their own root bone slammed down to Body's root (0,0,0)!
  // Also skip facial_* and dyn_* bones so Body never clobbers Head/FaceAcc facial or hair physics.
  const visit = (o: THREE.Object3D): void => {
    if (o.name && o.name.startsWith("part_socket_")) return;
    const b = o as THREE.Bone;
    if (b.isBone && b.name) {
      const low = b.name.toLowerCase();
      if (!low.startsWith("facial_") && !low.startsWith("dyn_")) {
        const lb = leaderBones.get(low);
        if (lb && lb !== b) {
          // Face sub-rig attach bones (e.g. faceAttach) can have a DIFFERENT bind pose in the Body vs the Head
          // (Unchained Ramirez: Body faceAttach -90°, Head faceAttach -45°). Copying the Body's world transform
          // would rotate/shift every eye, lip, jaw and glasses bone. Below the head, only follow the leader
          // when both skeletons agree on the rest pose; otherwise the bone rides its own (synced) head parent.
          let underHead = false;
          for (let p = b.parent; p; p = p.parent) {
            if ((p as THREE.Bone).isBone && p.name.toLowerCase() === "head") {
              underHead = true;
              break;
            }
          }
          let skip = false;
          if (underHead) {
            // A face branch may have its own bind pose at faceAttach. Skipping only that
            // bone is insufficient: syncing a matching eye/lip below it still moves the
            // child into the body's faceAttach space and tears the face apart. Keep the
            // whole branch on its own head parent once any shared ancestor diverges.
            for (let p: THREE.Object3D | null = b; p; p = p.parent) {
              if ((p as THREE.Bone).isBone && p.name.toLowerCase() === "head") break;
              if (!(p as THREE.Bone).isBone) continue;
              const parentLeader = leaderBones.get(p.name.toLowerCase());
              if (!parentLeader) continue;
              const posDiff = p.position.distanceTo(parentLeader.position);
              const rotDiff = p.quaternion.angleTo(parentLeader.quaternion);
              if (posDiff > 0.003 || rotDiff > 0.05) {
                skip = true;
                break;
              }
            }
          }
          if (!skip) pairs.push({ follower: b, leader: lb });
        }
      }
    }
    const ch = o.children;
    for (let i = 0; i < ch.length; i++) visit(ch[i]);
  };
  visit(follower);
  return pairs;
}

function syncLeaderPose(part: LoadedPart): void {
  const pairs = part.leaderPairs;
  for (let i = 0; i < pairs.length; i++) {
    const { follower, leader } = pairs[i];
    const parent = follower.parent;
    if (!parent) continue;
    _lpInvParent.copy(parent.matrixWorld).invert();
    _lpLocal.multiplyMatrices(_lpInvParent, leader.matrixWorld);
    _lpLocal.decompose(follower.position, follower.quaternion, follower.scale);
    follower.matrix.copy(_lpLocal);
    follower.matrixWorld.copy(leader.matrixWorld);
  }
}

// Ported directly from FortnitePorting (plugins/Blender/fortnite_porting/processing/mappings.py)
// Reparents Fortnite custom deform/retarget limb chains (e.g. Theodore Peterson upperRetArm_r -> upperarm_r,
// lowerRetArm_r -> lowerarm_r, handRet_r -> hand_r) onto their driven animation skeleton bones while preserving
// exact bind-pose world transforms via Object3D.attach().
const FP_EXTRA_DEFORM_MAPPINGS: Record<string, string> = {
  upperretarm_r: "upperarm_r",
  upperretarm_l: "upperarm_l",
  lowerretarm_r: "lowerarm_r",
  lowerretarm_l: "lowerarm_l",
  handret_r: "hand_r",
  handret_l: "hand_l",
  r_shoulder_ret: "upperarm_r",
  r_elbow_ret: "lowerarm_r",
  r_hand_ret: "hand_r",
  l_shoulder_ret: "upperarm_l",
  l_elbow_ret: "lowerarm_l",
  l_hand_ret: "hand_l",
  thighrepos_r: "thigh_r",
  thighrepos_l: "thigh_l",
  r_thigh_ret: "thigh_r",
  r_calf_ret: "calf_r",
  r_foot_ret: "foot_r",
  l_thigh_ret: "thigh_l",
  l_calf_ret: "calf_l",
  l_foot_ret: "foot_l",
  dyn_arm_r: "upperarm_r",
  dyn_arm_l: "upperarm_l",
  thighret_r: "thigh_r",
  thighret_l: "thigh_l",
  calfret_r: "calf_r",
  calfret_l: "calf_l",
  metatarsoret_l: "foot_l",
  metatarsoret_r: "foot_r",
  upperarm_retarget_lf: "upperarm_l",
  lowerarm_retarget_lf: "lowerarm_l",
  upperarm_retarget_rt: "upperarm_r",
  lowerarm_retarget_rt: "lowerarm_r",
  upperarm_r_corr: "upperarm_r",
  upperarm_l_corr: "upperarm_l",
  // Adventure Time noodle spline limbs (Finn / Jake / Cake): reparent spline chains onto animated limbs
  dfrm_arm_spline_mstr_l: "upperarm_l",
  dfrm_arm_spline_mstr_r: "upperarm_r",
  dfrm_lowerarm_l: "lowerarm_l",
  dfrm_lowerarm_r: "lowerarm_r",
  dfrm_leg_spline_01_l: "thigh_l",
  dfrm_leg_spline_01_r: "thigh_r",
  dfrm_leg_spline_05_l: "calf_l",
  dfrm_leg_spline_05_r: "calf_r",
};

function isAncestorOf(maybeAncestor: THREE.Object3D, node: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = node.parent;
  while (cur) {
    if (cur === maybeAncestor) return true;
    cur = cur.parent;
  }
  return false;
}

function hasOppositeLegSpline(byLower: Map<string, THREE.Bone>): boolean {
  for (const side of ["l", "r"] as const) {
    const sp = byLower.get(`dfrm_leg_spline_01_${side}`);
    const th = byLower.get(`thigh_${side}`);
    if (sp && th && sp.quaternion.angleTo(th.quaternion) > 1.0) {
      return true;
    }
  }
  return false;
}

function reparentExtraDeformBones(rootObj: THREE.Object3D): void {
  const byLower = new Map<string, THREE.Bone>();
  const allBones: THREE.Bone[] = [];
  rootObj.traverse((o) => {
    const b = o as THREE.Bone;
    if (!b.isBone || !b.name) return;
    allBones.push(b);
    const low = b.name.toLowerCase();
    if (!byLower.has(low)) byLower.set(low, b);
  });

  // Compute exact bind-pose world matrices before reparenting so .attach() preserves zero rest offset error
  rootObj.updateMatrixWorld(true);
  const oppositeLegSpline = hasOppositeLegSpline(byLower);

  for (const b of allBones) {
    const low = b.name.toLowerCase();
    let targetName = FP_EXTRA_DEFORM_MAPPINGS[low];
    if (!targetName && low.startsWith("rt_")) {
      targetName = low.slice(3);
    }
    if (!targetName && low.startsWith("retarget_")) {
      targetName = low.slice(9);
    }
    if (!targetName) continue;
    const targetParent = byLower.get(targetName);
    if (!targetParent || targetParent === b || b.parent === targetParent) continue;
    if (isAncestorOf(b, targetParent)) continue;
    // Skip reparenting dfrm_lowerarm_* when already part of a full parallel dfrm_upperarm_* chain (e.g. Bumblebee/FrozenReality)
    // to prevent double-rotation from syncedBodyAnimPath detaching the wrist/hand!
    if (
      (low === "dfrm_lowerarm_l" || low === "dfrm_lowerarm_r") &&
      (b.parent?.name || "").toLowerCase().startsWith("dfrm_upperarm_")
    ) {
      continue;
    }
    // Skip reparenting BOTH spline legs when either side's spline root is oriented oppositely (>1 rad)
    // from the animated thigh (e.g. Bender/MindPinch, where _l is mirrored 180° relative to _r).
    if (low.startsWith("dfrm_leg_spline_") && oppositeLegSpline) {
      continue;
    }
    targetParent.attach(b);
  }
}

function collectDeformProxyBones(
  rootObj: THREE.Object3D
): Array<{ proxy: THREE.Bone; source: THREE.Bone }> {
  const byLower = new Map<string, THREE.Bone>();
  const allBones: THREE.Bone[] = [];
  rootObj.traverse((o) => {
    const b = o as THREE.Bone;
    if (!b.isBone || !b.name) return;
    allBones.push(b);
    const low = b.name.toLowerCase();
    if (!byLower.has(low)) byLower.set(low, b);
  });
  const pairs: Array<{ proxy: THREE.Bone; source: THREE.Bone }> = [];
  for (const b of allBones) {
    const low = b.name.toLowerCase();
    let baseName: string | null = null;
    if (low.startsWith("dfrm_")) baseName = low.slice(5);
    else if (low.startsWith("deform_")) baseName = low.slice(7);
    if (!baseName) continue;
    const src = byLower.get(baseName);
    if (!src || src === b) continue;
    // Skip direct child deform bones (e.g. Godzilla's deform_pelvis under pelvis, which already inherits src's transform
    // and would double-rotate by 180°). Allow BOTH same-parent siblings AND parallel deform_* chains
    // (e.g. Semibot's deform_clavicle -> deform_upperarm -> deform_lowerarm -> deform_hand).
    if (b.parent === src) continue;
    const bParentLow = (b.parent?.name || "").toLowerCase();
    const srcParentLow = (src.parent?.name || "").toLowerCase();
    const isSameParent = b.parent === src.parent;
    const isParallelDeformParent =
      bParentLow === `deform_${srcParentLow}` ||
      bParentLow === `dfrm_${srcParentLow}`;
    if (!isSameParent && !isParallelDeformParent) continue;
    if (b.quaternion.angleTo(src.quaternion) > 0.15) continue;
    pairs.push({ proxy: b, source: src });
  }
  return pairs;
}

function collectRestLockedBones(
  rootObj: THREE.Object3D
): Array<{ bone: THREE.Bone; restQuat: THREE.Quaternion; restPos: THREE.Vector3 }> {
  const byLower = new Map<string, THREE.Bone>();
  rootObj.traverse((o) => {
    const b = o as THREE.Bone;
    if (!b.isBone || !b.name) return;
    const low = b.name.toLowerCase();
    if (!byLower.has(low)) byLower.set(low, b);
  });
  const locked: Array<{ bone: THREE.Bone; restQuat: THREE.Quaternion; restPos: THREE.Vector3 }> = [];
  // When a character uses un-reparented opposite-facing dfrm_leg_spline_01_l/r tubes (e.g. Bender/MindPinch),
  // keep BOTH legs' thigh/calf/foot/ball at bind pose so neither foot separates and stretches the leg tube into a cone.
  if (hasOppositeLegSpline(byLower)) {
    for (const side of ["l", "r"] as const) {
      const sp = byLower.get(`dfrm_leg_spline_01_${side}`);
      if (sp && sp.parent?.name.toLowerCase() === "pelvis") {
        for (const bn of [`thigh_${side}`, `calf_${side}`, `foot_${side}`, `ball_${side}`]) {
          const b = byLower.get(bn);
          if (b) {
            locked.push({ bone: b, restQuat: b.quaternion.clone(), restPos: b.position.clone() });
          }
        }
      }
    }
  }
  return locked;
}

function syncDeformProxyBones(part: LoadedPart): void {
  for (let i = 0; i < part.proxyBones.length; i++) {
    const pair = part.proxyBones[i];
    pair.proxy.quaternion.copy(pair.source.quaternion);
  }
  for (let i = 0; i < part.restLockedBones.length; i++) {
    const item = part.restLockedBones[i];
    item.bone.quaternion.copy(item.restQuat);
    item.bone.position.copy(item.restPos);
  }
}

interface ActiveEmoteProp {
  def: EmotePropDef;
  wrapper: THREE.Group;
  meshRoot: THREE.Object3D;
  baseScale: THREE.Vector3;
  mixer: THREE.AnimationMixer | null;
  action: THREE.AnimationAction | null;
  clipDuration: number;
  startTime: number;
  endTime: number;
}

// Exact 30° telephoto Fortnite Locker lens (zero wide-angle facial distortion, matching fortnite.bot)
const DEFAULT_CAM_FOV = 30;
const DEFAULT_CAM_POS = new THREE.Vector3(0, 1.03, 3.52);
const DEFAULT_TARGET = new THREE.Vector3(0, 0.94, 0);

function findBone(
  rootObj: THREE.Object3D,
  candidates: string[]
): THREE.Object3D | null {
  for (const cand of candidates) {
    const low = cand.toLowerCase();
    let found: THREE.Object3D | null = null;
    rootObj.traverse((o) => {
      if (!found && (o as THREE.Bone).isBone && o.name.toLowerCase() === low) {
        found = o;
      }
    });
    if (found) return found;
  }
  return null;
}

function buildAnimationClip(
  name: string,
  animData: ExportedAnimData,
  allowRootPos = false
): THREE.AnimationClip {
  const times = new Float32Array(animData.times);
  const tracks: THREE.KeyframeTrack[] = [];

  for (const tr of animData.tracks) {
    const bLow = tr.bone.toLowerCase();
    if (tr.pos && (allowRootPos || bLow !== "root")) {
      tracks.push(
        new THREE.VectorKeyframeTrack(
          `${tr.bone}.position`,
          times,
          new Float32Array(tr.pos)
        )
      );
    }
    if (tr.rot) {
      const rotArr = new Float32Array(tr.rot);
      for (let i = 4; i < rotArr.length; i += 4) {
        const dot =
          rotArr[i - 4] * rotArr[i] +
          rotArr[i - 3] * rotArr[i + 1] +
          rotArr[i - 2] * rotArr[i + 2] +
          rotArr[i - 1] * rotArr[i + 3];
        if (dot < 0) {
          rotArr[i] = -rotArr[i];
          rotArr[i + 1] = -rotArr[i + 1];
          rotArr[i + 2] = -rotArr[i + 2];
          rotArr[i + 3] = -rotArr[i + 3];
        }
      }
      tracks.push(
        new THREE.QuaternionKeyframeTrack(
          `${tr.bone}.quaternion`,
          times,
          rotArr
        )
      );
    }
  }

  return new THREE.AnimationClip(
    name,
    Math.max(0.05, animData.duration || 1),
    tracks
  );
}

function mergeAnimationClips(
  base: THREE.AnimationClip,
  overlay: THREE.AnimationClip
): THREE.AnimationClip {
  const overlayBones = new Set(
    overlay.tracks.map((track) => track.name.split(".")[0].toLowerCase())
  );
  const tracks = [
    ...base.tracks
      .filter((track) => !overlayBones.has(track.name.split(".")[0].toLowerCase()))
      .map((track) => track.clone()),
    ...overlay.tracks.map((track) => track.clone()),
  ];
  return new THREE.AnimationClip(
    `${base.name}+${overlay.name}`,
    Math.max(base.duration, overlay.duration),
    tracks
  );
}

/**
 * Synthesizes a high-clarity Fortnite Locker Studio PMREM environment map
 * (roughness blur = 0.02, 5 rectangular studio softboxes + gradient sky dome)
 * matching fortnite.bot/3d-test's specular clarity on eyes, metal armor, visors, and leather.
 */
function createLockerStudioEnvironment(
  renderer: THREE.WebGLRenderer
): THREE.WebGLRenderTarget {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x111728);

  const addPanel = (
    colorHex: number,
    intensity: number,
    size: [number, number],
    pos: [number, number, number],
    lookAt: [number, number, number] = [0, 1, 0]
  ) => {
    const col = new THREE.Color(colorHex).multiplyScalar(intensity);
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(size[0], size[1]),
      new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide })
    );
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.lookAt(lookAt[0], lookAt[1], lookAt[2]);
    envScene.add(mesh);
  };

  // 1. Large soft overhead studio dome softbox
  addPanel(0xf5f8ff, 2.6, [8, 8], [0, 5.8, 0.5], [0, 0.9, 0]);
  // 2. Warm front-left key softbox (aligned with key light [-0.55, 0.75, 0.75])
  addPanel(0xfff4e8, 2.75, [4.6, 5.4], [-3.8, 3.2, 3.8], [0, 1.0, 0]);
  // 3. Cool right fill softbox (sculptural contrast)
  addPanel(0xe8f0ff, 1.25, [4.8, 4.6], [4.4, 1.8, 2.8], [0, 1.0, 0]);
  // 4. Crisp back-right rim lightformer (aligned with rim [0.35, 0.55, -0.9])
  addPanel(0xdfeaff, 3.2, [3.4, 5.6], [2.2, 2.8, -4.6], [0, 1.1, 0]);
  // 5. Subtle left-back secondary hair edge kicker
  addPanel(0xdbe8ff, 1.55, [2.6, 4.4], [-3.2, 2.3, -4.0], [0, 1.0, 0]);
  // Subtle dark floor bounce
  addPanel(0x16223d, 0.55, [10, 10], [0, -2.5, 0], [0, 1, 0]);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  // Exact 0.02 roughness blur (crisper speculars on eyes, visors, gold & chrome)
  const rt = pmrem.fromScene(envScene, 0.02);
  pmrem.dispose();

  envScene.traverse((obj) => {
    const m = obj as THREE.Mesh;
    if (m.isMesh) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  });
  return rt;
}

/**
 * Generates either:
 *  - "locker": Exact Fortnite Locker radial blue gradient matching fortnite.bot/3d-test
 *    (linear rgba0=[0.03,0.0525,0.3] -> rgba1=[0.0475,0.348334,0.95], offset focal point,
 *     exponential falloff 1 - exp(-(r*1.5)^2), plus clean top/bottom/side vignette)
 *  - "studio": Deep architectural obsidian backdrop with gentle rarity wash
 */
function createStudioBackdropTexture(
  rarityColor?: string | null,
  theme: ViewerBackdropTheme = "locker"
): THREE.CanvasTexture {
  const w = 1024;
  const h = 1024;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (ctx) {
    if (theme === "locker") {
      // Base deep Fortnite midnight navy (linear [0.03, 0.0525, 0.3] -> sRGB #304195 darkened at edges)
      ctx.fillStyle = "#0e1a4a";
      ctx.fillRect(0, 0, w, h);

      // Exponential radial Fortnite Locker blue glow with offset focal point
      const img = ctx.createImageData(w, h);
      const data = img.data;
      const toSrgbByte = (lin: number): number => {
        const cl = Math.max(0, Math.min(1, lin));
        const s = cl <= 0.0031308 ? cl * 12.92 : 1.055 * Math.pow(cl, 1 / 2.4) - 0.055;
        return Math.round(Math.max(0, Math.min(1, s)) * 255);
      };

      const fx = 0.56;
      const fy = 0.36;
      for (let y = 0; y < h; y++) {
        const ny = y / (h - 1);
        const dy = (ny - fy) * 1.15;
        const vEdgeY = 1.0 - 0.52 * Math.pow(Math.abs(ny * 2 - 1), 2.2);
        for (let x = 0; x < w; x++) {
          const nx = x / (w - 1);
          const dx = (nx - fx) * 1.05;
          const r = Math.sqrt(dx * dx + dy * dy);
          // Exact fortnite.bot exponential radial falloff: 1 - exp(-(r * 1.5)^2)
          const t = 1.0 - Math.exp(-(r * 1.5) * (r * 1.5));
          const vEdgeX = 1.0 - 0.38 * Math.pow(Math.abs(nx * 2 - 1), 2.1);
          const vig = Math.max(0.28, vEdgeX * vEdgeY);

          const linR = (0.0475 + (0.022 - 0.0475) * t) * vig;
          const linG = (0.348334 + (0.042 - 0.348334) * t) * vig;
          const linB = (0.95 + (0.24 - 0.95) * t) * vig;

          const idx = (y * w + x) * 4;
          data[idx] = toSrgbByte(linR);
          data[idx + 1] = toSrgbByte(linG);
          data[idx + 2] = toSrgbByte(linB);
          data[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);

      // Subtle floor horizon reflection pool
      const floorWash = ctx.createRadialGradient(
        w * 0.5,
        h * 0.86,
        w * 0.02,
        w * 0.5,
        h * 0.86,
        w * 0.52
      );
      floorWash.addColorStop(0, "rgba(88, 174, 255, 0.14)");
      floorWash.addColorStop(0.6, "rgba(18, 48, 130, 0.06)");
      floorWash.addColorStop(1, "rgba(6, 12, 34, 0.0)");
      ctx.fillStyle = floorWash;
      ctx.fillRect(0, 0, w, h);
    } else {
      // Deep architectural obsidian studio backdrop
      ctx.fillStyle = "#090a0f";
      ctx.fillRect(0, 0, w, h);

      const baseGlow = ctx.createRadialGradient(
        w * 0.5,
        h * 0.42,
        w * 0.03,
        w * 0.5,
        h * 0.46,
        w * 0.68
      );
      baseGlow.addColorStop(0, "#1c2030");
      baseGlow.addColorStop(0.45, "#11131c");
      baseGlow.addColorStop(1, "#08090d");
      ctx.fillStyle = baseGlow;
      ctx.fillRect(0, 0, w, h);

      if (rarityColor && /^#[0-9a-f]{6}$/i.test(rarityColor.trim())) {
        const col = rarityColor.trim();
        const tint = ctx.createRadialGradient(
          w * 0.5,
          h * 0.44,
          w * 0.02,
          w * 0.5,
          h * 0.46,
          w * 0.48
        );
        tint.addColorStop(0, `${col}24`);
        tint.addColorStop(0.55, `${col}0a`);
        tint.addColorStop(1, `${col}00`);
        ctx.fillStyle = tint;
        ctx.fillRect(0, 0, w, h);
      }
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createFloorGlowTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  if (ctx) {
    const g = ctx.createRadialGradient(
      size / 2,
      size / 2,
      size * 0.02,
      size / 2,
      size / 2,
      size * 0.5
    );
    g.addColorStop(0, "rgba(148, 208, 255, 0.24)");
    g.addColorStop(0.42, "rgba(86, 160, 255, 0.08)");
    g.addColorStop(1, "rgba(0, 0, 0, 0.0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export class FortniteCharacterStage {
  private canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private composerTarget: THREE.WebGLRenderTarget;
  private bloomPass: UnrealBloomPass;
  private ueAcesPass: ShaderPass;
  private smaaPass: SMAAPass;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private gltfLoader: GLTFLoader;
  private characterGroup: THREE.Group;
  private envRenderTarget: THREE.WebGLRenderTarget;
  private backdropTex: THREE.CanvasTexture;
  private floorGlowTex: THREE.CanvasTexture;
  private floorGlowMesh: THREE.Mesh;
  private keyLight: THREE.DirectionalLight;
  private resizeObserver: ResizeObserver;
  private audioPlayer: EmoteAudioPlayer;

  private qualityMode: ViewerQualityMode = "ultra";
  private backdropTheme: ViewerBackdropTheme = "locker";
  private lastRarityColor: string | null = null;
  // Aligned 1:1 with fortnite.bot StudioLights key direction [-0.55, 0.75, 0.75]
  private keyLightDirWorld = new THREE.Vector3(-0.55, 0.75, 0.75).normalize();
  private tmpCelDir = new THREE.Vector3();
  private tmpCamQuatInv = new THREE.Quaternion();
  private rollingFps = 60;
  private rollingCpuMs = 0;

  private loadedParts: LoadedPart[] = [];
  private animClipCache = new Map<string, THREE.AnimationClip>();
  private animCurvesCache = new Map<string, AnimCurvesEntry>();
  private facialRigCache = new Map<string, FacialRigData | null>();
  private propAnimCache = new Map<string, ExportedAnimData>();
  private activeEmoteProps: ActiveEmoteProp[] = [];
  private activeEmoteVfx: ActiveEmoteVfxInstance[] = [];
  private emoteVfxGroup = new THREE.Group();
  private charVfx = new CharacterVfxController();
  private charPhysics = new CharacterPhysicsController();
  private leaderPart: LoadedPart | null = null;
  private vfxEnabled = true;
  private physicsEnabled = true;
  private lastOrbitAzimuth: number | null = null;
  private facialDriver = new FacialExpressionDriver();
  private activeLobbyCurves: AnimCurvesEntry | null = null;
  private lobbyDuration = 1;
  private activeEmoteCurves: AnimCurvesEntry | null = null;
  private activeEmoteLoopCurves: AnimCurvesEntry | null = null;
  private headBoneRef: THREE.Object3D | null = null;
  private headForwardLocal = new THREE.Vector3(0, 0, 1);
  private tmpBeamOrigin = new THREE.Vector3();
  private tmpBeamDir = new THREE.Vector3();
  private tmpHeadWorldQ = new THREE.Quaternion();
  private currentGender: "male" | "female" = "male";
  private emotePlaying = false;
  private emoteLooping = true;
  private emoteInLoopPhase = false;
  private emoteLoopStartTime = 0;
  private emoteLoopDuration = 0;
  private emoteLoopHasOwnClip = false;
  private emoteElapsed = 0;
  private emoteDuration = 0;
  private onEmoteEndedCb: (() => void) | null = null;
  private activeEmotePayload: ExportedEmotePayload | null = null;
  private activeEmoteBaseUrl: string | null = null;
  private activeLobbyClip: THREE.AnimationClip | null = null;

  // Equipped Pickaxe (authentic weapon_r / weapon_l socket mount + Male/Female hold pose + combo swing)
  private pickaxeToken = 0;
  private activePickaxePayload: ExportedPickaxePayload | null = null;
  private activePickaxeBaseUrl: string | null = null;
  private pickaxeRightWrapper: THREE.Group | null = null;
  private pickaxeRightRoot: THREE.Object3D | null = null;
  private pickaxeLeftWrapper: THREE.Group | null = null;
  private pickaxeLeftRoot: THREE.Object3D | null = null;
  private pickaxeEffectiveIdleClip: THREE.AnimationClip | null = null;
  private pickaxeSwingClips: Array<{
    name: string;
    clip: THREE.AnimationClip;
    duration: number;
  }> = [];
  private pickaxeSwingIndex = 0;
  private pickaxeSwingPlaying = false;
  private pickaxeSwingElapsed = 0;
  private pickaxeSwingDuration = 0;
  private pickaxeIdleActions = new Map<LoadedPart, THREE.AnimationAction>();
  private pickaxeSwingActions = new Map<LoadedPart, THREE.AnimationAction>();
  private pickaxeVfx = new CharacterVfxController();
  private pickaxeLeftVfx = new CharacterVfxController();
  private pickaxeOrbMeshes: THREE.Object3D[] = [];
  private pickaxeOrbUniforms: Array<{ uTime: { value: number } }> = [];
  private animatedBackBlingNodes: Array<{
    node: THREE.Object3D;
    anchor: THREE.Object3D;
    kind: "sprite" | "spinMesh" | "holoMesh";
    phase: number;
  }> = [];

  private loadToken = 0;
  private emoteToken = 0;
  private rafId: number | null = null;
  private lastTime = performance.now();
  private disposed = false;

  constructor(
    canvas: HTMLCanvasElement,
    initialRarityColor?: string | null,
    initialBackdropTheme: ViewerBackdropTheme = "locker"
  ) {
    this.canvas = canvas;
    this.audioPlayer = new EmoteAudioPlayer();
    this.backdropTheme = initialBackdropTheme;
    this.lastRarityColor = initialRarityColor ?? null;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
    this.renderer.setPixelRatio(dpr);
    // Real soft shadows onto the Fortnite Locker shadow-catcher floor (matching fortnite.bot 2048px PCF)
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Ultra mode applies our exact UE5 ACES Filmic post-processing pass after HDR Bloom
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    // Cap texture anisotropy at 8 (matching fortnite.bot desktop preset)
    setGlobalTextureAnisotropy(Math.min(8, this.renderer.capabilities.getMaxAnisotropy()));

    this.scene = new THREE.Scene();
    this.backdropTex = createStudioBackdropTexture(
      initialRarityColor,
      initialBackdropTheme
    );
    this.scene.background = this.backdropTex;

    this.envRenderTarget = createLockerStudioEnvironment(this.renderer);
    this.scene.environment = this.envRenderTarget.texture;
    this.scene.environmentIntensity = 0.78;

    const w = Math.max(1, canvas.clientWidth || 640);
    const h = Math.max(1, canvas.clientHeight || 480);
    this.camera = new THREE.PerspectiveCamera(DEFAULT_CAM_FOV, w / h, 0.05, 40);
    this.camera.position.copy(DEFAULT_CAM_POS);

    // Exact fortnite.bot 3-Point Studio Lighting Rig + low ambient fill for sculptural depth
    const hemi = new THREE.HemisphereLight(0xe8f0ff, 0x182038, 0.38);
    this.scene.add(hemi);

    // Key: warm 0xfff4e8 @ 2.6 along [-0.55, 0.75, 0.75] with 2048x2048 soft shadows
    this.keyLight = new THREE.DirectionalLight(0xfff4e8, 2.6);
    this.keyLight.position.set(-2.2, 3.0, 3.0);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(2048, 2048);
    this.keyLight.shadow.bias = -0.0004;
    this.keyLight.shadow.normalBias = 0.01;
    this.keyLight.shadow.radius = 3;
    this.keyLight.shadow.camera.near = 0.5;
    this.keyLight.shadow.camera.far = 9.0;
    this.keyLight.shadow.camera.left = -1.7;
    this.keyLight.shadow.camera.right = 1.7;
    this.keyLight.shadow.camera.top = 2.4;
    this.keyLight.shadow.camera.bottom = -0.4;
    this.scene.add(this.keyLight);

    // Fill: cool 0xe8f0ff @ 0.6 along [0.8, 0.3, 0.6]
    const fillLight = new THREE.DirectionalLight(0xe8f0ff, 0.6);
    fillLight.position.set(3.2, 1.2, 2.4);
    this.scene.add(fillLight);

    // Rim: crisp 0xdfeaff @ 2.2 along [0.35, 0.55, -0.9] (separates hair & shoulders cleanly)
    const rimLight = new THREE.DirectionalLight(0xdfeaff, 2.2);
    rimLight.position.set(1.4, 2.2, -3.6);
    this.scene.add(rimLight);

    // Fortnite Locker Shadow-Catcher Floor (CircleGeometry r=4, segs=64, shadowOpacity=0.45)
    // Clean, seamless floor shadow without a bulky pedestal cylinder!
    const shadowCatcher = new THREE.Mesh(
      new THREE.CircleGeometry(4.0, 64),
      new THREE.ShadowMaterial({ opacity: 0.45, depthWrite: false })
    );
    shadowCatcher.rotation.x = -Math.PI / 2;
    shadowCatcher.position.y = 0;
    shadowCatcher.receiveShadow = true;
    shadowCatcher.renderOrder = -1;
    this.scene.add(shadowCatcher);

    // Subtle soft floor spotlight pool beneath character
    this.floorGlowTex = createFloorGlowTexture();
    this.floorGlowMesh = new THREE.Mesh(
      new THREE.CircleGeometry(1.75, 48),
      new THREE.MeshBasicMaterial({
        map: this.floorGlowTex,
        transparent: true,
        opacity: initialBackdropTheme === "locker" ? 0.85 : 0.35,
        depthWrite: false,
      })
    );
    this.floorGlowMesh.rotation.x = -Math.PI / 2;
    this.floorGlowMesh.position.y = -0.002;
    this.floorGlowMesh.renderOrder = -2;
    this.scene.add(this.floorGlowMesh);

    this.characterGroup = new THREE.Group();
    this.scene.add(this.characterGroup);
    this.scene.add(this.charVfx.group);
    this.emoteVfxGroup.name = "emote_world_vfx";
    this.scene.add(this.emoteVfxGroup);

    // MSAA 4x HalfFloat EffectComposer -> Subtle UE HDR Bloom -> Exact UE5 ACES Filmic -> SMAA (DPR < 2)
    this.composerTarget = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: 4,
    });
    this.composer = new EffectComposer(this.renderer, this.composerTarget);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(w, h),
      0.14, // subtle UE-style optical glow (emissives/eyes/VFX never clip white clothes)
      0.22, // tight clean bloom radius
      1.05 // HDR-only threshold before UE5 ACES tone mapping
    );
    this.composer.addPass(this.bloomPass);
    this.ueAcesPass = createUeAcesPass(1.0);
    this.composer.addPass(this.ueAcesPass);
    this.smaaPass = new SMAAPass();
    this.smaaPass.enabled = (window.devicePixelRatio || 1) < 2;
    this.composer.addPass(this.smaaPass);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.085;
    this.controls.enablePan = true;
    this.controls.screenSpacePanning = true;
    this.controls.panSpeed = 0.55;
    this.controls.rotateSpeed = 0.85;
    this.controls.zoomSpeed = 0.95;
    this.controls.minDistance = 0.55;
    this.controls.maxDistance = 5.8;
    this.controls.minPolarAngle = 0.14;
    this.controls.maxPolarAngle = Math.PI * 0.54;
    this.controls.target.copy(DEFAULT_TARGET);
    this.controls.update();

    this.gltfLoader = new GLTFLoader();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }
    this.resize();
    this.startLoop();
  }

  public setBackdropColor(rarityColor?: string | null): void {
    if (this.disposed) return;
    this.lastRarityColor = rarityColor ?? null;
    const prev = this.backdropTex;
    this.backdropTex = createStudioBackdropTexture(
      this.lastRarityColor,
      this.backdropTheme
    );
    this.scene.background = this.backdropTex;
    prev.dispose();
  }

  public setBackdropTheme(theme: ViewerBackdropTheme): void {
    if (this.disposed || this.backdropTheme === theme) return;
    this.backdropTheme = theme;
    const prev = this.backdropTex;
    this.backdropTex = createStudioBackdropTexture(
      this.lastRarityColor,
      this.backdropTheme
    );
    this.scene.background = this.backdropTex;
    prev.dispose();
    const glowMat = this.floorGlowMesh.material as THREE.MeshBasicMaterial;
    glowMat.opacity = theme === "locker" ? 0.85 : 0.35;
  }

  public setQualityMode(mode: ViewerQualityMode): void {
    this.qualityMode = mode;
    const maxDpr = mode === "ultra" ? 2.0 : 1.25;
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    this.renderer.setPixelRatio(dpr);
    this.renderer.shadowMap.enabled = true;
    const shadowRes = mode === "ultra" ? 2048 : 1024;
    if (this.keyLight.shadow.mapSize.x !== shadowRes) {
      this.keyLight.shadow.mapSize.set(shadowRes, shadowRes);
      this.keyLight.shadow.map?.dispose();
      this.keyLight.shadow.map = null;
    }
    this.renderer.toneMapping =
      mode === "ultra" ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.smaaPass.enabled = mode === "ultra" && (window.devicePixelRatio || 1) < 2;
    this.resize();
  }

  public getRenderStats(): ViewerRenderStats {
    const info = this.renderer.info.render;
    const size = this.renderer.getSize(new THREE.Vector2());
    return {
      fps: Math.round(this.rollingFps),
      cpuMs: Math.round(this.rollingCpuMs * 10) / 10,
      drawCalls: info.calls,
      triangles: info.triangles,
      width: Math.round(size.x),
      height: Math.round(size.y),
      dpr: Math.round(this.renderer.getPixelRatio() * 100) / 100,
      quality: this.qualityMode,
      smaaActive: this.qualityMode === "ultra" && this.smaaPass.enabled,
      physicsBones: this.charPhysics.activeBoneCount,
      physicsColliders: this.charPhysics.activeColliderCount,
    };
  }

  public setAudioMuted(muted: boolean): void {
    this.audioPlayer.setMuted(muted);
  }

  public setAudioVolume(volume: number): void {
    this.audioPlayer.setVolume(volume);
  }

  public setVfxEnabled(enabled: boolean): void {
    this.vfxEnabled = enabled;
    this.charVfx.group.visible = enabled;
    this.pickaxeVfx.group.visible = enabled && !this.emotePlaying;
    this.pickaxeLeftVfx.group.visible = enabled && !this.emotePlaying;
    for (const om of this.pickaxeOrbMeshes) om.visible = enabled && !this.emotePlaying;
    this.emoteVfxGroup.visible = enabled;
    if (!enabled) {
      for (const vfx of this.activeEmoteVfx) {
        vfx.group.visible = false;
      }
    }
  }

  public setPhysicsEnabled(enabled: boolean): void {
    this.physicsEnabled = enabled;
    this.charPhysics.setEnabled(enabled);
  }

  public getPhysicsDiagnostics() {
    return this.charPhysics.getDiagnostics();
  }

  public getFacialDiagnostics() {
    return this.facialDriver.getDiagnostics(this.loadedParts);
  }

  public resize(): void {
    if (this.disposed) return;
    const parent = this.canvas.parentElement;
    const w = Math.max(1, parent ? parent.clientWidth : this.canvas.clientWidth);
    const h = Math.max(1, parent ? parent.clientHeight : this.canvas.clientHeight);
    const dpr = this.renderer.getPixelRatio();
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(dpr);
    this.composer.setSize(w, h);
    this.bloomPass.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  public resetCamera(): void {
    this.camera.position.copy(DEFAULT_CAM_POS);
    this.controls.target.copy(DEFAULT_TARGET);
    this.controls.update();
    this.lastOrbitAzimuth = null;
  }

  public zoomStep(factor: number): void {
    const offset = this.camera.position.clone().sub(this.controls.target);
    const nextDist = THREE.MathUtils.clamp(
      offset.length() * factor,
      this.controls.minDistance,
      this.controls.maxDistance
    );
    offset.setLength(nextDist);
    this.camera.position.copy(this.controls.target).add(offset);
    this.controls.update();
  }

  private clearEmoteProps(): void {
    for (const prop of this.activeEmoteProps) {
      if (prop.mixer) prop.mixer.stopAllAction();
      prop.wrapper.parent?.remove(prop.wrapper);
      disposeObject3D(prop.meshRoot);
    }
    this.activeEmoteProps = [];
    this.clearEmoteVfx();
  }

  private clearEmoteVfx(): void {
    for (const vfx of this.activeEmoteVfx) {
      try {
        vfx.dispose();
      } catch {
        // ignore
      }
    }
    this.activeEmoteVfx = [];
  }

  private clearLoadedParts(): void {
    this.clearEmoteProps();
    this.detachPickaxeObjects(false);
    this.pickaxeIdleActions.clear();
    this.pickaxeSwingActions.clear();
    this.pickaxeSwingPlaying = false;
    this.charVfx.clear();
    this.charPhysics.clear();
    for (const ab of this.animatedBackBlingNodes) {
      ab.node.parent?.remove(ab.node);
      disposeObject3D(ab.node);
    }
    this.animatedBackBlingNodes = [];
    this.headBoneRef = null;
    this.activeLobbyClip = null;
    for (const p of this.loadedParts) {
      if (p.mountWrapper?.parent) {
        p.mountWrapper.parent.remove(p.mountWrapper);
      }
    }
    for (const p of this.loadedParts) {
      p.mixer.stopAllAction();
      p.root.parent?.remove(p.root);
      disposeObject3D(p.root);
    }
    this.loadedParts = [];
  }

  private detachPickaxeObjects(disposeMeshes: boolean): void {
    this.pickaxeVfx.clear();
    this.pickaxeLeftVfx.clear();
    for (const om of this.pickaxeOrbMeshes) {
      om.parent?.remove(om);
      disposeObject3D(om);
    }
    this.pickaxeOrbMeshes = [];
    this.pickaxeOrbUniforms = [];
    if (this.pickaxeRightWrapper) {
      this.pickaxeRightWrapper.parent?.remove(this.pickaxeRightWrapper);
    }
    if (this.pickaxeLeftWrapper) {
      this.pickaxeLeftWrapper.parent?.remove(this.pickaxeLeftWrapper);
    }
    if (disposeMeshes) {
      if (this.pickaxeRightRoot) disposeObject3D(this.pickaxeRightRoot);
      if (this.pickaxeLeftRoot) disposeObject3D(this.pickaxeLeftRoot);
      this.pickaxeRightWrapper = null;
      this.pickaxeRightRoot = null;
      this.pickaxeLeftWrapper = null;
      this.pickaxeLeftRoot = null;
    }
  }

  private setPickaxeVisible(visible: boolean): void {
    if (this.pickaxeRightWrapper) this.pickaxeRightWrapper.visible = visible;
    if (this.pickaxeLeftWrapper) this.pickaxeLeftWrapper.visible = visible;
    this.pickaxeVfx.group.visible = visible && this.vfxEnabled;
    this.pickaxeLeftVfx.group.visible = visible && this.vfxEnabled;
    for (const om of this.pickaxeOrbMeshes) {
      om.visible = visible && this.vfxEnabled;
    }
  }

  private createVfxBackBlingPanel(texUrl: string): THREE.Mesh {
    const texLoader = new THREE.TextureLoader();
    const tex = texLoader.load(texUrl, (loaded) => {
      loaded.colorSpace = THREE.SRGBColorSpace;
      loaded.needsUpdate = true;
      const img = loaded.image as { width?: number; height?: number } | undefined;
      if (img?.width && img?.height && img.height > 0) {
        const aspect = img.width / img.height;
        const maxSide = 0.44;
        const w = aspect >= 1 ? maxSide : maxSide * aspect;
        const h = aspect >= 1 ? maxSide / aspect : maxSide;
        mesh.scale.set(w / 0.44, h / 0.44, 1);
      }
    });
    tex.colorSpace = THREE.SRGBColorSpace;
    const geo = new THREE.PlaneGeometry(0.44, 0.44);
    const mat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      alphaTest: 0.04,
      side: THREE.DoubleSide,
      toneMapped: false,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = "vfx_backbling_sprite";
    mesh.renderOrder = 10;
    return mesh;
  }

  private createPickaxeEnergyOrb(colors: number[][] | null | undefined): THREE.Group {
    const pickCol = (idx: number, fallback: number): THREE.Color => {
      const c = colors && colors.length > 0 ? colors[idx % colors.length] : null;
      if (c && c.length >= 3) {
        return new THREE.Color(c[0], c[1], c[2]);
      }
      return new THREE.Color(fallback);
    };
    // Prefer the most saturated extracted Niagara colors (e.g. purple [0.64, 0.26, 1.0])
    const sorted = [...(colors || [])].sort((a, b) => {
      const sa = Math.max(...a.slice(0, 3)) - Math.min(...a.slice(0, 3));
      const sb = Math.max(...b.slice(0, 3)) - Math.min(...b.slice(0, 3));
      return sb - sa;
    });
    const primary = sorted.length > 0 ? new THREE.Color(sorted[0][0], sorted[0][1], sorted[0][2]) : pickCol(0, 0x9b42ff);
    const secondary = sorted.length > 1 ? new THREE.Color(sorted[1][0], sorted[1][1], sorted[1][2]) : new THREE.Color(0x5522cc);
    const uTime = { value: 0 };
    this.pickaxeOrbUniforms.push({ uTime });

    const group = new THREE.Group();
    group.name = "pickaxe_energy_orb";

    // Inner cosmic plasma shell wrapping the hand/fist (rich violet nebula core + jagged electric rim)
    const innerGeo = new THREE.SphereGeometry(0.132, 36, 36);
    const innerMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime,
        uColA: { value: primary },
        uColB: { value: secondary },
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        varying vec3 vNormalW;
        varying vec3 vViewW;
        varying vec3 vPos;
        void main() {
          vec3 p = position;
          float w1 = sin(p.x * 26.0 + uTime * 3.1) * cos(p.y * 23.0 - uTime * 2.4) * sin(p.z * 25.0 + uTime * 2.7);
          float w2 = cos(p.x * 42.0 - uTime * 4.2) * sin(p.y * 39.0 + uTime * 3.6);
          p += normal * (w1 * 0.019 + w2 * 0.008);
          vec4 wp = modelMatrix * vec4(p, 1.0);
          vNormalW = normalize(mat3(modelMatrix) * normal);
          vViewW = normalize(cameraPosition - wp.xyz);
          vPos = position;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uColA;
        uniform vec3 uColB;
        varying vec3 vNormalW;
        varying vec3 vViewW;
        varying vec3 vPos;
        void main() {
          float ndv = abs(dot(normalize(vNormalW), normalize(vViewW)));
          float fresnel = pow(1.0 - ndv, 2.0);
          // Rich saturated cosmic nebula swirl (deep indigo/violet core, vibrant electric edge)
          vec3 deepCore = uColB * 0.42;
          vec3 midGlow = mix(uColB, uColA, 0.72) * 0.92;
          float neb1 = 0.5 + 0.5 * sin(vPos.x * 32.0 + vPos.y * 22.0 + uTime * 2.0);
          float neb2 = 0.5 + 0.5 * cos(vPos.z * 38.0 - vPos.x * 24.0 - uTime * 1.6);
          float swirl = neb1 * 0.6 + neb2 * 0.4;
          vec3 col = mix(deepCore, midGlow, swirl * 0.72 + fresnel * 0.45);
          // Bright electric-white inner halo ring matching Fortnite's energy aura contour
          float rimBand = smoothstep(0.62, 0.90, 1.0 - ndv);
          col += mix(uColA * 1.35, vec3(0.95, 0.85, 1.0), smoothstep(0.76, 0.96, 1.0 - ndv)) * rimBand * 1.35;
          // Crisp twinkling cosmic stars inside the fist aura
          float star = pow(max(0.0, sin(vPos.x * 110.0 + uTime * 1.2) * sin(vPos.y * 103.0 - uTime * 1.4) * sin(vPos.z * 107.0)), 22.0);
          col += vec3(1.0, 0.96, 1.0) * star * 3.2;
          float alpha = clamp(0.46 + swirl * 0.14 + fresnel * 0.62 + star * 0.45, 0.0, 0.97);
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      side: THREE.FrontSide,
    });
    const innerMesh = new THREE.Mesh(innerGeo, innerMat);
    group.add(innerMesh);

    // Outer additive bloom halo for radiant violet contour
    const outerGeo = new THREE.SphereGeometry(0.156, 28, 28);
    const outerMat = new THREE.ShaderMaterial({
      uniforms: { uTime, uCol: { value: primary } },
      vertexShader: /* glsl */ `
        uniform float uTime;
        varying vec3 vNormalW;
        varying vec3 vViewW;
        void main() {
          float w = sin(position.y * 28.0 + uTime * 3.5) * cos(position.x * 24.0 - uTime * 2.8);
          vec3 p = position + normal * w * 0.016;
          vec4 wp = modelMatrix * vec4(p, 1.0);
          vNormalW = normalize(mat3(modelMatrix) * normal);
          vViewW = normalize(cameraPosition - wp.xyz);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uCol;
        varying vec3 vNormalW;
        varying vec3 vViewW;
        void main() {
          float rim = pow(1.0 - abs(dot(normalize(vNormalW), normalize(vViewW))), 2.6);
          gl_FragColor = vec4(uCol * 1.45, rim * 0.72);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.BackSide,
    });
    group.add(new THREE.Mesh(outerGeo, outerMat));
    return group;
  }

  private resolveCharacterBone(names: string[]): THREE.Object3D | null {
    const bodyPart =
      this.loadedParts.find((p) => p.slot.toLowerCase().includes("body")) ||
      this.loadedParts.find((p) => findBone(p.root, ["hand_r"]) !== null) ||
      this.loadedParts[0];
    // Respect exact candidate priority order (e.g. animated weapon_r Group MUST win over hand_r Bone!)
    for (const cand of names) {
      if (bodyPart) {
        const hit =
          findBone(bodyPart.root, [cand]) ||
          bodyPart.root.getObjectByName(cand) ||
          null;
        if (hit) return hit;
      }
      for (const lp of this.loadedParts) {
        const hit =
          findBone(lp.root, [cand]) ||
          lp.root.getObjectByName(cand) ||
          null;
        if (hit) return hit;
      }
    }
    return null;
  }

  private static clipHasLegTracks(clip: THREE.AnimationClip): boolean {
    return clip.tracks.some((t) =>
      /^(thigh_[lr]|calf_[lr]|foot_[lr]|ball_[lr]|pelvis)\./i.test(t.name)
    );
  }

  private buildPickaxeEffectiveIdleClip(
    idleClip: THREE.AnimationClip | null
  ): THREE.AnimationClip | null {
    if (!idleClip) return null;
    if (
      !FortniteCharacterStage.clipHasLegTracks(idleClip) &&
      this.activeLobbyClip
    ) {
      return mergeAnimationClips(this.activeLobbyClip, idleClip);
    }
    return idleClip;
  }

  private applyPickaxeIdlePose(fadeSec = 0.16): void {
    const clip = this.pickaxeEffectiveIdleClip;
    if (!clip || this.emotePlaying) return;
    for (const part of this.loadedParts) {
      if (part.mountWrapper) continue;
      const prevSwing = this.pickaxeSwingActions.get(part) || null;
      const existing = this.pickaxeIdleActions.get(part) || null;
      const action = part.mixer.clipAction(clip);
      action.reset();
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.enabled = true;
      action.setEffectiveWeight(1);
      action.play();
      if (prevSwing && prevSwing.isRunning()) {
        prevSwing.crossFadeTo(action, fadeSec, false);
      } else if (existing && existing !== action && existing.isRunning()) {
        existing.crossFadeTo(action, fadeSec, false);
      } else if (part.lobbyAction && part.lobbyAction.isRunning()) {
        part.lobbyAction.crossFadeTo(action, fadeSec, false);
      }
      this.pickaxeIdleActions.set(part, action);
    }
  }

  public async equipPickaxe(
    pickaxe: ExportedPickaxePayload,
    baseUrl: string,
    opts?: { playEquipSound?: boolean }
  ): Promise<void> {
    const myToken = ++this.pickaxeToken;
    this.activePickaxePayload = pickaxe;
    this.activePickaxeBaseUrl = baseUrl;

    const chosenIdlePath =
      this.currentGender === "female"
        ? pickaxe.femaleIdleAnimPath || pickaxe.maleIdleAnimPath
        : pickaxe.maleIdleAnimPath || pickaxe.femaleIdleAnimPath;

    const rightMeshPromise = this.loadGlbAsset(
      pickaxe.primaryUrl,
      pickaxe.primaryMaterialFixes,
      baseUrl
    );
    const leftMeshPromise =
      pickaxe.isDualWield && pickaxe.offhandUrl
        ? this.loadGlbAsset(
            pickaxe.offhandUrl,
            pickaxe.offhandMaterialFixes || undefined,
            baseUrl
          )
        : Promise.resolve(null);
    const idleClipPromise = chosenIdlePath
      ? this.fetchAnimationClip(chosenIdlePath, baseUrl, true).catch(() => null)
      : Promise.resolve(null);
    const swingClipsPromise = Promise.all(
      (pickaxe.swingClips || []).map(async (sc) => {
        const path =
          this.currentGender === "female" && sc.femalePath
            ? sc.femalePath
            : sc.path;
        try {
          const clip = await this.fetchAnimationClip(path, baseUrl, false);
          if (!clip) return null;
          return {
            name: sc.name,
            clip,
            duration: clip.duration || sc.duration || 0.6,
          };
        } catch {
          return null;
        }
      })
    );

    const [rightRoot, leftRoot, idleClip, swingResults] = await Promise.all([
      rightMeshPromise,
      leftMeshPromise,
      idleClipPromise,
      swingClipsPromise,
    ]);

    if (this.disposed || myToken !== this.pickaxeToken) {
      disposeObject3D(rightRoot);
      if (leftRoot) disposeObject3D(leftRoot);
      return;
    }

    this.detachPickaxeObjects(true);
    this.pickaxeIdleActions.clear();
    this.pickaxeSwingActions.clear();
    this.pickaxeSwingPlaying = false;
    this.pickaxeSwingIndex = 0;

    this.pickaxeEffectiveIdleClip = this.buildPickaxeEffectiveIdleClip(idleClip);
    this.pickaxeSwingClips = swingResults.filter(
      (
        x
      ): x is { name: string; clip: THREE.AnimationClip; duration: number } =>
        Boolean(x)
    );

    const rightWrapper = new THREE.Group();
    rightWrapper.name = "pickaxe_socket_r";
    const rAtt = pickaxe.rightAttach;
    if (rAtt) {
      if (Array.isArray(rAtt.locOffset) && rAtt.locOffset.length >= 3) {
        rightWrapper.position.set(
          rAtt.locOffset[0],
          rAtt.locOffset[1],
          rAtt.locOffset[2]
        );
      }
      if (Array.isArray(rAtt.rotOffset) && rAtt.rotOffset.length >= 4) {
        rightWrapper.quaternion
          .set(
            rAtt.rotOffset[0],
            rAtt.rotOffset[1],
            rAtt.rotOffset[2],
            rAtt.rotOffset[3]
          )
          .normalize();
      }
      if (Array.isArray(rAtt.scale) && rAtt.scale.length >= 3) {
        rightWrapper.scale.set(rAtt.scale[0], rAtt.scale[1], rAtt.scale[2]);
      }
    }
    if (Array.isArray(pickaxe.primaryScale) && pickaxe.primaryScale.length >= 3) {
      rightWrapper.scale.multiply(
        new THREE.Vector3(
          pickaxe.primaryScale[0],
          pickaxe.primaryScale[1],
          pickaxe.primaryScale[2]
        )
      );
    }
    rightWrapper.add(rightRoot);
    const rightCandidates = rAtt?.boneName
      ? [rAtt.boneName, "weapon_r", "hand_r"]
      : ["weapon_r", "hand_attach_r", "hand_r"];
    const rightSocket =
      this.resolveCharacterBone(rightCandidates) || this.characterGroup;
    rightSocket.add(rightWrapper);
    this.pickaxeRightWrapper = rightWrapper;
    this.pickaxeRightRoot = rightRoot;

    if (leftRoot) {
      const leftWrapper = new THREE.Group();
      leftWrapper.name = "pickaxe_socket_l";
      const lAtt = pickaxe.offhandAttach;
      if (lAtt) {
        if (Array.isArray(lAtt.locOffset) && lAtt.locOffset.length >= 3) {
          leftWrapper.position.set(
            lAtt.locOffset[0],
            lAtt.locOffset[1],
            lAtt.locOffset[2]
          );
        }
        if (Array.isArray(lAtt.rotOffset) && lAtt.rotOffset.length >= 4) {
          leftWrapper.quaternion
            .set(
              lAtt.rotOffset[0],
              lAtt.rotOffset[1],
              lAtt.rotOffset[2],
              lAtt.rotOffset[3]
            )
            .normalize();
        }
        if (Array.isArray(lAtt.scale) && lAtt.scale.length >= 3) {
          leftWrapper.scale.set(lAtt.scale[0], lAtt.scale[1], lAtt.scale[2]);
        }
      }
      if (
        Array.isArray(pickaxe.offhandScale) &&
        pickaxe.offhandScale.length >= 3
      ) {
        leftWrapper.scale.multiply(
          new THREE.Vector3(
            pickaxe.offhandScale[0],
            pickaxe.offhandScale[1],
            pickaxe.offhandScale[2]
          )
        );
      }
      leftWrapper.add(leftRoot);
      const leftCandidates = lAtt?.boneName
        ? [lAtt.boneName, "weapon_l", "hand_l"]
        : ["weapon_l", "hand_attach_l", "hand_l"];
      const leftSocket =
        this.resolveCharacterBone(leftCandidates) || this.characterGroup;
      leftSocket.add(leftWrapper);
      this.pickaxeLeftWrapper = leftWrapper;
      this.pickaxeLeftRoot = leftRoot;
    }

    if (pickaxe.isEmptyVfxOnlyMesh) {
      // Hide invisible/dummy _Empty placeholder mesh (e.g. SK_Pickaxe_PolarityWinn_Empty)
      rightRoot.visible = false;
      if (leftRoot) leftRoot.visible = false;

      const orbColors =
        pickaxe.idleVfx?.colors ||
        (pickaxe.idleVfx?.color ? [pickaxe.idleVfx.color] : null);
      const handRNode = this.resolveCharacterBone(["hand_r", "weapon_r"]);
      if (handRNode) {
        const orbR = this.createPickaxeEnergyOrb(orbColors);
        orbR.position.set(-0.04, 0.0, 0.0);
        handRNode.add(orbR);
        this.pickaxeOrbMeshes.push(orbR);
      }
      if (pickaxe.isDualWield) {
        const handLNode = this.resolveCharacterBone(["hand_l", "weapon_l"]);
        if (handLNode) {
          const orbL = this.createPickaxeEnergyOrb(orbColors);
          orbL.position.set(0.04, 0.0, 0.0);
          handLNode.add(orbL);
          this.pickaxeOrbMeshes.push(orbL);
        }
      }
    }

    if (pickaxe.idleVfx) {
      const mountHostR = pickaxe.isEmptyVfxOnlyMesh
        ? this.resolveCharacterBone(["hand_r", "weapon_r"]) || rightRoot
        : rightRoot;
      void this.pickaxeVfx.mount(
        [pickaxe.idleVfx],
        baseUrl,
        (cands) => {
          for (const c of cands) {
            const b = findBone(mountHostR, [c]) || mountHostR.getObjectByName(c);
            if (b) return b;
          }
          return mountHostR;
        },
        mountHostR
      );
      if (pickaxe.isDualWield) {
        const mountHostL = pickaxe.isEmptyVfxOnlyMesh
          ? this.resolveCharacterBone(["hand_l", "weapon_l"]) || leftRoot
          : leftRoot;
        if (mountHostL) {
          void this.pickaxeLeftVfx.mount(
            [pickaxe.idleVfx],
            baseUrl,
            (cands) => {
              for (const c of cands) {
                const b = findBone(mountHostL, [c]) || mountHostL.getObjectByName(c);
                if (b) return b;
              }
              return mountHostL;
            },
            mountHostL
          );
        }
      }
    }

    this.setPickaxeVisible(!this.emotePlaying);

    if (!this.emotePlaying) {
      this.applyPickaxeIdlePose(0.18);
      if (opts?.playEquipSound !== false && pickaxe.equipSound) {
        void this.audioPlayer.playOneShot(pickaxe.equipSound, baseUrl);
      }
    }
  }

  public clearPickaxe(): void {
    this.pickaxeToken++;
    this.activePickaxePayload = null;
    this.activePickaxeBaseUrl = null;
    this.detachPickaxeObjects(true);
    this.pickaxeEffectiveIdleClip = null;
    this.pickaxeSwingClips = [];
    this.pickaxeSwingPlaying = false;
    this.pickaxeSwingIndex = 0;

    if (!this.emotePlaying) {
      for (const part of this.loadedParts) {
        if (part.mountWrapper) continue;
        const prevPick =
          this.pickaxeSwingActions.get(part) ||
          this.pickaxeIdleActions.get(part) ||
          null;
        if (part.lobbyAction) {
          part.lobbyAction.reset();
          part.lobbyAction.enabled = true;
          part.lobbyAction.setEffectiveWeight(1);
          part.lobbyAction.play();
          if (prevPick && prevPick.isRunning()) {
            prevPick.crossFadeTo(part.lobbyAction, 0.2, false);
          }
        } else if (prevPick) {
          prevPick.stop();
        }
      }
    }
    this.pickaxeIdleActions.clear();
    this.pickaxeSwingActions.clear();
  }

  public swingPickaxe(): boolean {
    if (!this.activePickaxePayload || this.pickaxeSwingClips.length === 0) {
      return false;
    }
    if (this.emotePlaying) {
      this.stopEmote(false);
      this.setPickaxeVisible(true);
    }
    const entry =
      this.pickaxeSwingClips[
        this.pickaxeSwingIndex % this.pickaxeSwingClips.length
      ];
    this.pickaxeSwingIndex =
      (this.pickaxeSwingIndex + 1) % this.pickaxeSwingClips.length;

    const basePose = this.pickaxeEffectiveIdleClip || this.activeLobbyClip;
    const playClip =
      !FortniteCharacterStage.clipHasLegTracks(entry.clip) && basePose
        ? mergeAnimationClips(basePose, entry.clip)
        : entry.clip;

    for (const part of this.loadedParts) {
      if (part.mountWrapper) continue;
      const prevSwing = this.pickaxeSwingActions.get(part) || null;
      const prevIdle = this.pickaxeIdleActions.get(part) || part.lobbyAction;
      const action = part.mixer.clipAction(playClip);
      action.reset();
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
      action.enabled = true;
      action.setEffectiveWeight(1);
      action.play();
      if (prevSwing && prevSwing !== action && prevSwing.isRunning()) {
        prevSwing.crossFadeTo(action, 0.05, false);
      } else if (prevIdle && prevIdle !== action && prevIdle.isRunning()) {
        prevIdle.crossFadeTo(action, 0.05, false);
      }
      this.pickaxeSwingActions.set(part, action);
    }

    this.pickaxeSwingPlaying = true;
    this.pickaxeSwingElapsed = 0;
    this.pickaxeSwingDuration = Math.max(0.28, entry.duration || 0.6);

    if (this.activePickaxePayload.swingSound && this.activePickaxeBaseUrl) {
      void this.audioPlayer.playOneShot(
        this.activePickaxePayload.swingSound,
        this.activePickaxeBaseUrl
      );
    }
    return true;
  }

  public getPickaxeDiagnostics() {
    return {
      equippedId: this.activePickaxePayload?.id ?? null,
      gender: this.currentGender,
      isDualWield: Boolean(this.activePickaxePayload?.isDualWield),
      isOneHanded: Boolean(this.activePickaxePayload?.isOneHanded),
      hasRightMesh: Boolean(this.pickaxeRightWrapper),
      hasLeftMesh: Boolean(this.pickaxeLeftWrapper),
      idleAnimPath:
        this.currentGender === "female"
          ? this.activePickaxePayload?.femaleIdleAnimPath ?? null
          : this.activePickaxePayload?.maleIdleAnimPath ?? null,
      swingCount: this.pickaxeSwingClips.length,
      swingPlaying: this.pickaxeSwingPlaying,
      swingIndex: this.pickaxeSwingIndex,
      hasBackpackPart: this.loadedParts.some((p) =>
        p.slot.toLowerCase().includes("backpack")
      ),
    };
  }

  private ensureEmoteSocketNodes(): void {
    const bodyPart =
      this.loadedParts.find((p) => p.slot.toLowerCase().includes("body")) ||
      this.loadedParts.find((p) => findBone(p.root, ["hand_r"]) !== null) ||
      this.loadedParts[0];
    if (!bodyPart) return;
    const bodyRoot = bodyPart.root;
    const handR = findBone(bodyRoot, ["hand_r"]);
    const handL = findBone(bodyRoot, ["hand_l"]);
    const lowerArmR = findBone(bodyRoot, ["lowerarm_r"]);
    const lowerArmL = findBone(bodyRoot, ["lowerarm_l"]);
    const rootBone = findBone(bodyRoot, ["root"]) || bodyRoot;

    const ensureNode = (name: string, parent: THREE.Object3D | null) => {
      if (!parent) return;
      if (!findBone(bodyRoot, [name]) && !bodyRoot.getObjectByName(name)) {
        const n = new THREE.Group();
        n.name = name;
        parent.add(n);
      }
    };

    ensureNode("weapon_r", handR);
    ensureNode("weapon_l", handL);
    ensureNode("lowerarm_weapon_r", lowerArmR);
    ensureNode("lowerarm_weapon_l", lowerArmL);
    ensureNode("hand_attach_r", handR);
    ensureNode("hand_attach_l", handL);
    ensureNode("attach", rootBone);
  }

  private findEmoteSocketNode(socketName: string): {
    node: THREE.Object3D;
    extraRotY: number;
  } {
    const bodyPart =
      this.loadedParts.find((p) => p.slot.toLowerCase().includes("body")) ||
      this.loadedParts[0];
    const lookup = (names: string[]): THREE.Object3D | null => {
      if (bodyPart) {
        const b =
          findBone(bodyPart.root, names) ||
          names.map((n) => bodyPart.root.getObjectByName(n)).find(Boolean) ||
          null;
        if (b) return b;
      }
      for (const lp of this.loadedParts) {
        const b =
          findBone(lp.root, names) ||
          names.map((n) => lp.root.getObjectByName(n)).find(Boolean) ||
          null;
        if (b) return b;
      }
      return null;
    };

    const raw = (socketName || "").trim();
    const low = raw.toLowerCase();
    if (low === "righthand") {
      return {
        node: lookup(["weapon_r", "hand_r"]) || this.characterGroup,
        extraRotY: Math.PI / 2,
      };
    }
    if (low === "lefthand") {
      return {
        node: lookup(["weapon_l", "hand_l"]) || this.characterGroup,
        extraRotY: Math.PI / 2,
      };
    }
    if (low === "root" || low === "root_effect" || low === "none" || low === "") {
      return { node: this.characterGroup, extraRotY: 0 };
    }
    const exact = lookup([raw, low]);
    if (exact) return { node: exact, extraRotY: 0 };
    if (low.includes("weapon_l") || low.includes("hand_l")) {
      return {
        node: lookup(["weapon_l", "hand_l"]) || this.characterGroup,
        extraRotY: 0,
      };
    }
    if (low.includes("weapon_r") || low.includes("hand_r")) {
      return {
        node: lookup(["weapon_r", "hand_r"]) || this.characterGroup,
        extraRotY: 0,
      };
    }
    if (low.includes("attach")) {
      return {
        node: lookup(["attach", "root"]) || this.characterGroup,
        extraRotY: 0,
      };
    }
    if (low.includes("head")) {
      return {
        node: lookup(["head"]) || this.characterGroup,
        extraRotY: 0,
      };
    }
    return {
      node: lookup(["weapon_r", "hand_r"]) || this.characterGroup,
      extraRotY: 0,
    };
  }

  private async loadGlbAsset(
    relUrl: string,
    materialFixes: ExportedCosmeticPart["materialFixes"],
    baseUrl: string
  ): Promise<THREE.Object3D> {
    const fullUrl = resolveSidecarUrl(baseUrl, relUrl);
    if (!fullUrl) throw new Error("Geçersiz model adresi");

    const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
      this.gltfLoader.load(fullUrl, resolve, undefined, reject);
    });

    const sceneRoot = gltf.scene;
    downscaleEmbeddedSceneTextures(sceneRoot, 2048);

    await applyMaterialFixes(sceneRoot, materialFixes, baseUrl);

    sceneRoot.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.frustumCulled = false;

      if (mesh.userData.__isOutlineClone) {
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        return;
      }

      if (mesh.material) {
        const mats = Array.isArray(mesh.material)
          ? mesh.material
          : [mesh.material];
        if (mats.every((m) => m && m.visible === false)) {
          mesh.visible = false;
          mesh.castShadow = false;
          mesh.receiveShadow = false;
          return;
        }
        const allTransparentOverlay = mats.every(
          (m) => m && m.transparent && !m.alphaTest
        );
        // Cast soft shadows onto the Locker shadow-catcher floor while disabling self-shadowing
        // to avoid any face/cel-shader shadow acne
        mesh.castShadow = !allTransparentOverlay;
        mesh.receiveShadow = false;
      } else {
        mesh.castShadow = true;
        mesh.receiveShadow = false;
      }
    });

    return sceneRoot;
  }

  private async fetchAnimationData(
    animPath: string,
    baseUrl: string,
    preferLoop: boolean
  ): Promise<ExportedAnimData | null> {
    const url = `${baseUrl.replace(/\/+$/, "")}/export-anim?path=${encodeURIComponent(
      animPath
    )}&preferLoop=${preferLoop ? "1" : "0"}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = (await res.json()) as ExportedAnimData;
    if (!data || !Array.isArray(data.tracks) || data.tracks.length === 0) {
      return null;
    }
    return data;
  }

  private async fetchAnimationClip(
    animPath: string,
    baseUrl: string,
    preferLoop: boolean,
    allowRootPos = false
  ): Promise<THREE.AnimationClip | null> {
    const key = `${animPath}|loop:${preferLoop ? 1 : 0}|root:${allowRootPos ? 1 : 0}`;
    const cached = this.animClipCache.get(key);
    if (cached) return cached;

    const data = await this.fetchAnimationData(animPath, baseUrl, preferLoop);
    if (!data) return null;

    const clip = buildAnimationClip(data.name || animPath, data, allowRootPos);
    if (this.animClipCache.size > 32) {
      const oldestKey = this.animClipCache.keys().next().value;
      if (oldestKey) {
        this.animClipCache.delete(oldestKey);
        this.animCurvesCache.delete(oldestKey);
      }
    }
    this.animClipCache.set(key, clip);
    if (data.curves && Object.keys(data.curves).length > 0) {
      this.animCurvesCache.set(key, {
        times: data.times,
        duration: data.duration || clip.duration || 1,
        curves: data.curves,
      });
    }
    return clip;
  }

  private async fetchFacialRigData(
    relUrl: string | null | undefined,
    baseUrl: string
  ): Promise<FacialRigData | null> {
    if (!relUrl) return null;
    const fullUrl = resolveSidecarUrl(baseUrl, relUrl);
    if (!fullUrl) return null;
    if (this.facialRigCache.has(fullUrl)) {
      return this.facialRigCache.get(fullUrl) ?? null;
    }
    try {
      const res = await fetch(fullUrl);
      if (!res.ok) return null;
      const data = (await res.json()) as FacialRigData;
      if (!data || (data.kind !== "dna" && data.kind !== "pose")) return null;
      if (this.facialRigCache.size > 24) {
        const oldest = this.facialRigCache.keys().next().value;
        if (oldest) this.facialRigCache.delete(oldest);
      }
      this.facialRigCache.set(fullUrl, data);
      return data;
    } catch {
      return null;
    }
  }

  public async loadOutfit(
    payload: ExportedCosmeticPayload,
    baseUrl: string,
    preserveCamera = false
  ): Promise<{ poseApplied: boolean }> {
    const myToken = ++this.loadToken;
    if (!payload.parts || payload.parts.length === 0) {
      throw new Error("Bu karakter için 3D model parçası bulunamadı.");
    }

    const shouldResumeEmote =
      this.emotePlaying &&
      Boolean(this.activeEmotePayload) &&
      Boolean(this.activeEmoteBaseUrl);
    const savedEmote = shouldResumeEmote
      ? {
          payload: this.activeEmotePayload!,
          baseUrl: this.activeEmoteBaseUrl!,
          onEnded: this.onEmoteEndedCb,
        }
      : null;
    if (!shouldResumeEmote) {
      this.stopEmote(false);
    }
    this.currentGender =
      payload.lobbyPose?.gender === "female" ? "female" : "male";

    const partsPromise = Promise.all(
      payload.parts.map((p) =>
        this.loadGlbAsset(p.url, p.materialFixes, baseUrl)
      )
    );

    const facialRigsPromise = Promise.all(
      payload.parts.map((p) => this.fetchFacialRigData(p.facialRigUrl, baseUrl))
    );

    const animPromise = (async (): Promise<{
      clip: THREE.AnimationClip | null;
      key: string | null;
    }> => {
      const pose = payload.lobbyPose;
      if (!pose) return { clip: null, key: null };
      // Rigs whose custom idle montages require missing AnimBP constraints (e.g. KAWS Skeleton clavicles, Mecha Morty legs)
      if (
        pose.animPath &&
        /Glitz_Male_Idle|Ruckus_Mini_Male_Idle/i.test(pose.animPath)
      ) {
        return { clip: null, key: null };
      }
      if (pose.animPath) {
        try {
          const clip = await this.fetchAnimationClip(
            pose.animPath,
            baseUrl,
            true
          );
          if (clip) {
            return { clip, key: `${pose.animPath}|loop:1|root:0` };
          }
        } catch {
          // fallback
        }
      }
      if (pose.fallbackAnimPath && pose.fallbackAnimPath !== pose.animPath) {
        try {
          const clip = await this.fetchAnimationClip(
            pose.fallbackAnimPath,
            baseUrl,
            true
          );
          if (clip) {
            return { clip, key: `${pose.fallbackAnimPath}|loop:1|root:0` };
          }
        } catch {
          return { clip: null, key: null };
        }
      }
      return { clip: null, key: null };
    })();

    const syncedBodyAnimPromise = (async (): Promise<THREE.AnimationClip | null> => {
      const path = payload.lobbyPose?.syncedBodyAnimPath;
      if (!path) return null;
      try {
        return await this.fetchAnimationClip(path, baseUrl, true);
      } catch {
        return null;
      }
    })();

    const [scenes, facialRigDatas, lobbyResult, syncedBodyClip] = await Promise.all([
      partsPromise,
      facialRigsPromise,
      animPromise,
      syncedBodyAnimPromise,
    ]);
    const lobbyClip = lobbyResult.clip;
    const lobbyKey = lobbyResult.key;

    if (this.disposed || myToken !== this.loadToken) {
      for (const sc of scenes) disposeObject3D(sc);
      return { poseApplied: false };
    }

    this.clearLoadedParts();
    this.characterGroup.position.set(0, 0, 0);

    const nextParts: LoadedPart[] = [];
    payload.parts.forEach((p, idx) => {
      const sc = scenes[idx];
      if (p.shoeFitting) {
        applyShoeFittingGeometry(sc, p.shoeFitting);
      }
      if (p.morphWeights) {
        applyPartMorphWeights(sc, p.morphWeights);
      }
      this.characterGroup.add(sc);
      if (!/vouchtrig/i.test(payload.id || "")) {
        reparentExtraDeformBones(sc);
      }
      nextParts.push({
        slot: p.slot,
        root: sc,
        attachTo: p.attachTo ?? null,
        mountWrapper: null,
        facialRig: null,
        proxyBones: collectDeformProxyBones(sc),
        restLockedBones: collectRestLockedBones(sc),
        mixer: new THREE.AnimationMixer(sc),
        lobbyAction: null,
        emoteAction: null,
        emoteLoopAction: null,
        leaderPairs: [],
      });
    });
    this.loadedParts = nextParts;

    // Socket-mounted CharacterParts (tails, earpieces, charms)
    const defaultBodyPart =
      nextParts.find(
        (lp) => lp.slot.toLowerCase().includes("body") && !lp.attachTo
      ) ||
      nextParts.find(
        (lp) => !lp.attachTo && findBone(lp.root, ["pelvis"]) !== null
      ) ||
      nextParts[0];

    for (const lp of nextParts) {
      if (!lp.attachTo || !lp.attachTo.boneName) continue;
      const targetSlotLow = (lp.attachTo.targetSlot || "").toLowerCase();
      const preferredTarget =
        nextParts.find(
          (cand) =>
            cand !== lp &&
            !cand.attachTo &&
            cand.slot.toLowerCase() === targetSlotLow
        ) || defaultBodyPart;

      let parentBone: THREE.Object3D | null = null;
      if (preferredTarget && preferredTarget !== lp) {
        parentBone =
          findBone(preferredTarget.root, [lp.attachTo.boneName]) ||
          preferredTarget.root.getObjectByName(lp.attachTo.boneName) ||
          null;
      }
      if (!parentBone) {
        for (const cand of nextParts) {
          if (cand === lp || cand.attachTo) continue;
          const b =
            findBone(cand.root, [lp.attachTo.boneName]) ||
            cand.root.getObjectByName(lp.attachTo.boneName) ||
            null;
          if (b) {
            parentBone = b;
            break;
          }
        }
      }
      const sockBoneLow = (lp.attachTo.boneName || "").toLowerCase();
      if (
        !parentBone &&
        (lp.slot.toLowerCase().includes("hat") ||
          sockBoneLow === "hat" ||
          sockBoneLow === "helmet" ||
          sockBoneLow === "cap")
      ) {
        const headHost =
          this.loadedParts.find(
            (p) => p !== lp && p.slot.toLowerCase().includes("head")
          ) || defaultBodyPart;
        if (headHost) {
          parentBone = findBone(headHost.root, ["head", "Head"]);
        }
      }
      if (
        !parentBone &&
        defaultBodyPart &&
        defaultBodyPart !== lp &&
        lp.slot.toLowerCase().includes("backpack")
      ) {
        parentBone = findBone(defaultBodyPart.root, [
          "attach_backpack",
          "attach_cape",
          "spine_05",
          "spine_03",
          "spine_02",
        ]);
      }
      if (
        !parentBone &&
        defaultBodyPart &&
        defaultBodyPart !== lp &&
        !lp.slot.toLowerCase().includes("hat") &&
        !lp.slot.toLowerCase().includes("face")
      ) {
        parentBone = findBone(defaultBodyPart.root, ["pelvis"]);
      }
      if (!parentBone) continue;

      if (
        lp.slot.toLowerCase().includes("backpack") &&
        findBone(lp.root, ["pelvis"]) !== null &&
        findBone(lp.root, ["spine_02", "spine_03"]) !== null
      ) {
        lp.root.updateMatrixWorld(true);
        const bpBb = new THREE.Box3().setFromObject(lp.root);
        // Only true character-space full-body capes (e.g. M_MED_HighTower_Date_Cape, bb.min.y > 0.30m)
        // skip mountWrapper; socket-space 22-bone backpacks (e.g. CoyoTear, ParallelComic) sit around
        // origin (bb.min.y < 0.0) and MUST be mounted on attach_backpack!
        if (isFinite(bpBb.min.y) && bpBb.min.y > 0.30) {
          continue;
        }
      }

      if (
        (sockBoneLow === "face" ||
          sockBoneLow === "head" ||
          sockBoneLow === "hat" ||
          sockBoneLow === "helmet" ||
          sockBoneLow === "cap") &&
        (lp.slot.toLowerCase().includes("hat") || lp.slot.toLowerCase().includes("face"))
      ) {
        lp.root.updateMatrixWorld(true);
        const partBb = new THREE.Box3().setFromObject(lp.root);
        if (isFinite(partBb.min.y) && partBb.min.y > 0.75) {
          // Character-space hat/helmet mesh (already positioned at head height); use leader pose instead of double-translating.
          continue;
        }
      }
      const wrapper = new THREE.Group();
      wrapper.name = `part_socket_${lp.attachTo.socketName || lp.attachTo.boneName}`;
      const loc = lp.attachTo.locOffset;
      const rot = lp.attachTo.rotOffset;
      const scl = lp.attachTo.scale;
      if (Array.isArray(loc) && loc.length >= 3) {
        wrapper.position.set(loc[0], loc[1], loc[2]);
      }
      if (Array.isArray(rot) && rot.length >= 4) {
        // Keep UE5's authentic attachTo rotOffset (-90° Z for head-mounted BR hats/masks).
        // Because lobbyClip/emoteClip are skipped for mountWrapper parts below, the hat GLB's
        // baked root bone rotation stays cancelled by its SkinnedMesh bindMatrixInverse, so
        // head (+90° Z) * rotOffset (-90° Z) = exact world Y-up.
        wrapper.quaternion.set(rot[0], rot[1], rot[2], rot[3]).normalize();

        // Guard against outfits (e.g. Arya / MarkedBullet_Focus, Aura) whose Cape socket authors
        // a forward X-pitch that angles long cloth chains diagonally forward through the torso/legs.
        const isCapeSocket =
          lp.slot.toLowerCase().includes("backpack") &&
          (sockBoneLow === "attach_cape" ||
            (lp.attachTo.socketName || "").toLowerCase() === "cape");
        if (isCapeSocket) {
          this.characterGroup.updateMatrixWorld(true);
          const tmpParentQ = new THREE.Quaternion();
          const charQInv = new THREE.Quaternion();
          parentBone.getWorldQuaternion(tmpParentQ);
          this.characterGroup.getWorldQuaternion(charQInv).invert();
          const downWithRot = new THREE.Vector3(0, -1, 0)
            .applyQuaternion(wrapper.quaternion)
            .applyQuaternion(tmpParentQ);
          const downNeutral = new THREE.Vector3(0, -1, 0).applyQuaternion(tmpParentQ);
          const deltaLocal = downWithRot.sub(downNeutral).applyQuaternion(charQInv);
          // Character faces +Z in characterGroup space; -Z is behind the back.
          if (deltaLocal.z > 0.025) {
            wrapper.quaternion.set(0, 0, 0, 1);
          }
        }
      }
      if (Array.isArray(scl) && scl.length >= 3) {
        wrapper.scale.set(scl[0], scl[1], scl[2]);
      }
      this.characterGroup.remove(lp.root);
      wrapper.add(lp.root);
      parentBone.add(wrapper);
      lp.mountWrapper = wrapper;

      const origPart = payload.parts[nextParts.indexOf(lp)];
      // Sparks / Fortnite Festival instrument back blings (guitars, basses, keytars) are authored facing +Z
      // in mesh space, which shows their blank back on attach_backpack; flip 180° around Y so strings/keys face outward!
      if (
        lp.slot.toLowerCase().includes("backpack") &&
        origPart?.mesh &&
        /\/SparksCosmetics\/(?:Content\/)?Instrument\//i.test(origPart.mesh)
      ) {
        lp.root.rotation.y += Math.PI;
      }
      if (origPart?.hidePlaceholderMesh) {
        lp.root.visible = false;
      }
      if (origPart?.isNiagaraBackBlingMesh) {
        // Real 3D Niagara back bling mesh: detach from rotated bone space onto characterGroup.
        // Spin circular Celestial/Galaxy discs; keep 3DHB hologram meshes upright facing outward!
        const isHolo3d =
          Boolean(origPart.isHoloMesh) ||
          /3dhb/i.test(origPart.mesh || "");
        const holder = new THREE.Group();
        holder.name = isHolo3d ? "vfx_backbling_holo_holder" : "vfx_backbling_mesh_holder";
        wrapper.remove(lp.root);
        // Normalize oversized VFX static meshes (e.g. SM_3DHB_Mesh ~0.85m, SM_Poison_Skull ~0.85m)
        // so they fit naturally behind the character's shoulders (~0.42m max dimension)
        if (isHolo3d) {
          lp.root.updateMatrixWorld(true);
          const hBb = new THREE.Box3().setFromObject(lp.root);
          const hSize = new THREE.Vector3();
          const hCenter = new THREE.Vector3();
          hBb.getSize(hSize);
          hBb.getCenter(hCenter);
          const maxDim = Math.max(hSize.x, hSize.y, hSize.z);
          if (Number.isFinite(maxDim) && maxDim > 0.50) {
            const s = 0.42 / maxDim;
            lp.root.scale.multiplyScalar(s);
            lp.root.position.sub(hCenter.multiplyScalar(s));
          }
        }
        holder.add(lp.root);
        this.characterGroup.add(holder);
        this.animatedBackBlingNodes.push({
          node: holder,
          anchor: wrapper,
          kind: isHolo3d ? "holoMesh" : "spinMesh",
          phase: 0,
        });
      }
      if (origPart?.vfxBackBlingSprite?.url) {
        const spUrl = resolveSidecarUrl(baseUrl, origPart.vfxBackBlingSprite.url);
        if (spUrl) {
          const panel = this.createVfxBackBlingPanel(spUrl);
          const holder = new THREE.Group();
          holder.name = "vfx_backbling_panel_holder";
          holder.add(panel);
          // Attach holder to characterGroup and track anchor (attach_backpack) upright every frame!
          this.characterGroup.add(holder);
          this.animatedBackBlingNodes.push({
            node: holder,
            anchor: wrapper,
            kind: "sprite",
            phase: 0,
          });
        }
      }
    }

    this.ensureEmoteSocketNodes();

    // UE5 Leader Pose: non-socketed parts (Head, FaceAcc, ...) follow the Body skeleton bone-by-bone
    this.leaderPart = null;
    if (defaultBodyPart && !defaultBodyPart.attachTo) {
      const leaderBones = new Map<string, THREE.Bone>();
      const collectLeader = (o: THREE.Object3D): void => {
        if (o.name && o.name.startsWith("part_socket_")) return;
        const b = o as THREE.Bone;
        if (b.isBone && b.name) {
          const low = b.name.toLowerCase();
          if (!leaderBones.has(low)) leaderBones.set(low, b);
        }
        const ch = o.children;
        for (let i = 0; i < ch.length; i++) collectLeader(ch[i]);
      };
      collectLeader(defaultBodyPart.root);
      if (leaderBones.has("pelvis") || leaderBones.has("head")) {
        this.leaderPart = defaultBodyPart;
        for (const lp of nextParts) {
          if (lp === defaultBodyPart || lp.attachTo) continue;
          lp.leaderPairs = collectLeaderPairs(lp.root, leaderBones);
        }
      }
    }

    // Rebind fitted Kicks/Socks skeleton inverses to the Body's neutral bind pose
    // so LeftShoeTransform/RightShoeTransform geometry tracks every character's feet/toes with zero drift
    this.characterGroup.updateMatrixWorld(true);
    payload.parts.forEach((p, idx) => {
      if (!p.shoeFitting) return;
      const lp = nextParts[idx];
      if (!lp || lp.leaderPairs.length === 0) return;
      syncLeaderPose(lp);
      lp.root.updateMatrixWorld(true);
      lp.root.traverse((o) => {
        const sm = o as THREE.SkinnedMesh;
        if (sm.isSkinnedMesh && sm.skeleton) {
          sm.skeleton.calculateInverses();
        }
      });
    });

    // Capture neutral bind-pose facial rigs, UE5 physics skeleton & head forward axis BEFORE lobby animation runs!
    this.characterGroup.updateMatrixWorld(true);
    this.charPhysics.mount(this.loadedParts, payload.parts);
    this.charPhysics.setEnabled(this.physicsEnabled);
    this.facialDriver.reset();
    this.activeLobbyCurves = lobbyKey ? (this.animCurvesCache.get(lobbyKey) ?? null) : null;
    this.lobbyDuration = lobbyClip?.duration || this.activeLobbyCurves?.duration || 1;
    this.headBoneRef = null;
    // Mirror UE5 CopyPoseFromMesh: FaceAcc / Hat parts with facial bones inherit the Head's authentic DNA/PoseAsset rig!
    let primaryFacialData: FacialRigData | null = null;
    for (let i = 0; i < this.loadedParts.length; i++) {
      const fd = facialRigDatas[i];
      if (!fd) continue;
      if (!primaryFacialData || this.loadedParts[i].slot.toLowerCase().includes("head")) {
        primaryFacialData = fd;
        if (this.loadedParts[i].slot.toLowerCase().includes("head")) break;
      }
    }
    this.loadedParts.forEach((part, idx) => {
      const hasFlipbookMouth = Object.values(
        payload.parts[idx]?.materialFixes ?? {}
      ).some((fix) => Boolean(fix.animeEye?.fbMouthUrl));
      part.facialRig = hasFlipbookMouth
        ? null
        : collectFacialRig(
            part.root,
            this.characterGroup,
            facialRigDatas[idx] ?? primaryFacialData
          );
      // Flipbook-face characters such as Sonic ship their own mouth and eye UVs.
      // Their custom lobby curves also drive a separate facial PoseAsset, which
      // pushes the modeled eyes/lips away from the flipbook layout. Keep the
      // skeletal face at its authored neutral pose and let its material overlay
      // provide the expression.
      if (!this.headBoneRef) {
        const hb = findBone(part.root, ["head"]);
        if (hb) {
          this.headBoneRef = hb;
          hb.getWorldQuaternion(this.tmpHeadWorldQ);
          this.headForwardLocal
            .set(0, 0, 1)
            .applyQuaternion(this.tmpHeadWorldQ.clone().invert())
            .normalize();
        }
      }
    });

    // Mount outfit IdleEffectNiagara VFX (eye flames, fire hands, auras)
    // Skip white inky-smoke eye sprite on BriskReign & oversized pink SoftFlair spheres on CelestialGlow
    const safeCharVfx = (payload.characterVfx || []).filter(
      (v) =>
        !/briskreign_glacier_eyes/i.test(v?.name || "") &&
        !/ns_celestialglow_loopingfx/i.test(v?.name || "")
    );
    void this.charVfx.mount(
      safeCharVfx,
      baseUrl,
      (cands) => {
        for (const p of this.loadedParts) {
          const b = findBone(p.root, cands);
          if (b) return b;
        }
        return null;
      },
      this.loadedParts[0]?.root || this.characterGroup
    );

    this.activeLobbyClip = lobbyClip;
    let poseApplied = false;
    if (lobbyClip) {
      for (const part of this.loadedParts) {
        // Socket-mounted hats/masks follow their parent bone via mountWrapper; running body root tracks
        // on them overwrites baked GLB root rotations (e.g. Bunny/StPatty/Rider/Dinosaur/Scout).
        if (part.mountWrapper) continue;
        const partClip =
          syncedBodyClip && part.slot.toLowerCase().includes("body")
            ? mergeAnimationClips(lobbyClip, syncedBodyClip)
            : lobbyClip;
        const action = part.mixer.clipAction(partClip);
        action.setLoop(THREE.LoopRepeat, Infinity);
        action.play();
        part.lobbyAction = action;
        part.mixer.update(0.016);
      }
      poseApplied = true;
    }

    this.characterGroup.updateMatrixWorld(true);
    this.applyLeaderPose();
    this.alignFeetToPedestal();
    this.characterGroup.updateMatrixWorld(true);
    this.charPhysics.resetMotion();

    if (!preserveCamera) {
      this.resetCamera();
    }

    if (savedEmote && this.emotePlaying) {
      const latestElapsed = Math.max(0, this.emoteElapsed);
      void this.playEmote(
        savedEmote.payload,
        savedEmote.baseUrl,
        savedEmote.onEnded ?? undefined,
        { elapsedSec: latestElapsed, keepAudio: true }
      ).catch(() => {
        if (!this.disposed) this.stopEmote(true);
      });
    }

    // Preserve active pickaxe across style/outfit/backbling swaps with the NEW character's gender pose & sockets!
    if (this.activePickaxePayload && this.activePickaxeBaseUrl) {
      void this.equipPickaxe(
        this.activePickaxePayload,
        this.activePickaxeBaseUrl,
        { playEquipSound: false }
      ).catch(() => {});
    }

    return { poseApplied };
  }

  public async playEmote(
    emote: ExportedEmotePayload,
    baseUrl: string,
    onEnded?: () => void,
    resumeOpts?: { elapsedSec: number; keepAudio: boolean }
  ): Promise<void> {
    const myEmoteToken = ++this.emoteToken;
    const keepAudio = Boolean(resumeOpts?.keepAudio);
    const resumeElapsed = Math.max(0, Number(resumeOpts?.elapsedSec) || 0);
    const chosenAnimPath =
      this.currentGender === "female" && emote.femaleAnimPath
        ? emote.femaleAnimPath
        : emote.animPath || emote.femaleAnimPath;

    if (!chosenAnimPath) {
      throw new Error("Bu ifade için animasyon bulunamadı.");
    }

    // Load intro animation, optional loop segment, audio tracks, emote props, AND VFX in parallel!
    const isLoop = emote.isLooping !== false;
    const rawLoopStart = Math.max(0, Number(emote.loopStartTime) || 0);
    const animKey = `${chosenAnimPath}|loop:0|root:0`;
    const loopAnimKey = `${chosenAnimPath}|loop:1|root:0`;
    const animPromise = this.fetchAnimationClip(chosenAnimPath, baseUrl, false);
    const loopAnimPromise =
      isLoop && emote.hasSeparateLoop
        ? this.fetchAnimationClip(chosenAnimPath, baseUrl, true).catch(() => null)
        : Promise.resolve(null);
    const audioPromise = keepAudio
      ? Promise.resolve(null)
      : this.audioPlayer.prepareTracks(emote.sounds, baseUrl);
    const propsPromise = Promise.all(
      (emote.props || []).map(async (p) => {
        try {
          const [meshRoot, propAnimData] = await Promise.all([
            this.loadGlbAsset(p.url, p.materialFixes, baseUrl),
            p.propAnimPath
              ? this.propAnimCache.has(p.propAnimPath)
                ? Promise.resolve(this.propAnimCache.get(p.propAnimPath)!)
                : this.fetchAnimationData(p.propAnimPath, baseUrl, false).then(
                    (d) => {
                      if (d && p.propAnimPath) {
                        this.propAnimCache.set(p.propAnimPath, d);
                      }
                      return d;
                    }
                  )
              : Promise.resolve(null),
          ]);
          return { def: p, meshRoot, propAnimData };
        } catch {
          return null;
        }
      })
    );
    const vfxPromise = Promise.all(
      (emote.vfx || []).map(async (v) => {
        try {
          return await createEmoteVfxInstance(v, baseUrl);
        } catch {
          return null;
        }
      })
    );

    const [emoteClip, separateLoopClip, decodedAudio, loadedProps, loadedVfx] =
      await Promise.all([
        animPromise,
        loopAnimPromise,
        audioPromise,
        propsPromise,
        vfxPromise,
      ]);

    if (this.disposed || myEmoteToken !== this.emoteToken) {
      for (const lp of loadedProps) {
        if (lp?.meshRoot) disposeObject3D(lp.meshRoot);
      }
      for (const lv of loadedVfx) {
        lv?.dispose();
      }
      return;
    }

    if (!emoteClip) {
      for (const lp of loadedProps) {
        if (lp?.meshRoot) disposeObject3D(lp.meshRoot);
      }
      for (const lv of loadedVfx) {
        lv?.dispose();
      }
      throw new Error("İfade animasyonu çözülemedi.");
    }

    this.clearEmoteProps();
    if (!keepAudio) {
      this.audioPlayer.stop(0.04);
    }

    // Mount emote props on character sockets
    for (const item of loadedProps) {
      if (!item || !item.meshRoot) continue;
      const { def, meshRoot, propAnimData } = item;
      const { node, extraRotY } = this.findEmoteSocketNode(def.socketName);
      const wrapper = new THREE.Group();
      wrapper.name = `emote_prop_${def.name}`;
      if (Array.isArray(def.locOffset) && def.locOffset.length >= 3) {
        wrapper.position.set(def.locOffset[0], def.locOffset[1], def.locOffset[2]);
      }
      if (Array.isArray(def.rotOffset) && def.rotOffset.length >= 4) {
        wrapper.quaternion
          .set(def.rotOffset[0], def.rotOffset[1], def.rotOffset[2], def.rotOffset[3])
          .normalize();
      }
      if (extraRotY) {
        wrapper.quaternion.multiply(
          new THREE.Quaternion().setFromAxisAngle(
            new THREE.Vector3(0, 1, 0),
            extraRotY
          )
        );
      }
      const baseScale = new THREE.Vector3(
        Array.isArray(def.scale) && def.scale[0] ? def.scale[0] : 1,
        Array.isArray(def.scale) && def.scale[1] ? def.scale[1] : 1,
        Array.isArray(def.scale) && def.scale[2] ? def.scale[2] : 1
      );
      wrapper.scale.copy(baseScale);
      wrapper.add(meshRoot);
      wrapper.visible = false;
      node.add(wrapper);

      let mixer: THREE.AnimationMixer | null = null;
      let action: THREE.AnimationAction | null = null;
      let clipDuration = 0;
      if (propAnimData && propAnimData.tracks.length > 0) {
        const propClip = buildAnimationClip(
          `prop_${def.name}`,
          propAnimData,
          true
        );
        clipDuration = propClip.duration || propAnimData.duration || 1;
        mixer = new THREE.AnimationMixer(meshRoot);
        action = mixer.clipAction(propClip);
        action.setLoop(THREE.LoopRepeat, Infinity);
        action.play();
      }

      this.activeEmoteProps.push({
        def,
        wrapper,
        meshRoot,
        baseScale,
        mixer,
        action,
        clipDuration,
        startTime: Number(def.startTime) || 0,
        endTime: Number(def.endTime) || 999,
      });
    }

    // Mount emote VFX instances (world-space Fireworks/Lasers + socket-mounted Bursts/Auras)
    for (const vfx of loadedVfx) {
      if (!vfx) continue;
      if (!this.vfxEnabled) {
        vfx.group.visible = false;
      }
      if (vfx.mountWorldSpace) {
        this.emoteVfxGroup.add(vfx.group);
      } else {
        const targetNode = this.resolveVfxSocketNode(
          vfx.def.socketName,
          vfx.def.propName
        );
        targetNode.add(vfx.group);
      }
      this.activeEmoteVfx.push(vfx);
    }

    // Crossfade smoothly from Lobby Pose into Emote across every character part
    // True Intro -> Loop support:
    //  - Multi-segment montage (hasSeparateLoop): play introClip ONCE, then loop separateLoopClip forever!
    //  - Single-segment montage with loopStartTime > 0.08: play [0..end] once, then loop [loopStartTime..end] forever!
    const useSeparateLoop = Boolean(isLoop && separateLoopClip);
    const useTrimmedLoop =
      Boolean(
        isLoop &&
          !useSeparateLoop &&
          rawLoopStart > 0.08 &&
          rawLoopStart < (emoteClip.duration || 0) - 0.15
      );
    const hasCustomLoopPhase = useSeparateLoop || useTrimmedLoop;
    const effectiveLoopStart = useSeparateLoop ? emoteClip.duration || 0 : rawLoopStart;
    const effectiveLoopDur = useSeparateLoop
      ? separateLoopClip!.duration || 1
      : Math.max(0.1, (emoteClip.duration || 1) - rawLoopStart);

    const introDur = Math.max(0.05, emoteClip.duration || 1);
    const isResuming = resumeElapsed > 0.01;
    const startInLoopPhase = Boolean(
      isResuming &&
        isLoop &&
        hasCustomLoopPhase &&
        resumeElapsed >= introDur - 0.04
    );

    for (const part of this.loadedParts) {
      if (part.mountWrapper) continue;
      if (part.emoteAction) {
        part.emoteAction.stop();
        part.emoteAction = null;
      }
      if (part.emoteLoopAction) {
        part.emoteLoopAction.stop();
        part.emoteLoopAction = null;
      }
      const action = part.mixer.clipAction(emoteClip);
      action.reset();
      action.setLoop(
        !isLoop || hasCustomLoopPhase ? THREE.LoopOnce : THREE.LoopRepeat,
        !isLoop || hasCustomLoopPhase ? 1 : Infinity
      );
      action.clampWhenFinished = true;
      action.enabled = true;
      action.setEffectiveWeight(1);

      if (useSeparateLoop && separateLoopClip) {
        const lAct = part.mixer.clipAction(separateLoopClip);
        lAct.reset();
        lAct.setLoop(THREE.LoopRepeat, Infinity);
        lAct.clampWhenFinished = false;
        if (startInLoopPhase) {
          action.enabled = false;
          lAct.enabled = true;
          lAct.setEffectiveWeight(1);
          lAct.time = (resumeElapsed - introDur) % Math.max(0.05, effectiveLoopDur);
          lAct.play();
          if (part.lobbyAction) part.lobbyAction.stop();
        } else {
          if (isResuming) {
            action.time = Math.min(resumeElapsed, Math.max(0, introDur - 0.02));
            if (part.lobbyAction) part.lobbyAction.stop();
          }
          action.play();
          if (!isResuming && part.lobbyAction) {
            part.lobbyAction.crossFadeTo(action, 0.16, false);
          }
          lAct.enabled = false;
        }
        part.emoteLoopAction = lAct;
      } else {
        if (isResuming) {
          if (isLoop && useTrimmedLoop && startInLoopPhase) {
            const span = Math.max(0.1, introDur - rawLoopStart);
            action.time = rawLoopStart + ((resumeElapsed - rawLoopStart) % span);
          } else if (isLoop && !hasCustomLoopPhase) {
            action.time = resumeElapsed % introDur;
          } else {
            action.time = Math.min(resumeElapsed, Math.max(0, introDur - 0.02));
          }
          if (part.lobbyAction) part.lobbyAction.stop();
        }
        action.play();
        if (!isResuming && part.lobbyAction) {
          part.lobbyAction.crossFadeTo(action, 0.16, false);
        }
      }
      part.emoteAction = action;
      if (isResuming) {
        part.mixer.update(0);
      }
    }

    this.pickaxeSwingPlaying = false;
    this.setPickaxeVisible(false);
    this.emotePlaying = true;
    this.emoteLooping = isLoop;
    this.emoteInLoopPhase = startInLoopPhase;
    this.emoteLoopStartTime = effectiveLoopStart;
    this.emoteLoopDuration = effectiveLoopDur;
    this.emoteLoopHasOwnClip = useSeparateLoop;
    this.emoteElapsed = isResuming ? resumeElapsed : 0;
    this.emoteDuration = emoteClip.duration || 1;
    this.activeEmoteCurves = this.animCurvesCache.get(animKey) ?? null;
    this.activeEmoteLoopCurves = useSeparateLoop
      ? this.animCurvesCache.get(loopAnimKey) ?? this.activeEmoteCurves
      : this.activeEmoteCurves;
    this.activeEmotePayload = emote;
    this.activeEmoteBaseUrl = baseUrl;
    this.onEmoteEndedCb = onEnded ?? null;

    // Start synchronized audio tracks (skip when seamlessly resuming across style/skin swap)
    if (!keepAudio && decodedAudio) {
      this.audioPlayer.startPrepared(decodedAudio);
    }
  }

  public stopEmote(restoreLobby = true): void {
    this.emoteToken++;
    this.audioPlayer.stop(0.08);
    this.clearEmoteProps();
    this.activeEmoteCurves = null;
    this.activeEmoteLoopCurves = null;

    if (!this.emotePlaying) return;
    this.emotePlaying = false;
    this.emoteInLoopPhase = false;
    this.emoteElapsed = 0;
    this.activeEmotePayload = null;
    this.activeEmoteBaseUrl = null;
    this.onEmoteEndedCb = null;

    if (this.activePickaxePayload) {
      this.setPickaxeVisible(true);
    }

    for (const part of this.loadedParts) {
      const prevEmote = part.emoteLoopAction || part.emoteAction;
      if (part.emoteAction && part.emoteAction !== prevEmote) {
        part.emoteAction.stop();
      }
      if (part.emoteLoopAction && part.emoteLoopAction !== prevEmote) {
        part.emoteLoopAction.stop();
      }
      part.emoteAction = null;
      part.emoteLoopAction = null;
      const pickIdle = this.activePickaxePayload
        ? this.pickaxeIdleActions.get(part) || null
        : null;
      if (restoreLobby && pickIdle) {
        pickIdle.reset();
        pickIdle.enabled = true;
        pickIdle.setEffectiveWeight(1);
        pickIdle.play();
        if (prevEmote) {
          prevEmote.crossFadeTo(pickIdle, 0.22, false);
        }
      } else if (restoreLobby && part.lobbyAction) {
        part.lobbyAction.reset();
        part.lobbyAction.enabled = true;
        part.lobbyAction.setEffectiveWeight(1);
        part.lobbyAction.play();
        if (prevEmote) {
          prevEmote.crossFadeTo(part.lobbyAction, 0.22, false);
        }
      } else if (prevEmote) {
        prevEmote.stop();
      }
    }
    if (restoreLobby && this.activePickaxePayload && this.pickaxeIdleActions.size === 0) {
      this.applyPickaxeIdlePose(0.2);
    }
  }

  private applyLeaderPose(): void {
    if (!this.leaderPart) return;
    let any = false;
    for (const part of this.loadedParts) {
      if (part.leaderPairs.length > 0) {
        any = true;
        break;
      }
    }
    if (!any) return;
    this.characterGroup.updateMatrixWorld(true);
    for (const part of this.loadedParts) {
      if (part.leaderPairs.length === 0) continue;
      syncLeaderPose(part);
      // Propagate to non-leader children (facial bones, dyn hair) under the synced bones
      part.root.updateMatrixWorld(true);
    }
  }

  private alignFeetToPedestal(): void {
    const bodyPart =
      this.loadedParts.find((p) => p.slot.toLowerCase().includes("body")) ||
      this.loadedParts[0];
    if (!bodyPart) return;

    const footBones = [
      findBone(bodyPart.root, ["ball_l", "foot_l"]),
      findBone(bodyPart.root, ["ball_r", "foot_r"]),
    ].filter((b): b is THREE.Object3D => Boolean(b));

    if (footBones.length > 0) {
      const v = new THREE.Vector3();
      let minY = Infinity;
      for (const fb of footBones) {
        fb.getWorldPosition(v);
        if (v.y < minY) minY = v.y;
      }
      if (Number.isFinite(minY)) {
        const soleY = minY - 0.04;
        // Support elevated custom lobby montages (e.g. Dazzle / Beste floating at pelvis.y = 3.44m)
        if (Math.abs(soleY) > 0.005 && Math.abs(soleY) < 6.5) {
          this.characterGroup.position.y -= soleY;
        }
      }
    }
    const pelvisBone = findBone(bodyPart.root, ["pelvis"]);
    if (pelvisBone) {
      const pv = new THREE.Vector3();
      pelvisBone.getWorldPosition(pv);
      if (Math.abs(pv.x) > 0.35 && Math.abs(pv.x) < 4.5) {
        this.characterGroup.position.x -= pv.x;
      }
      if (Math.abs(pv.z) > 0.35 && Math.abs(pv.z) < 4.5) {
        this.characterGroup.position.z -= pv.z;
      }
    }
  }

  private resolveVfxSocketNode(
    socketName: string,
    propName?: string | null
  ): THREE.Object3D {
    const raw = (socketName || "").trim();
    if (propName) {
      const propMatch = this.activeEmoteProps.find(
        (p) => p.def.name.toLowerCase() === propName.toLowerCase()
      );
      if (propMatch) {
        if (raw && raw.toLowerCase() !== "root" && raw.toLowerCase() !== "none") {
          const found =
            findBone(propMatch.meshRoot, [raw, raw.toLowerCase()]) ||
            propMatch.meshRoot.getObjectByName(raw);
          if (found) return found;
        }
        return propMatch.wrapper;
      }
    }
    return this.findEmoteSocketNode(raw).node;
  }

  private updateEmoteProps(emoteTime: number): void {
    for (const prop of this.activeEmoteProps) {
      const active =
        emoteTime >= prop.startTime - 0.02 && emoteTime <= prop.endTime + 0.05;
      prop.wrapper.visible = active;
      if (!active) continue;

      const age = Math.max(0, emoteTime - prop.startTime);
      const popEase = Math.min(1, 0.25 + age / 0.065);
      prop.wrapper.scale.copy(prop.baseScale).multiplyScalar(popEase);

      if (prop.mixer && prop.action && prop.clipDuration > 0.001) {
        const useAbs =
          prop.clipDuration >= prop.endTime - 0.15 && prop.startTime > 0.25;
        const targetT = useAbs ? emoteTime : age;
        prop.action.time = Math.max(
          0,
          Math.min(prop.clipDuration - 0.001, targetT % prop.clipDuration)
        );
        prop.mixer.update(0);
      }
    }

    if (this.activeEmoteVfx.length > 0) {
      if (!this.vfxEnabled) {
        for (const vfx of this.activeEmoteVfx) {
          vfx.group.visible = false;
        }
      } else {
        this.characterGroup.updateMatrixWorld(true);
        for (const vfx of this.activeEmoteVfx) {
          let beamOrigin: THREE.Vector3 | null = null;
          let beamDir: THREE.Vector3 | null = null;
          if (vfx.style === "beam") {
            const emitterNode = this.resolveVfxSocketNode(
              vfx.def.socketName,
              vfx.def.propName
            );
            emitterNode.getWorldPosition(this.tmpBeamOrigin);
            if (this.headBoneRef) {
              this.headBoneRef.getWorldQuaternion(this.tmpHeadWorldQ);
              this.tmpBeamDir
                .copy(this.headForwardLocal)
                .applyQuaternion(this.tmpHeadWorldQ)
                .normalize();
            } else {
              this.characterGroup.getWorldQuaternion(this.tmpHeadWorldQ);
              this.tmpBeamDir.set(0, 0, 1).applyQuaternion(this.tmpHeadWorldQ).normalize();
            }
            // Nudge origin slightly forward so beam emerges cleanly in front of visor/glasses
            this.tmpBeamOrigin.addScaledVector(this.tmpBeamDir, 0.05);
            beamOrigin = this.tmpBeamOrigin;
            beamDir = this.tmpBeamDir;
          }
          updateEmoteVfxInstance(vfx, emoteTime, this.camera, beamOrigin, beamDir);
        }
      }
    }
  }

  private startLoop(): void {
    const tick = (now: number) => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);

      const frameStart = performance.now();
      const rawDt = (now - this.lastTime) / 1000;
      const dt = Math.min(0.05, Math.max(0.001, rawDt));
      this.lastTime = now;
      if (rawDt > 0.001 && rawDt < 0.5) {
        this.rollingFps = this.rollingFps * 0.92 + (1 / rawDt) * 0.08;
      }
      sharedHoloTime.value += dt;

      for (const part of this.loadedParts) {
        part.mixer.update(dt);
        if (part.proxyBones.length > 0 || part.restLockedBones.length > 0) syncDeformProxyBones(part);
      }

      let emoteT = 0;
      let curveEntry: AnimCurvesEntry | null = null;
      let curveTime = 0;
      if (this.emotePlaying) {
        this.emoteElapsed += dt;

        // Transition seamlessly from Intro -> Loop section without resetting to t=0!
        if (this.emoteLooping && this.emoteLoopHasOwnClip) {
          if (
            !this.emoteInLoopPhase &&
            this.emoteElapsed >= Math.max(0.05, this.emoteDuration - 0.04)
          ) {
            this.emoteInLoopPhase = true;
            for (const part of this.loadedParts) {
              if (part.emoteLoopAction) {
                part.emoteLoopAction.reset();
                part.emoteLoopAction.enabled = true;
                part.emoteLoopAction.setEffectiveWeight(1);
                part.emoteLoopAction.play();
                if (part.emoteAction) {
                  part.emoteAction.crossFadeTo(part.emoteLoopAction, 0.12, false);
                }
              }
            }
          }
          if (this.emoteInLoopPhase) {
            const lAge =
              (this.emoteElapsed - this.emoteDuration) %
              Math.max(0.05, this.emoteLoopDuration);
            emoteT = this.emoteDuration + lAge;
            curveEntry = this.activeEmoteLoopCurves;
            curveTime = lAge;
          } else {
            emoteT = this.emoteElapsed;
            curveEntry = this.activeEmoteCurves;
            curveTime = emoteT;
          }
        } else if (
          this.emoteLooping &&
          this.emoteLoopStartTime > 0.08 &&
          this.emoteLoopStartTime < this.emoteDuration - 0.15
        ) {
          // Single-montage Intro+Loop: play [0..dur] once, then cycle strictly inside [loopStartTime..dur]!
          if (this.emoteElapsed >= this.emoteDuration) {
            this.emoteInLoopPhase = true;
            const span = Math.max(0.1, this.emoteDuration - this.emoteLoopStartTime);
            emoteT =
              this.emoteLoopStartTime +
              ((this.emoteElapsed - this.emoteLoopStartTime) % span);
            for (const part of this.loadedParts) {
              if (part.emoteAction) {
                part.emoteAction.time = emoteT;
                part.emoteAction.paused = false;
                part.emoteAction.play();
                part.mixer.update(0);
              }
            }
          } else {
            emoteT = this.emoteElapsed;
          }
          curveEntry = this.activeEmoteCurves;
          curveTime = emoteT;
        } else {
          emoteT =
            this.emoteLooping && this.emoteDuration > 0.05
              ? this.emoteElapsed % this.emoteDuration
              : this.emoteElapsed;
          curveEntry = this.activeEmoteCurves;
          curveTime = emoteT;
        }
      } else if (this.activeLobbyCurves) {
        // Drive authentic UE5 facial expression curves on Lobby Poses too (frame-synced with lobbyAction!)
        const lobbyAct = this.loadedParts.find((p) => p.lobbyAction)?.lobbyAction;
        const dur = Math.max(0.05, this.lobbyDuration || this.activeLobbyCurves.duration || 1);
        curveEntry = this.activeLobbyCurves;
        curveTime = lobbyAct ? (lobbyAct.time % dur) : 0;
      }

      // UE5 Leader Pose: snap Head/FaceAcc skeletons onto the animated Body skeleton
      this.applyLeaderPose();

      // Drive real-time UE5 facial expression curves & natural blinking AFTER mixer update
      this.facialDriver.update(dt, this.loadedParts, curveEntry, curveTime);

      // Feed smooth camera orbit drag rotation into hair/cloth inertia (ignore programmatic snaps)
      const camDx = this.camera.position.x - this.controls.target.x;
      const camDz = this.camera.position.z - this.controls.target.z;
      const curAzimuth = Math.atan2(camDx, camDz);
      if (this.lastOrbitAzimuth !== null) {
        let dAz = curAzimuth - this.lastOrbitAzimuth;
        if (dAz > Math.PI) dAz -= Math.PI * 2;
        if (dAz < -Math.PI) dAz += Math.PI * 2;
        if (Math.abs(dAz) > 0.0005 && Math.abs(dAz) < 0.55) {
          this.charPhysics.injectOrbitDelta(dAz, dt);
        }
      }
      this.lastOrbitAzimuth = curAzimuth;

      // Run real-time UE5 AnimDynamics / RigidBody / SpringController character physics
      this.charPhysics.update(dt, this.characterGroup);

      this.characterGroup.updateMatrixWorld(true);
      if (this.vfxEnabled) {
        this.charVfx.update(dt, this.characterGroup);
        if (!this.emotePlaying && this.pickaxeRightRoot) {
          this.pickaxeVfx.update(dt, this.pickaxeRightRoot);
          if (this.pickaxeLeftRoot) this.pickaxeLeftVfx.update(dt, this.pickaxeLeftRoot);
          for (const u of this.pickaxeOrbUniforms) u.uTime.value += dt;
        }
      }

      if (this.animatedBackBlingNodes.length > 0) {
        const tmpPos = new THREE.Vector3();
        for (const ab of this.animatedBackBlingNodes) {
          ab.phase += dt;
          if (ab.kind === "sprite") {
            ab.anchor.getWorldPosition(tmpPos);
            this.characterGroup.worldToLocal(tmpPos);
            ab.node.position.set(
              tmpPos.x,
              tmpPos.y + 0.06 + Math.sin(ab.phase * 2.1) * 0.018,
              tmpPos.z - 0.14
            );
            ab.node.rotation.set(0, Math.PI, Math.sin(ab.phase * 1.4) * 0.035);
          } else if (ab.kind === "spinMesh") {
            ab.anchor.getWorldPosition(tmpPos);
            this.characterGroup.worldToLocal(tmpPos);
            ab.node.position.set(tmpPos.x, tmpPos.y + 0.02, tmpPos.z - 0.16);
            ab.node.rotation.set(0, 0, ab.phase * 0.65);
          } else if (ab.kind === "holoMesh") {
            ab.anchor.getWorldPosition(tmpPos);
            this.characterGroup.worldToLocal(tmpPos);
            ab.node.position.set(
              tmpPos.x,
              tmpPos.y + 0.04 + Math.sin(ab.phase * 2.0) * 0.015,
              tmpPos.z - 0.14
            );
            ab.node.rotation.set(0, Math.PI, Math.sin(ab.phase * 1.2) * 0.03);
          }
        }
      }

      if (this.pickaxeSwingPlaying && !this.emotePlaying) {
        this.pickaxeSwingElapsed += dt;
        if (this.pickaxeSwingElapsed >= Math.max(0.22, this.pickaxeSwingDuration - 0.1)) {
          this.pickaxeSwingPlaying = false;
          this.applyPickaxeIdlePose(0.18);
        }
      }

      if (this.emotePlaying) {
        this.updateEmoteProps(emoteT);

        if (!this.emoteLooping && this.emoteElapsed >= this.emoteDuration + 0.1) {
          const cb = this.onEmoteEndedCb;
          this.stopEmote(true);
          cb?.();
        }
      }

      this.controls.target.x = THREE.MathUtils.clamp(
        this.controls.target.x,
        -0.45,
        0.45
      );
      this.controls.target.y = THREE.MathUtils.clamp(
        this.controls.target.y,
        0.25,
        1.72
      );
      this.controls.target.z = THREE.MathUtils.clamp(
        this.controls.target.z,
        -0.45,
        0.45
      );
      this.controls.update();

      this.tmpCamQuatInv.copy(this.camera.quaternion).invert();
      this.tmpCelDir
        .copy(this.keyLightDirWorld)
        .applyQuaternion(this.tmpCamQuatInv)
        .normalize();
      sharedCelLightDirView.value.copy(this.tmpCelDir);

      if (this.qualityMode === "ultra") {
        this.composer.render();
      } else {
        this.renderer.render(this.scene, this.camera);
      }

      const cpuElapsed = performance.now() - frameStart;
      this.rollingCpuMs = this.rollingCpuMs * 0.9 + cpuElapsed * 0.1;
    };
    this.rafId = requestAnimationFrame(tick);
  }

  public dispose(): void {
    this.disposed = true;
    this.loadToken++;
    this.emoteToken++;
    this.pickaxeToken++;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.audioPlayer.dispose();
    this.resizeObserver.disconnect();
    this.detachPickaxeObjects(true);
    this.clearLoadedParts();
    this.animClipCache.clear();
    this.animCurvesCache.clear();
    this.facialRigCache.clear();
    this.propAnimCache.clear();
    clearSharedTextureCaches();
    disposeSharedVfxTextures();
    this.controls.dispose();
    this.ueAcesPass.dispose();
    this.smaaPass.dispose();
    this.composer.dispose();
    this.composerTarget.dispose();
    this.envRenderTarget.dispose();
    this.backdropTex.dispose();
    this.floorGlowTex.dispose();
    this.renderer.dispose();
    try {
      this.renderer.forceContextLoss();
    } catch {
      // ignore
    }
  }
}
