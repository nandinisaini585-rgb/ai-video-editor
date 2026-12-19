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



## Automatic AI editing (long-form + Reels)

1. Start Cutroom and import your raw video clips.
2. Open **Auto Edit** in the left rail.
3. Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/app/apikey).
4. Paste the key into the Auto Edit panel. The key is held in React memory for the current page session only; it is not written to local storage, Vercel environment variables, or GitHub.
5. Enter an optional creative brief and confirm the upload consent.
6. Select **Create both videos automatically**. Gemini video understanding returns timestamped scene candidates and editorial scores. Cutroom builds two separate timelines:
   - Long-form: 16:9, chronological story cut, Cinematic look.
   - Reel: 9:16, highlight selection, Vivid look.
7. Switch between versions and render each one separately.

### AI and privacy notes

- Automatic scene understanding requires your own Gemini API key. Google AI Studio quotas, availability and charges depend on your Google account and project.
- When you consent, each selected raw source clip is uploaded directly from your browser to the Google Gemini Files API over HTTPS. It is analysed by Gemini and Cutroom requests deletion of the temporary Gemini file after analysis. Google's own service/data handling terms still apply.
- The API key is sent directly from your browser to Google; it is not sent to a Cutroom/Vercel backend. Do not use a shared/public computer for a personal API key. Clear the key by refreshing or closing the page.
- The edit plan uses AI timestamps and scoring. Review both generated timelines before publishing; model-selected scenes can still be imperfect.
- AI-generated scene captions are short on-screen labels, not a verified verbatim subtitle transcript.
- This version uses source audio or an optional music track uploaded by the editor. It does not create licensed music automatically.
- The app currently supports video files up to 2 GB each. Very long files or large sets can take time and may be limited by your Gemini account's model quotas.



### Speech-led highlights and image overlays

For both automatic versions, Cutroom asks Gemini to return timestamped phrases that are actually spoken, along with 1–4 exact words to emphasise. It also asks for up to two relevant illustrative cutaway images per source clip. Cutroom uses the Gemini image-generation endpoint to generate those inserts and aligns them to the matching section of the source audio/video.

- Speech highlights appear as a high-contrast on-screen phrase graphic. Selected words are bold and lime-coloured.
- Generated cutaway images appear as a picture-in-picture visual card at the related moment.
- These layers are mapped into the Long Form and Reel timelines, shown in the preview, and burned into the final MP4 during export.
- If the image-generation model or quota is unavailable, Cutroom keeps the speech highlights and reports that the visual insert could not be generated.
- Spoken phrase timestamps and model-selected emphasis are AI estimates. Review the output for timing and transcription accuracy before publishing.

This uses gemini-2.5-flash-image for image generation. The image-generation request uses the same Gemini API key and may have separate model availability, quota or billing requirements. See the Gemini image generation documentation (https://docs.cloud.google.com/gemini/platform/models/capabilities/image-generation) and Gemini video understanding documentation (https://docs.cloud.google.com/gemini/platform/models/capabilities/video-understanding).

## Project structure

- src/App.jsx — editing UI, timeline state, scan, caption rendering and export workflow.
- src/styles.css — responsive dark studio UI.
- src/main.jsx — React entry point.
- vite.config.js — development server headers.

## License

Add a license before distributing this repository publicly.
