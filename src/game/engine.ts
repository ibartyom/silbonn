import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { OutlinePass } from 'three/examples/jsm/postprocessing/OutlinePass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import type { Settings } from './store';
import { setEnv } from './materials';

export const SUN_DIR = new THREE.Vector3(-50, 24, 35).normalize();

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main(){
  vDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const SKY_FRAG = /* glsl */ `
uniform vec3 sunDir; uniform vec3 cHorizon; uniform vec3 cMid; uniform vec3 cTop; uniform vec3 cGround; uniform vec3 cSun;
varying vec3 vDir;
void main(){
  vec3 d = normalize(vDir);
  float h = d.y;
  vec3 col = mix(cHorizon, cMid, smoothstep(0.0, 0.22, h));
  col = mix(col, cTop, smoothstep(0.12, 0.85, h));
  col = mix(col, cGround, smoothstep(0.0, -0.12, h));
  float s = max(dot(d, sunDir), 0.0);
  col += cSun * (pow(s, 5.0) * 0.30 + pow(s, 48.0) * 0.8 + pow(s, 1500.0) * 16.0);
  col += cHorizon * 0.22 * exp(-abs(h) * 10.0);
  gl_FragColor = vec4(col, 1.0);
}`;

function makeSky() {
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      sunDir: { value: SUN_DIR.clone() },
      cHorizon: { value: new THREE.Color(0xf0b88a) },
      cMid: { value: new THREE.Color(0xd79a7e) },
      cTop: { value: new THREE.Color(0x45688f) },
      cGround: { value: new THREE.Color(0x6a574d) },
      cSun: { value: new THREE.Color(0xffd29a) },
    },
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat);
  m.frustumCulled = false;
  m.renderOrder = -10;
  return m;
}

const DamageShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    time: { value: 0 },
    aberration: { value: 0 },
    vignette: { value: 0.18 },
    tunnel: { value: 0 },
    ghost: { value: 0 },
    desat: { value: 0 },
    redTint: { value: 0 },
    fade: { value: 0 },
  },
  vertexShader: /* glsl */ `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
  fragmentShader: /* glsl */ `
