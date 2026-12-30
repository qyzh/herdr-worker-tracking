import { runHerdr } from "./herdr.js";
import { herdrBin } from "./paths.js";

const args = [
  "plugin",
  "pane",
  "open",
  "--plugin",
  "herdr-worker-tracking",
  "--entrypoint",
  "dashboard",
  "--placement",
  "popup",
  "--focus",
];

try {
  const out = await runHerdr(args, { timeout: 15_000 });
  if (out.trim()) process.stdout.write(out);
} catch (err) {
  console.error(
    `failed to open Worker Tracking dashboard via ${herdrBin()}: ${
      err instanceof Error ? err.message : String(err)
    }`
  );
  process.exit(1);
}
