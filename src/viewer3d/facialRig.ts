import * as THREE from "three";
import type {
  DnaFacialRigData,
  FacialRigData,
  PoseFacialRigData,
} from "./types";

export interface AnimCurvesEntry {
  times: number[];
  duration: number;
  curves: Record<string, number[]>;
}

interface FacialBoneEntry {
  bone: THREE.Object3D;
  restPos: THREE.Vector3;
  restQuat: THREE.Quaternion;
  axisLeft: THREE.Vector3;
  axisUp: THREE.Vector3;
  axisForward: THREE.Vector3;
  isChildOfEye: boolean;
  isChildOfJaw: boolean;
}

interface DnaJointBinding {
  bone: THREE.Object3D;
  restPos: THREE.Vector3;
  restQuat: THREE.Quaternion;
}

interface DnaRuntimeRig {
  source: string;
  rotOrder: "XYZ" | "XZY" | "YXZ" | "YZX" | "ZXY" | "ZYX";
  rawControls: string[];
  rawIndexByName: Map<string, number>;
  psdCount: number;
  psds: number[][];
  rows: number[][];
  joints: Array<DnaJointBinding | null>;
  activeJointCount: number;
  ctrlBuf: Float32Array;
  smoothedRaw: Float32Array;
  targetRaw: Float32Array;
  deltaT: Float32Array;
  deltaR: Float32Array;
}

interface PoseBoneBinding {
  bone: THREE.Object3D;
  restPos: THREE.Vector3;
  restQuat: THREE.Quaternion;
}

interface PoseEntryCompiled {
  poseIdx: number;
  boneIdx: number;
  dpx: number;
  dpy: number;
  dpz: number;
  axisX: number;
  axisY: number;
  axisZ: number;
  angle: number;
  hasRot: boolean;
}

interface PoseRuntimeRig {
  source: string;
  poses: string[];
  poseIndexByName: Map<string, number>;
  bones: Array<PoseBoneBinding | null>;
  activeBoneCount: number;
  entries: PoseEntryCompiled[];
  smoothedWeights: Float32Array;
  targetWeights: Float32Array;
}

interface ProceduralFallbackRig {
  isMetaHuman: boolean;
  jaw: FacialBoneEntry | null;
  eyeL: FacialBoneEntry | null;
  eyeR: FacialBoneEntry | null;
  lidUpperL: FacialBoneEntry[];
  lidUpperR: FacialBoneEntry[];
  lidUpperLSec: FacialBoneEntry[];
  lidUpperRSec: FacialBoneEntry[];
  lidLowerL: FacialBoneEntry[];
  lidLowerR: FacialBoneEntry[];
  browL: FacialBoneEntry[];
  browR: FacialBoneEntry[];
  browC: FacialBoneEntry | null;
  lipCornerL: FacialBoneEntry | null;
  lipCornerR: FacialBoneEntry | null;
  lipLower: FacialBoneEntry | null;
  lipLowerSideL: FacialBoneEntry | null;
  lipLowerSideR: FacialBoneEntry | null;
  lipUpper: FacialBoneEntry | null;
  lipUpperSideL: FacialBoneEntry | null;
  lipUpperSideR: FacialBoneEntry | null;
  cheekL: FacialBoneEntry | null;
  cheekR: FacialBoneEntry | null;
}

export interface FacialRig {
  mode: "dna" | "pose" | "fallback";
  dna: DnaRuntimeRig | null;
  pose: PoseRuntimeRig | null;
  fallback: ProceduralFallbackRig | null;
}

interface AnimeEyeCtrl {
  isSingleTile: boolean;
  uniforms: {
    uPupilOffsetL: { value: THREE.Vector2 };
    uPupilOffsetR: { value: THREE.Vector2 };
    uPupilScale: { value: THREE.Vector2 };
    uAeEyeScale: { value: THREE.Vector2 };
  };
  baseOffL: number[];
  baseOffR: number[];
  baseScaleL: number;
  baseScaleR: number;
  baseAeEyeScale: number[];
}

export interface FacialDiagnostics {
  rigs: Array<{
    mode: "dna" | "pose" | "fallback";
    source: string;
    joints: number;
    rawControls: number;
    psds: number;
  }>;
  activeCurveCount: number;
  hasModernCurves: boolean;
  hasLegacyCurves: boolean;
  nanBones: number;
}

const _fCharQ = new THREE.Quaternion();
const _fParQ = new THREE.Quaternion();
const _fRelQ = new THREE.Quaternion();
const _fDeltaQ = new THREE.Quaternion();
const _fDeltaQ2 = new THREE.Quaternion();
const _fAxis = new THREE.Vector3();

// Exact match to EpicGames/OpenRigLogic include/tdm/Quat.h euler_to_quat + CUE4Parse Gltf.SwapYZ
function tdmEulerToGltfQuat(
  rx: number,
  ry: number,
  rz: number,
  order: "XYZ" | "XZY" | "YXZ" | "YZX" | "ZXY" | "ZYX",
  out: THREE.Quaternion
): THREE.Quaternion {
  const hx = rx * 0.5;
  const hy = ry * 0.5;
  const hz = rz * 0.5;
  const sx = Math.sin(hx);
  const cx = Math.cos(hx);
  const sy = Math.sin(hy);
  const cy = Math.cos(hy);
  const sz = Math.sin(hz);
  const cz = Math.cos(hz);

  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;

  switch (order) {
    case "XZY":
      qx = sx * cy * cz + cx * sy * sz;
      qy = cx * sy * cz + sx * cy * sz;
      qz = cx * cy * sz - sx * sy * cz;
      qw = cx * cy * cz - sx * sy * sz;
      break;
    case "YXZ":
      qx = sx * cy * cz - cx * sy * sz;
      qy = cx * sy * cz + sx * cy * sz;
      qz = cx * cy * sz + sx * sy * cz;
      qw = cx * cy * cz - sx * sy * sz;
      break;
    case "YZX":
      qx = sx * cy * cz - cx * sy * sz;
      qy = cx * sy * cz - sx * cy * sz;
      qz = cx * cy * sz + sx * sy * cz;
      qw = cx * cy * cz + sx * sy * sz;
      break;
    case "ZXY":
      qx = sx * cy * cz + cx * sy * sz;
      qy = cx * sy * cz - sx * cy * sz;
      qz = cx * cy * sz - sx * sy * cz;
      qw = cx * cy * cz + sx * sy * sz;
      break;
    case "ZYX":
      qx = sx * cy * cz + cx * sy * sz;
      qy = cx * sy * cz - sx * cy * sz;
      qz = cx * cy * sz + sx * sy * cz;
      qw = cx * cy * cz - sx * sy * sz;
      break;
    case "XYZ":
    default:
      // Exact OpenRigLogic Quat.h:46-49
      qx = sx * cy * cz - cx * sy * sz;
      qy = cx * sy * cz + sx * cy * sz;
      qz = cx * cy * sz - sx * sy * cz;
      qw = cx * cy * cz + sx * sy * sz;
      break;
  }

  // Exact CUE4Parse Gltf.SwapYZ(FQuat) = (qx, qz, qy, -qw)
  let gx = qx;
  let gy = qz;
  let gz = qy;
  let gw = -qw;
  if (gw < 0) {
    gx = -gx;
    gy = -gy;
    gz = -gz;
    gw = -gw;
  }
  return out.set(gx, gy, gz, gw).normalize();
}

function makeFacialEntry(
  bone: THREE.Object3D | null,
  charWorldQ: THREE.Quaternion,
  eyeBoneSet: Set<THREE.Object3D>,
  jawBone: THREE.Object3D | null
): FacialBoneEntry | null {
  if (!bone || !bone.parent) return null;
  bone.parent.getWorldQuaternion(_fParQ);
  _fRelQ.copy(_fParQ).invert().multiply(charWorldQ);
  const axisLeft = new THREE.Vector3(1, 0, 0).applyQuaternion(_fRelQ).normalize();
  const axisUp = new THREE.Vector3(0, 1, 0).applyQuaternion(_fRelQ).normalize();
  const axisForward = new THREE.Vector3(0, 0, 1).applyQuaternion(_fRelQ).normalize();
  let isChildOfJaw = false;
  if (jawBone) {
    let p: THREE.Object3D | null = bone.parent;
    while (p) {
      if (p === jawBone) {
        isChildOfJaw = true;
        break;
      }
      p = p.parent;
    }
  }
  return {
    bone,
    restPos: bone.position.clone(),
    restQuat: bone.quaternion.clone(),
    axisLeft,
    axisUp,
    axisForward,
    isChildOfEye: eyeBoneSet.has(bone.parent),
    isChildOfJaw,
  };
}

/**
 * Body / locomotion skeleton bones that MUST NEVER be overwritten or reset to bind pose
 * by a UPoseAsset or UDNAAsset facial rig! Many UE5 facial PoseAssets & DNA assets include
 * body/spine/neck/head entries that must remain driven by Body animation + Leader Pose.
 */
