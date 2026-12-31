import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { CharacterPhysicsController } from "../src/viewer3d/characterPhysics.ts";

function buildHumanoidAndHairRig() {
  const charGroup = new THREE.Group();

  // Body part (spine/pelvis/head skeleton)
  const bodyRoot = new THREE.Group();
  const pelvis = new THREE.Bone();
  pelvis.name = "pelvis";
  pelvis.position.set(0, 0.95, 0);
  const spine01 = new THREE.Bone();
  spine01.name = "spine_01";
  spine01.position.set(0, 0.12, 0);
  const spine03 = new THREE.Bone();
  spine03.name = "spine_03";
  spine03.position.set(0, 0.22, 0);
  const neck = new THREE.Bone();
  neck.name = "neck_01";
  neck.position.set(0, 0.18, 0);
  const head = new THREE.Bone();
  head.name = "head";
  head.position.set(0, 0.1, 0);

  pelvis.add(spine01);
  spine01.add(spine03);
  spine03.add(neck);
  neck.add(head);
  bodyRoot.add(pelvis);
  charGroup.add(bodyRoot);

  // FaceAcc / Hair part (long 6-bone back hair chain hanging down behind spine)
  const hairRoot = new THREE.Group();
  const hairHead = new THREE.Bone();
  hairHead.name = "head";
  hairHead.position.set(0, 1.57, 0);
  hairRoot.add(hairHead);

  const hairBones = [];
  let prev = hairHead;
  for (let i = 0; i < 6; i++) {
    const hb = new THREE.Bone();
    hb.name = `dyn_hair_back_0${i + 1}`;
    if (i === 0) {
      hb.position.set(0, 0.02, -0.14);
    } else {
      hb.position.set(0, -0.11, -0.008);
    }
    prev.add(hb);
    hairBones.push(hb);
    prev = hb;
  }
  charGroup.add(hairRoot);

  return { charGroup, bodyRoot, hairRoot, pelvis, spine01, spine03, head, hairHead, hairBones };
}

