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
import { eyeLids } from "./orb-eyes.js";
import type { OrbParams } from "./orb-params.js";

/**
 * The WebGL2 orb: a jelly bean with two googly eyes. One deformed sphere (bean
 * shape, jelly ripples, squash and stretch) with ray-traced liquid glass, one
 * back-face halo shell for a soft glow, and a soft light on the ground under it.
 * The scene only draws: the eyes and the body language come from a Pose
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
/** Googly eyes: radius and centre of the right eye, in bean units (the left eye is the mirror). */
const EYE_R = 0.18;
const EYE_X = 0.26;
const EYE_Y = 0.06;

const ORB_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uDisplacement;
uniform float uSquash;
// Drag stretch, in scene units (x right, y up).
uniform vec2 uPull;
// Poke: xyz = direction of the hit on the unit sphere, w = age in seconds.
uniform vec4 uDent;
// Wall-clock seconds, and the strength of the slow organic shape change.
uniform float uClock;
uniform float uMorph;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vViewPos;
varying vec3 vDir;

// The bean surface for a direction d on the unit sphere.
vec3 bean(vec3 d) {
  vec3 p = d * vec3(${BEAN.x}, ${BEAN.y}, ${BEAN.z});
  // A soft kidney bend: the two ends rise a little.
  p.y += 0.1 * p.x * p.x - 0.05;
  // A slightly flatter bottom, so the bean sits.
  p.y *= 1.0 - 0.1 * (1.0 - smoothstep(-0.8, 0.1, p.y));
  // A slow organic change of the outline: low waves that drift over the body.
  float c = uClock;
  float morph = sin(d.x * 2.3 + c * 0.7) * sin(d.y * 2.9 - c * 0.55) * sin(d.z * 2.1 + c * 0.43)
              + 0.45 * sin(d.x * 4.1 + d.y * 1.3 - c * 0.9)
              + 0.3 * sin(d.y * 3.7 - d.z * 2.2 + c * 0.6);
  p *= 1.0 + uMorph * 0.055 * morph;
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
  vViewPos = mv.xyz;
  vDir = d;
  gl_Position = projectionMatrix * mv;
}
`;

const ORB_FRAGMENT = /* glsl */ `
uniform vec3 uCore;
uniform vec3 uInk;
uniform vec3 uRim;
uniform vec3 uBlush;
uniform vec3 uIris;
// The back of the glass for the ray trace: an ellipsoid a little larger than the
// bean (so every ray starts inside it), in view space.
uniform vec3 uCenter;
uniform vec3 uRadii;
uniform float uGlow;
uniform float uClock;
uniform float uRings;
uniform float uRingDir;
uniform vec3 uSclera;
// x: happy squint, y: eye size, z: blush, w: pupil radius (in eye radii).
uniform vec4 uEyes;
// Lid openness (1 = open, 0 = closed): x, y: upper lid of the left and of the right
// eye; z, w: lower lid of the left and of the right eye.
uniform vec4 uLids;
// The loose pupils (xy left, zw right), as a fraction of their free travel:
// length 1 = the pupil touches the rim of the eye.
uniform vec4 uPupils;
// x: lid angle (more than 0 lifts the inner ends), y: sparkle.
uniform vec2 uEyeFx;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vViewPos;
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

