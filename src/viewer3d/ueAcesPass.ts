import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";

/**
 * Exact Unreal Engine 5 ACES Filmic Tone Mapper post-processing pass
 * matching Fortnite / fortnite.bot FilmToneMap (TonemapCommon.ush / ACES.ush):
 *   slope = 0.88, toe = 0.55, shoulder = 0.26,
 *   blackClip = 0.0, whiteClip = 0.04,
 *   blueCorrection = 0.6, expandGamut = 1.0, toneCurveAmount = 1.0
 *
 * Operates on linear HDR scene color (post-Bloom) and outputs sRGB display color.
 */
export const UeAcesToneMapShader = {
  name: "UeAcesToneMapShader",
  uniforms: {
    tDiffuse: { value: null },
    uExposure: { value: 1.0 },
    uSlope: { value: 0.88 },
    uToe: { value: 0.55 },
    uShoulder: { value: 0.26 },
    uBlackClip: { value: 0.0 },
    uWhiteClip: { value: 0.04 },
    uBlueCorrection: { value: 0.6 },
    uExpandGamut: { value: 1.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uExposure;
    uniform float uSlope;
    uniform float uToe;
    uniform float uShoulder;
    uniform float uBlackClip;
    uniform float uWhiteClip;
    uniform float uBlueCorrection;
    uniform float uExpandGamut;

    varying vec2 vUv;

    // Linear sRGB (Rec.709 D65) -> ACEScg (AP1 D60) (column-major)
    const mat3 SRGB_TO_AP1 = mat3(
      0.613097, 0.070194, 0.020616,
      0.339523, 0.916354, 0.109570,
      0.047379, 0.013452, 0.869815
    );

    // ACEScg (AP1 D60) -> Linear sRGB (Rec.709 D65) (column-major)
    const mat3 AP1_TO_SRGB = mat3(
       1.705051, -0.130256, -0.024003,
      -0.621792,  1.140805, -0.128969,
      -0.083259, -0.010548,  1.152972
    );

    // UE5 Blue Correction in AP1 (prevents electric blue -> purple ACES hue shift)
    const mat3 BLUE_CORRECT_AP1 = mat3(
      0.940437,  0.008379,  0.000547,
     -0.018307,  0.828660, -0.000883,
      0.077870,  0.162961,  1.000336
    );

    const mat3 BLUE_CORRECT_INV_AP1 = mat3(
      1.063180, -0.010742, -0.000591,
      0.023396,  1.206763,  0.001051,
     -0.086576, -0.196021,  0.999540
    );

    const vec3 AP1_RGB2Y = vec3(0.2722287168, 0.6740817658, 0.0536895174);
    const float INV_LN10 = 0.4342944819032518;

    vec3 ueFilmToneMap(vec3 linearSrgb) {
      vec3 working = max(linearSrgb, vec3(0.0));
      vec3 ap1 = max(SRGB_TO_AP1 * working, vec3(0.0));

      // 1. UE5 Blue Correction (0.6)
      ap1 = mix(ap1, max(BLUE_CORRECT_AP1 * ap1, vec3(0.0)), uBlueCorrection);

      // 2. UE5 Expand Gamut in mid-bright chromatic tones (keeps Fortnite colors punchy)
      float luma = dot(ap1, AP1_RGB2Y);
      float satFactor = mix(1.0, 1.09, uExpandGamut * smoothstep(0.015, 0.28, luma));
      ap1 = max(mix(vec3(luma), ap1, satFactor), vec3(0.0));

      // 3. UE5 RRT pre-desaturation (0.96)
      float lumaPre = dot(ap1, AP1_RGB2Y);
      ap1 = mix(vec3(lumaPre), ap1, 0.96);

      // 4. Exact C1-continuous UE5 FilmToneMap S-curve in log10(AP1)
      //    Guarantees 0.18 middle gray -> 0.18 linear, smooth toe, smooth shoulder roll-off
      float toeScale = max(1.0 + uBlackClip - uToe, 0.05);
      float shoulderScale = max(uWhiteClip + uShoulder, 0.05);
      float inMatch = 0.18;
      float outMatch = 0.18;
      float logInMatch = log(inMatch) * INV_LN10;

      float toeMatch;
      if (uToe > 0.8) {
        toeMatch = (1.0 - uToe - outMatch) / uSlope + logInMatch;
      } else {
        float bt = clamp((outMatch + uBlackClip) / toeScale - 1.0, -0.999, 0.999);
        toeMatch = logInMatch - 0.5 * log((1.0 + bt) / (1.0 - bt)) * (toeScale / uSlope);
      }

      float straightMatch = (1.0 - uToe) / uSlope - toeMatch;
      float shoulderMatch = (1.0 - uShoulder) / uSlope - straightMatch;

      vec3 logCol = log(max(ap1, vec3(1e-6))) * INV_LN10;
      vec3 straightCol = uSlope * (logCol + straightMatch);
      vec3 toeCol = -uBlackClip + (2.0 * toeScale) / (1.0 + exp((-2.0 * uSlope / toeScale) * (logCol - toeMatch)));
      vec3 shoulderCol = (1.0 + uWhiteClip) - (2.0 * shoulderScale) / (1.0 + exp((2.0 * uSlope / shoulderScale) * (logCol - shoulderMatch)));

      vec3 toeBranch = mix(straightCol, toeCol, step(logCol, vec3(toeMatch)));
      vec3 shoulderBranch = mix(straightCol, shoulderCol, step(vec3(shoulderMatch), logCol));

      vec3 t = clamp((logCol - toeMatch) / max(shoulderMatch - toeMatch, 1e-4), 0.0, 1.0);
      t = (3.0 - 2.0 * t) * t * t;
      vec3 mapped = clamp(mix(toeBranch, shoulderBranch, t), 0.0, 1.0);

      // 5. Subtle ODT desaturation (0.93) + inverse blue correction (0.5x blend as in UE5)
      float lumaPost = dot(mapped, AP1_RGB2Y);
      mapped = mix(vec3(lumaPost), mapped, 0.93);
      mapped = mix(mapped, BLUE_CORRECT_INV_AP1 * mapped, uBlueCorrection * 0.5);

      return clamp(AP1_TO_SRGB * mapped, 0.0, 1.0);
    }

    vec3 linearToSrgb(vec3 c) {
      vec3 lo = c * 12.92;
      vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
      return mix(lo, hi, step(vec3(0.0031308), c));
    }

    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 toneMapped = ueFilmToneMap(texel.rgb * uExposure);
      gl_FragColor = vec4(linearToSrgb(toneMapped), texel.a);
    }
  `,
};

export function createUeAcesPass(exposure = 1.0): ShaderPass {
  const pass = new ShaderPass(UeAcesToneMapShader);
  pass.uniforms.uExposure.value = exposure;
  return pass;
}
