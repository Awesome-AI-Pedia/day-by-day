export const GRID_X = 48;
export const GRID_Y = 60;

export const PAPER_PRESETS = Object.freeze({
  notebook: Object.freeze({
    id: 'notebook',
    label: '轻薄手账纸',
    softness: 0.88,
    radius: 0.125,
    stiffness: 120,
    damping: 16.5,
  }),
  calendar: Object.freeze({
    id: 'calendar',
    label: '日常挂历纸',
    softness: 0.58,
    radius: 0.195,
    stiffness: 145,
    damping: 19.0,
  }),
  cardstock: Object.freeze({
    id: 'cardstock',
    label: '厚实卡纸',
    softness: 0.24,
    radius: 0.295,
    stiffness: 185,
    damping: 22.0,
  }),
});

export function getPaperPreset(id) {
  return PAPER_PRESETS[id] || PAPER_PRESETS.calendar;
}

/**
 * Second-order spring-damper physics step:
 *   a = -k * (p - target) - c * v
 *   v += a * dt
 *   p += v * dt
 * Clamps floor at p >= 0 to prevent penetrating the desk surface.
 */
export function stepSpring(state, target, dt, preset = PAPER_PRESETS.calendar) {
  const clampedDt = Math.min(Math.max(dt, 0.001), 0.033);
  const k = preset.stiffness;
  const c = preset.damping;
  const a = -k * (state.p - target) - c * state.v;
  let v = state.v + a * clampedDt;
  let p = state.p + v * clampedDt;

  if (p < 0) {
    p = 0;
    if (v < 0) v = 0;
  } else if (p > 1.05) {
    p = 1.05;
    if (v > 0) v = 0;
  }

  state.p = p;
  state.v = v;

  const reachedTop = target >= 1 && p >= 0.992;
  const settled = reachedTop || (Math.abs(p - target) < 0.004 && Math.abs(v) < 0.04);
  if (settled) {
    state.p = target;
    state.v = 0;
  }
  return settled;
}

/**
 * Pure JS reference of the 3D cylindrical page-curl vertex deformation.
 * Matches the GLSL vertex shader exactly for unit testing & 2D fallback geometry.
 */
export function computeCurlTransform(x, y, aspect, progress, alpha, radius) {
  const nx = -Math.sin(alpha);
  const ny = Math.cos(alpha);
  const minProj = -0.5 * Math.abs(nx) - 0.5 * aspect * Math.abs(ny);
  const maxProj = -minProj;
  const pAxis = (minProj - 0.001) + (maxProj + Math.PI * radius + 0.14 - (minProj - 0.001)) * progress;
  const u = pAxis - (x * nx + y * ny);

  if (u <= 0) {
    return { x, y, z: 0, nx: 0, ny: 0, nz: 1, bend: 0, u };
  }
  const baseX = x + u * nx;
  const baseY = y + u * ny;
  const piR = Math.PI * radius;

  if (u <= piR) {
    const theta = u / radius;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    return {
      x: baseX - radius * sinT * nx,
      y: baseY - radius * sinT * ny,
      z: radius * (1 - cosT),
      nx: -sinT * nx,
      ny: -sinT * ny,
      nz: cosT,
      bend: sinT,
      u,
    };
  }
  const s = u - piR;
  return {
    x: baseX + s * nx,
    y: baseY + s * ny,
    z: 2 * radius + 0.06 * s,
    nx: 0,
    ny: 0,
    nz: -1,
    bend: 0,
    u,
  };
}

/**
 * LRU cache for rendered month canvases (default max 12 months).
 */
export function createTextureCache(maxEntries = 12) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
    },
    invalidate(prefix) {
      if (!prefix) {
        map.clear();
        return;
      }
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) {
          map.delete(key);
        }
      }
    },
    get size() {
      return map.size;
    },
  };
}

// ---------------------------------------------------------------------------
// WebGL Shaders
// ---------------------------------------------------------------------------