uniform sampler2D tDiffuse; uniform float time; uniform float aberration; uniform float vignette; uniform float tunnel;
uniform float ghost; uniform float desat; uniform float redTint; uniform float fade;
varying vec2 vUv;
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }
void main(){
  vec2 uv = vUv; vec2 c = uv - 0.5; float d = length(c);
  uv += c * ghost * 0.012 * sin(time * 2.7 + d * 9.0);
  vec2 off = c * aberration * (0.35 + d * 1.8);
  vec3 col;
  col.r = texture2D(tDiffuse, uv + off).r;
  col.g = texture2D(tDiffuse, uv).g;
  col.b = texture2D(tDiffuse, uv - off).b;
  if (ghost > 0.002) {
    vec2 g = vec2(0.016 * sin(time * 1.3), 0.008 * cos(time * 1.9)) * ghost;
    vec3 c2 = texture2D(tDiffuse, uv + g).rgb;
    vec3 c3 = texture2D(tDiffuse, uv - g * 1.6).rgb;
    col = mix(col, (c2 + c3) * 0.5, 0.5 * min(ghost,1.0));
    col += (hash(uv * 800.0 + time) - 0.5) * 0.09 * ghost;
  }
  if (tunnel > 0.01) {
    vec3 b = (texture2D(tDiffuse, uv + vec2(0.004,0.0)).rgb + texture2D(tDiffuse, uv - vec2(0.004,0.0)).rgb + texture2D(tDiffuse, uv + vec2(0.0,0.006)).rgb + texture2D(tDiffuse, uv - vec2(0.0,0.006)).rgb) * 0.25;
    col = mix(col, b, smoothstep(0.15, 0.6, d) * tunnel);
  }
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col, vec3(lum), clamp(desat, 0.0, 1.0));
  float r = mix(1.0, 0.18, clamp(tunnel, 0.0, 1.0));
  float vig = smoothstep(r - 0.32, r + 0.22, d * 1.35);
  col = mix(col, col * vec3(0.5, 0.04, 0.04), vig * redTint);
  col *= 1.0 - vig * (0.55 + 0.45 * tunnel);
  col *= 1.0 - vignette * smoothstep(0.25, 0.85, d);
  col *= 1.0 - fade;
  gl_FragColor = vec4(col, 1.0);
}`,
};

export class Engine {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(75, 1, 0.04, 900);
  composer: EffectComposer;
  outline: OutlinePass;
  bloom: UnrealBloomPass;
  smaa: SMAAPass;
  damage: ShaderPass;
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  sky: THREE.Mesh;
  focus = new THREE.Vector3();
  settings: Settings;
  private pr = 1;

  constructor(public canvas: HTMLCanvasElement, settings: Settings) {
    this.settings = settings;
    const r = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
    this.renderer = r;
    this.pr = Math.min(window.devicePixelRatio || 1, 1.5);
    r.setPixelRatio(this.pr);
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.1;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;

    this.scene.fog = new THREE.FogExp2(0xdca983, 0.0125);
    this.scene.background = new THREE.Color(0xdca983);
    this.camera.rotation.order = 'YXZ';

    // sky + environment
    this.sky = makeSky();
    this.sky.scale.setScalar(500);
    this.scene.add(this.sky);
    const envScene = new THREE.Scene();
    envScene.add(makeSky());
    const pm = new THREE.PMREMGenerator(r);
    const rt = pm.fromScene(envScene, 0.02);
    setEnv(rt.texture);
    pm.dispose();

    // lights
    this.sun = new THREE.DirectionalLight(0xffcf87, 3.4);
    this.sun.castShadow = true;
    const sc = this.sun.shadow.camera;
    sc.left = -52;
    sc.right = 52;
    sc.top = 52;
    sc.bottom = -52;
    sc.near = 1;
    sc.far = 260;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.05;
    this.sun.shadow.radius = 3;
    this.scene.add(this.sun, this.sun.target);
    this.hemi = new THREE.HemisphereLight(0xffd8a8, 0x3b4d61, 0.85);
    this.scene.add(this.hemi);

    // composer
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.composer = new EffectComposer(r);
    this.composer.setPixelRatio(this.pr);
    this.composer.setSize(w, h);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.outline = new OutlinePass(new THREE.Vector2(w, h), this.scene, this.camera);
    this.outline.edgeStrength = 5;
    this.outline.edgeGlow = 0;
    this.outline.edgeThickness = 1.2;
    this.outline.pulsePeriod = 0;
    this.outline.visibleEdgeColor.set(0xffffff);
    this.outline.hiddenEdgeColor.set(0xe8e8e8);
    this.composer.addPass(this.outline);
    this.smaa = new SMAAPass();
    this.composer.addPass(this.smaa);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.55, 0.65, 0.85);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.damage = new ShaderPass(DamageShader);
    this.composer.addPass(this.damage);

    this.apply(settings);
    this.resize();
    window.addEventListener('resize', this.resize);
  }

  get fx() {
    return this.damage.uniforms as typeof DamageShader.uniforms;
  }

  apply(s: Settings) {
    this.settings = s;
    const size = [1024, 2048, 4096][s.shadows];
    if (this.sun.shadow.mapSize.x !== size) {
      this.sun.shadow.mapSize.set(size, size);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
    this.bloom.enabled = s.post >= 1;
    this.smaa.enabled = s.post >= 2;
    this.bloom.strength = s.post >= 2 ? 0.55 : 0.4;
  }

  resize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  };

  setOutline(objs: THREE.Object3D[]) {
    this.outline.selectedObjects = objs;
  }

  render(time: number) {
    this.sky.position.copy(this.camera.position);
    const f = this.focus;
    this.sun.target.position.set(Math.round(f.x * 2) / 2, 0, Math.round(f.z * 2) / 2);
    this.sun.position.copy(this.sun.target.position).addScaledVector(SUN_DIR, 120);
    this.fx.time.value = time;
    this.composer.render();
  }

  dispose() {
    window.removeEventListener('resize', this.resize);
    this.composer.dispose();
    this.renderer.dispose();
  }
}