function isBodySkeletonBone(lowName: string): boolean {
  if (lowName.startsWith("facial_")) return false;
  return (
    lowName === "root" ||
    lowName === "pelvis" ||
    lowName === "head" ||
    lowName === "neck" ||
    lowName === "attach" ||
    /^spine(_\d+)?$/.test(lowName) ||
    /^neck(_\d+)?$/.test(lowName) ||
    /^head(_\d+)?$/.test(lowName) ||
    /^(clavicle|upperarm|lowerarm|hand|thigh|calf|foot|ball|thumb|index|middle|ring|pinky|ik_|vb_|weapon|camera|twist_)/.test(
      lowName
    )
  );
}

function buildDnaRuntimeRig(
  data: DnaFacialRigData,
  byLow: Map<string, THREE.Object3D>
): DnaRuntimeRig | null {
  if (!data || !Array.isArray(data.joints) || !Array.isArray(data.rows) || data.rows.length === 0) {
    return null;
  }
  const joints: Array<DnaJointBinding | null> = [];
  const drivenJoints = new Set(data.rows.filter((r) => r.length >= 4).map((r) => r[0]));
  let activeJointCount = 0;
  for (const [index, jName] of data.joints.entries()) {
    const low = jName.toLowerCase();
    const bone =
      drivenJoints.has(index) && !isBodySkeletonBone(low)
        ? (byLow.get(low) ?? null)
        : null;
    if (bone) {
      joints.push({
        bone,
        restPos: bone.position.clone(),
        restQuat: bone.quaternion.clone(),
      });
      activeJointCount++;
    } else {
      joints.push(null);
    }
  }
  if (activeJointCount === 0) return null;

  const rawControls = data.rawControls.map((c) => c.replace(/\./g, "_").toLowerCase());
  const rawIndexByName = new Map<string, number>();
  for (let i = 0; i < rawControls.length; i++) {
    rawIndexByName.set(rawControls[i], i);
  }

  // Filter sparse rows to ONLY joints that actually exist on this part (keeps FaceAcc ultra-fast!)
  const boundRows = data.rows.filter((r) => r.length >= 4 && joints[r[0]] !== null);
  if (boundRows.length === 0) return null;

  let maxCtrlIdx = rawControls.length + Math.max(0, data.psdCount || 0) + 16;
  for (const p of data.psds || []) {
    if (p.length >= 3 && p[0] >= maxCtrlIdx) maxCtrlIdx = p[0] + 1;
  }
  for (const r of boundRows) {
    for (let k = 2; k < r.length - 1; k += 2) {
      if (r[k] >= maxCtrlIdx) maxCtrlIdx = r[k] + 1;
    }
  }

  return {
    source: data.source || "dna",
    rotOrder: data.rotOrder || "XYZ",
    rawControls,
    rawIndexByName,
    psdCount: data.psdCount || 0,
    psds: data.psds || [],
    rows: boundRows,
    joints,
    activeJointCount,
    ctrlBuf: new Float32Array(maxCtrlIdx),
    smoothedRaw: new Float32Array(rawControls.length),
    targetRaw: new Float32Array(rawControls.length),
    deltaT: new Float32Array(joints.length * 3),
    deltaR: new Float32Array(joints.length * 3),
  };
}

function buildPoseRuntimeRig(
  data: PoseFacialRigData,
  byLow: Map<string, THREE.Object3D>
): PoseRuntimeRig | null {
  if (!data || !Array.isArray(data.poses) || !Array.isArray(data.bones) || !Array.isArray(data.entries)) {
    return null;
  }
  const bones: Array<PoseBoneBinding | null> = [];
  const drivenBones = new Set(data.entries.filter((e) => Array.isArray(e) && e.length >= 9).map((e) => e[1]));
  let activeBoneCount = 0;
  for (const [index, bName] of data.bones.entries()) {
    const low = bName.toLowerCase();
    const bone =
      drivenBones.has(index) && !isBodySkeletonBone(low)
        ? (byLow.get(low) ?? null)
        : null;
    if (bone) {
      bones.push({
        bone,
        restPos: bone.position.clone(),
        restQuat: bone.quaternion.clone(),
      });
      activeBoneCount++;
    } else {
      bones.push(null);
    }
  }
  if (activeBoneCount === 0) return null;

  const poses = data.poses.map((p) => p.replace(/\./g, "_").toLowerCase());
  const poseIndexByName = new Map<string, number>();
  for (let i = 0; i < poses.length; i++) {
    poseIndexByName.set(poses[i], i);
  }

  const entries: PoseEntryCompiled[] = [];
  for (const e of data.entries) {
    if (!Array.isArray(e) || e.length < 9) continue;
    const poseIdx = e[0] | 0;
    const boneIdx = e[1] | 0;
    if (poseIdx < 0 || poseIdx >= poses.length || boneIdx < 0 || boneIdx >= bones.length) continue;
    if (!bones[boneIdx]) continue;
    const dpx = e[2];
    const dpy = e[3];
    const dpz = e[4];
    let qx = e[5];
    let qy = e[6];
    let qz = e[7];
    let qw = e[8];
    const qLen = Math.hypot(qx, qy, qz, qw);
    if (qLen > 1e-6) {
      qx /= qLen;
      qy /= qLen;
      qz /= qLen;
      qw /= qLen;
    } else {
      qx = 0;
      qy = 0;
      qz = 0;
      qw = 1;
    }
    if (qw < 0) {
      qx = -qx;
      qy = -qy;
      qz = -qz;
      qw = -qw;
    }
    const sinHalf = Math.hypot(qx, qy, qz);
    const hasRot = sinHalf > 1e-4;
    const angle = hasRot ? 2 * Math.atan2(sinHalf, Math.min(1, qw)) : 0;
    const axisX = hasRot ? qx / sinHalf : 1;
    const axisY = hasRot ? qy / sinHalf : 0;
    const axisZ = hasRot ? qz / sinHalf : 0;
    entries.push({
      poseIdx,
      boneIdx,
      dpx,
      dpy,
      dpz,
      axisX,
      axisY,
      axisZ,
      angle,
      hasRot,
    });
  }
  if (entries.length === 0) return null;

  return {
    source: data.source || "pose-asset",
    poses,
    poseIndexByName,
    bones,
    activeBoneCount,
    entries,
    smoothedWeights: new Float32Array(poses.length),
    targetWeights: new Float32Array(poses.length),
  };
}