const UNDER_VS = `
attribute vec2 aUv;
uniform float uAspect;
uniform float uCanvasHalfW;
uniform float uCanvasHalfH;
varying vec2 vUv;
varying vec2 vPos;
void main() {
  vUv = aUv;
  vec2 pos = vec2((aUv.x - 0.5), (0.5 - aUv.y) * uAspect);
  vPos = pos;
  gl_Position = vec4(pos.x / uCanvasHalfW, pos.y / uCanvasHalfH, 0.25, 1.0);
}
`;

const UNDER_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uTex;
uniform float uAspect;
uniform float uProgress;
uniform float uAlpha;
uniform float uRadius;
uniform float uBottomRadius;
uniform float uDarkMode;
varying vec2 vUv;
varying vec2 vPos;

float roundedBottomMask(vec2 p, vec2 halfSize, float rBottom) {
  float r = p.y < 0.0 ? rBottom : 0.0;
  vec2 q = abs(p) - (halfSize - vec2(r));
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  return 1.0 - smoothstep(-0.0025, 0.0025, d);
}

void main() {
  float mask = roundedBottomMask(vPos, vec2(0.5, 0.5 * uAspect), uBottomRadius);
  if (mask <= 0.001) discard;

  vec4 texCol = texture2D(uTex, vUv);
  vec2 n = vec2(-sin(uAlpha), cos(uAlpha));
  float minProj = -0.5 * abs(n.x) - 0.5 * uAspect * abs(n.y);
  float maxProj = -minProj;
  float pAxis = mix(minProj - 0.001, maxProj + 3.14159265 * uRadius + 0.14, uProgress);

  float u = pAxis - dot(vPos, n);
  float shadowVis = smoothstep(0.0, 0.04, uProgress) * (1.0 - smoothstep(0.86, 1.0, uProgress));

  // Dual exponential decay shadow along the crease line
  float distBehind = max(0.0, u);
  float creaseShadow = exp(-distBehind / max(0.02, uRadius * 0.52)) * step(0.0, u);
  float softLiftShadow = exp(-abs(u) / max(0.06, uRadius * 2.25));
  float shadowStrength = mix(0.26, 0.44, uDarkMode);
  float shadow = clamp((creaseShadow * 0.68 + softLiftShadow * 0.34) * shadowStrength * shadowVis, 0.0, 0.58);

  // Ambient brightness lifts smoothly from 0.94 to 1.0 as top page clears
  float ambient = mix(0.94, 1.0, smoothstep(0.0, 0.85, uProgress));
  vec3 rgb = texCol.rgb * ambient * (1.0 - shadow);
  float outA = clamp(texCol.a * mask, 0.0, 1.0);

  gl_FragColor = vec4(rgb * outA, outA);
}
`;

const CURL_VS = `
attribute vec2 aUv;
uniform float uAspect;
uniform float uProgress;
uniform float uAlpha;
uniform float uRadius;
uniform float uCanvasHalfW;
uniform float uCanvasHalfH;
uniform float uCamZ;
varying vec2 vUv;
varying vec2 vOrigPos;
varying vec3 vNormal;
varying float vBend;

