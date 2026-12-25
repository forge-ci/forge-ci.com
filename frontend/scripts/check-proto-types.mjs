import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schemaDir = path.resolve(frontendDir, "../schemas");
const generatedPath = path.resolve(frontendDir, "src/generated/telemetry_pb.ts");
const binPath = path.resolve(frontendDir, "node_modules/.bin/buf");

// Generate into a scratch directory: the template's `out` is relative to `--output`.
const scratch = mkdtempSync(path.join(tmpdir(), "forge-proto-"));
let expected;
try {
  execFileSync(
    binPath,
    ["generate", schemaDir, "--template", "buf.gen.yaml", "--output", scratch],
    {
      cwd: frontendDir,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  expected = readFileSync(path.join(scratch, "src/generated/telemetry_pb.ts"), "utf8");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

let actual = "";
try {
  actual = readFileSync(generatedPath, "utf8");
} catch {
  // A missing file is reported as out of sync below.
}

if (actual !== expected) {
  console.error(
    "frontend/src/generated/telemetry_pb.ts is out of sync with schemas/telemetry.proto.\n" +
      "Run: cd frontend && npm run gen:proto-types",
  );
  process.exit(1);
}