test("XPBD physics isolates part colliders, blocks torso clipping, and never explodes 360°", () => {
  const { charGroup, bodyRoot, hairRoot, spine01, spine03, hairBones } =
    buildHumanoidAndHairRig();

  const physics = new CharacterPhysicsController();
  physics.mount(
    [
      { slot: "Body", root: bodyRoot },
      { slot: "FaceAccessories", root: hairRoot },
    ],
    [
      {
        slot: "Body",
        url: "/body.glb",
        physics: {
          gravity: 9.8,
          bones: [],
          // Oversized Body ragdoll/hitbox capsules (e.g. r=0.21m) must NEVER balloon FaceAcc hair!
          colliders: [
            {
              bone: "spine_03",
              type: "capsule",
              p0: [0, -0.1, 0],
              p1: [0, 0.15, 0],
              radius: 0.21,
            },
            {
              bone: "head",
              type: "capsule",
              p0: [0, 0, 0],
              p1: [0, 0.1, 0],
              radius: 0.18,
            },
          ],
        },
      },
      {
        slot: "FaceAccessories",
        url: "/hair.glb",
        physics: {
          gravity: 9.8,
          bones: hairBones.map((b, idx) => ({
            bone: b.name,
            parent: idx === 0 ? "head" : hairBones[idx - 1].name,
            source: "rb",
            swingLimitDeg: 42,
            twistLimitDeg: 5,
            stiffness: 0.16,
            damping: 0.84,
            angularDamping: 0.7,
            gravityScale: 1.0,
            windScale: 0.7,
            radius: 0.018,
          })),
          // Authentic slim cloth colliders authored inside the Hair OverridePhysicsAsset (like Raven FaceAcc!)
          colliders: [
            {
              bone: "spine_03",
              type: "capsule",
              p0: [0, -0.1, 0],
              p1: [0, 0.15, 0],
              radius: 0.085,
            },
            {
              bone: "spine_01",
              type: "capsule",
              p0: [0, -0.08, 0],
              p1: [0, 0.14, 0],
              radius: 0.08,
            },
          ],
        },
      },
    ]
  );

  assert.equal(physics.activeBoneCount, 6);
  // Only FaceAccessories' 2 slim colliders are mounted; Body's oversized 0.21m ragdoll hitboxes are ignored!
  assert.equal(physics.activeColliderCount, 2);

  // First 15 idle frames: rest pose must NOT balloon outward!
  for (let frame = 0; frame < 15; frame++) {
    physics.update(1 / 60, charGroup);
  }
  const restDiag = physics.getDiagnostics();
  assert.ok(
    restDiag.maxAngleDeg < 8.0,
    `Hair ballooned outward at idle rest (maxAngle=${restDiag.maxAngleDeg}°)`
  );

  // Next 180 frames: aggressive dance lean + rapid orbit spin
  let peakAngle = 0;
  let minBackDist = Infinity;
  const tipPos = new THREE.Vector3();
  const torsoPos = new THREE.Vector3();

  for (let frame = 0; frame < 180; frame++) {
    const t = frame / 60;
    spine01.rotation.x = Math.sin(t * 5.0) * 0.35;
    spine03.rotation.z = Math.cos(t * 4.2) * 0.22;
    if (frame >= 20 && frame <= 70) {
      physics.injectOrbitDelta(0.18, 1 / 60);
    }

    physics.update(1 / 60, charGroup);
    charGroup.updateMatrixWorld(true);

    const diag = physics.getDiagnostics();
    if (diag.maxAngleDeg > peakAngle) peakAngle = diag.maxAngleDeg;

    spine03.getWorldPosition(torsoPos);
    for (const hb of hairBones) {
      hb.getWorldPosition(tipPos);
      assert.ok(
        Number.isFinite(tipPos.x) &&
          Number.isFinite(tipPos.y) &&
          Number.isFinite(tipPos.z),
        "Hair bone position became NaN/Infinite"
      );
      if (Math.abs(tipPos.y - torsoPos.y) < 0.08) {
        const horizDist = Math.hypot(tipPos.x - torsoPos.x, tipPos.z - torsoPos.z);
        if (horizDist < minBackDist) minBackDist = horizDist;
      }
    }
  }

  assert.ok(peakAngle > 2.0, `Hair barely moved (peak=${peakAngle}°)`);
  assert.ok(
    peakAngle < 85.0,
    `Hair exploded past legal swing cone (peak=${peakAngle}°)`
  );
  assert.ok(
    minBackDist > 0.065,
    `Hair clipped deep inside spine_03 slim capsule (minDist=${minBackDist.toFixed(3)}m)`
  );
});

test("XPBD physics never flares short bob hair outward when part has no colliders", () => {
  const { charGroup, bodyRoot, hairRoot, hairBones } = buildHumanoidAndHairRig();
  // Position bob hair close to neck/head (only 7cm from spine center)
  hairBones[0].position.set(0.07, -0.02, 0.0);

  const physics = new CharacterPhysicsController();
  physics.mount(
    [
      { slot: "Body", root: bodyRoot },
      { slot: "FaceAccessories", root: hairRoot },
    ],
    [
      { slot: "Body", url: "/body.glb", physics: null },
      {
        slot: "FaceAccessories",
        url: "/hair.glb",
        physics: {
          gravity: 9.8,
          bones: hairBones.map((b, idx) => ({
            bone: b.name,
            parent: idx === 0 ? "head" : hairBones[idx - 1].name,
            source: "ad",
            swingLimitDeg: 25,
            twistLimitDeg: 5,
            stiffness: 0.4,
            damping: 0.85,
            gravityScale: 1.0,
            windScale: 0.5,
            radius: 0.02,
          })),
          colliders: [],
        },
      },
    ]
  );

  assert.equal(physics.activeBoneCount, 6);
  assert.equal(physics.activeColliderCount, 0);

  for (let frame = 0; frame < 60; frame++) {
    physics.update(1 / 60, charGroup);
  }
  const diag = physics.getDiagnostics();
  assert.ok(
    diag.maxAngleDeg < 6.0,
    `Short bob hair flared outward unexpectedly at rest (maxAngle=${diag.maxAngleDeg}°)`
  );
});