void main() {
  vUv = aUv;
  vec2 P = vec2((aUv.x - 0.5), (0.5 - aUv.y) * uAspect);
  vOrigPos = P;

  vec2 n = vec2(-sin(uAlpha), cos(uAlpha));
  float minProj = -0.5 * abs(n.x) - 0.5 * uAspect * abs(n.y);
  float maxProj = -minProj;
  float piR = 3.14159265 * uRadius;
  float pAxis = mix(minProj - 0.001, maxProj + piR + 0.14, uProgress);

  float u = pAxis - dot(P, n);
  vec3 pos;
  vec3 norm;
  float bend = 0.0;

  if (u <= 0.0) {
    pos = vec3(P, 0.0);
    norm = vec3(0.0, 0.0, 1.0);
  } else if (u <= piR) {
    float theta = u / uRadius;
    float sinT = sin(theta);
    float cosT = cos(theta);
    vec2 Pbase = P + u * n;
    pos = vec3(Pbase - uRadius * sinT * n, uRadius * (1.0 - cosT));
    norm = normalize(vec3(-sinT * n, cosT));
    bend = sinT;
  } else {
    float s = u - piR;
    vec2 Pbase = P + u * n;
    pos = vec3(Pbase + s * n, 2.0 * uRadius + 0.06 * s);
    norm = vec3(0.0, 0.0, -1.0);
  }

  vNormal = norm;
  vBend = bend;

  float persp = uCamZ / max(0.35, uCamZ - pos.z);
  gl_Position = vec4(
    (pos.x / uCanvasHalfW) * persp,
    (pos.y / uCanvasHalfH) * persp,
    -pos.z * 0.12,
    1.0
  );
}
`;

const CURL_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uTex;
uniform float uAspect;
uniform float uProgress;
uniform float uBottomRadius;
uniform vec3 uBackColor;
uniform float uDarkMode;
varying vec2 vUv;
varying vec2 vOrigPos;
varying vec3 vNormal;
varying float vBend;

float roundedBottomMask(vec2 p, vec2 halfSize, float rBottom) {
  float r = p.y < 0.0 ? rBottom : 0.0;
  vec2 q = abs(p) - (halfSize - vec2(r));
  float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
  return 1.0 - smoothstep(-0.0025, 0.0025, d);
}

void main() {
  float mask = roundedBottomMask(vOrigPos, vec2(0.5, 0.5 * uAspect), uBottomRadius);
  if (mask <= 0.001) discard;

  vec4 texCol = texture2D(uTex, vUv);
  vec3 L = normalize(vec3(0.18, 0.45, 0.88));
  float nLen = length(vNormal);
  vec3 baseN = nLen > 0.0001 ? (vNormal / nLen) : vec3(0.0, 0.0, 1.0);
  vec3 N = gl_FrontFacing ? baseN : -baseN;
  float ndl = max(dot(N, L), 0.0);

  vec3 color;
  float alpha = texCol.a;
  float safeBend = clamp(vBend, 0.0, 1.0);

  if (gl_FrontFacing) {
    // Crisp front face with soft diffuse and warm bend specular
    float shade = 0.86 + 0.14 * ndl;
    float spec = (safeBend > 0.001 ? pow(safeBend, 2.2) : 0.0) * mix(0.045, 0.025, uDarkMode);
    color = texCol.rgb * shade + vec3(1.0, 0.98, 0.93) * spec;
  } else {
    // Paper back with 10.5% bleed-through + curved apex highlight
    vec3 backPaper = mix(uBackColor, texCol.rgb, 0.105);
    float shade = 0.78 + 0.22 * ndl;
    float apexSpec = (safeBend > 0.001 ? pow(safeBend, 1.55) : 0.0) * mix(0.135, 0.09, uDarkMode);
    color = backPaper * shade + vec3(1.0, 0.99, 0.96) * apexSpec;
    alpha = max(alpha, 0.94);
  }

  // Smooth edge fade out in p in [0.84, 1.0]
  float edgeFade = 1.0 - smoothstep(0.84, 1.0, uProgress);
  float outA = clamp(alpha * mask * edgeFade, 0.0, 1.0);
  gl_FragColor = vec4(color * outA, outA);
}
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(gl, vsSrc, fsSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return null;
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function buildGridGeometry(nx, ny) {
  const cols = nx + 1;
  const rows = ny + 1;
  const uvs = new Float32Array(cols * rows * 2);
  let ptr = 0;
  for (let j = 0; j < rows; j++) {
    const v = j / ny;
    for (let i = 0; i < cols; i++) {
      uvs[ptr++] = i / nx;
      uvs[ptr++] = v;
    }
  }
  const indices = new Uint16Array(nx * ny * 6);
  let idx = 0;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const a = j * cols + i;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices[idx++] = a;
      indices[idx++] = c;
      indices[idx++] = b;
      indices[idx++] = b;
      indices[idx++] = c;
      indices[idx++] = d;
    }
  }
  return { uvs, indices };
}

function createWebGLBackend(canvas) {
  const glAttrs = {
    alpha: true,
    antialias: true,
    premultipliedAlpha: true,
    preserveDrawingBuffer: true,
    depth: true,
  };
  const gl = canvas.getContext('webgl', glAttrs) || canvas.getContext('experimental-webgl', glAttrs);
  if (!gl) return null;

  const underProg = createProgram(gl, UNDER_VS, UNDER_FS);
  const curlProg = createProgram(gl, CURL_VS, CURL_FS);
  if (!underProg || !curlProg) return null;

  const quadUvs = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, quadUvs, gl.STATIC_DRAW);

  const { uvs, indices } = buildGridGeometry(GRID_X, GRID_Y);
  const meshUvBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, meshUvBuf);
  gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);

  const meshIdxBuf = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, meshIdxBuf);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

  function createTex() {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  const texActive = createTex();
  const texUnder = createTex();

  const uUnder = {
    aUv: gl.getAttribLocation(underProg, 'aUv'),
    uTex: gl.getUniformLocation(underProg, 'uTex'),
    uAspect: gl.getUniformLocation(underProg, 'uAspect'),
    uCanvasHalfW: gl.getUniformLocation(underProg, 'uCanvasHalfW'),
    uCanvasHalfH: gl.getUniformLocation(underProg, 'uCanvasHalfH'),
    uProgress: gl.getUniformLocation(underProg, 'uProgress'),
    uAlpha: gl.getUniformLocation(underProg, 'uAlpha'),
    uRadius: gl.getUniformLocation(underProg, 'uRadius'),
    uBottomRadius: gl.getUniformLocation(underProg, 'uBottomRadius'),
    uDarkMode: gl.getUniformLocation(underProg, 'uDarkMode'),
  };

  const uCurl = {
    aUv: gl.getAttribLocation(curlProg, 'aUv'),
    uTex: gl.getUniformLocation(curlProg, 'uTex'),
    uAspect: gl.getUniformLocation(curlProg, 'uAspect'),
    uProgress: gl.getUniformLocation(curlProg, 'uProgress'),
    uAlpha: gl.getUniformLocation(curlProg, 'uAlpha'),
    uRadius: gl.getUniformLocation(curlProg, 'uRadius'),
    uCanvasHalfW: gl.getUniformLocation(curlProg, 'uCanvasHalfW'),
    uCanvasHalfH: gl.getUniformLocation(curlProg, 'uCanvasHalfH'),
    uCamZ: gl.getUniformLocation(curlProg, 'uCamZ'),
    uBottomRadius: gl.getUniformLocation(curlProg, 'uBottomRadius'),
    uBackColor: gl.getUniformLocation(curlProg, 'uBackColor'),
    uDarkMode: gl.getUniformLocation(curlProg, 'uDarkMode'),
  };

  let lost = false;
  let verified = false;
  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault();
    lost = true;
  });

  function upload(tex, source) {
    if (lost || !source) return;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  return {
    engine: 'webgl',
    isLost: () => lost || gl.isContextLost(),
    setTextures(activeCanvas, underCanvas) {
      upload(texActive, activeCanvas);
      upload(texUnder, underCanvas);
    },
    render({
      canvasWidth,
      canvasHeight,
      cardWidth,
      cardHeight,
      progress,
      alpha,
      radius,
      cornerRadiusPx,
      darkMode,
    }) {
      if (lost || gl.isContextLost() || cardWidth <= 0 || cardHeight <= 0) return;
      gl.viewport(0, 0, canvasWidth, canvasHeight);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      const aspect = cardHeight / cardWidth;
      const canvasHalfW = 0.5 * (canvasWidth / cardWidth);
      const canvasHalfH = 0.5 * aspect * (canvasHeight / cardHeight);
      const bottomRadius = cornerRadiusPx / cardWidth;
      const dark = darkMode ? 1.0 : 0.0;

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      // 1. Underlying month page with dynamic crease shadow
      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(underProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.enableVertexAttribArray(uUnder.aUv);
      gl.vertexAttribPointer(uUnder.aUv, 2, gl.FLOAT, false, 0, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texUnder);
      gl.uniform1i(uUnder.uTex, 0);
      gl.uniform1f(uUnder.uAspect, aspect);
      gl.uniform1f(uUnder.uCanvasHalfW, canvasHalfW);
      gl.uniform1f(uUnder.uCanvasHalfH, canvasHalfH);
      gl.uniform1f(uUnder.uProgress, progress);
      gl.uniform1f(uUnder.uAlpha, alpha);
      gl.uniform1f(uUnder.uRadius, radius);
      gl.uniform1f(uUnder.uBottomRadius, bottomRadius);
      gl.uniform1f(uUnder.uDarkMode, dark);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // 2. 48x60 subdivided curling page mesh
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.useProgram(curlProg);
      gl.bindBuffer(gl.ARRAY_BUFFER, meshUvBuf);
      gl.enableVertexAttribArray(uCurl.aUv);
      gl.vertexAttribPointer(uCurl.aUv, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, meshIdxBuf);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texActive);
      gl.uniform1i(uCurl.uTex, 0);
      gl.uniform1f(uCurl.uAspect, aspect);
      gl.uniform1f(uCurl.uProgress, progress);
      gl.uniform1f(uCurl.uAlpha, alpha);
      gl.uniform1f(uCurl.uRadius, radius);
      gl.uniform1f(uCurl.uCanvasHalfW, canvasHalfW);
      gl.uniform1f(uCurl.uCanvasHalfH, canvasHalfH);
      gl.uniform1f(uCurl.uCamZ, 2.85);
      gl.uniform1f(uCurl.uBottomRadius, bottomRadius);
      if (darkMode) {
        gl.uniform3f(uCurl.uBackColor, 0.27, 0.37, 0.42);
      } else {
        gl.uniform3f(uCurl.uBackColor, 0.945, 0.955, 0.932);
      }
      gl.uniform1f(uCurl.uDarkMode, dark);
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);

      if (!verified && progress < 0.8 && canvasWidth >= 4 && canvasHeight >= 4) {
        verified = true;
        const px = new Uint8Array(4);
        gl.readPixels(canvasWidth >> 1, canvasHeight >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        if (gl.getError() !== gl.NO_ERROR || px[3] === 0) {
          lost = true;
          return false;
        }
      }
      return true;
    },
    dispose() {
      gl.deleteBuffer(quadBuf);
      gl.deleteBuffer(meshUvBuf);
      gl.deleteBuffer(meshIdxBuf);
      gl.deleteTexture(texActive);
      gl.deleteTexture(texUnder);
      gl.deleteProgram(underProg);
      gl.deleteProgram(curlProg);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

// ---------------------------------------------------------------------------
// 2D Canvas Automatic Fallback Backend
// ---------------------------------------------------------------------------

function roundedBottomPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.closePath();
}

function create2DBackend(canvas) {
  const ctx = canvas.getContext('2d');
  let activeImg = null;
  let underImg = null;

  return {
    engine: '2d',
    isLost: () => !ctx,
    setTextures(activeCanvas, underCanvas) {
      activeImg = activeCanvas;
      underImg = underCanvas;
    },
    render({
      canvasWidth,
      canvasHeight,
      cardWidth,
      cardHeight,
      progress,
      alpha,
      radius,
      cornerRadiusPx,
      darkMode,
    }) {
      if (!ctx || cardWidth <= 0 || cardHeight <= 0) return;
      ctx.clearRect(0, 0, canvasWidth, canvasHeight);

      const padX = (canvasWidth - cardWidth) * 0.5;
      const padY = (canvasHeight - cardHeight) * 0.5;

      // 1. Underlying page with brightness ramp + soft crease shadow
      ctx.save();
      roundedBottomPath(ctx, padX, padY, cardWidth, cardHeight, cornerRadiusPx);
      ctx.clip();
      if (underImg) {
        ctx.drawImage(underImg, padX, padY, cardWidth, cardHeight);
      }

      const creaseY = padY + cardHeight * (1 - progress);
      const tiltShift = Math.sin(alpha) * cardWidth * 0.28;
      const shadowVis = Math.min(1, progress / 0.06) * Math.min(1, Math.max(0, (1 - progress) / 0.14));

      if (shadowVis > 0.001) {
        const shadowH = Math.max(24, radius * cardHeight * 1.1);
        const grad = ctx.createLinearGradient(0, creaseY - shadowH * 0.3, 0, creaseY + shadowH);
        const darkAlpha = darkMode ? 0.42 : 0.24;
        grad.addColorStop(0, 'rgba(20, 42, 32, 0)');
        grad.addColorStop(0.32, `rgba(20, 42, 32, ${darkAlpha * shadowVis})`);
        grad.addColorStop(1, 'rgba(20, 42, 32, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(padX, creaseY - shadowH * 0.3, cardWidth, shadowH * 1.3);
      }
      ctx.restore();

      // 2. Active page (uncurled upper portion)
      const edgeFade = progress > 0.84 ? Math.max(0, (1 - progress) / 0.16) : 1;
      if (edgeFade <= 0.001) return;

      ctx.save();
      ctx.globalAlpha = edgeFade;
      roundedBottomPath(ctx, padX, padY, cardWidth, cardHeight, cornerRadiusPx);
      ctx.clip();

      ctx.beginPath();
      ctx.moveTo(padX - 10, padY - 10);
      ctx.lineTo(padX + cardWidth + 10, padY - 10);
      ctx.lineTo(padX + cardWidth + 10, creaseY - tiltShift);
      ctx.lineTo(padX - 10, creaseY + tiltShift);
      ctx.closePath();
      ctx.clip();

      if (activeImg) {
        ctx.drawImage(activeImg, padX, padY, cardWidth, cardHeight);
      }
      ctx.restore();

      // 3. Curled paper back cylinder strip
      if (progress > 0.005 && progress < 0.995) {
        const curlBand = Math.max(16, Math.min(cardHeight * 0.24, radius * cardHeight * 0.72 * Math.sin(Math.min(1, progress * 1.6) * Math.PI * 0.5)));
        ctx.save();
        ctx.globalAlpha = edgeFade;
        ctx.translate(padX + cardWidth * 0.5, creaseY);
        ctx.rotate(-alpha * 0.55);

        const grad = ctx.createLinearGradient(0, -curlBand, 0, 4);
        if (darkMode) {
          grad.addColorStop(0, '#2c424d');
          grad.addColorStop(0.35, '#59747f');
          grad.addColorStop(0.55, '#86a0a8');
          grad.addColorStop(0.85, '#435b66');
          grad.addColorStop(1, '#223640');
        } else {
          grad.addColorStop(0, '#9fb5a6');
          grad.addColorStop(0.32, '#f5f8f2');
          grad.addColorStop(0.5, '#ffffff');
          grad.addColorStop(0.82, '#d5e0d4');
          grad.addColorStop(1, '#8ea496');
        }
        ctx.fillStyle = grad;
        ctx.shadowColor = darkMode ? 'rgba(0, 10, 17, 0.5)' : 'rgba(28, 56, 40, 0.26)';
        ctx.shadowBlur = 14;
        ctx.shadowOffsetY = 5;
        ctx.beginPath();
        if (ctx.roundRect) {
          ctx.roundRect(-cardWidth * 0.51, -curlBand, cardWidth * 1.02, curlBand, [10, 10, 2, 2]);
        } else {
          ctx.rect(-cardWidth * 0.51, -curlBand, cardWidth * 1.02, curlBand);
        }
        ctx.fill();
        ctx.restore();
      }
    },
    dispose() {
      activeImg = null;
      underImg = null;
    },
  };
}

function swapToFreshCanvas(oldCanvas, onReplaceCanvas) {
  const fresh = document.createElement('canvas');
  fresh.className = oldCanvas.className;
  fresh.width = oldCanvas.width;
  fresh.height = oldCanvas.height;
  if (oldCanvas.parentNode) {
    oldCanvas.replaceWith(fresh);
  }
  onReplaceCanvas?.(fresh);
  return fresh;
}

export function createPageCurlRenderer(canvas, onReplaceCanvas) {
  let activeCanvas = canvas;
  let backend = createWebGLBackend(activeCanvas);
  if (!backend) {
    // A canvas that already tried getContext('webgl') can never create a 2D context.
    activeCanvas = swapToFreshCanvas(activeCanvas, onReplaceCanvas);
    backend = create2DBackend(activeCanvas);
  }
  let lastActiveTex = null;
  let lastUnderTex = null;

  function fallbackTo2D() {
    backend.dispose();
    activeCanvas = swapToFreshCanvas(activeCanvas, onReplaceCanvas);
    backend = create2DBackend(activeCanvas);
    if (lastActiveTex || lastUnderTex) {
      backend.setTextures(lastActiveTex, lastUnderTex);
    }
  }

  return {
    get engine() {
      return backend.engine;
    },
    setTextures(activeTex, underTex) {
      lastActiveTex = activeTex;
      lastUnderTex = underTex;
      if (backend.isLost()) fallbackTo2D();
      backend.setTextures(activeTex, underTex);
    },
    render(params) {
      if (backend.isLost()) fallbackTo2D();
      const ok = backend.render(params);
      if (ok === false && backend.engine === 'webgl') {
        fallbackTo2D();
        backend.render(params);
      }
    },
    dispose() {
      backend.dispose();
      lastActiveTex = null;
      lastUnderTex = null;
    },
  };
}

/**
 * Optional Web Audio API filtered pink noise paper sound,
 * modulated by curl velocity |v|. Used as fallback when native Tauri audio is unavailable.
 */
export function createPaperAudio() {
  let ctx = null;
  let noiseBuffer = null;

  function ensureContext() {
    if (typeof AudioContext === 'undefined') return null;
    if (!ctx) {
      ctx = new AudioContext();
      const length = Math.floor(ctx.sampleRate * 0.45);
      noiseBuffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + white * 0.029;
        b1 = 0.985 * b1 + white * 0.032;
        b2 = 0.950 * b2 + white * 0.048;
        data[i] = (b0 + b1 + b2 + white * 0.12) * 0.35;
      }
    }
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  return {
    playRustle(velocity = 2.0) {
      try {
        const audio = ensureContext();
        if (!audio || !noiseBuffer) return;
        const speed = Math.min(4, Math.max(0.4, Math.abs(velocity)));
        const src = audio.createBufferSource();
        src.buffer = noiseBuffer;

        const filter = audio.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(650 + speed * 420, audio.currentTime);
        filter.Q.setValueAtTime(1.1, audio.currentTime);

        const gain = audio.createGain();
        const peak = Math.min(0.16, 0.035 + speed * 0.03);
        const now = audio.currentTime;
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(peak, now + 0.045);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);

        src.connect(filter);
        filter.connect(gain);
        gain.connect(audio.destination);
        src.start(now);
        src.stop(now + 0.3);
      } catch {
        // Audio is purely decorative; ignore unavailable audio devices.
      }
    },
  };
}
