import {
  AdditiveBlending,
  BackSide,
  Color,
  IcosahedronGeometry,
  Mesh,
  PerspectiveCamera,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
} from "three";
import type { OrbParams } from "./orb-params.js";

/**
 * The WebGL2 orb: a jelly bean with a face. One deformed sphere (bean shape,
 * jelly ripples, squash and stretch) with glossy jelly shading, and one back-face
 * halo shell for a soft glow. No post-processing, no textures.
 * This module imports three.js. Load it only with a dynamic import.
 */

const MAX_PIXEL_RATIO = 2;

/** Bean proportions in x, y and z (before squash). Also used for the halo. */
const BEAN = { x: 1.08, y: 0.86, z: 0.9 } as const;

/** Spring of the bean size: about 2 Hz and lightly damped, so it wobbles like jelly. */
const SPRING_STIFFNESS = 170;
const SPRING_DAMPING = 7;
/** Squash from the spring speed, and its limit. */
const SQUASH_PER_VELOCITY = 0.09;
const SQUASH_LIMIT = 0.12;

const ORB_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uDisplacement;
uniform float uSquash;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vDir;

// The bean surface for a direction d on the unit sphere.
vec3 bean(vec3 d) {
  vec3 p = d * vec3(${BEAN.x}, ${BEAN.y}, ${BEAN.z});
  // A soft kidney bend: the two ends rise a little.
  p.y += 0.1 * p.x * p.x - 0.05;
  // A slightly flatter bottom, so the bean sits.
  p.y *= 1.0 - 0.1 * (1.0 - smoothstep(-0.8, 0.1, p.y));
  // Jelly ripples that move over the surface. The audio level makes them larger.
  float r = sin(d.x * 3.1 + uTime * 2.4) * sin(d.y * 2.7 - uTime * 1.9)
          + 0.6 * sin(d.z * 3.3 + d.x * 1.7 + uTime * 3.1);
  p *= 1.0 + 0.2 * uDisplacement * r;
  // Squash and stretch with about the same volume.
  float sy = 1.0 + uSquash;
  float sxz = inversesqrt(sy);
  return p * vec3(sxz, sy, sxz);
}

