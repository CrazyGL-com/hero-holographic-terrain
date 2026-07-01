import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Holographic Terrain — vertex-displaced low-poly grid with barycentric
   wireframe AA.

   Physics statement
     Real geometry — a tessellated horizontal plane scaled into the scene
     and projected with perspective.  Each vertex's height comes from a
     procedural FBM noise sampled at (x, z + cameraZ), so as cameraZ
     advances the terrain visibly scrolls toward the viewer.  Fragment
     colour is a mix of:
       - dim "fill" shaded by surface normal (low-poly faceting)
       - per-fragment wireframe edge using barycentric coordinates +
         fwidth() for anti-aliasing
       - height-driven emissive boost on the highest crests
       - distance fog (Beer-Lambert: I = I0 * exp(-σd))

   Algorithm
     - Mesh: NX × NZ grid of cells, each split into 2 triangles. To get a
       clean wireframe we DUPLICATE vertices so each triangle has its own
       three vertices with bary coords (1,0,0), (0,1,0), (0,0,1). Total
       vertex count = NX * NZ * 6. NX=NZ=58 ≈ 20k verts.
     - Vertex shader: world height = FBM(worldX, worldZ + cameraZ).
     - Fragment shader: edge term = smoothstep(0, fwidth(bary)*thick, bary).
     - Distance fog blends to fogColor as the vertex's z gets larger.

   References
     - "Single-Pass Wireframe Rendering" (J. Andreas Bærentzen, ACM 2006)
       for the barycentric edge AA technique.
     - Inigo Quilez terrain shadertoys for FBM-on-grid displacement.
     - Beer-Lambert fog: mix(scene, fog, smoothstep(near, far, depth))

   Coordinate spaces
     gridPos    — per-vertex (cellX, cellZ, cellTriCorner) supplied as
                  attributes; baryCoord supplied as a 3-component attr.
     worldPos   — vec3 in world units; ground plane at y=0; camera at
                  (cosTiltX * panX, eyeY, eyeZ) looking forward (-z).
     screenNDC  — clip-space [-1, 1].
   ───────────────────────────────────────────────────────────────────────── */
