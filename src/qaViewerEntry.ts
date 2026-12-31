import { FortniteCharacterStage } from "./viewer3d/FortniteCharacterStage";
import type {
  ExportedCosmeticPayload,
  ExportedPickaxePayload,
} from "./viewer3d/types";

declare global {
  interface Window {
    __QA_STAGE__?: FortniteCharacterStage;
    __QA_READY__?: boolean;
    __QA_LOAD__?: (
      sidecarBaseUrl: string,
      skinId: string,
      variantsQuery?: string | null,
      backpackId?: string | null
    ) => Promise<{
      ok: boolean;
      error?: string;
      partsCount?: number;
      variants?: ExportedCosmeticPayload["variants"];
      materialNames?: string[];
      materialFixesSummary?: Record<string, unknown>;
      renderStats?: ReturnType<FortniteCharacterStage["getRenderStats"]>;
    }>;
    __QA_PICKAXE__?: (
      sidecarBaseUrl: string,
      pickaxeId: string
    ) => Promise<Record<string, unknown>>;
    __QA_SWING__?: (waitMs?: number) => Promise<Record<string, unknown>>;
    __QA_CLEAR_PICKAXE__?: () => Promise<void>;
    __QA_CAMERA__?: (
      azimuthDeg: number,
      distance?: number,
      targetY?: number,
      camY?: number
    ) => Promise<void>;
    __QA_WAIT_FRAMES__?: (n: number) => Promise<void>;
  }
}

const canvas = document.getElementById("qa-canvas") as HTMLCanvasElement;
const stage = new FortniteCharacterStage(canvas, null, "locker");
stage.setQualityMode("ultra");
stage.setVfxEnabled(true);
stage.setPhysicsEnabled(true);
stage.setAudioMuted(true);

window.__QA_STAGE__ = stage;

async function waitFrames(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}

window.__QA_LOAD__ = async (
  sidecarBaseUrl: string,
  skinId: string,
  variantsQuery?: string | null,
  backpackId?: string | null
) => {
  try {
    const base = sidecarBaseUrl.replace(/\/+$/, "");
    const varQ =
      variantsQuery && variantsQuery.trim()
        ? `&variants=${encodeURIComponent(variantsQuery.trim())}`
        : "";
    const bpQ =
      backpackId && backpackId.trim()
        ? `&backpack=${encodeURIComponent(backpackId.trim())}`
        : "";
    const url = `${base}/export-cosmetic?id=${encodeURIComponent(
      skinId
    )}&type=outfit${varQ}${bpQ}`;
    const res = await fetch(url);
    const data = (await res.json()) as ExportedCosmeticPayload;
    if (!res.ok || data.error) {
      return {
        ok: false,
        error: data.error || `HTTP ${res.status}`,
      };
    }

    await stage.loadOutfit(data, base, false);
    // Let textures upload, shaders compile, and physics/lobby pose settle
    await waitFrames(10);

    const materialNames: string[] = [];
    const materialFixesSummary: Record<string, unknown> = {};
    for (const part of data.parts ?? []) {
      const mf = part.materialFixes ?? {};
      for (const [matName, fix] of Object.entries(mf)) {
        materialNames.push(matName);
        if (fix && typeof fix === "object") {
          const compact: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(fix as Record<string, unknown>)) {
            if (v !== null && v !== undefined && v !== false && v !== 0 && v !== "") {
              compact[k] = v;
            }
          }
          materialFixesSummary[matName] = compact;
        }
      }
    }

    return {
      ok: true,
      partsCount: data.parts?.length ?? 0,
      variants: data.variants ?? [],
      materialNames,
      materialFixesSummary,
      renderStats: stage.getRenderStats(),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

window.__QA_PICKAXE__ = async (sidecarBaseUrl: string, pickaxeId: string) => {
  try {
    const base = sidecarBaseUrl.replace(/\/+$/, "");
    const url = `${base}/export-cosmetic?id=${encodeURIComponent(pickaxeId)}&type=pickaxe`;
    const res = await fetch(url);
    const data = (await res.json()) as ExportedPickaxePayload;
    if (!res.ok || data.error || !data.primaryUrl) {
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    }
    await stage.equipPickaxe(data, base, { playEquipSound: false });
    await waitFrames(18);
    return {
      ok: true,
      isDualWield: data.isDualWield,
      isOneHanded: data.isOneHanded,
      maleIdleAnimPath: data.maleIdleAnimPath,
      femaleIdleAnimPath: data.femaleIdleAnimPath,
      swingCount: data.swingClips?.length ?? 0,
      hasSwingSound: Boolean(data.swingSound),
      diag: stage.getPickaxeDiagnostics(),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
};

window.__QA_SWING__ = async (waitMs = 180) => {
  const ok = stage.swingPickaxe();
  await new Promise((r) => setTimeout(r, waitMs));
  await waitFrames(3);
  return { ok, diag: stage.getPickaxeDiagnostics() };
};

window.__QA_CLEAR_PICKAXE__ = async () => {
  stage.clearPickaxe();
  await waitFrames(6);
};

window.__QA_CAMERA__ = async (
  azimuthDeg: number,
  distance = 3.1,
  targetY = 0.98,
  camY = 1.24
) => {
  const s = stage as unknown as {
    camera: { position: { set: (x: number, y: number, z: number) => void } };
    controls: { target: { set: (x: number, y: number, z: number) => void }; update: () => void };
  };
  const rad = (azimuthDeg * Math.PI) / 180;
  s.controls.target.set(0, targetY, 0);
  s.camera.position.set(Math.sin(rad) * distance, camY, Math.cos(rad) * distance);
  s.controls.update();
  await waitFrames(6);
};

window.__QA_WAIT_FRAMES__ = waitFrames;

window.__QA_READY__ = true;