void main() {
  vec3 d = normalize(position);
  // Normal from two near points on the deformed surface.
  vec3 t1 = normalize(cross(d, abs(d.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 t2 = cross(d, t1);
  vec3 p0 = bean(d);
  vec3 p1 = bean(normalize(d + 0.01 * t1));
  vec3 p2 = bean(normalize(d + 0.01 * t2));
  vec3 n = normalize(cross(p1 - p0, p2 - p0));
  if (dot(n, d) < 0.0) n = -n;

  vec4 mv = modelViewMatrix * vec4(p0, 1.0);
  vNormal = normalize(normalMatrix * n);
  vViewDir = normalize(-mv.xyz);
  vDir = d;
  gl_Position = projectionMatrix * mv;
}
`;

const ORB_FRAGMENT = /* glsl */ `
uniform vec3 uCore;
uniform vec3 uRim;
uniform vec3 uBlush;
uniform float uGlow;
uniform float uClock;
uniform float uMouth;
uniform float uGaze;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vDir;

// Soft mask of an ellipse (1 inside, 0 outside), antialiased with fwidth.
float ellipseMask(vec2 p, vec2 c, vec2 r) {
  vec2 q = (p - c) / r;
  float e = dot(q, q);
  float aa = max(fwidth(e), 1e-4);
  return 1.0 - smoothstep(1.0 - aa, 1.0 + aa, e);
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(vViewDir);
  float facing = clamp(dot(n, v), 0.0, 1.0);
  vec3 L = normalize(vec3(-0.45, 0.8, 0.55));

  // Gummy body: clear and light in the middle, deeper and denser at the edges.
  vec3 deep = mix(uRim, uCore, 0.5);
  vec3 tint = mix(uRim, vec3(1.0), 0.45);
  vec3 color = mix(deep, uRim, smoothstep(0.0, 0.7, facing));
  // Light that comes through the jelly from behind and pools low inside.
  float through = pow(clamp(0.5 - 0.5 * dot(n, L), 0.0, 1.0), 2.0);
  color += tint * through * 0.35 * facing;
  // Soft wrapped light from the top left.
  color *= 0.72 + 0.42 * clamp(dot(n, L) * 0.5 + 0.5, 0.0, 1.0);

  // The face is drawn in the bean's own space, so it turns with the bean.
  vec2 f = vDir.xy;
  float front = smoothstep(0.25, 0.5, vDir.z);

  // Eyes: dark ovals that blink every few seconds and look up when thinking.
  float phase = mod(uClock, 4.7);
  float open = max(smoothstep(0.0, 0.07, abs(phase - 0.09)), 0.08);
  vec2 look = vec2(0.03, 0.06) * uGaze;
  vec2 eyeR = vec2(0.088, 0.125 * open);
  vec2 eyeL = vec2(-0.21, 0.1) + look;
  vec2 eyeRt = vec2(0.21, 0.1) + look;
  float eyes = max(ellipseMask(f, eyeL, eyeR), ellipseMask(f, eyeRt, eyeR));
  vec2 shine = vec2(-0.03, 0.045 * open);
  vec2 shineR = vec2(0.03, 0.03 * open);
  float shines = max(ellipseMask(f, eyeL + shine, shineR), ellipseMask(f, eyeRt + shine, shineR));

  // Mouth: a small smile that opens into an oval while the agent speaks.
  vec2 m = vec2(0.0, -0.03);
  float arc = abs(length(f - m) - 0.08);
  float smile = (1.0 - smoothstep(0.011, 0.018, arc)) * (1.0 - smoothstep(-0.07, -0.05, f.y - m.y))
              * (1.0 - smoothstep(0.06, 0.07, abs(f.x)));
  float openMouth = ellipseMask(f, vec2(0.0, -0.12 - 0.02 * uMouth),
                                vec2(0.045 + 0.02 * uMouth, 0.012 + 0.065 * uMouth));
  float mouth = mix(smile, openMouth, smoothstep(0.04, 0.2, uMouth));

  // Cheeks: soft blush under the eyes.
  float cheeks = 0.0;
  for (int i = 0; i < 2; i++) {
    vec2 c = vec2(i == 0 ? -0.36 : 0.36, -0.04);
    vec2 q = (f - c) / vec2(0.1, 0.06);
    cheeks += exp(-dot(q, q) * 1.6);
  }
  color = mix(color, uBlush, clamp(cheeks, 0.0, 1.0) * 0.7 * front);

  vec3 ink = uCore * 0.55;
  color = mix(color, ink, max(eyes, mouth) * front);
  color = mix(color, vec3(1.0), shines * eyes * front);

  // A bright rim, as in light that bends through the edge of the jelly.
  float fres = pow(1.0 - facing, 2.6);
  color = mix(color, tint, fres * (0.3 + 0.35 * uGlow));
  color *= 0.86 + 0.28 * uGlow;

  // Gloss on top of all: one sharp highlight, a broad sheen, and a soft window
  // reflection at the top left.
  vec3 H = normalize(L + v);
  float nh = clamp(dot(n, H), 0.0, 1.0);
  color += vec3(1.0) * (0.85 * pow(nh, 110.0) + 0.1 * pow(nh, 10.0));
  vec2 s = n.xy - vec2(-0.42, 0.5);
  s = mat2(0.82, -0.57, 0.57, 0.82) * s;
  vec2 sq = s / vec2(0.2, 0.075);
  color += vec3(1.0) * 0.28 * exp(-dot(sq, sq) * 2.0) * facing;

  gl_FragColor = vec4(max(color, vec3(0.0)), 1.0);
  #include <colorspace_fragment>
}
`;

const HALO_VERTEX = /* glsl */ `
varying vec3 vNormal;
varying vec3 vViewDir;

void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const HALO_FRAGMENT = /* glsl */ `
uniform vec3 uRim;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vViewDir;

void main() {
  // Back faces: facing is about -0.65 at the orb edge and 0 at the halo silhouette.
  // The glow is strongest at the orb and falls to 0 at the silhouette, so no ring shows.
  float facing = dot(normalize(vNormal), normalize(vViewDir));
  float intensity = pow(clamp(-facing / 0.65, 0.0, 1.0), 2.5);
  // Alpha follows the glow, so that the dim edge of the halo shows the page behind it.
  float alpha = clamp(intensity * (0.2 + 0.45 * uGlow), 0.0, 1.0);
  gl_FragColor = vec4(uRim, alpha);
  #include <colorspace_fragment>
}
`;

export interface OrbColors {
  /** CSS colour of the deep body tone, the eyes and the mouth. */
  readonly core: string;
  /** CSS colour of the jelly body and the glow. */
  readonly rim: string;
  /** CSS colour of the cheeks. */
  readonly blush: string;
}

export interface OrbScene {
  readonly resize: (width: number, height: number) => void;
  readonly render: (params: OrbParams, timeSec: number, rotation: number) => void;
  readonly dispose: () => void;
}

export function createOrbScene(
  canvas: HTMLCanvasElement,
  colors: OrbColors,
  allowSoftware = false,
): OrbScene {
  const renderer = new WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: "low-power",
    failIfMajorPerformanceCaveat: !allowSoftware,
  });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO));

  const scene = new Scene();
  const camera = new PerspectiveCamera(30, 1, 0.1, 20);
  camera.position.set(0, 0, 6.3);

  const core = new Color(colors.core);
  const rim = new Color(colors.rim);
  const blush = new Color(colors.blush);

  const orbGeometry = new IcosahedronGeometry(1, 40);
  const orbMaterial = new ShaderMaterial({
    vertexShader: ORB_VERTEX,
    fragmentShader: ORB_FRAGMENT,
    uniforms: {
      uTime: { value: 0 },
      uDisplacement: { value: 0 },
      uSquash: { value: 0 },
      uGlow: { value: 0 },
      uClock: { value: 0 },
      uMouth: { value: 0 },
      uGaze: { value: 0 },
      uCore: { value: core },
      uRim: { value: rim },
      uBlush: { value: blush },
    },
  });
  const orb = new Mesh(orbGeometry, orbMaterial);
  scene.add(orb);

  const haloGeometry = new IcosahedronGeometry(1.3, 12);
  const haloMaterial = new ShaderMaterial({
    vertexShader: HALO_VERTEX,
    fragmentShader: HALO_FRAGMENT,
    uniforms: {
      uGlow: { value: 0 },
      uRim: { value: rim },
    },
    side: BackSide,
    blending: AdditiveBlending,
    transparent: true,
    depthWrite: false,
  });
  const halo = new Mesh(haloGeometry, haloMaterial);
  scene.add(halo);

  let noiseTime = 0;
  let lastTimeSec: number | null = null;
  let springPos = 1;
  let springVel = 0;

  return {
    resize(width, height) {
      const w = Math.max(1, Math.floor(width));
      const h = Math.max(1, Math.floor(height));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    render(params, timeSec, rotation) {
      // Integrate the noise time so that a speed change does not jump the ripples.
      const dt = lastTimeSec === null ? 0 : Math.min(0.05, Math.max(0, timeSec - lastTimeSec));
      lastTimeSec = timeSec;
      noiseTime += dt * params.speed;

      // A damped spring follows the target size. Its overshoot is the jelly wobble,
      // and its speed squashes and stretches the bean.
      const accel = SPRING_STIFFNESS * (params.scale - springPos) - SPRING_DAMPING * springVel;
      springVel += accel * dt;
      springPos += springVel * dt;
      const hop = params.bounce * Math.sin(timeSec * 2.2);
      const squash = Math.max(
        -SQUASH_LIMIT,
        Math.min(SQUASH_LIMIT, springVel * SQUASH_PER_VELOCITY + 0.03 * hop),
      );

      orbMaterial.uniforms.uTime!.value = noiseTime;
      orbMaterial.uniforms.uDisplacement!.value = params.displacement;
      orbMaterial.uniforms.uSquash!.value = squash;
      orbMaterial.uniforms.uGlow!.value = params.glow;
      orbMaterial.uniforms.uClock!.value = timeSec;
      orbMaterial.uniforms.uMouth!.value = params.mouth;
      orbMaterial.uniforms.uGaze!.value = params.gaze;
      haloMaterial.uniforms.uGlow!.value = params.glow;

      // The bean faces the viewer. It sways a little, hops gently and tilts its
      // head when it thinks.
      orb.scale.setScalar(springPos);
      orb.position.y = 0.04 * hop;
      orb.rotation.y = 0.22 * Math.sin(rotation * 3) + 0.08 * params.bounce * Math.sin(timeSec * 0.9);
      orb.rotation.x = -0.06 + 0.05 * params.bounce * Math.sin(timeSec * 1.3);
      orb.rotation.z = 0.06 * params.bounce * Math.sin(timeSec * 1.1) + 0.12 * params.gaze;

      halo.scale.set(springPos * BEAN.x, springPos * BEAN.y, springPos * BEAN.z);
      halo.position.y = orb.position.y - 0.03;

      renderer.render(scene, camera);
    },
    dispose() {
      orbGeometry.dispose();
      orbMaterial.dispose();
      haloGeometry.dispose();
      haloMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