const NX = 58;
const NZ = 58;
const VERT = `#version 300 es
in vec2 a_grid;        // (worldX, worldZ) for this vertex (pre-displacement)
in vec3 a_bary;        // barycentric (1,0,0)/(0,1,0)/(0,0,1)

uniform float u_time;
uniform float u_speed;
uniform float u_amp;
uniform float u_freq;
uniform vec2  u_resolution;
uniform vec2  u_input;
uniform float u_inputActive;
uniform float u_pointerTilt;
uniform float u_eyeY;     // computed in JS to stay above max crest at
                          // current amp — see SandDunes for rationale.

out vec3 v_bary;
out float v_height;
out float v_depth;     // distance from the camera, for fog

// PCG-style integer hash for noise. No fract(sin) — see skill anti-patterns.
float hash21(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}
float vNoise(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	float a = hash21(i + vec2(0.0, 0.0));
	float b = hash21(i + vec2(1.0, 0.0));
	float c = hash21(i + vec2(0.0, 1.0));
	float d = hash21(i + vec2(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p) {
	float v = 0.0, a = 0.55;
	for (int i = 0; i < 5; i++) {
		v += a * vNoise(p);
		p = p * 2.07 + vec2(13.1, -7.7);
		a *= 0.5;
	}
	return v;
}

// Perspective projection. World convention: +Z is FORWARD (away from
// viewer). Camera sits at (panX, eyeY, 0) looking down +Z. Points in
// front of the camera have world.z > eye.z; we project with
// fovScale ≈ 1/tan(fov/2) ≈ 1.4 for a ~70° FOV.
vec4 project(vec3 worldP, vec3 eye) {
	float fwd = worldP.z - eye.z;
	if (fwd < 0.08) fwd = 0.08;          // near plane guard, no NaN
	float fovScale = 1.4;
	float aspect = u_resolution.x / u_resolution.y;
	float xNDC = (worldP.x - eye.x) * fovScale / (fwd * aspect);
	float yNDC = (worldP.y - eye.y) * fovScale / fwd;
	float zNDC = clamp((fwd - 0.08) / 60.0 - 0.5, -0.999, 0.999);
	return vec4(xNDC, yNDC, zNDC, 1.0);
}

void main() {
	float cameraZ = u_time * u_speed * 4.0;
	float panX = (u_inputActive > 0.5 ? (u_input.x - 0.5) * 2.0 : 0.0) * u_pointerTilt * 1.6;

	// World position of this vertex.  The grid lays out (x, z); we offset
	// z by cameraZ so the terrain scrolls toward the camera each frame.
	vec2 wxz = vec2(a_grid.x, a_grid.y + cameraZ);
	float hRaw = (fbm(wxz * u_freq * 0.18) - 0.5) * 2.0 * u_amp;
	// Asymmetric soft cap on POSITIVE h: peaks saturate smoothly toward
	// (eyeY - 0.10) so they can never reach the camera. Valleys
	// (negative h) pass through unchanged — going down is always safe
	// and gives the field its low/high contrast. tanh gives the cap a
	// continuous derivative, so the surface lighting stays smooth.
	float ceilH = max(0.05, u_eyeY - 0.10);
	float h = (hRaw > 0.0) ? ceilH * tanh(hRaw / ceilH) : hRaw;

	vec3 world = vec3(a_grid.x, h, a_grid.y);

	// Camera sits behind the terrain start. eyeY is computed in JS based
	// on amplitude so the camera always stays ABOVE the highest possible
	// crest — without this, increasing amplitude pushed peaks through
	// the camera horizon and they wrapped to the top of the frame.
	vec3 eye = vec3(panX, u_eyeY, 0.0);
	gl_Position = project(world, eye);

	v_bary = a_bary;
	v_height = h;
	v_depth = world.z - eye.z;
}`;
const FRAG = `#version 300 es
precision highp float;

in vec3 v_bary;
in float v_height;
in float v_depth;
out vec4 outColor;

uniform vec3  u_lineColor;
uniform vec3  u_fillColor;
uniform vec3  u_peakColor;
uniform vec3  u_fogColor;
uniform float u_lineThickness;
uniform float u_fillIntensity;
uniform float u_peakIntensity;
uniform float u_amp;
uniform float u_fogDensity;

void main() {
	// Distance to nearest edge in barycentric space — anti-aliased via fwidth.
	vec3 d = fwidth(v_bary);
	vec3 edges = smoothstep(d * (u_lineThickness * 0.0), d * u_lineThickness, v_bary);
	float wire = 1.0 - min(min(edges.x, edges.y), edges.z);

	// Height-driven emissive on peaks.
	float peakT = smoothstep(0.05, max(0.05, u_amp * 0.95), v_height);

	// Base fill — dark, slight gradient toward peakColor on tops.
	vec3 fill = mix(u_fillColor, u_peakColor * 0.6, peakT * 0.6) * u_fillIntensity;

	// Wireframe pass — line colour gets a peak boost too.
	vec3 line = mix(u_lineColor, u_peakColor, peakT * 0.7);
	line *= 1.0 + peakT * u_peakIntensity * 0.6;

	vec3 col = mix(fill, line, wire);

	// Distance fog — Beer-Lambert flavour: density grows with depth.
	float fog = 1.0 - exp(-pow(max(0.0, v_depth - 4.0) * 0.16 * u_fogDensity, 1.4));
	col = mix(col, u_fogColor, clamp(fog, 0.0, 0.97));

	outColor = vec4(col, 1.0);
}`;
function parseHex(hex) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(s);
        console.error('[holographic-terrain] compile failed:', err);
        gl.deleteShader(s);
        throw new Error(err || 'compile failed');
    }
    return s;
}
// Build a duplicated-vertex grid mesh: each cell becomes 2 triangles, each
// triangle's 3 verts get distinct barycentric attributes (1,0,0)/(0,1,0)/
// (0,0,1) so the fragment shader can compute distance-to-edge cleanly.
function buildGrid() {
    const verts = []; // (worldX, worldZ)
    const barys = []; // (b0, b1, b2)
    const halfX = 7; // world-space half extent in x
    const startZ = 0.4; // closest world z (just in front of camera)
    const farZ = 32.0; // far horizon — fog hides the cut-off
    for (let cx = 0; cx < NX; cx++) {
        for (let cz = 0; cz < NZ; cz++) {
            const x0 = -halfX + (cx / NX) * halfX * 2;
            const x1 = -halfX + ((cx + 1) / NX) * halfX * 2;
            // Use a non-linear z so cells get larger toward the horizon —
            // keeps a roughly constant on-screen size.
            const t0 = cz / NZ;
            const t1 = (cz + 1) / NZ;
            const z0 = startZ + (farZ - startZ) * (t0 * t0);
            const z1 = startZ + (farZ - startZ) * (t1 * t1);
            // Triangle 1: (x0,z0) (x1,z0) (x0,z1)
            verts.push(x0, z0);
            barys.push(1, 0, 0);
            verts.push(x1, z0);
            barys.push(0, 1, 0);
            verts.push(x0, z1);
            barys.push(0, 0, 1);
            // Triangle 2: (x1,z0) (x1,z1) (x0,z1)
            verts.push(x1, z0);
            barys.push(1, 0, 0);
            verts.push(x1, z1);
            barys.push(0, 1, 0);
            verts.push(x0, z1);
            barys.push(0, 0, 1);
        }
    }
    return {
        grid: new Float32Array(verts),
        bary: new Float32Array(barys),
        count: verts.length / 2,
    };
}
function HolographicTerrainHero(props) {
    const { size, input, reducedMotion, backgroundColor = '#04030a', lineColor = '#5cf2ff', fillColor = '#06091a', peakColor = '#ff7ad6', fogColor = '#020208', lineThickness = 1.2, fillIntensity = 0.55, peakIntensity = 1.4, amplitude = 0.55, frequency = 0.55, speed = 0.6, fogDensity = 1, pointerTilt = 0.3, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    const meshRef = React.useRef(null);
    // Init GL + program + mesh in a single effect so attribute locations
    // match the freshly-compiled program.
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const gl = canvas.getContext('webgl2', { antialias: true, alpha: false });
        if (!gl)
            return;
        glRef.current = gl;
        try {
            const program = gl.createProgram();
            gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
                console.error('[holographic-terrain] link failed:', gl.getProgramInfoLog(program));
                throw new Error('link');
            }
            programRef.current = program;
            gl.useProgram(program);
            const { grid, bary, count } = buildGrid();
            const vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            const gridBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, gridBuf);
            gl.bufferData(gl.ARRAY_BUFFER, grid, gl.STATIC_DRAW);
            const aGrid = gl.getAttribLocation(program, 'a_grid');
            gl.enableVertexAttribArray(aGrid);
            gl.vertexAttribPointer(aGrid, 2, gl.FLOAT, false, 0, 0);
            const baryBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, baryBuf);
            gl.bufferData(gl.ARRAY_BUFFER, bary, gl.STATIC_DRAW);
            const aBary = gl.getAttribLocation(program, 'a_bary');
            gl.enableVertexAttribArray(aBary);
            gl.vertexAttribPointer(aBary, 3, gl.FLOAT, false, 0, 0);
            gl.bindVertexArray(null);
            meshRef.current = { vao, count };
            for (const name of [
                'u_time', 'u_speed', 'u_amp', 'u_freq', 'u_resolution',
                'u_input', 'u_inputActive', 'u_pointerTilt', 'u_eyeY',
                'u_lineColor', 'u_fillColor', 'u_peakColor', 'u_fogColor',
                'u_lineThickness', 'u_fillIntensity', 'u_peakIntensity',
                'u_fogDensity',
            ]) {
                uRef.current[name] = gl.getUniformLocation(program, name);
            }
        }
        catch {
            /* fall through */
        }
    }, []);
    React.useEffect(() => {
        const canvas = canvasRef.current;
        const gl = glRef.current;
        if (!canvas || !gl)
            return;
        const dpr = Math.min(size.dpr, 2);
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (canvas.width !== w)
            canvas.width = w;
        if (canvas.height !== h)
            canvas.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    const effSpeed = reducedMotion ? 0 : speed;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current;
        const program = programRef.current;
        const canvas = canvasRef.current;
        const mesh = meshRef.current;
        if (!gl || !program || !canvas || !mesh)
            return;
        const u = uRef.current;
        const [bgR, bgG, bgB] = parseHex(backgroundColor);
        const [lR, lG, lB] = parseHex(lineColor);
        const [fR, fG, fB] = parseHex(fillColor);
        const [pR, pG, pB] = parseHex(peakColor);
        const [fogR, fogG, fogB] = parseHex(fogColor);
        gl.clearColor(bgR, bgG, bgB, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(program);
        gl.bindVertexArray(mesh.vao);
        gl.uniform1f(u.u_time, elapsed);
        gl.uniform1f(u.u_speed, effSpeed);
        gl.uniform1f(u.u_amp, amplitude);
        gl.uniform1f(u.u_freq, frequency);
        // eyeY rises with amp at HALF the rate of the raw amplitude so
        // the camera doesn't lift dramatically when the user pushes the
        // slider — the terrain still reads as low and present rather
        // than a tiny ridge below a high-altitude camera. The shader
        // soft-caps positive h to stay below this eye height, so the
        // "camera always above the plane" guarantee is preserved.
        const eyeY = Math.max(0.55, amplitude * 0.5 + 0.40);
        gl.uniform1f(u.u_eyeY, eyeY);
        gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
        gl.uniform2f(u.u_input, input.x, input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        gl.uniform1f(u.u_pointerTilt, pointerTilt);
        gl.uniform3f(u.u_lineColor, lR, lG, lB);
        gl.uniform3f(u.u_fillColor, fR, fG, fB);
        gl.uniform3f(u.u_peakColor, pR, pG, pB);
        gl.uniform3f(u.u_fogColor, fogR, fogG, fogB);
        gl.uniform1f(u.u_lineThickness, lineThickness);
        gl.uniform1f(u.u_fillIntensity, fillIntensity);
        gl.uniform1f(u.u_peakIntensity, peakIntensity);
        gl.uniform1f(u.u_fogDensity, fogDensity);
        gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
        gl.bindVertexArray(null);
    });
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { background: backgroundColor }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-terrain-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { children: content.node })] }));
}
export default function HolographicTerrain(props) {
    return _jsx(CrazyGLWrapper, { hero: HolographicTerrainHero, metadata: metadata, ...props });
}
export { metadata };