function buildFallbackRig(
  byLow: Map<string, THREE.Object3D>,
  characterGroup: THREE.Object3D
): ProceduralFallbackRig | null {
  const pick = (...names: string[]): THREE.Object3D | null => {
    for (const n of names) {
      const b = byLow.get(n.toLowerCase());
      if (b) return b;
    }
    return null;
  };
  const pickMany = (...names: string[]): THREE.Object3D[] =>
    names
      .map((n) => byLow.get(n.toLowerCase()))
      .filter((b): b is THREE.Object3D => Boolean(b));

  // Filter out any bone whose ancestor is ALREADY in the same group (prevents double eyelid transform!)
  const dedupeHierarchy = (bones: THREE.Object3D[]): THREE.Object3D[] => {
    const set = new Set(bones);
    return bones.filter((b) => {
      let p = b.parent;
      while (p) {
        if (set.has(p)) return false;
        p = p.parent;
      }
      return true;
    });
  };

  characterGroup.updateMatrixWorld(true);
  characterGroup.getWorldQuaternion(_fCharQ);

  const eyeL = pick("l_eye", "facial_l_eye");
  const eyeR = pick("r_eye", "facial_r_eye");
  const jawBone = pick("c_jaw", "facial_c_jaw");
  const eyeSet = new Set<THREE.Object3D>(
    [eyeL, eyeR].filter((b): b is THREE.Object3D => Boolean(b))
  );
  const wrap = (b: THREE.Object3D | null) => makeFacialEntry(b, _fCharQ, eyeSet, jawBone);
  const wrapList = (arr: THREE.Object3D[]) =>
    dedupeHierarchy(arr)
      .map(wrap)
      .filter((e): e is FacialBoneEntry => Boolean(e));

  const isMetaHuman =
    byLow.has("facial_l_eyeliduppera") ||
    byLow.has("facial_l_eyeliduppera1") ||
    byLow.has("facial_c_jaw");

  // Prefer leaf eyelid segments if present, otherwise parent — NEVER both!
  const upperLLeaf = pickMany("l_eye_lid_upper_mid", "facial_l_eyeliduppera1", "facial_l_eyeliduppera2", "facial_l_eyeliduppera3");
  const upperRLeaf = pickMany("r_eye_lid_upper_mid", "facial_r_eyeliduppera1", "facial_r_eyeliduppera2", "facial_r_eyeliduppera3");
  const upperLPrimary = wrapList(upperLLeaf.length > 0 ? upperLLeaf : pickMany("facial_l_eyeliduppera"));
  const upperRPrimary = wrapList(upperRLeaf.length > 0 ? upperRLeaf : pickMany("facial_r_eyeliduppera"));
  const upperLSec = wrapList(pickMany("facial_l_eyelidupperb"));
  const upperRSec = wrapList(pickMany("facial_r_eyelidupperb"));

  const lowerLLeaf = pickMany("l_eye_lid_lower_mid", "facial_l_eyelidlowera1", "facial_l_eyelidlowera2", "facial_l_eyelidlowera3");
  const lowerRLeaf = pickMany("r_eye_lid_lower_mid", "facial_r_eyelidlowera1", "facial_r_eyelidlowera2", "facial_r_eyelidlowera3");
  const lowerLPrimary = wrapList(lowerLLeaf.length > 0 ? lowerLLeaf : pickMany("facial_l_eyelidlowera"));
  const lowerRPrimary = wrapList(lowerRLeaf.length > 0 ? lowerRLeaf : pickMany("facial_r_eyelidlowera"));

  const rig: ProceduralFallbackRig = {
    isMetaHuman,
    jaw: wrap(jawBone),
    eyeL: wrap(eyeL),
    eyeR: wrap(eyeR),
    lidUpperL: upperLPrimary.length > 0 ? upperLPrimary : upperLSec,
    lidUpperR: upperRPrimary.length > 0 ? upperRPrimary : upperRSec,
    lidUpperLSec: upperLPrimary.length > 0 ? upperLSec : [],
    lidUpperRSec: upperRPrimary.length > 0 ? upperRSec : [],
    lidLowerL: lowerLPrimary.length > 0 ? lowerLPrimary : wrapList(pickMany("facial_l_eyelidlowerb")),
    lidLowerR: lowerRPrimary.length > 0 ? lowerRPrimary : wrapList(pickMany("facial_r_eyelidlowerb")),
    browL: wrapList(
      pickMany(
        "l_brow_inner",
        "l_brow_mid",
        "l_brow_outer",
        "facial_l_eyebrowinner",
        "facial_l_eyebrowmid",
        "facial_l_eyebrowouter"
      )
    ),
    browR: wrapList(
      pickMany(
        "r_brow_inner",
        "r_brow_mid",
        "r_brow_outer",
        "facial_r_eyebrowinner",
        "facial_r_eyebrowmid",
        "facial_r_eyebrowouter"
      )
    ),
    browC: wrap(pick("c_brow_mid", "facial_c_eyebrow")),
    lipCornerL: wrap(pick("l_lip_corner", "facial_l_lipcorner")),
    lipCornerR: wrap(pick("r_lip_corner", "facial_r_lipcorner")),
    lipLower: wrap(pick("c_lip_lower_mid", "facial_c_liplower")),
    lipLowerSideL: wrap(pick("l_lip_lower_outer", "facial_l_liplowerouter", "l_lip_lower_inner")),
    lipLowerSideR: wrap(pick("r_lip_lower_outer", "facial_r_liplowerouter", "r_lip_lower_inner")),
    lipUpper: wrap(pick("c_lip_upper_mid", "facial_c_lipupper")),
    lipUpperSideL: wrap(pick("l_lip_upper_outer", "facial_l_lipupperouter", "l_lip_upper_inner")),
    lipUpperSideR: wrap(pick("r_lip_upper_outer", "facial_r_lipupperouter", "r_lip_upper_inner")),
    cheekL: wrap(pick("l_cheek_inner", "facial_l_cheekouter", "facial_l_cheekinner")),
    cheekR: wrap(pick("r_cheek_inner", "facial_r_cheekouter", "facial_r_cheekinner")),
  };

  const hasAny = Boolean(
    rig.jaw ||
      rig.eyeL ||
      rig.lidUpperL.length > 0 ||
      rig.lipCornerL ||
      rig.browL.length > 0
  );
  return hasAny ? rig : null;
}

/**
 * Captures bind-pose transforms and mounts the real UE5 RigLogic DNA or UPoseAsset
 * extracted from Fortnite Paks (falling back to the fixed procedural rig only if unavailable).
 * Must be called AFTER socket attachment and BEFORE any animation plays!
 */
export function collectFacialRig(
  rootObj: THREE.Object3D,
  characterGroup: THREE.Object3D,
  extractedData?: FacialRigData | null
): FacialRig | null {
  const byLow = new Map<string, THREE.Object3D>();
  rootObj.traverse((o) => {
    if ((o as THREE.Bone).isBone) {
      byLow.set(o.name.toLowerCase(), o);
    }
  });
  // Facial evaluation restores its driven bones to their reference transforms.
  // The head and its ancestors belong to the body animation / leader pose.
  // Never let a facial asset's full reference skeleton reset those transforms.
  let bodyBone = byLow.get("head") ?? null;
  while (bodyBone) {
    byLow.delete(bodyBone.name.toLowerCase());
    bodyBone = bodyBone.parent;
  }
  if (byLow.size === 0) return null;

  if (extractedData?.kind === "dna") {
    const dna = buildDnaRuntimeRig(extractedData, byLow);
    if (dna) {
      return { mode: "dna", dna, pose: null, fallback: null };
    }
  } else if (extractedData?.kind === "pose") {
    const pose = buildPoseRuntimeRig(extractedData, byLow);
    if (pose) {
      return { mode: "pose", dna: null, pose, fallback: null };
    }
  }

  const fallback = buildFallbackRig(byLow, characterGroup);
  if (!fallback) return null;
  return { mode: "fallback", dna: null, pose: null, fallback };
}

export function sampleAnimCurve(
  entry: AnimCurvesEntry | null | undefined,
  curveName: string,
  timeSec: number
): number {
  if (!entry || !entry.curves) return 0;
  const vals = entry.curves[curveName];
  if (!vals || vals.length === 0) return 0;
  const times = entry.times;
  const n = Math.min(times.length, vals.length);
  if (n === 1) return vals[0];
  const t = Math.max(0, Math.min(times[n - 1], timeSec));
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const dt = Math.max(1e-6, times[hi] - times[lo]);
  const a = Math.max(0, Math.min(1, (t - times[lo]) / dt));
  return vals[lo] + (vals[hi] - vals[lo]) * a;
}

// V1 <-> V2 3Lateral control aliases so Chapter 4-5 & Chapter 6-7 curves drive each other cleanly
const DNA_CONTROL_ALIASES: Record<string, string[]> = {
  ctrl_expressions_browdownl: ["ctrl_expressions_browdowninl", "ctrl_expressions_browdownouterl"],
  ctrl_expressions_browdownr: ["ctrl_expressions_browdowninr", "ctrl_expressions_browdownouterr"],
  ctrl_expressions_browdowninl: ["ctrl_expressions_browdownl"],
  ctrl_expressions_browdownouterl: ["ctrl_expressions_browdownl"],
  ctrl_expressions_browdowninr: ["ctrl_expressions_browdownr"],
  ctrl_expressions_browdownouterr: ["ctrl_expressions_browdownr"],
  ctrl_expressions_eyewidenl: ["ctrl_expressions_eyewidenupperl"],
  ctrl_expressions_eyewidenr: ["ctrl_expressions_eyewidenupperr"],
  ctrl_expressions_eyesquintinnerl: ["ctrl_expressions_eyecheekraisel"],
  ctrl_expressions_eyesquintinnerr: ["ctrl_expressions_eyecheekraiser"],
};

interface CurveSummary {
  hasModern: boolean;
  hasLegacy: boolean;
  hasOwnBlink: boolean;
  hasOwnGaze: boolean;
  count: number;
}

const _curveSummaryCache = new WeakMap<AnimCurvesEntry, CurveSummary>();

function inspectCurves(entry: AnimCurvesEntry | null): CurveSummary {
  if (!entry || !entry.curves) {
    return { hasModern: false, hasLegacy: false, hasOwnBlink: false, hasOwnGaze: false, count: 0 };
  }
  const cached = _curveSummaryCache.get(entry);
  if (cached) return cached;
  const keys = Object.keys(entry.curves);
  let hasModern = false;
  let hasLegacy = false;
  let hasOwnBlink = false;
  let hasOwnGaze = false;
  for (const k of keys) {
    if (k.startsWith("ctrl_expressions_")) hasModern = true;
    else if (k.endsWith("_pose")) hasLegacy = true;
    if (k.includes("blink")) hasOwnBlink = true;
    if (k.includes("eyelook") || k.startsWith("look_")) hasOwnGaze = true;
  }
  const res: CurveSummary = { hasModern, hasLegacy, hasOwnBlink, hasOwnGaze, count: keys.length };
  _curveSummaryCache.set(entry, res);
  return res;
}

export class FacialExpressionDriver {
  private fallbackState = {
    jaw: 0,
    jawShiftX: 0,
    jawFwd: 0,
    lBlink: 0,
    rBlink: 0,
    lWide: 0,
    rWide: 0,
    lSquint: 0,
    rSquint: 0,
    lSmile: 0,
    rSmile: 0,
    lFrown: 0,
    rFrown: 0,
    lCornerWide: 0,
    rCornerWide: 0,
    lCornerNarrow: 0,
    rCornerNarrow: 0,
    lUpperLipUp: 0,
    rUpperLipUp: 0,
    lLowerLipDown: 0,
    rLowerLipDown: 0,
    lCheekUp: 0,
    rCheekUp: 0,
    lBrowUp: 0,
    rBrowUp: 0,
    lBrowDown: 0,
    rBrowDown: 0,
    lBrowIn: 0,
    rBrowIn: 0,
    lookX: 0,
    lookY: 0,
  };

