import {
  AdditiveBlending,
  BackSide,
  Color,
  IcosahedronGeometry,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Vector2,
  Vector3,
  Vector4,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
} from "three";
import type { Pose } from "./orb-character.js";
import type { OrbParams } from "./orb-params.js";

/**
 * The WebGL2 orb: a jelly bean with a face. One deformed sphere (bean shape,
 * jelly ripples, squash and stretch) with glossy jelly shading, one back-face
 * halo shell for a soft glow, and a soft light on the ground under it.
 * The scene only draws: the face and the body language come from a Pose
 * (orb-character.ts). The size follows a jelly spring. No post-processing, no textures.
 * This module imports three.js. Load it only with a dynamic import.
 */

const MAX_PIXEL_RATIO = 2;

/** Bean proportions in x, y and z (before squash). Also used for the halo. */
const BEAN = { x: 1.08, y: 0.86, z: 0.9 } as const;

/** Spring of the bean size: about 1.9 Hz and lightly damped, so it wobbles like jelly. */
const SPRING_STIFFNESS = 140;
const SPRING_DAMPING = 5;
/** Squash from the spring speed and from the hop speed, and its limit. */
const SQUASH_PER_VELOCITY = 0.09;
const STRETCH_PER_HOP_SPEED = 0.045;
const SQUASH_LIMIT = 0.18;

const ORB_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uDisplacement;
uniform float uSquash;
// Drag stretch, in scene units (x right, y up).
uniform vec2 uPull;
// Poke: xyz = direction of the hit on the unit sphere, w = age in seconds.
uniform vec4 uDent;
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
  // A poke: a dent at the hit point, and a ripple that runs out from it.
  if (uDent.w < 3.0) {
    float ang = acos(clamp(dot(d, uDent.xyz), -1.0, 1.0));
    float age = uDent.w;
    float wave = sin(ang * 11.0 - age * 22.0) * exp(-ang * 1.6) * exp(-age * 2.2);
    float dent = exp(-ang * ang * 9.0) * exp(-age * 7.0);
    p *= 1.0 + 0.05 * wave - 0.16 * dent;
  }
  // A drag: the side that faces the pull stretches out to it; the rest follows a little.
  float pullLen = length(uPull);
  if (pullLen > 1e-4) {
    vec3 pd = normalize(vec3(uPull / pullLen, 0.35));
    float w = pow(max(dot(d, pd), 0.0), 2.0);
    p += vec3(uPull, 0.0) * (1.1 * w + 0.22);
  }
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
uniform vec3 uInk;
uniform vec3 uRim;
uniform vec3 uBlush;
uniform float uGlow;
uniform float uClock;
uniform float uRings;
uniform float uRingDir;
uniform vec2 uGaze;
// x: eye height (open x blink), y: happy squint, z: blush.
uniform vec3 uEyes;
// x: left brow lift, y: right brow lift, z: brow tilt.
uniform vec3 uBrows;
// x: smile, y: open, z: width, w: side shift.
uniform vec4 uMouth;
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

// Mask of a signed distance (inside when d < 0), antialiased.
float fill(float d) {
  float aa = max(fwidth(d), 1e-4);
  return 1.0 - smoothstep(-aa, aa, d);
}

