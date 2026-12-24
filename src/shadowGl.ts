import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import { EARTH_RADIUS_M } from "./projection";
import type { ShadeRange, ShadowMesh } from "./shadowMesh";

/**
 * A MapLibre layer that merges overlapping shadows on the graphics card:
 * it draws the triangles into a texture, keeping the darkest shade at each pixel
 * (`MAX` blending), then draws that texture over the map once.
 * During a pan the map can slide across this texture without redrawing all the triangles.
 */

/**
 * Below this zoom, roofs are left clear: the base map hardly draws buildings there,
 * and roofs in the color of shade would hide which streets are in it.
 */
const MIN_ROOF_ZOOM = 14;

/** The shadows' color, `#1b2a4e`. */
const COLOR = [0x1b / 255, 0x2a / 255, 0x4e / 255] as const;

const MESH_VERTEX = `#version 300 es
uniform mat4 u_matrix;
in vec2 a_position;
void main() {
  gl_Position = u_matrix * vec4(a_position, 0.0, 1.0);
}`;

const MESH_FRAGMENT = `#version 300 es
precision mediump float;
uniform float u_shade;
out vec4 color;
void main() {
  color = vec4(u_shade, 0.0, 0.0, 1.0);
}`;

/** One triangle that covers the screen. */
const SCREEN_VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID & 1) << 2), float((gl_VertexID & 2) << 1));
  gl_Position = vec4(corner - 1.0, 0.0, 1.0);
}`;

const SCREEN_FRAGMENT = `#version 300 es
precision highp float;
uniform mediump sampler2D u_shades;
uniform vec2 u_offset;
uniform vec4 u_color;
out vec4 color;
void main() {
  vec2 texel = 1.0 / vec2(textureSize(u_shades, 0));
  vec2 uv = (gl_FragCoord.xy + u_offset) * texel;
  // Soften the stair steps along diagonal walls without blurring a whole sidewalk.
  vec2 d = texel * 0.3;
  float shade = texture(u_shades, uv + d).r + texture(u_shades, uv - d).r
              + texture(u_shades, uv + vec2(d.x, -d.y)).r + texture(u_shades, uv + vec2(-d.x, d.y)).r;
  color = u_color * (0.25 * shade);
}`;

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const made = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type);
    if (shader === null) {
      throw new Error("couldn't create a shader");
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(made, shader);
    // Freed along with the program.
    gl.deleteShader(shader);
  }
  gl.bindAttribLocation(made, 0, "a_position");
  gl.linkProgram(made);
  if (gl.getProgramParameter(made, gl.LINK_STATUS) !== true && !gl.isContextLost()) {
    throw new Error(`couldn't link the shadow shaders: ${gl.getProgramInfoLog(made) ?? ""}`);
  }
  return made;
}

/**
 * The matrix from a mesh's positions to the screen: `main`, from Web Mercator's unit square,
 * after moving and scaling the positions into that square.
 * Worked out in doubles, since the square in single precision is only good to a few meters.
 */
export function meshMatrix(main: ArrayLike<number>, refLng: number, refLat: number): Float32Array<ArrayBuffer> {
  const lat = (refLat * Math.PI) / 180;
  const x = refLng / 360 + 0.5;
  const y = 0.5 - Math.log(Math.tan(Math.PI / 4 + lat / 2)) / (2 * Math.PI);
  const scale = 1 / (2 * Math.PI * EARTH_RADIUS_M * Math.cos(lat));
  const matrix = new Float32Array(16);
  for (let row = 0; row < 4; row++) {
    const alongX = main[row] ?? 0;
    const alongY = main[4 + row] ?? 0;
    matrix[row] = alongX * scale;
    // The square's y grows southward.
    matrix[4 + row] = -alongY * scale;
    matrix[8 + row] = main[8 + row] ?? 0;
    matrix[12 + row] = alongX * x + alongY * y + (main[12 + row] ?? 0);
  }
  return matrix;
}

/** A mesh's projection into the drawing buffer, in device pixels. */
interface View {
  matrix: Float32Array;
  zoom: number;
  width: number;
  height: number;
}

