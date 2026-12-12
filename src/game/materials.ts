import * as THREE from 'three';

let env: THREE.Texture | null = null;
export function setEnv(t: THREE.Texture) {
  env = t;
}
export function getEnv() {
  return env;
}

const cache = new Map<string, THREE.MeshStandardMaterial>();

export function mat(color: number, rough = 0.8, metal = 0, envI = 0.25): THREE.MeshStandardMaterial {
  const key = `${color}|${rough}|${metal}|${envI}`;
  let m = cache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
    if (env) {
      m.envMap = env;
      m.envMapIntensity = envI;
    }
    cache.set(key, m);
  }
  return m;
}

/** emissive "light" material that blooms (HDR color) */
export function glow(color: number, intensity = 2.5): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({ color });
  m.color.multiplyScalar(intensity);
  m.toneMapped = true;
  return m;
}

export function withEnv<T extends THREE.MeshStandardMaterial>(m: T, envI: number): T {
  if (env) {
    m.envMap = env;
    m.envMapIntensity = envI;
  }
  return m;
}
