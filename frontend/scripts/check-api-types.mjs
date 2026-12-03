import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const schemaPath = path.resolve(frontendDir, "../schemas/openapi.v1.json");
const generatedPath = path.resolve(frontendDir, "src/generated/api-types.ts");
const binPath = path.resolve(frontendDir, "node_modules/.bin/openapi-typescript");

const expected = execFileSync(binPath, [schemaPath], {
  cwd: frontendDir,
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});
const actual = readFileSync(generatedPath, "utf8");

if (actual !== expected) {
  console.error(
    "frontend/src/generated/api-types.ts is out of sync with schemas/openapi.v1.json.\n" +
      "Run: cd frontend && npm run gen:api-types",
  );
  process.exit(1);
}