/** Match the mesh's 10% margin where the graphics card supports it. */
export function texturePadding(size: number, limit: number): number {
  return Math.max(0, Math.floor(Math.min(size / 10, (limit - size) / 2)));
}

/**
 * Where to sample the bottom left of the screen in the original texture.
 * All vertices have z = 0. A pure pan changes only the x and y translations
 * and has a constant perspective divisor w, so every pixel moves the same amount.
 * Redraw at rest for crisp edges after a fractional shift.
 */
export function panOffset(last: View, view: View, padX: number, padY: number, moving: boolean): [number, number] | null {
  const { matrix, zoom, width, height } = view;
  const w = matrix[15] ?? 0;
  if (width !== last.width || height !== last.height || zoom !== last.zoom
    || w <= 0 || matrix[3] !== 0 || matrix[7] !== 0
    || !last.matrix.every((value, i) => (i >= 8 && i <= 13) || value === matrix[i])) {
    return null;
  }
  const dx = ((last.matrix[12] ?? 0) - (matrix[12] ?? 0)) * width / (2 * w);
  const dy = ((last.matrix[13] ?? 0) - (matrix[13] ?? 0)) * height / (2 * w);
  if (Math.abs(dx) > padX || Math.abs(dy) > padY || (!moving && (dx !== 0 || dy !== 0))) {
    return null;
  }
  return [padX + dx, padY + dy];
}

/** What the layer keeps on the graphics card. */
interface Resources {
  mesh: { program: WebGLProgram; matrix: WebGLUniformLocation | null; shade: WebGLUniformLocation | null };
  screen: {
    program: WebGLProgram;
    shades: WebGLUniformLocation | null;
    color: WebGLUniformLocation | null;
    offset: WebGLUniformLocation | null;
  };
  vertexArray: WebGLVertexArrayObject;
  emptyArray: WebGLVertexArrayObject;
  positions: WebGLBuffer;
  indices: WebGLBuffer;
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
}

export class ShadowGlLayer implements CustomLayerInterface {
  readonly type = "custom";
  readonly renderingMode = "2d";
  private map: MapLibreMap | null = null;
  private resources: Resources | null = null;
  /** The mesh on the graphics card, without its arrays. */
  private drawn: { refLng: number; refLat: number; ranges: readonly ShadeRange[] } | null = null;
  /** A mesh to put there at the next frame. */
  private next: ShadowMesh | null = null;
  private width = 0;
  private height = 0;
  private textureLimit = 0;
  private offset: [number, number] = [0, 0];
  /** The view the texture was last drawn for, or null when it must be drawn again. */
  private lastView: View | null = null;

  /** `opacity` is that of full shade. */
  constructor(readonly id: string, private readonly opacity: number) {}