  private autoBlinkClock = 0;
  private nextAutoBlinkAt = 2.4;
  private idleGazeClock = 0;
  private idleLookTargetX = 0;
  private idleLookTargetY = 0;
  private idleLookX = 0;
  private idleLookY = 0;
  private nextIdleGazeAt = 3.2;
  private lastCurveSummary: CurveSummary = {
    hasModern: false,
    hasLegacy: false,
    hasOwnBlink: false,
    hasOwnGaze: false,
    count: 0,
  };

  public reset(): void {
    for (const k of Object.keys(this.fallbackState) as Array<keyof typeof this.fallbackState>) {
      this.fallbackState[k] = 0;
    }
    this.autoBlinkClock = 0;
    this.nextAutoBlinkAt = 2.2 + Math.random() * 1.8;
    this.idleGazeClock = 0;
    this.idleLookTargetX = 0;
    this.idleLookTargetY = 0;
    this.idleLookX = 0;
    this.idleLookY = 0;
    this.nextIdleGazeAt = 2.8 + Math.random() * 2.4;
  }

  public getDiagnostics(
    parts: Array<{ root: THREE.Object3D; facialRig: FacialRig | null }>
  ): FacialDiagnostics {
    const rigs: FacialDiagnostics["rigs"] = [];
    let nanBones = 0;
    for (const p of parts) {
      const r = p.facialRig;
      if (!r) continue;
      if (r.mode === "dna" && r.dna) {
        rigs.push({
          mode: "dna",
          source: r.dna.source,
          joints: r.dna.activeJointCount,
          rawControls: r.dna.rawControls.length,
          psds: r.dna.psds.length,
        });
        for (const jb of r.dna.joints) {
          if (!jb) continue;
          const pos = jb.bone.position;
          const q = jb.bone.quaternion;
          if (
            !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z) ||
            !Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w)
          ) {
            nanBones++;
          }
        }
      } else if (r.mode === "pose" && r.pose) {
        rigs.push({
          mode: "pose",
          source: r.pose.source,
          joints: r.pose.activeBoneCount,
          rawControls: r.pose.poses.length,
          psds: 0,
        });
        for (const bb of r.pose.bones) {
          if (!bb) continue;
          const pos = bb.bone.position;
          const q = bb.bone.quaternion;
          if (
            !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z) ||
            !Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w)
          ) {
            nanBones++;
          }
        }
      } else if (r.fallback) {
        rigs.push({
          mode: "fallback",
          source: r.fallback.isMetaHuman ? "fallback-mh" : "fallback-classic",
          joints: 16,
          rawControls: 0,
          psds: 0,
        });
      }
    }
    return {
      rigs,
      activeCurveCount: this.lastCurveSummary.count,
      hasModernCurves: this.lastCurveSummary.hasModern,
      hasLegacyCurves: this.lastCurveSummary.hasLegacy,
      nanBones,
    };
  }

  private evaluateDnaRig(
    dna: DnaRuntimeRig,
    dt: number,
    activeCurves: AnimCurvesEntry | null,
    curveTime: number,
    summary: CurveSummary,
    autoBlink: number,
    idleLookX: number,
    idleLookY: number
  ): void {
    const rawCount = dna.rawControls.length;
    const target = dna.targetRaw;
    target.fill(0);

    const setCtrl = (name: string, val: number) => {
      if (Math.abs(val) < 1e-4) return;
      const idx = dna.rawIndexByName.get(name);
      if (idx !== undefined) {
        target[idx] = Math.max(target[idx], THREE.MathUtils.clamp(val, -1, 1.25));
      }
    };

    if (activeCurves && summary.hasModern) {
      // 100% direct UE5 CTRL_expressions_* sampling
      for (let i = 0; i < rawCount; i++) {
        const cName = dna.rawControls[i];
        let v = sampleAnimCurve(activeCurves, cName, curveTime);
        if (v === 0) {
          const aliases = DNA_CONTROL_ALIASES[cName];
          if (aliases) {
            for (const a of aliases) {
              const av = sampleAnimCurve(activeCurves, a, curveTime);
              if (Math.abs(av) > Math.abs(v)) v = av;
            }
          }
        }
        target[i] = THREE.MathUtils.clamp(v, -1, 1.25);
      }
    } else if (activeCurves && summary.hasLegacy) {
      // Official Fortnite_Base_3L_Head_AnimBP bridge: Classic *_pose curves -> 3L CTRL_expressions_*
      const c = (name: string) => sampleAnimCurve(activeCurves, name, curveTime);
      const phOpen = Math.max(
        c("phoneme_aa_pose") * 0.72,
        c("phoneme_oh_pose") * 0.52,
        c("phoneme_eh_pose") * 0.45,
        c("phoneme_uw_pose") * 0.35
      );
      const jawOpen = Math.min(1, Math.max(c("jaw_open_pose"), phOpen));
      setCtrl("ctrl_expressions_jawopen", jawOpen);
      setCtrl("ctrl_expressions_jawleft", c("jaw_left_pose"));
      setCtrl("ctrl_expressions_jawright", c("jaw_right_pose"));
      setCtrl("ctrl_expressions_jawfwd", c("jaw_forward_pose"));

      setCtrl("ctrl_expressions_eyeblinkl", Math.min(1, Math.max(c("l_blink_pose"), c("l_squeeze_pose") * 0.65)));
      setCtrl("ctrl_expressions_eyeblinkr", Math.min(1, Math.max(c("r_blink_pose"), c("r_squeeze_pose") * 0.65)));
      setCtrl("ctrl_expressions_eyewidenl", c("l_wide_pose"));
      setCtrl("ctrl_expressions_eyewidenr", c("r_wide_pose"));
      setCtrl("ctrl_expressions_eyesquintinnerl", Math.max(c("l_squint_inner_pose"), c("l_squint_outer_pose") * 0.8));
      setCtrl("ctrl_expressions_eyesquintinnerr", Math.max(c("r_squint_inner_pose"), c("r_squint_outer_pose") * 0.8));
      setCtrl("ctrl_expressions_eyecheekraisel", Math.max(c("l_cheek_up_pose"), c("l_squeeze_pose") * 0.7));
      setCtrl("ctrl_expressions_eyecheekraiser", Math.max(c("r_cheek_up_pose"), c("r_squeeze_pose") * 0.7));

      const smileL = Math.min(1, Math.max(c("l_smile_pose"), c("mouth_up_pose") * 0.45));
      const smileR = Math.min(1, Math.max(c("r_smile_pose"), c("mouth_up_pose") * 0.45));
      setCtrl("ctrl_expressions_mouthcornerpulll", smileL);
      setCtrl("ctrl_expressions_mouthcornerpullr", smileR);
      setCtrl("ctrl_expressions_mouthcornerdepressl", c("l_frown_pose"));
      setCtrl("ctrl_expressions_mouthcornerdepressr", c("r_frown_pose"));
      setCtrl("ctrl_expressions_mouthstretchl", c("l_lip_corner_wide_pose"));
      setCtrl("ctrl_expressions_mouthstretchr", c("r_lip_corner_wide_pose"));
      setCtrl("ctrl_expressions_mouthdimplel", c("l_lip_corner_narrow_pose") * 0.6);
      setCtrl("ctrl_expressions_mouthdimpler", c("r_lip_corner_narrow_pose") * 0.6);
      setCtrl("ctrl_expressions_mouthupperupupl", c("l_upper_lip_raiser_pose"));
      setCtrl("ctrl_expressions_mouthupperupupr", c("r_upper_lip_raiser_pose"));
      setCtrl("ctrl_expressions_mouthlowerdowndownl", c("l_lower_lip_down_pose"));
      setCtrl("ctrl_expressions_mouthlowerdowndownr", c("r_lower_lip_down_pose"));

      const funnel = Math.max(c("phoneme_oh_pose") * 0.7, c("phoneme_uw_pose") * 0.85, c("l_lip_corner_narrow_pose") * 0.5);
      setCtrl("ctrl_expressions_mouthfunnellt", funnel);
      setCtrl("ctrl_expressions_mouthfunnellb", funnel);
      setCtrl("ctrl_expressions_mouthfunnelrt", funnel);
      setCtrl("ctrl_expressions_mouthfunnelrb", funnel);

      const glabella = c("c_glabella_down_pose");
      setCtrl("ctrl_expressions_browraiseinl", c("l_brow_up_pose"));
      setCtrl("ctrl_expressions_browraiseouterl", c("l_brow_up_pose") * 0.85);
      setCtrl("ctrl_expressions_browraiseinr", c("r_brow_up_pose"));
      setCtrl("ctrl_expressions_browraiseouterr", c("r_brow_up_pose") * 0.85);
      const bDownL = Math.min(1, Math.max(c("l_brow_down_pose"), glabella * 0.8));
      const bDownR = Math.min(1, Math.max(c("r_brow_down_pose"), glabella * 0.8));
      setCtrl("ctrl_expressions_browdownl", bDownL);
      setCtrl("ctrl_expressions_browdowninl", bDownL);
      setCtrl("ctrl_expressions_browdownouterl", bDownL * 0.8);
      setCtrl("ctrl_expressions_browdownr", bDownR);
      setCtrl("ctrl_expressions_browdowninr", bDownR);
      setCtrl("ctrl_expressions_browdownouterr", bDownR * 0.8);
      setCtrl("ctrl_expressions_browlaterall", Math.max(c("l_brow_squeeze_in_pose"), glabella * 0.65));
      setCtrl("ctrl_expressions_browlateralr", Math.max(c("r_brow_squeeze_in_pose"), glabella * 0.65));

      setCtrl("ctrl_expressions_eyelookleftl", c("look_left_pose"));
      setCtrl("ctrl_expressions_eyelookleftr", c("look_left_pose"));
      setCtrl("ctrl_expressions_eyelookrightl", c("look_right_pose"));
      setCtrl("ctrl_expressions_eyelookrightr", c("look_right_pose"));
      setCtrl("ctrl_expressions_eyelookupl", c("look_up_pose"));
      setCtrl("ctrl_expressions_eyelookupr", c("look_up_pose"));
      setCtrl("ctrl_expressions_eyelookdownl", c("look_down_pose"));
      setCtrl("ctrl_expressions_eyelookdownr", c("look_down_pose"));
    }

    // Natural auto-blink ONLY when the animation does not author its own blink curves
    if (!summary.hasOwnBlink && autoBlink > 0.001) {
      setCtrl("ctrl_expressions_eyeblinkl", autoBlink);
      setCtrl("ctrl_expressions_eyeblinkr", autoBlink);
    }
    // Very subtle living gaze ONLY when the animation does not author eyeLook curves
    if (!summary.hasOwnGaze) {
      if (idleLookX > 0.001) {
        setCtrl("ctrl_expressions_eyelookleftl", idleLookX);
        setCtrl("ctrl_expressions_eyelookleftr", idleLookX);
      } else if (idleLookX < -0.001) {
        setCtrl("ctrl_expressions_eyelookrightl", -idleLookX);
        setCtrl("ctrl_expressions_eyelookrightr", -idleLookX);
      }
      if (idleLookY > 0.001) {
        setCtrl("ctrl_expressions_eyelookdownl", idleLookY);
        setCtrl("ctrl_expressions_eyelookdownr", idleLookY);
      } else if (idleLookY < -0.001) {
        setCtrl("ctrl_expressions_eyelookupl", -idleLookY);
        setCtrl("ctrl_expressions_eyelookupr", -idleLookY);
      }
    }

    // Smooth raw control values (fast exponential response so curves stay crisp & loop-safe)
    const smoothK = 1 - Math.exp(-dt * 32);
    const smoothed = dna.smoothedRaw;
    const ctrlBuf = dna.ctrlBuf;
    ctrlBuf.fill(0);
    for (let i = 0; i < rawCount; i++) {
      smoothed[i] += (target[i] - smoothed[i]) * smoothK;
      ctrlBuf[i] = smoothed[i];
    }

    // 1. Evaluate exact Epic Games RigLogic PSDNet (corrective combo expressions!)
    const psds = dna.psds;
    for (let i = 0; i < psds.length; i++) {
      const p = psds[i];
      let acc = p[1];
      for (let k = 2; k < p.length; k++) {
        const v = ctrlBuf[p[k]];
        if (v <= 0) {
          acc = 0;
          break;
        }
        acc *= v < 1 ? v : 1;
      }
      ctrlBuf[p[0]] = acc < 1 ? acc : 1;
    }

    // 2. Evaluate exact Epic Games RigLogic sparse JointGroup linear matrices
    const dT = dna.deltaT;
    const dR = dna.deltaR;
    dT.fill(0);
    dR.fill(0);
    const rows = dna.rows;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const jIdx = row[0];
      const attr = row[1];
      let sum = 0;
      for (let k = 2; k < row.length; k += 2) {
        const cv = ctrlBuf[row[k]];
        if (cv !== 0) sum += cv * row[k + 1];
      }
      if (attr < 3) dT[jIdx * 3 + attr] = sum;
      else dR[jIdx * 3 + (attr - 3)] = sum;
    }

    // 3. Apply UE5 local deltas -> glTF local bone transforms (restPos + SwapYZ(dT), restQuat * SwapYZ(dQ))
    const joints = dna.joints;
    const rotOrder = dna.rotOrder;
    for (let j = 0; j < joints.length; j++) {
      const jb = joints[j];
      if (!jb) continue;
      const o = j * 3;
      const tx = dT[o];
      const ty = dT[o + 1];
      const tz = dT[o + 2];
      // Gltf.SwapYZ(tx, ty, tz) = (tx, tz, ty)
      jb.bone.position.set(
        jb.restPos.x + tx,
        jb.restPos.y + tz,
        jb.restPos.z + ty
      );

      const rx = dR[o];
      const ry = dR[o + 1];
      const rz = dR[o + 2];
      if (Math.abs(rx) > 1e-6 || Math.abs(ry) > 1e-6 || Math.abs(rz) > 1e-6) {
        tdmEulerToGltfQuat(rx, ry, rz, rotOrder, _fDeltaQ);
        jb.bone.quaternion.copy(jb.restQuat).multiply(_fDeltaQ);
      } else {
        jb.bone.quaternion.copy(jb.restQuat);
      }
    }
  }

  private evaluatePoseRig(
    poseRig: PoseRuntimeRig,
    dt: number,
    activeCurves: AnimCurvesEntry | null,
    curveTime: number,
    summary: CurveSummary,
    autoBlink: number,
    idleLookX: number,
    idleLookY: number
  ): void {
    const pCount = poseRig.poses.length;
    const target = poseRig.targetWeights;
    target.fill(0);

    const setPose = (name: string, val: number) => {
      if (Math.abs(val) < 1e-4) return;
      const idx = poseRig.poseIndexByName.get(name);
      if (idx !== undefined) {
        target[idx] = Math.max(target[idx], THREE.MathUtils.clamp(val, -0.5, 1.25));
      }
    };

    if (activeCurves && summary.hasLegacy) {
      // Direct 100% UE5 UPoseAsset curve match
      for (let i = 0; i < pCount; i++) {
        target[i] = THREE.MathUtils.clamp(
          sampleAnimCurve(activeCurves, poseRig.poses[i], curveTime),
          -0.5,
          1.25
        );
      }
    } else if (activeCurves && summary.hasModern) {
      // Reverse bridge: Modern CTRL_expressions_* -> Classic UPoseAsset *_pose curves
      const c = (name: string) => sampleAnimCurve(activeCurves, name, curveTime);
      setPose("jaw_open_pose", c("ctrl_expressions_jawopen"));
      setPose("jaw_left_pose", c("ctrl_expressions_jawleft"));
      setPose("jaw_right_pose", c("ctrl_expressions_jawright"));
      setPose("jaw_forward_pose", c("ctrl_expressions_jawfwd"));
      setPose("l_blink_pose", c("ctrl_expressions_eyeblinkl"));
      setPose("r_blink_pose", c("ctrl_expressions_eyeblinkr"));
      setPose("l_wide_pose", Math.max(c("ctrl_expressions_eyewidenl"), c("ctrl_expressions_eyewidenupperl")));
      setPose("r_wide_pose", Math.max(c("ctrl_expressions_eyewidenr"), c("ctrl_expressions_eyewidenupperr")));
      setPose("l_squint_inner_pose", c("ctrl_expressions_eyesquintinnerl"));
      setPose("r_squint_inner_pose", c("ctrl_expressions_eyesquintinnerr"));
      setPose("l_cheek_up_pose", c("ctrl_expressions_eyecheekraisel"));
      setPose("r_cheek_up_pose", c("ctrl_expressions_eyecheekraiser"));
      setPose("l_smile_pose", c("ctrl_expressions_mouthcornerpulll"));
      setPose("r_smile_pose", c("ctrl_expressions_mouthcornerpullr"));
      setPose("l_frown_pose", c("ctrl_expressions_mouthcornerdepressl"));
      setPose("r_frown_pose", c("ctrl_expressions_mouthcornerdepressr"));
      setPose("l_lip_corner_wide_pose", c("ctrl_expressions_mouthstretchl"));
      setPose("r_lip_corner_wide_pose", c("ctrl_expressions_mouthstretchr"));
      setPose("l_upper_lip_raiser_pose", c("ctrl_expressions_mouthupperupupl"));
      setPose("r_upper_lip_raiser_pose", c("ctrl_expressions_mouthupperupupr"));
      setPose("l_lower_lip_down_pose", c("ctrl_expressions_mouthlowerdowndownl"));
      setPose("r_lower_lip_down_pose", c("ctrl_expressions_mouthlowerdowndownr"));
      setPose("l_brow_up_pose", Math.max(c("ctrl_expressions_browraiseinl"), c("ctrl_expressions_browraiseouterl")));
      setPose("r_brow_up_pose", Math.max(c("ctrl_expressions_browraiseinr"), c("ctrl_expressions_browraiseouterr")));
      setPose("l_brow_down_pose", Math.max(c("ctrl_expressions_browdownl"), c("ctrl_expressions_browdowninl")));
      setPose("r_brow_down_pose", Math.max(c("ctrl_expressions_browdownr"), c("ctrl_expressions_browdowninr")));
      setPose("l_brow_squeeze_in_pose", c("ctrl_expressions_browlaterall"));
      setPose("r_brow_squeeze_in_pose", c("ctrl_expressions_browlateralr"));
      setPose("look_left_pose", Math.max(c("ctrl_expressions_eyelookleftl"), c("ctrl_expressions_eyelookleftr")));
      setPose("look_right_pose", Math.max(c("ctrl_expressions_eyelookrightl"), c("ctrl_expressions_eyelookrightr")));
      setPose("look_up_pose", Math.max(c("ctrl_expressions_eyelookupl"), c("ctrl_expressions_eyelookupr")));
      setPose("look_down_pose", Math.max(c("ctrl_expressions_eyelookdownl"), c("ctrl_expressions_eyelookdownr")));
    }

    if (!summary.hasOwnBlink && autoBlink > 0.001) {
      setPose("l_blink_pose", autoBlink);
      setPose("r_blink_pose", autoBlink);
    }
    if (!summary.hasOwnGaze) {
      if (idleLookX > 0.001) setPose("look_left_pose", idleLookX);
      else if (idleLookX < -0.001) setPose("look_right_pose", -idleLookX);
      if (idleLookY > 0.001) setPose("look_down_pose", idleLookY);
      else if (idleLookY < -0.001) setPose("look_up_pose", -idleLookY);
    }

    const smoothK = 1 - Math.exp(-dt * 32);
    const smoothed = poseRig.smoothedWeights;
    for (let i = 0; i < pCount; i++) {
      smoothed[i] += (target[i] - smoothed[i]) * smoothK;
    }

    // Reset tracked bones to bind pose first
    for (let b = 0; b < poseRig.bones.length; b++) {
      const bb = poseRig.bones[b];
      if (!bb) continue;
      bb.bone.position.copy(bb.restPos);
      bb.bone.quaternion.copy(bb.restQuat);
    }

    // Accumulate exact UE5 PoseContainer local-space additive deltas
    const entries = poseRig.entries;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const w = smoothed[e.poseIdx];
      if (Math.abs(w) < 1e-4) continue;
      const bb = poseRig.bones[e.boneIdx];
      if (!bb) continue;
      bb.bone.position.x += e.dpx * w;
      bb.bone.position.y += e.dpy * w;
      bb.bone.position.z += e.dpz * w;
      if (e.hasRot) {
        _fAxis.set(e.axisX, e.axisY, e.axisZ);
        _fDeltaQ.setFromAxisAngle(_fAxis, e.angle * w);
        // Exact UE5 FPoseBone::AccumulateWithAdditiveScale: FinalQ = DeltaQ * BaseQ
        bb.bone.quaternion.premultiply(_fDeltaQ);
      }
    }
    for (let b = 0; b < poseRig.bones.length; b++) {
      const bb = poseRig.bones[b];
      if (bb) bb.bone.quaternion.normalize();
    }
  }

  private updateFallbackState(
    dt: number,
    activeCurves: AnimCurvesEntry | null,
    curveTime: number,
    summary: CurveSummary,
    autoBlink: number,
    idleLookX: number,
    idleLookY: number
  ): void {
    let tJaw = 0;
    let tJawShiftX = 0;
    let tJawFwd = 0;
    let tLBlink = summary.hasOwnBlink ? 0 : autoBlink;
    let tRBlink = summary.hasOwnBlink ? 0 : autoBlink;
    let tLWide = 0;
    let tRWide = 0;
    let tLSquint = 0;
    let tRSquint = 0;
    let tLSmile = 0;
    let tRSmile = 0;
    let tLFrown = 0;
    let tRFrown = 0;
    let tLCornerWide = 0;
    let tRCornerWide = 0;
    let tLCornerNarrow = 0;
    let tRCornerNarrow = 0;
    let tLUpperLipUp = 0;
    let tRUpperLipUp = 0;
    let tLLowerLipDown = 0;
    let tRLowerLipDown = 0;
    let tLCheekUp = 0;
    let tRCheekUp = 0;
    let tLBrowUp = 0;
    let tRBrowUp = 0;
    let tLBrowDown = 0;
    let tRBrowDown = 0;
    let tLBrowIn = 0;
    let tRBrowIn = 0;
    let tLookX = summary.hasOwnGaze ? 0 : idleLookX;
    let tLookY = summary.hasOwnGaze ? 0 : idleLookY;

    if (activeCurves) {
      const c = (name: string) => sampleAnimCurve(activeCurves, name, curveTime);
      const phJaw =
        Math.max(
          c("phoneme_aa_pose"),
          c("phoneme_oh_pose"),
          c("phoneme_eh_pose"),
          c("phoneme_uw_pose")
        ) * 0.6;
      tJaw = Math.min(1, Math.max(c("jaw_open_pose"), c("ctrl_expressions_jawopen"), phJaw));
      tJawShiftX = THREE.MathUtils.clamp(
        Math.max(c("jaw_left_pose"), c("ctrl_expressions_jawleft")) -
          Math.max(c("jaw_right_pose"), c("ctrl_expressions_jawright")),
        -1,
        1
      );
      tJawFwd = Math.min(1, Math.max(c("jaw_forward_pose"), c("ctrl_expressions_jawfwd")));

      const cLB = Math.max(c("l_blink_pose"), c("ctrl_expressions_eyeblinkl"), c("l_squeeze_pose") * 0.6);
      const cRB = Math.max(c("r_blink_pose"), c("ctrl_expressions_eyeblinkr"), c("r_squeeze_pose") * 0.6);
      tLBlink = Math.min(1, Math.max(cLB, !summary.hasOwnBlink ? autoBlink : 0));
      tRBlink = Math.min(1, Math.max(cRB, !summary.hasOwnBlink ? autoBlink : 0));

      tLWide = Math.min(1, Math.max(c("l_wide_pose"), c("ctrl_expressions_eyewidenl")));
      tRWide = Math.min(1, Math.max(c("r_wide_pose"), c("ctrl_expressions_eyewidenr")));
      tLSquint = Math.min(
        1,
        Math.max(c("l_squint_inner_pose"), c("l_squint_outer_pose"), c("ctrl_expressions_eyesquintinnerl"))
      );
      tRSquint = Math.min(
        1,
        Math.max(c("r_squint_inner_pose"), c("r_squint_outer_pose"), c("ctrl_expressions_eyesquintinnerr"))
      );

      tLSmile = Math.min(1, Math.max(c("l_smile_pose"), c("ctrl_expressions_mouthcornerpulll")));
      tRSmile = Math.min(1, Math.max(c("r_smile_pose"), c("ctrl_expressions_mouthcornerpullr")));
      tLFrown = Math.min(1, Math.max(c("l_frown_pose"), c("ctrl_expressions_mouthcornerdepressl")));
      tRFrown = Math.min(1, Math.max(c("r_frown_pose"), c("ctrl_expressions_mouthcornerdepressr")));

      tLCornerWide = Math.min(1, Math.max(c("l_lip_corner_wide_pose"), c("ctrl_expressions_mouthstretchl")));
      tRCornerWide = Math.min(1, Math.max(c("r_lip_corner_wide_pose"), c("ctrl_expressions_mouthstretchr")));
      tLCornerNarrow = Math.min(1, Math.max(c("l_lip_corner_narrow_pose"), c("ctrl_expressions_mouthdimplel")));
      tRCornerNarrow = Math.min(1, Math.max(c("r_lip_corner_narrow_pose"), c("ctrl_expressions_mouthdimpler")));

      tLUpperLipUp = THREE.MathUtils.clamp(
        Math.max(c("l_upper_lip_raiser_pose"), c("ctrl_expressions_mouthupperupupl")) -
          c("l_upper_lip_lower_pose") * 0.7,
        -0.8,
        1
      );
      tRUpperLipUp = THREE.MathUtils.clamp(
        Math.max(c("r_upper_lip_raiser_pose"), c("ctrl_expressions_mouthupperupupr")) -
          c("r_upper_lip_lower_pose") * 0.7,
        -0.8,
        1
      );
      tLLowerLipDown = THREE.MathUtils.clamp(
        Math.max(c("l_lower_lip_down_pose"), c("ctrl_expressions_mouthlowerdowndownl")) -
          c("l_lower_lip_up_pose") * 0.75,
        -0.8,
        1
      );
      tRLowerLipDown = THREE.MathUtils.clamp(
        Math.max(c("r_lower_lip_down_pose"), c("ctrl_expressions_mouthlowerdowndownr")) -
          c("r_lower_lip_up_pose") * 0.75,
        -0.8,
        1
      );

      tLCheekUp = Math.min(1, Math.max(c("l_cheek_up_pose"), c("ctrl_expressions_eyecheekraisel"), tLSmile * 0.45));
      tRCheekUp = Math.min(1, Math.max(c("r_cheek_up_pose"), c("ctrl_expressions_eyecheekraiser"), tRSmile * 0.45));

      const glabella = c("c_glabella_down_pose");
      tLBrowUp = Math.min(1, Math.max(c("l_brow_up_pose"), c("ctrl_expressions_browraiseinl"), c("ctrl_expressions_browraiseouterl")));
      tRBrowUp = Math.min(1, Math.max(c("r_brow_up_pose"), c("ctrl_expressions_browraiseinr"), c("ctrl_expressions_browraiseouterr")));
      tLBrowDown = Math.min(1, Math.max(c("l_brow_down_pose"), c("ctrl_expressions_browdownl"), c("ctrl_expressions_browdowninl"), glabella * 0.75));
      tRBrowDown = Math.min(1, Math.max(c("r_brow_down_pose"), c("ctrl_expressions_browdownr"), c("ctrl_expressions_browdowninr"), glabella * 0.75));
      tLBrowIn = Math.min(1, Math.max(c("l_brow_squeeze_in_pose"), c("ctrl_expressions_browlaterall"), glabella * 0.6));
      tRBrowIn = Math.min(1, Math.max(c("r_brow_squeeze_in_pose"), c("ctrl_expressions_browlateralr"), glabella * 0.6));

      if (summary.hasOwnGaze) {
        const lookL = Math.max(c("look_left_pose"), c("ctrl_expressions_eyelookleftl"), c("ctrl_expressions_eyelookleftr"));
        const lookR = Math.max(c("look_right_pose"), c("ctrl_expressions_eyelookrightl"), c("ctrl_expressions_eyelookrightr"));
        const lookD = Math.max(c("look_down_pose"), c("ctrl_expressions_eyelookdownl"), c("ctrl_expressions_eyelookdownr"));
        const lookU = Math.max(c("look_up_pose"), c("ctrl_expressions_eyelookupl"), c("ctrl_expressions_eyelookupr"));
        tLookX = THREE.MathUtils.clamp(lookL - lookR, -1, 1);
        tLookY = THREE.MathUtils.clamp(lookD - lookU, -1, 1);
      }
    }

    const s = this.fallbackState;
    const k = 1 - Math.exp(-dt * 24);
    const kb = 1 - Math.exp(-dt * 34);
    s.jaw += (tJaw - s.jaw) * k;
    s.jawShiftX += (tJawShiftX - s.jawShiftX) * k;
    s.jawFwd += (tJawFwd - s.jawFwd) * k;
    s.lBlink += (tLBlink - s.lBlink) * kb;
    s.rBlink += (tRBlink - s.rBlink) * kb;
    s.lWide += (tLWide - s.lWide) * k;
    s.rWide += (tRWide - s.rWide) * k;
    s.lSquint += (tLSquint - s.lSquint) * k;
    s.rSquint += (tRSquint - s.rSquint) * k;
    s.lSmile += (tLSmile - s.lSmile) * k;
    s.rSmile += (tRSmile - s.rSmile) * k;
    s.lFrown += (tLFrown - s.lFrown) * k;
    s.rFrown += (tRFrown - s.rFrown) * k;
    s.lCornerWide += (tLCornerWide - s.lCornerWide) * k;
    s.rCornerWide += (tRCornerWide - s.rCornerWide) * k;
    s.lCornerNarrow += (tLCornerNarrow - s.lCornerNarrow) * k;
    s.rCornerNarrow += (tRCornerNarrow - s.rCornerNarrow) * k;
    s.lUpperLipUp += (tLUpperLipUp - s.lUpperLipUp) * k;
    s.rUpperLipUp += (tRUpperLipUp - s.rUpperLipUp) * k;
    s.lLowerLipDown += (tLLowerLipDown - s.lLowerLipDown) * k;
    s.rLowerLipDown += (tRLowerLipDown - s.rLowerLipDown) * k;
    s.lCheekUp += (tLCheekUp - s.lCheekUp) * k;
    s.rCheekUp += (tRCheekUp - s.rCheekUp) * k;
    s.lBrowUp += (tLBrowUp - s.lBrowUp) * k;
    s.rBrowUp += (tRBrowUp - s.rBrowUp) * k;
    s.lBrowDown += (tLBrowDown - s.lBrowDown) * k;
    s.rBrowDown += (tRBrowDown - s.rBrowDown) * k;
    s.lBrowIn += (tLBrowIn - s.lBrowIn) * k;
    s.rBrowIn += (tRBrowIn - s.rBrowIn) * k;
    s.lookX += (tLookX - s.lookX) * k;
    s.lookY += (tLookY - s.lookY) * k;
  }

  private applyFallbackRig(rig: ProceduralFallbackRig): void {
    const s = this.fallbackState;
    const eyeYaw = s.lookX * 0.2;
    const eyePitch = s.lookY * 0.12;

    if (rig.jaw) {
      const jawAngle = s.jaw * 0.28;
      _fDeltaQ.setFromAxisAngle(rig.jaw.axisLeft, jawAngle);
      rig.jaw.bone.quaternion.copy(rig.jaw.restQuat).premultiply(_fDeltaQ);
      rig.jaw.bone.position
        .copy(rig.jaw.restPos)
        .addScaledVector(rig.jaw.axisUp, -s.jaw * 0.003)
        .addScaledVector(rig.jaw.axisLeft, s.jawShiftX * 0.003)
        .addScaledVector(rig.jaw.axisForward, s.jawFwd * 0.0025);
    }

    if (rig.eyeL) {
      _fDeltaQ.setFromAxisAngle(rig.eyeL.axisUp, eyeYaw);
      _fDeltaQ2.setFromAxisAngle(rig.eyeL.axisLeft, eyePitch);
      rig.eyeL.bone.quaternion.copy(rig.eyeL.restQuat).premultiply(_fDeltaQ2).premultiply(_fDeltaQ);
    }
    if (rig.eyeR) {
      _fDeltaQ.setFromAxisAngle(rig.eyeR.axisUp, eyeYaw);
      _fDeltaQ2.setFromAxisAngle(rig.eyeR.axisLeft, eyePitch);
      rig.eyeR.bone.quaternion.copy(rig.eyeR.restQuat).premultiply(_fDeltaQ2).premultiply(_fDeltaQ);
    }

    const applyLidGroup = (entries: FacialBoneEntry[], pitchRad: number, shiftY: number) => {
      for (const entry of entries) {
        const counterEye = entry.isChildOfEye;
        _fDeltaQ.setFromAxisAngle(entry.axisLeft, pitchRad - (counterEye ? eyePitch * 0.6 : 0));
        entry.bone.quaternion.copy(entry.restQuat).premultiply(_fDeltaQ);
        if (counterEye && Math.abs(eyeYaw) > 0.001) {
          _fDeltaQ2.setFromAxisAngle(entry.axisUp, -eyeYaw * 0.8);
          entry.bone.quaternion.premultiply(_fDeltaQ2);
        }
        if (Math.abs(shiftY) > 0.00001) {
          entry.bone.position.copy(entry.restPos).addScaledVector(entry.axisUp, shiftY);
        } else {
          entry.bone.position.copy(entry.restPos);
        }
      }
    };

    const mh = rig.isMetaHuman;
    applyLidGroup(
      rig.lidUpperL,
      s.lBlink * (mh ? 0.34 : 0.42) + s.lSquint * 0.08 - s.lWide * 0.1,
      mh ? -s.lBlink * 0.0045 - s.lSquint * 0.0012 + s.lWide * 0.0015 : 0
    );
    applyLidGroup(
      rig.lidUpperR,
      s.rBlink * (mh ? 0.34 : 0.42) + s.rSquint * 0.08 - s.rWide * 0.1,
      mh ? -s.rBlink * 0.0045 - s.rSquint * 0.0012 + s.rWide * 0.0015 : 0
    );
    applyLidGroup(rig.lidUpperLSec, s.lBlink * 0.16 - s.lWide * 0.04, mh ? -s.lBlink * 0.002 : 0);
    applyLidGroup(rig.lidUpperRSec, s.rBlink * 0.16 - s.rWide * 0.04, mh ? -s.rBlink * 0.002 : 0);
    applyLidGroup(
      rig.lidLowerL,
      -(s.lSquint * 0.12 + s.lSmile * 0.05 + s.lBlink * 0.08),
      mh ? s.lBlink * 0.0018 + s.lSquint * 0.001 : 0
    );
    applyLidGroup(
      rig.lidLowerR,
      -(s.rSquint * 0.12 + s.rSmile * 0.05 + s.rBlink * 0.08),
      mh ? s.rBlink * 0.0018 + s.rSquint * 0.001 : 0
    );

    const applyBrows = (
      entries: FacialBoneEntry[],
      upVal: number,
      downVal: number,
      inVal: number,
      frownVal: number,
      sign: number
    ) => {
      const dy = upVal * 0.006 - (downVal * 0.0045 + inVal * 0.0025 + frownVal * 0.002);
      const tilt = (inVal * 0.1 + downVal * 0.06 - upVal * 0.05) * sign;
      for (const e of entries) {
        e.bone.position.copy(e.restPos).addScaledVector(e.axisUp, dy);
        _fDeltaQ.setFromAxisAngle(e.axisForward, tilt);
        e.bone.quaternion.copy(e.restQuat).premultiply(_fDeltaQ);
      }
    };
    applyBrows(rig.browL, s.lBrowUp, s.lBrowDown, s.lBrowIn, s.lFrown, 1);
    applyBrows(rig.browR, s.rBrowUp, s.rBrowDown, s.rBrowIn, s.rFrown, -1);
    if (rig.browC) {
      const cDy =
        (s.lBrowUp + s.rBrowUp) * 0.003 -
        (s.lBrowDown + s.rBrowDown) * 0.003 -
        (s.lBrowIn + s.rBrowIn) * 0.002;
      rig.browC.bone.position.copy(rig.browC.restPos).addScaledVector(rig.browC.axisUp, cDy);
    }

    if (rig.lipCornerL) {
      rig.lipCornerL.bone.position
        .copy(rig.lipCornerL.restPos)
        .addScaledVector(rig.lipCornerL.axisUp, s.lSmile * 0.0045 - s.lFrown * 0.004 - s.jaw * 0.0025)
        .addScaledVector(rig.lipCornerL.axisLeft, (s.lSmile + s.lCornerWide * 0.7 - s.lCornerNarrow * 0.5) * 0.0035)
        .addScaledVector(rig.lipCornerL.axisForward, -s.lSmile * 0.0025 + s.lCornerNarrow * 0.002);
    }
    if (rig.lipCornerR) {
      rig.lipCornerR.bone.position
        .copy(rig.lipCornerR.restPos)
        .addScaledVector(rig.lipCornerR.axisUp, s.rSmile * 0.0045 - s.rFrown * 0.004 - s.jaw * 0.0025)
        .addScaledVector(rig.lipCornerR.axisLeft, -(s.rSmile + s.rCornerWide * 0.7 - s.rCornerNarrow * 0.5) * 0.0035)
        .addScaledVector(rig.lipCornerR.axisForward, -s.rSmile * 0.0025 + s.rCornerNarrow * 0.002);
    }

    const avgLowerDown = (s.lLowerLipDown + s.rLowerLipDown) * 0.5;
    if (rig.lipLower) {
      const jawDrop = rig.lipLower.isChildOfJaw ? 0 : -s.jaw * 0.005;
      rig.lipLower.bone.position.copy(rig.lipLower.restPos).addScaledVector(rig.lipLower.axisUp, jawDrop - avgLowerDown * 0.0035);
    }
    if (rig.lipLowerSideL) {
      const jawDrop = rig.lipLowerSideL.isChildOfJaw ? 0 : -s.jaw * 0.0035;
      rig.lipLowerSideL.bone.position.copy(rig.lipLowerSideL.restPos).addScaledVector(rig.lipLowerSideL.axisUp, jawDrop - s.lLowerLipDown * 0.003);
    }
    if (rig.lipLowerSideR) {
      const jawDrop = rig.lipLowerSideR.isChildOfJaw ? 0 : -s.jaw * 0.0035;
      rig.lipLowerSideR.bone.position.copy(rig.lipLowerSideR.restPos).addScaledVector(rig.lipLowerSideR.axisUp, jawDrop - s.rLowerLipDown * 0.003);
    }

    const avgUpperUp = (s.lUpperLipUp + s.rUpperLipUp) * 0.5;
    const smileAvg = (s.lSmile + s.rSmile) * 0.5;
    if (rig.lipUpper) {
      rig.lipUpper.bone.position.copy(rig.lipUpper.restPos).addScaledVector(rig.lipUpper.axisUp, smileAvg * 0.002 + avgUpperUp * 0.0035);
    }
    if (rig.lipUpperSideL) {
      rig.lipUpperSideL.bone.position.copy(rig.lipUpperSideL.restPos).addScaledVector(rig.lipUpperSideL.axisUp, s.lSmile * 0.0018 + s.lUpperLipUp * 0.0035);
    }
    if (rig.lipUpperSideR) {
      rig.lipUpperSideR.bone.position.copy(rig.lipUpperSideR.restPos).addScaledVector(rig.lipUpperSideR.axisUp, s.rSmile * 0.0018 + s.rUpperLipUp * 0.0035);
    }

    if (rig.cheekL) {
      rig.cheekL.bone.position.copy(rig.cheekL.restPos).addScaledVector(rig.cheekL.axisUp, s.lCheekUp * 0.003);
    }
    if (rig.cheekR) {
      rig.cheekR.bone.position.copy(rig.cheekR.restPos).addScaledVector(rig.cheekR.axisUp, s.rCheekUp * 0.003);
    }
  }

  public update(
    dt: number,
    parts: Array<{ root: THREE.Object3D; facialRig: FacialRig | null }>,
    activeCurves: AnimCurvesEntry | null,
    curveTime: number
  ): void {
    if (parts.length === 0) return;

    // Periodic natural eye blink (only used if the animation itself does not author blink curves)
    this.autoBlinkClock += dt;
    let autoBlink = 0;
    if (this.autoBlinkClock >= this.nextAutoBlinkAt) {
      const bAge = this.autoBlinkClock - this.nextAutoBlinkAt;
      if (bAge < 0.17) {
        if (bAge < 0.065) autoBlink = bAge / 0.065;
        else if (bAge < 0.095) autoBlink = 1.0;
        else autoBlink = Math.max(0, 1.0 - (bAge - 0.095) / 0.075);
      } else {
        this.autoBlinkClock = 0;
        this.nextAutoBlinkAt = 2.8 + Math.random() * 2.6;
      }
    }

    // Very subtle natural idle micro-gaze (only used if the animation does not author eyeLook curves)
    this.idleGazeClock += dt;
    if (this.idleGazeClock >= this.nextIdleGazeAt) {
      this.idleGazeClock = 0;
      this.nextIdleGazeAt = 2.8 + Math.random() * 3.0;
      this.idleLookTargetX = (Math.random() - 0.5) * 0.12;
      this.idleLookTargetY = (Math.random() - 0.5) * 0.06;
    }
    const gazeK = 1 - Math.exp(-dt * 6);
    this.idleLookX += (this.idleLookTargetX - this.idleLookX) * gazeK;
    this.idleLookY += (this.idleLookTargetY - this.idleLookY) * gazeK;

    const summary = inspectCurves(activeCurves);
    this.lastCurveSummary = summary;

    // Keep fallbackState updated for anime 2D eye shaders and any fallback rigs
    this.updateFallbackState(dt, activeCurves, curveTime, summary, autoBlink, this.idleLookX, this.idleLookY);

    for (const part of parts) {
      const rig = part.facialRig;
      if (rig) {
        if (rig.mode === "dna" && rig.dna) {
          this.evaluateDnaRig(
            rig.dna,
            dt,
            activeCurves,
            curveTime,
            summary,
            autoBlink,
            this.idleLookX,
            this.idleLookY
          );
        } else if (rig.mode === "pose" && rig.pose) {
          this.evaluatePoseRig(
            rig.pose,
            dt,
            activeCurves,
            curveTime,
            summary,
            autoBlink,
            this.idleLookX,
            this.idleLookY
          );
        } else if (rig.fallback) {
          this.applyFallbackRig(rig.fallback);
        }
      }

      // Stylized 2D cartoon face shaders (pupil look-around + blink)
      const aeList = part.root.userData?.animeEyeControls as AnimeEyeCtrl[] | undefined;
      if (Array.isArray(aeList) && aeList.length > 0) {
        const s = this.fallbackState;
        const avgBlink = (s.lBlink + s.rBlink) * 0.5;
        for (const ctrl of aeList) {
          if (!ctrl.isSingleTile) {
            ctrl.uniforms.uPupilOffsetL.value.set(
              ctrl.baseOffL[0] + s.lookX * 0.12,
              ctrl.baseOffL[1] + s.lookY * 0.1
            );
            ctrl.uniforms.uPupilOffsetR.value.set(
              ctrl.baseOffR[0] + s.lookX * 0.12,
              ctrl.baseOffR[1] + s.lookY * 0.1
            );
            const blinkScaleBoost = 1.0 + avgBlink * 0.45;
            ctrl.uniforms.uPupilScale.value.set(
              ctrl.baseScaleL * blinkScaleBoost,
              ctrl.baseScaleR * blinkScaleBoost
            );
          } else {
            const eyeScaleY =
              ctrl.baseAeEyeScale[1] * Math.max(0.18, 1.0 - avgBlink * 0.82);
            ctrl.uniforms.uAeEyeScale.value.set(ctrl.baseAeEyeScale[0], eyeScaleY);
          }
        }
      }
    }
  }
}