// A soft studio of coloured light around the orb, for the glass to refract and
// reflect: a dark accent-ink room, coloured light pools (accent, iris, blush) and
// two bright soft panels. It turns slowly, so the reflections move. ringLight
// turns on the ring light: 1 for reflections, 0 for the light through the glass
// (seen through the glass, the ring is upside down at the bottom, like a mouth).
vec3 studio(vec3 d, float ringLight) {
  float a = uClock * 0.12;
  d.xz = mat2(cos(a), -sin(a), sin(a), cos(a)) * d.xz;
  vec3 col = mix(uCore * 0.45, uCore * 1.2, smoothstep(-0.7, 0.8, d.y));
  // Lights behind the orb: seen through the glass. Tight lobes with dark gaps
  // between them, so the inside has depth.
  col += uRim * 1.5 * pow(max(dot(d, normalize(vec3(-0.4, -0.5, -0.77))), 0.0), 6.0);
  col += uIris * 1.3 * pow(max(dot(d, normalize(vec3(0.6, 0.4, -0.7))), 0.0), 7.0);
  col += uBlush * 0.9 * pow(max(dot(d, normalize(vec3(-0.55, 0.6, -0.58))), 0.0), 9.0);
  col += uRim * 0.35 * pow(max(-d.z, 0.0), 2.0);
  // Lights in front and at the sides: seen in the reflections.
  col += uRim * 0.9 * pow(max(dot(d, normalize(vec3(-0.7, -0.2, 0.6))), 0.0), 4.0);
  col += uIris * 1.0 * pow(max(dot(d, normalize(vec3(0.8, 0.3, 0.4))), 0.0), 5.0);
  col += uBlush * 0.8 * pow(max(dot(d, normalize(vec3(0.2, -0.8, 0.5))), 0.0), 5.0);
  float panelA = (1.0 - smoothstep(0.0, 0.035, abs(d.y - 0.55 + 0.12 * d.x)))
               * (1.0 - smoothstep(0.35, 0.9, abs(d.x + 0.25)));
  float panelB = (1.0 - smoothstep(0.0, 0.03, abs(d.x - 0.7)))
               * (1.0 - smoothstep(0.25, 0.8, abs(d.y - 0.1)));
  col += vec3(1.0) * (1.6 * panelA + 0.8 * panelB);
  // A ring light at the top left, for a crisp round reflection.
  float ringL = (1.0 - smoothstep(0.0, 0.022, abs(length(d.xy - vec2(-0.45, 0.55)) - 0.16)))
              * step(0.2, d.z);
  col += vec3(1.0) * 0.7 * ringL * ringLight;
  return col;
}

// Traces one ray through the glass, as in a ray tracer: it bends in at the front
// surface, crosses the body, and bends out at the back. Where the light cannot
// leave (total internal reflection), it reflects inside. The back surface encloses
// the whole bean, so every pixel gets the same trace and the body reads as one
// liquid. pathLength returns the distance that the ray travels inside.
vec3 throughGlass(vec3 P, vec3 I, vec3 n, float ior, out float pathLength) {
  vec3 t1 = refract(I, n, 1.0 / ior);
  // Ray against the ellipsoid: scale space so that it is a unit sphere.
  vec3 o = (P - uCenter) / uRadii;
  vec3 dd = t1 / uRadii;
  float a = dot(dd, dd);
  float b = dot(o, dd);
  float c = dot(o, o) - 1.0;
  float s = (-b + sqrt(max(b * b - a * c, 0.0))) / a;
  s = max(s, 0.0);
  pathLength = s;
  vec3 q = P + t1 * s - uCenter;
  vec3 nq = normalize(q / (uRadii * uRadii));
  // Blend near the critical angle, so no hard seam shows.
  vec3 N = -nq;
  float cosi = dot(N, t1);
  float k = 1.0 - ior * ior * (1.0 - cosi * cosi);
  return normalize(mix(reflect(t1, N), refract(t1, N, ior), smoothstep(-0.35, 0.35, k)) + 1e-5);
}

// The lids close along this curve (eye radii): a soft "u" for a blink or for sleep,
// and a tall smile arc for happy eyes (as in ^ ^), centred on the eye line so that
// it does not read as a brow. s is the happy squint.
float closeCurve(float x, float s) {
  return mix(-0.2, -0.3, s) + mix(-0.22, 0.9, s) * (1.0 - x * x);
}

float closeCurveSlope(float x, float s) {
  return -2.0 * mix(-0.22, 0.9, s) * x;
}