// Distance from p to the segment a-b.
float segment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h);
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(vViewDir);
  float facing = clamp(dot(n, v), 0.0, 1.0);
  vec3 L = normalize(vec3(-0.45, 0.8, 0.55));

  // Gummy body: a light middle that glows from inside, and deep accent-ink edges
  // that sink into the dark page.
  vec3 deep = mix(uRim, uCore, 0.62);
  vec3 tint = mix(uRim, vec3(1.0), 0.4);
  vec3 color = mix(deep, uRim, smoothstep(0.0, 0.8, facing));
  color = mix(color * 0.82, color * 1.06, smoothstep(-0.9, 0.7, n.y));
  color += tint * pow(facing, 4.0) * 0.16;
  // Light that comes through the jelly from behind and pools low inside.
  float through = pow(clamp(0.5 - 0.5 * dot(n, L), 0.0, 1.0), 2.0);
  color += tint * through * 0.3 * facing;
  // Soft wrapped light from the top left.
  color *= 0.76 + 0.36 * clamp(dot(n, L) * 0.5 + 0.5, 0.0, 1.0);

  // The face is drawn in the bean's own space, so it turns with the bean.
  vec2 f = vDir.xy;
  float front = smoothstep(0.25, 0.5, vDir.z);

  // Eyes: dark ovals. Wide when listening, closed in a blink, upward arcs when happy.
  float eyeH = max(uEyes.x, 0.06);
  vec2 look = vec2(0.06, 0.05) * uGaze;
  vec2 eyeR = vec2(0.088 * (0.88 + 0.12 * min(uEyes.x, 1.4)), 0.125 * eyeH);
  vec2 eyeL = vec2(-0.21, 0.1) + look;
  vec2 eyeRt = vec2(0.21, 0.1) + look;
  float ovalEyes = max(ellipseMask(f, eyeL, eyeR), ellipseMask(f, eyeRt, eyeR));
  float joy = smoothstep(0.2, 0.6, uEyes.y);
  float arcL = abs(length(f - eyeL + vec2(0.0, 0.05)) - 0.075);
  float arcR = abs(length(f - eyeRt + vec2(0.0, 0.05)) - 0.075);
  float happy = (1.0 - smoothstep(0.016, 0.025, min(arcL, arcR)))
              * step(-0.01, f.y - eyeL.y);
  float eyes = mix(ovalEyes, happy, joy);
  vec2 shine = vec2(-0.03, 0.045 * min(eyeH, 1.2));
  vec2 shineR = vec2(0.03, 0.03 * min(eyeH, 1.0));
  float shines = max(ellipseMask(f, eyeL + shine, shineR), ellipseMask(f, eyeRt + shine, shineR));

  // Brows: they show only when the face is expressive (lifted or angled).
  float browTilt = uBrows.z * 0.03;
  float byL = 0.1 + 0.2 + 0.055 * uBrows.x + 0.4 * look.y;
  float byR = 0.1 + 0.2 + 0.055 * uBrows.y + 0.4 * look.y;
  float bL = segment(f, vec2(-0.27, byL - browTilt) + vec2(look.x, 0.0),
                        vec2(-0.15, byL + browTilt) + vec2(look.x, 0.0));
  float bR = segment(f, vec2(0.15, byR + browTilt) + vec2(look.x, 0.0),
                        vec2(0.27, byR - browTilt) + vec2(look.x, 0.0));
  float browShow = smoothstep(0.12, 0.45, max(max(abs(uBrows.x), abs(uBrows.y)), abs(uBrows.z)));
  float brows = max(fill(bL - 0.013), fill(bR - 0.013)) * browShow;

  // Mouth: one shape from a thin smile (or frown) to a wide open mouth.
  vec2 mp = f - vec2(0.07 * uMouth.w, -0.04);
  float w = 0.08 * uMouth.z;
  float xn = clamp(mp.x / max(w, 1e-3), -1.0, 1.0);
  float bulge = 1.0 - xn * xn;
  float openH = 0.13 * uMouth.y;
  float centre = 0.045 * uMouth.x * xn * xn - 0.5 * openH * bulge;
  float halfH = 0.011 + 0.5 * openH * bulge;
  vec2 q = vec2(abs(mp.x) - w, abs(mp.y - centre) - halfH);
  float mouthD = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.004;
  float mouth = fill(mouthD);
  // A small tongue at the bottom of an open mouth.
  float tongue = ellipseMask(mp, vec2(0.0, centre - halfH * 0.55), vec2(w * 0.5, halfH * 0.5))
               * smoothstep(0.15, 0.4, uMouth.y) * mouth;

  // Cheeks: soft blush under the eyes.
  float cheeks = 0.0;
  for (int i = 0; i < 2; i++) {
    vec2 c = vec2(i == 0 ? -0.36 : 0.36, -0.04);
    vec2 cq = (f - c) / vec2(0.1, 0.06);
    cheeks += exp(-dot(cq, cq) * 1.6);
  }
  color = mix(color, uBlush, clamp(cheeks, 0.0, 1.0) * uEyes.z * 0.9 * front);

  color = mix(color, uInk, max(max(eyes, mouth), brows) * front);
  color = mix(color, uBlush * 0.85, tongue * front);
  color = mix(color, vec3(1.0), shines * ovalEyes * (1.0 - joy) * front);

  // Sound rings: in from the edge while listening (uRingDir 1), out while speaking (-1).
  float edge = 1.0 - facing;
  float ring = 0.5 + 0.5 * sin(edge * 20.0 + uRingDir * uClock * 6.0);
  ring = smoothstep(0.5, 1.0, ring) * smoothstep(0.05, 0.45, edge) * (1.0 - smoothstep(0.75, 1.0, edge));
  color = mix(color, tint, ring * uRings * 0.35);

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

