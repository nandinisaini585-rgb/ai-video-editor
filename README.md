# Cutroom — AI Video Studio

A local-first browser video editor built with React, Vite and FFmpeg.wasm.

## What it does

- Import multiple local video files and arrange/reorder them on a simple timeline.
- Non-destructive in/out trimming and clip removal.
- Smart Scan flags long low-energy audio sections, very dark frames and unusually static stretches for review. Suggestions are never applied automatically.
- Colour looks: Natural, Cinematic, Vivid, Warm, Matte and Mono.
- Landscape (16:9), portrait (9:16) and square (1:1) output framing.
- Optional short fades at clip boundaries.
- Add text overlays, choose a soundtrack, and balance original/music audio.
- Render an MP4 in the browser with FFmpeg WebAssembly.

## Run locally

Requirements: Node.js 18+ and npm.

~~~bash
npm install
npm run dev
~~~

Open the local URL printed by Vite. For production:

~~~bash
npm run build
npm run preview
~~~

## Browser requirements

- Use a modern desktop browser.
- FFmpeg.wasm is loaded from the unpkg CDN when you first export; internet access is required for that first load.
- Vite development server includes the cross-origin isolation headers required by FFmpeg.wasm. For production, serve the app with Cross-Origin-Opener-Policy set to same-origin and Cross-Origin-Embedder-Policy set to require-corp.
- Large video files can consume substantial browser memory. Start with short clips when testing.

## Smart Scan: what it can and cannot infer

The built-in scan uses browser-side signal checks. It can flag sustained low audio energy, very dark/black sampled frames and low visual change across sampled frames. It does not understand story context, semantic relevance, facial expressions or whether a shot is useful to your narrative. A static interview shot may be intentional. Review every suggestion before applying it.

For semantic scene selection, connect a dedicated vision model/service and add a user-controlled review step. Do not send private footage to an external service without explicit consent.

## Export notes

The export pipeline normalizes clips to 30 FPS and the selected canvas dimensions, applies the selected colour look, trims each clip, joins the clips, burns in caption overlays, and optionally mixes a looping music track. Export is processed locally in the browser.

The first version uses clean cuts or short fade-in/fade-out treatments per clip rather than complex multi-layer motion graphics. Source files are not modified.

## Privacy

Video and audio files are read in the browser and are not uploaded to a server by this app. The FFmpeg core is downloaded from a CDN when export is started. Hosting, telemetry and future AI integrations should be reviewed before production deployment.

## Project structure

- src/App.jsx — editing UI, timeline state, scan, caption rendering and export workflow.
- src/styles.css — responsive dark studio UI.
- src/main.jsx — React entry point.
- vite.config.js — development server headers.

## License

Add a license before distributing this repository publicly.
