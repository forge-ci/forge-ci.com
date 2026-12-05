// Estimate how many CPUs this container may really use.
//
// A build container sees every CPU of its machine, and a quota it cannot read may give it far
// fewer. Run one CPU loop alone, then as many at once as Playwright starts workers (half of
// the visible CPUs). Loops that share too few CPUs take longer by the factor that is missing.
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";

const LOOP =
  "const s=performance.now();let x=0;for(let i=0;i<1e8;i++)x+=i%7;console.log(performance.now()-s)";

function loop() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", LOOP], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("error", reject);
    child.on("exit", () => {
      resolve(Number(output));
    });
  });
}

const visible = availableParallelism();
const workers = Math.max(1, Math.floor(visible / 2));
const alone = await loop();
const together = (await Promise.all(Array.from({ length: workers }, loop))).sort((a, b) => a - b);
const median = together[Math.floor(workers / 2)];
const usable = Math.min(workers, (workers * alone) / median);
console.log(
  `about ${usable.toFixed(1)} of ${String(visible)} visible ` +
    `(${String(workers)} CPU loops at once ran ${(median / alone).toFixed(1)} times slower than one)`,
);
