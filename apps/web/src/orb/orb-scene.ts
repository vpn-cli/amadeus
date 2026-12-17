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
varying float vField;

// A smooth field from products of sines. It is cheap and has no texture lookups.
float field(vec3 p, float t) {
  float a = sin(p.x * 2.3 + t * 1.1) * sin(p.y * 2.9 - t * 0.9) * sin(p.z * 2.6 + t * 0.7);
  float b = sin(p.x * 5.1 + p.y * 1.3 - t * 1.7) * sin(p.z * 4.7 + t * 1.3);
  return a + 0.45 * b;
}

void main() {
  vec3 dir = normalize(position);
  float f = field(dir, uTime);
  vField = f;
  vec3 displaced = position + normal * f * uDisplacement;
  vec4 mv = modelViewMatrix * vec4(displaced, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const ORB_FRAGMENT = /* glsl */ `
uniform vec3 uCore;
uniform vec3 uRim;
uniform float uGlow;
varying vec3 vNormal;
varying vec3 vViewDir;
varying float vField;

void main() {
  float facing = max(dot(normalize(vNormal), normalize(vViewDir)), 0.0);
  float fresnel = pow(1.0 - facing, 2.4);
  vec3 color = mix(uCore, uRim * 0.55, fresnel);
  color += uRim * fresnel * (0.35 + 0.9 * uGlow);
  color += uRim * 0.08 * (0.5 + 0.5 * vField) * (0.5 + uGlow);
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