// One googly eye: a white dome, a loose black pupil under a still shine, and lids
// that cut the eye from above and below. p: face point in bean units; c: eye centre;
// side: -1 left, 1 right; upper, lower: lid openness; pupil: a fraction of its travel.
// Returns x: white of the eye, y: pupil, z: outline and lid line, w: shine.
// shade returns the light on the white.
vec4 googlyEye(vec2 p, vec2 c, float side, float upper, float lower, vec2 pupil, out float shade) {
  float s = uEyes.x;
  vec2 q = (p - c) / (${EYE_R} * uEyes.y);
  float x = q.x;
  float closeY = closeCurve(x, s);
  float closeSlope = closeCurveSlope(x, s);
  // Upper lid: from the closing curve to above the eye. Its angle shows when it is low.
  float inner = -side * x;
  float topOpen = 1.12 + 0.22 * (1.0 - x * x) + 0.9 * uEyeFx.x * inner;
  float topOpenSlope = -0.44 * x - 0.9 * uEyeFx.x * side;
  float top = mix(closeY, topOpen, upper);
  float topSlope = mix(closeSlope, topOpenSlope, upper);
  // Lower lid: from the closing curve to under the eye. It bulges up in a smile.
  float bulge = 1.2 * s;
  float bottomOpen = -1.12 + bulge * (1.0 - x * x);
  float bottomOpenSlope = -2.0 * bulge * x;
  float bottom = mix(closeY, bottomOpen, lower);
  float bottomSlope = mix(closeSlope, bottomOpenSlope, lower);
  // Distance to the open part of the eye: the eye disc, cut by the two lids. Outside,
  // the length of the positive parts rounds the corners, so the outline has no
  // sharp spikes at the tips of a crescent.
  float dDisc = length(q) - 1.0;
  float dTop = (q.y - top) * inversesqrt(1.0 + topSlope * topSlope);
  float dBottom = (bottom - q.y) * inversesqrt(1.0 + bottomSlope * bottomSlope);
  vec3 cuts = vec3(dDisc, dTop, dBottom);
  float sd = length(max(cuts, 0.0)) + min(max(dDisc, max(dTop, dBottom)), 0.0);
  float aa = max(fwidth(sd), 1e-4);
  // Where the lids almost meet, no white shows: a closed eye is only its line.
  float white = (1.0 - smoothstep(-aa, aa, sd)) * smoothstep(0.05, 0.2, top - bottom);
  // A thin outline around the open eye, and a bolder line when the eye closes.
  float lineHalf = mix(0.1, 0.07, smoothstep(0.0, 0.5, upper));
  float line = 1.0 - smoothstep(lineHalf - aa, lineHalf + aa, abs(sd));
  // The pupil: a loose black disc that stays inside the eye.
  float pr = uEyes.w;
  vec2 pc = pupil * max(1.0 - pr - 0.04, 0.0);
  float pd = length(q - pc) - pr;
  float paa = max(fwidth(pd), 1e-4);
  float pupilMask = (1.0 - smoothstep(-paa, paa, pd)) * white;
  // Shine on the clear dome: it stays still while the pupil moves under it.
  float sp = uEyeFx.y;
  vec2 g = mat2(0.77, -0.64, 0.64, 0.77) * (q - vec2(-0.36, 0.42));
  float shineA = ellipseMask(g, vec2(0.0), vec2(0.22, 0.12) * (1.0 + 0.3 * sp));
  float shineB = ellipseMask(q, vec2(0.42, -0.42), vec2(0.075) * (1.0 + 0.6 * sp));
  // The shine never paints over the outline or a lid line.
  float shine = max(shineA * (0.8 + 0.2 * sp), shineB * (0.45 + 0.4 * sp)) * white * (1.0 - line);
  // Light on the white: a dome (darker at the rim), a shadow under the upper lid,
  // and a soft shadow of the pupil.
  float dome = 1.0 - 0.2 * smoothstep(0.45, 1.0, length(q));
  float lidShadow = 1.0 - 0.3 * (1.0 - smoothstep(0.0, 0.3, -dTop));
  vec2 ps = q - pc - vec2(0.05, -0.12);
  float pupilShadow = 1.0 - 0.2 * exp(-dot(ps, ps) / (pr * pr * 1.6));
  shade = dome * lidShadow * pupilShadow;
  return vec4(white, pupilMask, line, shine);
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(vViewDir);
  float facing = clamp(dot(n, v), 0.0, 1.0);
  vec3 L = normalize(vec3(-0.45, 0.8, 0.55));

  vec3 tint = mix(uRim, vec3(1.0), 0.4);

  // Liquid glass, ray traced through two surfaces. Each colour bends a little
  // differently, most at the edges, so the edges show colour fringes.
  vec3 I = -v;
  float split = 0.02 + 0.07 * (1.0 - facing);
  float pathR;
  float pathG;
  float pathB;
  vec3 refr = vec3(
    studio(throughGlass(vViewPos, I, n, 1.6 - split, pathR), 0.0).r,
    studio(throughGlass(vViewPos, I, n, 1.6, pathG), 0.0).g,
    studio(throughGlass(vViewPos, I, n, 1.6 + split, pathB), 0.0).b
  );
  // The liquid has the accent colour. It absorbs more light where the path through
  // it is long (the middle) and less at the thin edges, so the colour deepens
  // smoothly from the rim to the centre, as in one body of tinted liquid.
  vec3 absorb = exp(-(vec3(1.0) - uRim) * pathG * 0.75);
  vec3 color = refr * mix(vec3(1.0), uRim, 0.25) * absorb * 1.35;

  // Reflection of the studio, with thin-film colour (iridescence) that changes with
  // the view angle and drifts slowly over the surface.
  vec3 film = 0.5 + 0.5 * cos(6.2831 * (facing * 1.5 + 0.18 * sin(uClock * 0.4 + vDir.y * 3.0)
                                        + vec3(0.0, 0.33, 0.67)));
  vec3 iri = (uRim * film.x + uIris * film.y + uBlush * film.z) / (film.x + film.y + film.z + 1e-3);
  float F = 0.06 + 0.94 * pow(1.0 - facing, 3.0);
  vec3 refl = studio(reflect(I, n), 1.0) * mix(vec3(1.0), iri * 1.6, 0.75);
  color = mix(color, refl, F);
  // Iridescent light along the edge.
  color += iri * pow(1.0 - facing, 2.2) * 0.55;

  // The face is drawn in the bean's own space, so it turns with the bean. fs is in
  // bean units, so round eyes stay round on the wide bean.
  vec2 fs = vDir.xy * vec2(${BEAN.x}, ${BEAN.y});
  float front = smoothstep(0.25, 0.5, vDir.z);

  // Two googly eyes. They carry every expression.
  float shadeL;
  float shadeR;
  vec4 eyeL = googlyEye(fs, vec2(-${EYE_X}, ${EYE_Y}), -1.0, uLids.x, uLids.z, uPupils.xy, shadeL);
  vec4 eyeR = googlyEye(fs, vec2(${EYE_X}, ${EYE_Y}), 1.0, uLids.y, uLids.w, uPupils.zw, shadeR);

  // Cheeks: soft blush under and outside the eyes.
  float cheeks = 0.0;
  for (int i = 0; i < 2; i++) {
    vec2 c = vec2(i == 0 ? -0.47 : 0.47, -0.16);
    vec2 cq = (fs - c) / vec2(0.1, 0.055);
    cheeks += exp(-dot(cq, cq) * 1.6);
  }
  color = mix(color, uBlush, clamp(cheeks, 0.0, 1.0) * uEyes.z * 0.9 * front);

  float white = max(eyeL.x, eyeR.x) * front;
  color = mix(color, uSclera * (eyeL.x > eyeR.x ? shadeL : shadeR), white);
  color = mix(color, uInk, max(eyeL.y, eyeR.y) * front);
  color = mix(color, uInk, max(eyeL.z, eyeR.z) * front * 0.9);
  color = mix(color, vec3(1.0), max(eyeL.w, eyeR.w) * front);

  // Sound rings: in from the edge while listening (uRingDir 1), out while speaking (-1).
  float edge = 1.0 - facing;
  float ring = 0.5 + 0.5 * sin(edge * 20.0 + uRingDir * uClock * 6.0);
  ring = smoothstep(0.5, 1.0, ring) * smoothstep(0.05, 0.45, edge) * (1.0 - smoothstep(0.75, 1.0, edge));
  color = mix(color, tint, ring * uRings * 0.35);

  // A thin, bright white edge, as on a drop of liquid glass.
  float fres = pow(1.0 - facing, 2.6);
  color = mix(color, tint, fres * (0.08 + 0.15 * uGlow));
  color = mix(color, vec3(1.0), (1.0 - smoothstep(0.03, 0.13, facing)) * 0.8);
  color *= 0.9 + 0.2 * uGlow;

  // Gloss on top of all: one sharp highlight, a broad sheen, and a soft window
  // reflection at the top left.
  vec3 H = normalize(L + v);
  float nh = clamp(dot(n, H), 0.0, 1.0);
  color += vec3(1.0) * (0.85 * pow(nh, 110.0) + 0.1 * pow(nh, 10.0));
  vec2 s = n.xy - vec2(-0.42, 0.5);
  s = mat2(0.82, -0.57, 0.57, 0.82) * s;
  vec2 sq = s / vec2(0.2, 0.075);
  color += vec3(1.0) * 0.28 * exp(-dot(sq, sq) * 2.0) * facing;

  // Soft roll-off of the brightest light, so colours do not wash out to white.
  color = max(color, vec3(0.0));
  color = color / (1.0 + 0.22 * max(max(color.r, color.g), color.b));
  color *= 1.18;
  gl_FragColor = vec4(color, 1.0);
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
  float alpha = clamp(intensity * (0.1 + 0.28 * uGlow), 0.0, 1.0);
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
  // A caustic: the glass focuses light into a small bright spot in the middle.
  float core = exp(-dot(q * vec2(1.0, 1.6), q * vec2(1.0, 1.6)) * 22.0) * uStrength * 1.3;
  vec3 rgb = (uRim * a + mix(uRim, vec3(1.0), 0.65) * core) / (a + core + 1e-4);
  gl_FragColor = vec4(rgb, clamp(a + core, 0.0, 1.0));
  #include <colorspace_fragment>
}
`;

export interface OrbColors {
  /** CSS colour of the deep body tone (edges and bottom). */
  readonly core: string;
  /** CSS colour of the pupils and the lid lines. */
  readonly ink: string;
  /** CSS colour of the whites of the googly eyes. */
  readonly sclera: string;
  /** CSS colour of the jelly body and the glow. */
  readonly rim: string;
  /** CSS colour of the cheeks. */
  readonly blush: string;
  /** CSS colour of the iridescence and of one studio light. */
  readonly iris: string;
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
  camera.updateMatrixWorld();

  const core = new Color(colors.core);
  const rim = new Color(colors.rim);
  const blush = new Color(colors.blush);
  const ink = new Color(colors.ink);
  const iris = new Color(colors.iris);
  const sclera = new Color(colors.sclera);
  const centerView = new Vector3();
  const radiiView = new Vector3(1, 1, 1);

  const eyes = new Vector4();
  const lids = new Vector4();
  const pupils = new Vector4();
  const eyeFx = new Vector2();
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
      uEyes: { value: eyes },
      uLids: { value: lids },
      uPupils: { value: pupils },
      uEyeFx: { value: eyeFx },
      uSclera: { value: sclera },
      uCore: { value: core },
      uInk: { value: ink },
      uRim: { value: rim },
      uBlush: { value: blush },
      uIris: { value: iris },
      uCenter: { value: centerView },
      uRadii: { value: radiiView },
      uMorph: { value: 1 },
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
      orbMaterial.uniforms.uMorph!.value = 0.35 + 0.65 * Math.min(1, params.bounce);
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
      {
        // Googly eyes: lid openness and eye size from the pose (orb-eyes.ts).
        const l = eyeLids(pose);
        lids.set(l.upperL, l.upperR, l.lowerL, l.lowerR);
        eyes.set(l.squint, l.size, pose.blush, pose.pupilSize);
        pupils.set(pose.pupilLX, pose.pupilLY, pose.pupilRX, pose.pupilRY);
        eyeFx.set(pose.lidTilt, Math.min(1, Math.max(0, pose.sparkle)));
      }
      haloMaterial.uniforms.uGlow!.value = params.glow;

      // The bean faces the viewer; the pose turns, nods and tilts the head.
      orb.scale.setScalar(springPos);
      orb.position.y = pose.hopY - 0.04;
      orb.rotation.y = pose.turn;
      orb.rotation.x = -0.06 + pose.nod; // nod > 0 dips the face down
      orb.rotation.z = pose.tilt;
      // The back sphere for the ray trace follows the bean (its centre is a little low).
      // A drag moves the middle of the bean toward the pull and makes it longer.
      centerView.set(
        orb.position.x + 0.55 * pose.pullX,
        orb.position.y - 0.05 * springPos + 0.55 * pose.pullY,
        orb.position.z,
      );
      centerView.applyMatrix4(camera.matrixWorldInverse);
      {
        // The bean's axes after squash, and 15 % more, so the bean is inside.
        const sy = 1 + squash;
        const sxz = 1 / Math.sqrt(sy);
        const grow = 1.15 * springPos;
        const reach = 0.7;
        radiiView.set(
          BEAN.x * sxz * grow + reach * Math.abs(pose.pullX),
          BEAN.y * sy * grow + reach * Math.abs(pose.pullY),
          BEAN.z * sxz * grow,
        );
      }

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