  /** Show these shadows, or none. */
  setMesh(mesh: ShadowMesh | null): void {
    if (mesh === null && this.next === null && this.drawn === null) {
      return;
    }
    this.next = mesh;
    this.drawn = null;
    this.map?.triggerRepaint();
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    const mesh = program(gl, MESH_VERTEX, MESH_FRAGMENT);
    const screen = program(gl, SCREEN_VERTEX, SCREEN_FRAGMENT);
    const vertexArray = gl.createVertexArray();
    const positions = gl.createBuffer();
    const indices = gl.createBuffer();
    gl.bindVertexArray(vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, positions);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bindVertexArray(null);
    this.resources = {
      mesh: { program: mesh, matrix: gl.getUniformLocation(mesh, "u_matrix"), shade: gl.getUniformLocation(mesh, "u_shade") },
      screen: {
        program: screen,
        shades: gl.getUniformLocation(screen, "u_shades"),
        color: gl.getUniformLocation(screen, "u_color"),
        offset: gl.getUniformLocation(screen, "u_offset"),
      },
      vertexArray,
      emptyArray: gl.createVertexArray(),
      positions,
      indices,
      texture: gl.createTexture(),
      framebuffer: gl.createFramebuffer(),
    };
    this.width = 0;
    this.height = 0;
    const viewport: unknown = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    this.textureLimit = viewport instanceof Int32Array ? Math.min(Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)), ...viewport) : 0;
    this.lastView = null;
  }

  onRemove(_map: MapLibreMap, gl: WebGL2RenderingContext): void {
    const { resources } = this;
    if (resources !== null) {
      gl.deleteProgram(resources.mesh.program);
      gl.deleteProgram(resources.screen.program);
      gl.deleteVertexArray(resources.vertexArray);
      gl.deleteVertexArray(resources.emptyArray);
      gl.deleteBuffer(resources.positions);
      gl.deleteBuffer(resources.indices);
      gl.deleteTexture(resources.texture);
      gl.deleteFramebuffer(resources.framebuffer);
    }
    this.resources = null;
    this.drawn = null;
    this.map = null;
  }

  prerender(gl: WebGL2RenderingContext, input: CustomRenderMethodInput): void {
    const { resources } = this;
    if (resources === null) {
      return;
    }
    this.upload(gl, resources);
    const { drawn } = this;
    if (drawn === null) {
      return;
    }
    const matrix = meshMatrix(input.defaultProjectionData.mainMatrix, drawn.refLng, drawn.refLat);
    const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
    const view = { matrix, zoom: this.map?.getZoom() ?? 0, width, height };
    const padX = texturePadding(width, this.textureLimit);
    const padY = texturePadding(height, this.textureLimit);
    if (this.lastView !== null) {
      const offset = panOffset(this.lastView, view, padX, padY, this.map?.isMoving() ?? false);
      if (offset !== null) {
        this.offset = offset;
        return;
      }
    }
    this.offset = [padX, padY];
    const textureWidth = width + 2 * padX;
    const textureHeight = height + 2 * padY;
    const resized = textureWidth !== this.width || textureHeight !== this.height;
    if (resized) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, resources.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, textureWidth, textureHeight, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.width = textureWidth;
      this.height = textureHeight;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, resources.framebuffer);
    if (resized) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, resources.texture, 0);
    }
    gl.viewport(0, 0, textureWidth, textureHeight);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.MAX);
    gl.useProgram(resources.mesh.program);
    // Fit the original screen inside the padded viewport, keeping its pixel scale.
    const padded = matrix.slice();
    for (let i = 0; i < 16; i += 4) {
      padded[i] = (matrix[i] ?? 0) * width / textureWidth;
      padded[i + 1] = (matrix[i + 1] ?? 0) * height / textureHeight;
    }
    gl.uniformMatrix4fv(resources.mesh.matrix, false, padded);
    gl.bindVertexArray(resources.vertexArray);
    for (const { shade, start, count, replaces } of drawn.ranges) {
      if (replaces) {
        gl.disable(gl.BLEND);
      } else {
        gl.enable(gl.BLEND);
      }
      gl.uniform1f(resources.mesh.shade, shade);
      gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 4 * start);
    }
    gl.blendEquation(gl.FUNC_ADD);
    if (view.zoom < MIN_ROOF_ZOOM) {
      gl.disable(gl.BLEND);
      gl.uniform1f(resources.mesh.shade, 0);
      for (const { roofs, start, count } of drawn.ranges) {
        if (roofs) {
          gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 4 * start);
        }
      }
      gl.enable(gl.BLEND);
    }
    gl.bindVertexArray(null);
    this.lastView = view;
  }

  render(gl: WebGL2RenderingContext): void {
    const { resources, opacity } = this;
    if (resources === null || this.drawn === null) {
      return;
    }
    gl.useProgram(resources.screen.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, resources.texture);
    gl.uniform1i(resources.screen.shades, 0);
    gl.uniform2f(resources.screen.offset, ...this.offset);
    // Premultiplied, as MapLibre's blending expects.
    gl.uniform4f(resources.screen.color, COLOR[0] * opacity, COLOR[1] * opacity, COLOR[2] * opacity, opacity);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(resources.emptyArray);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  }

  /** Move a new mesh to the graphics card, and let go of the arrays. */
  private upload(gl: WebGL2RenderingContext, resources: Resources): void {
    const { next } = this;
    if (next === null) {
      return;
    }
    gl.bindVertexArray(resources.vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, resources.positions);
    gl.bufferData(gl.ARRAY_BUFFER, next.positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, resources.indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, next.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.drawn = { refLng: next.refLng, refLat: next.refLat, ranges: next.ranges };
    this.next = null;
    this.lastView = null;
  }
}
