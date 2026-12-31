import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { collectFacialRig, FacialExpressionDriver } from "../src/viewer3d/facialRig.ts";

for (const kind of ["pose", "dna"]) {
  test(`${kind} facial updates preserve animated head and neck transforms`, () => {
    const root = new THREE.Group();
    const neck = new THREE.Bone();
    const head = new THREE.Bone();
    const jaw = new THREE.Bone();
    neck.name = "neck_02";
    head.name = "head";
    jaw.name = "c_jaw";
    root.add(neck);
    neck.add(head);
    head.add(jaw);
    const data = kind === "pose"
      ? { kind, source: "test", poses: ["blink_pose"], bones: ["neck_02", "head", "c_jaw"],
          entries: [[0, 0, 1, 0, 0, 0, 0, 0, 1], [0, 1, 1, 0, 0, 0, 0, 0, 1], [0, 2, 1, 0, 0, 0, 0, 0, 1]] }
      : { kind, source: "test", joints: ["neck_02", "head", "c_jaw"], rawControls: ["ctrl_expressions_blink"],
          psdCount: 0, psds: [], rows: [[0, 0, 0, 1], [1, 0, 0, 1], [2, 0, 0, 1]] };
    const rig = collectFacialRig(root, root, data);
    assert.equal(rig?.mode, kind);
    neck.position.x = 0.3;
    head.position.y = 0.2;
    jaw.position.z = 1;
    new FacialExpressionDriver().update(1 / 60, [{ root, facialRig: rig }], null, 0);
    assert.equal(neck.position.x, 0.3);
    assert.equal(head.position.y, 0.2);
    assert.equal(jaw.position.z, 0);
  });
}
