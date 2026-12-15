import { fetchEfficiency, type FleetEfficiencySummary } from "./api";
import { celsius, pct, watts } from "./format";
import fragmentSource from "./pulse-test1.glsl?raw";

const vertexSource = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

function shader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const compiled = gl.createShader(type);
  if (compiled === null) return null;
  gl.shaderSource(compiled, source);
  gl.compileShader(compiled);
  if (gl.getShaderParameter(compiled, gl.COMPILE_STATUS) === true) return compiled;
  gl.deleteShader(compiled);
  return null;
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const vertex = shader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = shader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram() as WebGLProgram | null;
  if (vertex === null || fragment === null || program === null) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function drawBackground(canvas: HTMLCanvasElement): void {
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false });
  if (gl === null) return;
  const program = createProgram(gl);
  if (program === null) return;
  gl.useProgram(program);
  const resolution = gl.getUniformLocation(program, "u_resolution");
  const time = gl.getUniformLocation(program, "u_time");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const started = performance.now();
  let frame = 0;
  let rendered = false;
  let cssWidth = canvas.clientWidth;
  let cssHeight = canvas.clientHeight;

  const draw = (now: number): void => {
    const scale = Math.min(1, 1440 / Math.max(1, cssWidth, cssHeight));
    const width = Math.max(1, Math.round(cssWidth * scale));
    const height = Math.max(1, Math.round(cssHeight * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform2f(resolution, width, height);
    gl.uniform1f(time, motion.matches ? 0 : (now - started) / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!rendered) {
      canvas.dataset["rendered"] = "";
      rendered = true;
    }
    if (!motion.matches) frame = requestAnimationFrame(draw);
  };

  const refresh = (): void => {
    cancelAnimationFrame(frame);
    if (!document.hidden && !gl.isContextLost()) draw(performance.now());
  };

  const resizeObserver = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect;
    cssWidth = rect !== undefined ? rect.width : canvas.clientWidth;
    cssHeight = rect !== undefined ? rect.height : canvas.clientHeight;
    refresh();
  });
  resizeObserver.observe(canvas);

  const onContextLost = (event: Event): void => {
    event.preventDefault();
    cancelAnimationFrame(frame);
    rendered = false;
    delete canvas.dataset["rendered"];
  };

  const onPageHide = (): void => {
    cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    canvas.removeEventListener("webglcontextlost", onContextLost);
    document.removeEventListener("visibilitychange", refresh);
    motion.removeEventListener("change", refresh);
    window.removeEventListener("pagehide", onPageHide);
  };

  canvas.addEventListener("webglcontextlost", onContextLost);
  document.addEventListener("visibilitychange", refresh);
  motion.addEventListener("change", refresh);
  window.addEventListener("pagehide", onPageHide);
  refresh();
}

const PROFILE_LABELS: Readonly<Record<string, string>> = {
  eco: "Eco",
  balanced: "Balanced",
  performance: "Performance",
  custom: "Custom",
  unmanaged: "Unmanaged",
};

function efficiencyHeadline(summary: FleetEfficiencySummary): string {
  const parts: string[] = [];
  if (summary.total_chassis_power_w !== null && summary.total_chassis_power_w !== undefined) {
    parts.push(`${watts(summary.total_chassis_power_w)} wall`);
  }
  parts.push(`${watts(summary.total_cpu_power_w)} CPU`);
  const reduction = summary.avg_tdp_reduction_pct;
  if (reduction !== null && reduction !== undefined && reduction > 0) {
    parts.push(`-${pct(reduction)} TDP`);
  }
  return parts.join(" · ");
}

function efficiencyDetail(summary: FleetEfficiencySummary): string {
  const parts: string[] = [];
  if (
    summary.watts_saved_w !== null &&
    summary.watts_saved_w !== undefined &&
    summary.watts_saved_w > 0
  ) {
    parts.push(`${watts(summary.watts_saved_w)} under baseline TDP`);
  }
  if (summary.circuit_headroom_pct !== null && summary.circuit_headroom_pct !== undefined) {
    parts.push(`${String(Math.round(summary.circuit_headroom_pct))}% circuit headroom`);
  }
  if (summary.avg_peak_cpu_temp_c !== null && summary.avg_peak_cpu_temp_c !== undefined) {
    parts.push(`${celsius(summary.avg_peak_cpu_temp_c)} avg peak`);
  }
  const profileEntries = Object.entries(summary.profiles ?? {})
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${String(count)} ${PROFILE_LABELS[name] ?? name}`);
  const hostSuffix = profileEntries.length > 0 ? ` (${profileEntries.join(", ")})` : "";
  parts.push(
    `${String(summary.reporting_hosts)} ${summary.reporting_hosts === 1 ? "host" : "hosts"}${hostSuffix}`,
  );
  return parts.join(" · ");
}

export function formatEfficiencyReadout(
  summary: FleetEfficiencySummary,
): { readonly headline: string; readonly detail: string } | null {
  if (summary.reporting_hosts <= 0) return null;
  return {
    headline: efficiencyHeadline(summary),
    detail: efficiencyDetail(summary),
  };
}

export function applyEfficiencyReadout(
  section: HTMLElement,
  summary: FleetEfficiencySummary,
): boolean {
  const formatted = formatEfficiencyReadout(summary);
  if (formatted === null) {
    section.hidden = true;
    return false;
  }
  const headline = section.querySelector("[data-efficiency-headline]");
  const detail = section.querySelector("[data-efficiency-detail]");
  if (headline !== null) headline.textContent = formatted.headline;
  if (detail !== null) detail.textContent = formatted.detail;
  section.hidden = false;
  return true;
}

async function loadEfficiencyReadout(section: HTMLElement): Promise<void> {
  const controller = new AbortController();
  const onPageHide = (): void => {
    controller.abort();
  };
  window.addEventListener("pagehide", onPageHide, { once: true });
  try {
    const summary = await fetchEfficiency(controller.signal);
    if (!controller.signal.aborted) applyEfficiencyReadout(section, summary);
  } catch {
    // Public landing page degrades silently when efficiency telemetry is unavailable.
    section.hidden = true;
  } finally {
    window.removeEventListener("pagehide", onPageHide);
  }
}

const background = document.querySelector("canvas");
if (background instanceof HTMLCanvasElement) drawBackground(background);

const efficiencySection = document.querySelector("[data-efficiency]");
if (efficiencySection instanceof HTMLElement) {
  void loadEfficiencyReadout(efficiencySection);
}
