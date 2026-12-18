import {
  AdditiveBlending,
  BackSide,
  Color,
  IcosahedronGeometry,
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  Vector2,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
} from "three";
import type { OrbParams } from "./orb-params.js";

/**
 * The WebGL2 orb: a jelly bean with a face. One deformed sphere (bean shape,
 * jelly ripples, squash and stretch) with glossy jelly shading, one back-face
 * halo shell for a soft glow, and a soft light on the ground under it.
 * It hops, wobbles on a spring, follows the pointer with its eyes and reacts
 * to a poke. No post-processing, no textures.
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
const SQUASH_LIMIT = 0.17;
/** Idle hops: height in scene units for bounce = 1, and the flight time in seconds. */
const HOP_HEIGHT = 0.2;
const HOP_SECONDS = 0.46;
/** A poke: spring kick, hop height, and the time constant of the joy that follows. */
const POKE_KICK = 2.6;
const POKE_HOP = 0.26;
const JOY_TAU_SECONDS = 0.9;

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
uniform vec3 uInk;
uniform vec3 uRim;
uniform vec3 uBlush;
uniform float uGlow;
uniform float uClock;
uniform float uMouth;
uniform float uGaze;
uniform float uJoy;
uniform vec2 uLook;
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

  // Eyes: dark ovals that blink every few seconds and look up when thinking.
  float phase = mod(uClock, 4.7);
  float open = max(smoothstep(0.0, 0.07, abs(phase - 0.09)), 0.08);
  vec2 look = vec2(0.03, 0.06) * uGaze + vec2(0.06, 0.045) * uLook;
  vec2 eyeR = vec2(0.088, 0.125 * open);
  vec2 eyeL = vec2(-0.21, 0.1) + look;
  vec2 eyeRt = vec2(0.21, 0.1) + look;
  float ovalEyes = max(ellipseMask(f, eyeL, eyeR), ellipseMask(f, eyeRt, eyeR));
  // Happy eyes after a poke: two small upward arcs.
  float joy = smoothstep(0.2, 0.55, uJoy);
  float arcL = abs(length(f - eyeL + vec2(0.0, 0.05)) - 0.075);
  float arcR = abs(length(f - eyeRt + vec2(0.0, 0.05)) - 0.075);
  float happy = (1.0 - smoothstep(0.016, 0.025, min(arcL, arcR)))
              * step(-0.01, f.y - eyeL.y);
  float eyes = mix(ovalEyes, happy, joy);
  vec2 shine = vec2(-0.03, 0.045 * open);
  vec2 shineR = vec2(0.03, 0.03 * open);
  float shines = max(ellipseMask(f, eyeL + shine, shineR), ellipseMask(f, eyeRt + shine, shineR));

  // Mouth: a small smile that opens into an oval while the agent speaks.
  vec2 m = vec2(0.0, -0.03);
  float arc = abs(length(f - m) - 0.08);
  float smile = (1.0 - smoothstep(0.011, 0.018, arc)) * (1.0 - smoothstep(-0.07, -0.05, f.y - m.y))
              * (1.0 - smoothstep(0.06, 0.07, abs(f.x)));
  float openMouth = ellipseMask(f, vec2(0.0, -0.12 - 0.02 * max(uMouth, 0.45 * uJoy)),
                                vec2(0.045 + 0.02 * max(uMouth, 0.45 * uJoy),
                                     0.012 + 0.065 * max(uMouth, 0.45 * uJoy)));
  float mouthOpen = max(uMouth, 0.45 * uJoy);
  float mouth = mix(smile, openMouth, smoothstep(0.04, 0.2, mouthOpen));

  // Cheeks: soft blush under the eyes.
  float cheeks = 0.0;
  for (int i = 0; i < 2; i++) {
    vec2 c = vec2(i == 0 ? -0.36 : 0.36, -0.04);
    vec2 q = (f - c) / vec2(0.1, 0.06);
    cheeks += exp(-dot(q, q) * 1.6);
  }
  color = mix(color, uBlush, clamp(cheeks, 0.0, 1.0) * (0.6 + 0.3 * uJoy) * front);

  color = mix(color, uInk, max(eyes, mouth) * front);
  color = mix(color, vec3(1.0), shines * ovalEyes * (1.0 - joy) * front);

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
  readonly render: (params: OrbParams, timeSec: number, rotation: number) => void;
  /** Where the pointer is, relative to the orb, each axis in [-1, 1] (y up). */
  readonly look: (x: number, y: number) => void;
  /** True while the pointer is over the orb: the bean grows a little. */
  readonly hover: (over: boolean) => void;
  /** A poke (click or tap): a jump, a wobble and happy eyes. strength in [0, 1]. */
  readonly poke: (strength: number) => void;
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
      uJoy: { value: 0 },
      uLook: { value: new Vector2(0, 0) },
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

  let noiseTime = 0;
  let lastTimeSec: number | null = null;
  let springPos = 1;
  let springVel = 0;
  let hoverTarget = 0;
  let hoverAmount = 0;
  let lookTargetX = 0;
  let lookTargetY = 0;
  let lookX = 0;
  let lookY = 0;
  let joy = 0;
  let pokeRipple = 0;
  let pendingPoke = 0;
  // Hop state. A hop is a parabola; its landing kicks the spring.
  let hopStart = 0;
  let hopHeight = 0;
  let hopping = false;
  let nextHopAt = 1.2;
  let secondHop = false;
  let hopCount = 0;

  const startHop = (t: number, height: number): void => {
    hopStart = t;
    hopHeight = height;
    hopping = true;
  };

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

      const follow = (tau: number): number => (dt > 0 ? 1 - Math.exp(-dt / tau) : 0);

      // A poke: a kick, a hop, a burst of ripples and happy eyes.
      if (pendingPoke > 0) {
        springVel += POKE_KICK * pendingPoke;
        joy = Math.max(joy, pendingPoke);
        pokeRipple = Math.max(pokeRipple, pendingPoke);
        startHop(timeSec, POKE_HOP * Math.max(pendingPoke, params.bounce > 0 ? 1 : 0.3));
        pendingPoke = 0;
      }
      joy *= 1 - follow(JOY_TAU_SECONDS);
      pokeRipple *= 1 - follow(0.5);

      // Idle hops: two hops (a high one, then a small one) every few seconds.
      const autoHeight = HOP_HEIGHT * Math.max(0, params.bounce - 0.4) / 0.6;
      if (!hopping && autoHeight > 0.005 && timeSec >= nextHopAt) {
        startHop(timeSec, secondHop ? autoHeight * 0.45 : autoHeight);
      }
      let hopY = 0;
      let hopSpeed = 0;
      if (hopping) {
        const u = (timeSec - hopStart) / HOP_SECONDS;
        if (u >= 1) {
          // Landing: the jelly squashes and wobbles.
          hopping = false;
          springVel -= 1.5 * (hopHeight / HOP_HEIGHT);
          hopCount += 1;
          secondHop = !secondHop;
          nextHopAt = secondHop ? timeSec + 0.1 : timeSec + 2.4 + 1.2 * (0.5 + 0.5 * Math.sin(hopCount * 2.39));
        } else {
          hopY = hopHeight * 4 * u * (1 - u);
          hopSpeed = (hopHeight * 4 * (1 - 2 * u)) / HOP_SECONDS;
        }
      }

      // A damped spring follows the target size. Its overshoot is the jelly wobble,
      // and its speed squashes and stretches the bean.
      hoverAmount += (hoverTarget - hoverAmount) * follow(0.18);
      const target = params.scale * (1 + 0.06 * hoverAmount);
      const accel = SPRING_STIFFNESS * (target - springPos) - SPRING_DAMPING * springVel;
      springVel += accel * dt;
      springPos += springVel * dt;
      const squash = Math.max(
        -SQUASH_LIMIT,
        Math.min(
          SQUASH_LIMIT,
          springVel * SQUASH_PER_VELOCITY + STRETCH_PER_HOP_SPEED * Math.abs(hopSpeed),
        ),
      );

      // The eyes and the head follow the pointer.
      lookX += (lookTargetX - lookX) * follow(0.12);
      lookY += (lookTargetY - lookY) * follow(0.12);

      orbMaterial.uniforms.uTime!.value = noiseTime;
      orbMaterial.uniforms.uDisplacement!.value = params.displacement + 0.3 * pokeRipple;
      orbMaterial.uniforms.uSquash!.value = squash;
      orbMaterial.uniforms.uGlow!.value = params.glow;
      orbMaterial.uniforms.uClock!.value = timeSec;
      orbMaterial.uniforms.uMouth!.value = params.mouth;
      orbMaterial.uniforms.uGaze!.value = params.gaze;
      orbMaterial.uniforms.uJoy!.value = joy;
      (orbMaterial.uniforms.uLook!.value as Vector2).set(lookX, lookY);
      haloMaterial.uniforms.uGlow!.value = params.glow;

      // The bean faces the viewer. It sways a little, hops, turns to the pointer
      // and tilts its head when it thinks.
      orb.scale.setScalar(springPos);
      orb.position.y = hopY - 0.04;
      orb.rotation.y =
        0.18 * Math.sin(rotation * 3) + 0.08 * params.bounce * Math.sin(timeSec * 0.9) + 0.32 * lookX;
      orb.rotation.x = -0.06 + 0.05 * params.bounce * Math.sin(timeSec * 1.3) - 0.2 * lookY;
      orb.rotation.z =
        0.06 * params.bounce * Math.sin(timeSec * 1.1) + 0.12 * params.gaze - 0.06 * lookX;

      halo.scale.set(springPos * BEAN.x, springPos * BEAN.y, springPos * BEAN.z);
      halo.position.y = orb.position.y - 0.03;

      // The ground light is wider and dimmer while the bean is in the air.
      const air = Math.min(1, hopY / 0.25);
      ground.scale.set(springPos * (1 - 0.25 * air) * (1 - squash), 1, 1);
      groundMaterial.uniforms.uStrength!.value = (0.28 + 0.3 * params.glow) * (1 - 0.6 * air);

      renderer.render(scene, camera);
    },
    look(x, y) {
      lookTargetX = Math.max(-1, Math.min(1, x));
      lookTargetY = Math.max(-1, Math.min(1, y));
    },
    hover(over) {
      hoverTarget = over ? 1 : 0;
    },
    poke(strength) {
      pendingPoke = Math.max(pendingPoke, Math.max(0, Math.min(1, strength)));
    },
    dispose() {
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
