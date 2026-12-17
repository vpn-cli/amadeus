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
 * The WebGL2 orb: one displaced sphere with a fresnel rim, and one back-face
 * halo shell for a soft glow. No post-processing.
 * This module imports three.js. Load it only with a dynamic import.
 */

const MAX_PIXEL_RATIO = 2;

const ORB_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uDisplacement;
varying vec3 vNormal;
varying vec3 vViewDir;

// The silhouette stays round: only a very small, slow wobble.
float wobble(vec3 d, float t) {
  return sin(d.x * 2.1 + t * 0.9) * sin(d.y * 2.4 - t * 0.7) * sin(d.z * 1.9 + t * 0.6);
}

void main() {
  vec3 d = normalize(position);
  vec3 p = d * (1.0 + 0.12 * uDisplacement * wobble(d, uTime));
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const ORB_FRAGMENT = /* glsl */ `
uniform vec3 uCore;
uniform vec3 uRim;
uniform float uGlow;
uniform float uTime;
uniform float uDisplacement;
varying vec3 vNormal;
varying vec3 vViewDir;

// Value noise and fbm (own implementation, no texture lookups).
float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

float noise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash(i), hash(i + vec3(1.0, 0.0, 0.0)), f.x),
        mix(hash(i + vec3(0.0, 1.0, 0.0)), hash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
    mix(mix(hash(i + vec3(0.0, 0.0, 1.0)), hash(i + vec3(1.0, 0.0, 1.0)), f.x),
        mix(hash(i + vec3(0.0, 1.0, 1.0)), hash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
    f.z);
}

float fbm(vec3 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 3; i++) {
    v += amp * noise(p);
    p = p * 2.03 + vec3(1.7, 9.2, 3.1);
    amp *= 0.45;
  }
  return v / 0.8;
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(vViewDir);
  float facing = max(dot(n, v), 0.0);

  // Large, soft clouds that drift across the disc. The field uses the position on
  // the disc (view space), so it does not look like a texture on a turning globe.
  // uDisplacement (from the audio level) makes the flow more turbulent.
  vec2 disc = n.xy;
  float t = uTime;
  vec3 p = vec3(disc * 1.3, t * 0.06);
  vec3 warp = vec3(
    fbm(p + vec3(t * 0.10, 0.0, 0.0)),
    fbm(p + vec3(5.2, -t * 0.08, 1.3)),
    0.0
  );
  float c = fbm(p + (0.9 + 3.0 * uDisplacement) * warp + vec3(0.0, t * 0.12, 0.0));

  // Three tones of the accent: deep, accent and a light tint. Wide, soft blends.
  vec3 deep = mix(uCore, uRim, 0.45);
  vec3 light = mix(uRim, vec3(1.0), 0.7);
  vec3 color = mix(deep, uRim, smoothstep(0.25, 0.55, c));
  color = mix(color, light, smoothstep(0.5, 0.85, c));

  // A gentle gradient: lighter at the top of the disc. A soft, light rim.
  color = mix(color, light, 0.22 * smoothstep(-0.2, 1.0, disc.y));
  float rim = pow(1.0 - facing, 3.0);
  color = mix(color, light, rim * (0.2 + 0.3 * uGlow));
  color *= 0.88 + 0.24 * uGlow;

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
  float alpha = clamp(intensity * (0.25 + 0.55 * uGlow), 0.0, 1.0);
  gl_FragColor = vec4(uRim, alpha);
  #include <colorspace_fragment>
}
`;

export interface OrbColors {
  /** CSS colour of the orb body. */
  readonly core: string;
  /** CSS colour of the rim and the glow. */
  readonly rim: string;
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
  camera.position.set(0, 0, 5.2);

  const core = new Color(colors.core);
  const rim = new Color(colors.rim);

  const orbGeometry = new IcosahedronGeometry(1, 32);
  const orbMaterial = new ShaderMaterial({
    vertexShader: ORB_VERTEX,
    fragmentShader: ORB_FRAGMENT,
    uniforms: {
      uTime: { value: 0 },
      uDisplacement: { value: 0 },
      uGlow: { value: 0 },
      uCore: { value: core },
      uRim: { value: rim },
    },
  });
  const orb = new Mesh(orbGeometry, orbMaterial);
  scene.add(orb);

  const haloGeometry = new IcosahedronGeometry(1.32, 12);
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

  return {
    resize(width, height) {
      const w = Math.max(1, Math.floor(width));
      const h = Math.max(1, Math.floor(height));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    render(params, timeSec, rotation) {
      // Integrate the noise time so that a speed change does not jump the field.
      const dt = lastTimeSec === null ? 0 : Math.min(0.1, Math.max(0, timeSec - lastTimeSec));
      lastTimeSec = timeSec;
      noiseTime += dt * params.speed;

      orbMaterial.uniforms.uTime!.value = noiseTime;
      orbMaterial.uniforms.uDisplacement!.value = params.displacement;
      orbMaterial.uniforms.uGlow!.value = params.glow;
      haloMaterial.uniforms.uGlow!.value = params.glow;

      orb.scale.setScalar(params.scale);
      halo.scale.setScalar(params.scale);
      orb.rotation.y = rotation;
      orb.rotation.x = rotation * 0.35;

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