const GROUND_VERTEX = /* glsl */ `
varying vec2 vUv;

void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const GROUND_FRAGMENT = /* glsl */ `
uniform vec3 uRim;
uniform float uStrength;
varying vec2 vUv;

void main() {
  // A soft ellipse of light on the ground: light that comes through the jelly.
  vec2 q = (vUv - 0.5) * 2.0;
  float a = exp(-dot(q, q) * 3.2) * (1.0 - smoothstep(0.55, 1.0, length(q))) * uStrength;
  gl_FragColor = vec4(uRim, clamp(a, 0.0, 1.0));
  #include <colorspace_fragment>
}
`;

export interface OrbColors {
  /** CSS colour of the deep body tone (edges and bottom). */
  readonly core: string;
  /** CSS colour of the eyes and the mouth. */
  readonly ink: string;
  /** CSS colour of the jelly body and the glow. */
  readonly rim: string;
  /** CSS colour of the cheeks. */
  readonly blush: string;
}

export interface OrbScene {
  readonly resize: (width: number, height: number) => void;
  /** Draws one frame: params from the state, pose from the character. */
  readonly render: (params: OrbParams, pose: Pose, timeSec: number) => void;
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
  camera.position.set(0, 0, 7.4);

  const core = new Color(colors.core);
  const rim = new Color(colors.rim);
  const blush = new Color(colors.blush);
  const ink = new Color(colors.ink);

  const gaze = new Vector2();
  const eyes = new Vector3();
  const brows = new Vector3();
  const mouth = new Vector4();
  const pull = new Vector2();
  const dent = new Vector4(0, 0, 1, 99);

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
      uRings: { value: 0 },
      uRingDir: { value: 1 },
      uPull: { value: pull },
      uDent: { value: dent },
      uGaze: { value: gaze },
      uEyes: { value: eyes },
      uBrows: { value: brows },
      uMouth: { value: mouth },
      uCore: { value: core },
      uInk: { value: ink },
      uRim: { value: rim },
      uBlush: { value: blush },
    },
  });
  const orb = new Mesh(orbGeometry, orbMaterial);
  orb.renderOrder = 2;
  scene.add(orb);

  const groundGeometry = new PlaneGeometry(2.6, 0.62);
  const groundMaterial = new ShaderMaterial({
    vertexShader: GROUND_VERTEX,
    fragmentShader: GROUND_FRAGMENT,
    uniforms: {
      uRim: { value: rim },
      uStrength: { value: 0 },
    },
    blending: AdditiveBlending,
    transparent: true,
    depthWrite: false,
  });
  const ground = new Mesh(groundGeometry, groundMaterial);
  ground.position.set(0, -1.12, -0.4);
  ground.renderOrder = 1;
  scene.add(ground);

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

  // Thinking: three dots over the head that bounce one after the other.
  const dotGeometry = new IcosahedronGeometry(0.065, 3);
  const dotMaterial = new MeshBasicMaterial({
    color: rim.clone().lerp(new Color(1, 1, 1), 0.45),
    transparent: true,
    opacity: 0,
    depthWrite: false,
  });
  const dots = [0, 1, 2].map((i) => {
    const dot = new Mesh(dotGeometry, dotMaterial);
    dot.renderOrder = 3;
    dot.userData.index = i;
    scene.add(dot);
    return dot;
  });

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
    render(params, pose, timeSec) {
      // Integrate the noise time so that a speed change does not jump the ripples.
      const dt = lastTimeSec === null ? 0 : Math.min(0.05, Math.max(0, timeSec - lastTimeSec));
      lastTimeSec = timeSec;
      noiseTime += dt * params.speed;

      // A damped spring follows the target size. Its overshoot is the jelly wobble,
      // and its speed squashes and stretches the bean. Landings and pokes kick it.
      springVel += pose.kick;
      const target = params.scale * (1 + pose.puff);
      const accel = SPRING_STIFFNESS * (target - springPos) - SPRING_DAMPING * springVel;
      springVel += accel * dt;
      springPos += springVel * dt;
      const squash = Math.max(
        -SQUASH_LIMIT,
        Math.min(
          SQUASH_LIMIT,
          springVel * SQUASH_PER_VELOCITY +
            STRETCH_PER_HOP_SPEED * Math.abs(pose.hopSpeed) +
            pose.stretch,
        ),
      );

      orbMaterial.uniforms.uTime!.value = noiseTime;
      orbMaterial.uniforms.uDisplacement!.value = params.displacement + pose.ripple;
      orbMaterial.uniforms.uSquash!.value = squash;
      orbMaterial.uniforms.uGlow!.value = params.glow;
      orbMaterial.uniforms.uClock!.value = timeSec;
      orbMaterial.uniforms.uRings!.value = pose.rings;
      orbMaterial.uniforms.uRingDir!.value = pose.ringDir;
      pull.set(pose.pullX, pose.pullY);
      {
        // The hit point on the face disc, as a direction in the bean's own space.
        const z = Math.sqrt(
          Math.max(0.09, 1 - pose.dentX * pose.dentX - pose.dentY * pose.dentY),
        );
        const len = Math.hypot(pose.dentX, pose.dentY, z);
        dent.set(pose.dentX / len, pose.dentY / len, z / len, pose.dentAge);
      }
      gaze.set(pose.gazeX, pose.gazeY);
      eyes.set(pose.eyeOpen * pose.blink, pose.squint, pose.blush);
      brows.set(pose.browL, pose.browR, pose.browTilt);
      mouth.set(pose.smile, pose.mouthOpen, pose.mouthWidth, pose.mouthX);
      haloMaterial.uniforms.uGlow!.value = params.glow;

      // The bean faces the viewer; the pose turns, nods and tilts the head.
      orb.scale.setScalar(springPos);
      orb.position.y = pose.hopY - 0.04;
      orb.rotation.y = pose.turn;
      orb.rotation.x = -0.06 + pose.nod; // nod > 0 dips the face down
      orb.rotation.z = pose.tilt;
      halo.scale.set(springPos * BEAN.x, springPos * BEAN.y, springPos * BEAN.z);
      halo.position.y = orb.position.y - 0.03;

      // Thinking dots: over the head at the top right; each bounces in turn.
      dotMaterial.opacity = pose.dots;
      for (const dot of dots) {
        const i = dot.userData.index as number;
        const bounce = Math.max(0, Math.sin(timeSec * 6.5 - i * 0.9));
        dot.position.set(
          0.72 + i * 0.2,
          orb.position.y + 1.02 + 0.09 * bounce * pose.dots,
          0.4,
        );
        dot.scale.setScalar(Math.max(0.001, pose.dots * (0.85 + 0.3 * bounce)));
        dot.visible = pose.dots > 0.01;
      }

      // The ground light is wider and dimmer while the bean is in the air.
      const air = Math.min(1, pose.hopY / 0.25);
      ground.scale.set(springPos * (1 - 0.25 * air) * (1 - squash), 1, 1);
      groundMaterial.uniforms.uStrength!.value = (0.28 + 0.3 * params.glow) * (1 - 0.6 * air);

      renderer.render(scene, camera);
    },
    dispose() {
      dotGeometry.dispose();
      dotMaterial.dispose();
      groundGeometry.dispose();
      groundMaterial.dispose();
      orbGeometry.dispose();
      orbMaterial.dispose();
      haloGeometry.dispose();
      haloMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
