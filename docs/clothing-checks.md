# Checking clothing during movement

Run the viewer with the generated human pack. Use the viewer URL printed by Vite. From `apps/viewer`, after approval for the slow checks, run the following commands.

```sh
node scripts/clipping-gate.mjs http://localhost:5173/
node scripts/cloth-motion.mjs http://localhost:5173/
node scripts/cloth-motion.mjs 'http://localhost:5173/?webgpu-gl'
node scripts/smoke.mjs http://localhost:5173/ screenshots
```

Set `CHROMIUM_PATH` to an installed Chromium executable if needed. The WebGPU material graph can run through the WebGL backend using the third command. A hardware WebGPU run still needs a compatible device.

- The gate measures individual crossings on both body bases at fixed poses with sway off. Use `BODIES=f OUTFITS=med-archer POSES=sit:0.5,crouch:0.5` for a quick reproduction. Run the entire matrix before using `--update`. Filtered or diagnostic runs cannot update limits. The two-vertex rounding tolerance never adds to a stored limit.
- The motion check exercises 120 live animation steps, including sway, then changes outfits. It checks that leg clearance follows the pose and resets with the outfit. It does not count intersections or time the GPU.
- Inspect the three clothed `lod-*.png` images together, especially at the shirt, waistband, socks and shoes. The Crowd mesh uses simplified triangles, so the full-detail crossing count cannot detect all its problems.

## How clearance works

Measure fitted layers under the first loose layer when the wardrobe or shape changes. Weight and distance filters reject unrelated mesh parts. The existing capsules follow the posed joints. The thigh radius interpolates between standing and raised estimates, and the start moves down to keep the larger soft contact region away from belts. This is a bounded approximation. A thick coat, an opening at the hem and buckled footwear can still need separate inspection. The measurements are shared by generated humans and MetaHumans. The commands above exercise the generated pack.
