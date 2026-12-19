const API_BASE = "https://generativelanguage.googleapis.com";
const MODEL = "gemini-3.8-flash";

async function responseError(response, fallback) {
  let detail = "";
  try {
    const data = await response.json();
    detail = data?.error?.message || JSON.stringify(data);
  } catch {
    try { detail = await response.text(); } catch {}
  }
  return new Error(detail ? fallback + " " + detail : fallback + " (HTTP " + response.status + ")");
}

function parseModelJson(text) {
  const fence = String.fromCharCode(96).repeat(3);
  const cleaned = String(text || "").trim().replace(new RegExp("^" + fence + "(?:json)?\\s*", "i"), "").replace(new RegExp("\\s*" + fence + "$"), "");
  try { return JSON.parse(cleaned); } catch {}
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try { return JSON.parse(cleaned.slice(first, last + 1)); } catch {}
  }
  throw new Error("The AI returned an unreadable edit plan. Please retry with a shorter clip.");
}

async function uploadVideo(file, apiKey, onStatus) {
  const mimeType = file.type || "video/mp4";
  onStatus("Preparing secure video upload · " + file.name);
  const start = await fetch(API_BASE + "/upload/v1beta/files", {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(file.size),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ file: { display_name: file.name.slice(0, 180) } })
  });
  if (!start.ok) throw await responseError(start, "Gemini could not start the upload.");
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!uploadUrl) throw new Error("The browser could not read Google's resumable upload URL. Try another browser or a smaller MP4 file.");
  onStatus("Uploading " + file.name + " to Gemini for scene analysis…");
  const uploaded = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "x-goog-upload-offset": "0",
      "x-goog-upload-command": "upload, finalize",
      "Content-Type": mimeType
    },
    body: file
  });
  if (!uploaded.ok) throw await responseError(uploaded, "Gemini video upload failed.");
  const data = await uploaded.json();
  if (!data.file?.name || !data.file?.uri) throw new Error("Gemini did not return a valid uploaded-file reference.");
  return data.file;
}

async function waitUntilReady(file, apiKey, onStatus) {
  let current = file;
  for (let attempt = 0; attempt < 90; attempt++) {
    if (current.state === "ACTIVE") return current;
    if (current.state === "FAILED") throw new Error("Google could not process " + (current.displayName || "one video") + ". Try exporting it as MP4 (H.264).");
    onStatus("Google is preparing the video for understanding…");
    await new Promise(resolve => setTimeout(resolve, 2000));
    const response = await fetch(API_BASE + "/v1beta/" + current.name, {
      headers: { "x-goog-api-key": apiKey }
    });
    if (!response.ok) throw await responseError(response, "Could not check the Gemini upload status.");
    const refreshed = await response.json();
    // REST Files API responses may wrap the resource under "file".
    current = refreshed.file || refreshed;
  }
  throw new Error("Video analysis preparation took too long. Try a shorter clip.");
}

function analysisPrompt(fileName, brief, duration, index, total) {
  return [
    "You are the director, dialogue editor and motion-graphics editor for a polished social video and long-form cut.",
    "This is raw source clip " + (index + 1) + " of " + total + " named " + JSON.stringify(fileName) + ". Source duration: " + duration.toFixed(2) + " seconds.",
    "Creator brief: " + (brief.trim() || "Create a clear, engaging story using only details that are actually visible or spoken."),
    "Inspect the actual video AND listen to the spoken audio. Return an edit decision list with source-relative timestamps in seconds.",
    "Choose useful coherent scenes and reject dead time, repeated takes, mistakes, irrelevant tangents and weak sections, while preserving important context and complete speech phrases.",
    "For scenes return start_seconds, end_seconds, long_form_score, reel_score, visual_description, keep_reason and a short factual scene caption.",
    "SPOKEN HIGHLIGHTS: identify the most important EXACT words actually spoken (key claims, useful facts, surprising points, memorable phrases, instructions, benefits or emotional moments). Do not paraphrase. Return 3 to 12 highlights where material supports it. Each item needs start_seconds and end_seconds aligned to the spoken phrase, exact_text, highlight_words (1 to 4 exact words copied from exact_text), and why_important. Do not invent speech. Do not highlight filler words. Keep each phrase concise (ideally 3 to 12 words). Use the same language as the speaker.",
    "VISUAL CUTAWAYS: suggest up to 3 highly relevant illustrative image inserts for concepts actually spoken about or clearly shown. Each must align to the relevant speech moment. Do not invent product claims, people, brands, medical facts or documentary evidence. These are illustrative visuals, not proof. Return start_seconds, end_seconds, label, why_relevant and image_prompt. The image_prompt must describe one photorealistic editorial cutaway image with NO text, NO typography, NO logo, NO watermark, no split panels or collage. Use a clean composition that can be placed as a small picture-in-picture overlay over the original video. Avoid generating a new image where the original footage already clearly shows the relevant thing.",
    "All timestamps must refer to this source clip, not the final timeline, be within 0 and " + duration.toFixed(2) + " seconds, and match the audio/video timing. Highlights and image insert ranges must overlap the relevant spoken phrase. Do not return scene, highlight or overlay timestamps outside the source.",
    "Return ONLY valid JSON with exactly this shape:",
    '{"story_title":"...","summary":"...","scenes":[{"start_seconds":0,"end_seconds":5.5,"long_form_score":85,"reel_score":92,"visual_description":"...","keep_reason":"...","caption":"..."}],"spoken_highlights":[{"start_seconds":2.1,"end_seconds":4.6,"exact_text":"This is the important point","highlight_words":["important"],"why_important":"Key message"}],"visual_overlays":[{"start_seconds":2.1,"end_seconds":5.5,"label":"Key concept","why_relevant":"Illustrates the spoken point","image_prompt":"Photorealistic editorial cutaway ... no text, no logo"}]}'
  ].join("\n");
}

async function generateVisualOverlayImage(prompt, apiKey, onStatus) {
  const response = await fetch(API_BASE + "/v1beta/models/gemini-2.5-flash-image:generateContent", {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ["IMAGE"],
        imageConfig: { aspectRatio: "1:1" }
      }
    })
  });
  if (!response.ok) throw await responseError(response, "Gemini could not generate an illustrative overlay image.");
  const data = await response.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const imagePart = parts.find(part => part.inlineData?.data || part.inline_data?.data);
  const imageData = imagePart?.inlineData?.data || imagePart?.inline_data?.data;
  const mimeType = imagePart?.inlineData?.mimeType || imagePart?.inline_data?.mime_type || "image/png";
  if (!imageData) throw new Error("Gemini returned no image for this visual overlay.");
  onStatus("Created a relevant illustrative overlay.");
  return "data:" + mimeType + ";base64," + imageData;
}

export async function analyzeVideoForEdit({ file, duration = 0, apiKey, brief = "", index = 0, total = 1, onStatus = () => {} }) {
  if (!apiKey?.trim()) throw new Error("Add your Gemini API key before starting Auto Edit.");
  if (!file || !file.type.startsWith("video/")) throw new Error("One of the selected files is not a supported video.");
  if (file.size > 2 * 1024 * 1024 * 1024) throw new Error("This first version supports videos up to 2 GB each. Try a smaller or compressed source.");
  let uploaded = null;
  try {
    uploaded = await uploadVideo(file, apiKey.trim(), onStatus);
    uploaded = await waitUntilReady(uploaded, apiKey.trim(), onStatus);
    onStatus("Gemini is choosing the strongest scenes in " + file.name + "…");
    const prompt = analysisPrompt(file.name, brief, Number(duration || 0), index, total);
    const response = await fetch(API_BASE + "/v1beta/models/" + MODEL + ":generateContent", {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey.trim(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        contents: [{
          role: "user",
          parts: [
            { file_data: { file_uri: uploaded.uri, mime_type: uploaded.mimeType || file.type || "video/mp4" } },
            { text: prompt }
          ]
        }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.2
        }
      })
    });
    if (!response.ok) throw await responseError(response, "Gemini could not analyse the video.");
    const data = await response.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("\n");
    if (!text) {
      const reason = data?.promptFeedback?.blockReason;
      throw new Error(reason ? "Gemini could not analyse this footage because the request was blocked (" + reason + ")." : "Gemini returned no edit plan. Try a shorter clip.");
    }
    const parsed = parseModelJson(text);
    const scenes = Array.isArray(parsed.scenes) ? parsed.scenes.map(scene => {
      const start = Number(scene.start_seconds);
      const end = Number(scene.end_seconds);
      return {
        start_seconds: start,
        end_seconds: end,
        long_form_score: Math.max(0, Math.min(100, Number(scene.long_form_score) || 0)),
        reel_score: Math.max(0, Math.min(100, Number(scene.reel_score) || 0)),
        visual_description: String(scene.visual_description || "").slice(0, 360),
        keep_reason: String(scene.keep_reason || "").slice(0, 360),
        caption: String(scene.caption || "").slice(0, 110)
      };
    }).filter(scene => Number.isFinite(scene.start_seconds) && Number.isFinite(scene.end_seconds) &&
      scene.start_seconds >= 0 && scene.end_seconds > scene.start_seconds + 1.3 &&
      scene.end_seconds <= Number(duration || Infinity) + 1.5) : [];
    if (!scenes.length) throw new Error("Gemini did not identify any usable scenes in " + file.name + ". Try a different clip or add a clearer project brief.");

    const spokenHighlights = Array.isArray(parsed.spoken_highlights) ? parsed.spoken_highlights.map(item => ({
      start_seconds: Number(item.start_seconds),
      end_seconds: Number(item.end_seconds),
      exact_text: String(item.exact_text || "").trim().slice(0, 160),
      highlight_words: Array.isArray(item.highlight_words) ? item.highlight_words.map(word => String(word).trim().slice(0, 40)).filter(Boolean).slice(0, 4) : [],
      why_important: String(item.why_important || "").slice(0, 240)
    })).filter(item => Number.isFinite(item.start_seconds) && Number.isFinite(item.end_seconds) &&
      item.start_seconds >= 0 && item.end_seconds > item.start_seconds &&
      item.end_seconds <= Number(duration || Infinity) + 1 &&
      item.exact_text.length > 0 && item.highlight_words.length > 0).slice(0, 12) : [];

    const suggestedOverlays = Array.isArray(parsed.visual_overlays) ? parsed.visual_overlays.map(item => ({
      start_seconds: Number(item.start_seconds),
      end_seconds: Number(item.end_seconds),
      label: String(item.label || "").slice(0, 70),
      why_relevant: String(item.why_relevant || "").slice(0, 240),
      image_prompt: String(item.image_prompt || "").slice(0, 600)
    })).filter(item => Number.isFinite(item.start_seconds) && Number.isFinite(item.end_seconds) &&
      item.start_seconds >= 0 && item.end_seconds > item.start_seconds &&
      item.end_seconds <= Number(duration || Infinity) + 1 &&
      item.image_prompt.length > 12).slice(0, 2) : [];

    const visualOverlays = [];
    for (let i = 0; i < suggestedOverlays.length; i++) {
      const overlay = suggestedOverlays[i];
      try {
        onStatus("Generating relevant image overlay " + (i + 1) + " of " + suggestedOverlays.length + "…");
        const imageDataUrl = await generateVisualOverlayImage(
          overlay.image_prompt + " The image is an illustrative visual overlay for a video edit. Keep it tasteful, high quality and visually clear at small on-screen size. Do not include text, labels, logos or watermarks.",
          apiKey.trim(),
          onStatus
        );
        visualOverlays.push({ ...overlay, imageDataUrl });
      } catch (error) {
        console.warn("Visual overlay generation skipped", overlay.label, error);
        visualOverlays.push({ ...overlay, imageDataUrl: "", generationError: error?.message || "Image generation unavailable." });
      }
    }
    return {
      story_title: String(parsed.story_title || "Untitled edit").slice(0, 90),
      summary: String(parsed.summary || "").slice(0, 800),
      scenes,
      spoken_highlights: spokenHighlights,
      visual_overlays: visualOverlays
    };
  } finally {
    if (uploaded?.name) {
      fetch(API_BASE + "/v1beta/" + uploaded.name, {
        method: "DELETE",
        headers: { "x-goog-api-key": apiKey.trim() }
      }).catch(() => {});
    }
  }
}

function normalizeSceneRanges(scenes, minTime, maxTime, scoreKey, threshold) {
  const sorted = scenes
    .filter(scene => scene[scoreKey] >= threshold)
    .map(scene => ({
      start: Math.max(minTime, Number(scene.start_seconds)),
      end: Math.min(maxTime, Number(scene.end_seconds)),
      score: scene[scoreKey],
      caption: scene.caption,
      reason: scene.keep_reason
    }))
    .filter(scene => scene.end - scene.start >= 1.4)
    .sort((a, b) => a.start - b.start);
  const result = [];
  for (const scene of sorted) {
    const previous = result[result.length - 1];
    if (!previous || scene.start >= previous.end - 0.1) result.push(scene);
    else if (scene.score > previous.score) {
      scene.start = Math.max(scene.start, previous.end);
      if (scene.end - scene.start >= 1.4) result.push(scene);
    }
  }
  return result;
}

export function createAutomaticVersions(sourceClips, analyses) {
  const sourceById = new Map(sourceClips.map(clip => [clip.id, clip]));
  const toVersion = kind => {
    let candidates = [];
    analyses.forEach(({ clipId, plan }, clipIndex) => {
      const source = sourceById.get(clipId);
      if (!source) return;
      const scoreKey = kind === "long" ? "long_form_score" : "reel_score";
      let scenes = normalizeSceneRanges(plan.scenes, source.trimStart, source.trimEnd, scoreKey, kind === "long" ? 48 : 55);
      if (!scenes.length) {
        scenes = normalizeSceneRanges(plan.scenes, source.trimStart, source.trimEnd, scoreKey, 0)
          .sort((a, b) => b.score - a.score).slice(0, kind === "long" ? 16 : 12).sort((a, b) => a.start - b.start);
      }
      scenes.forEach(scene => candidates.push({ ...scene, source, clipIndex, plan }));
    });
    if (kind === "reel") {
      candidates.sort((a, b) => b.score - a.score);
      const picked = [];
      let seconds = 0;
      for (const scene of candidates) {
        if (seconds >= 55) break;
        const duration = Math.min(scene.end - scene.start, 7);
        const start = scene.start + Math.max(0, (scene.end - scene.start - duration) / 2);
        picked.push({ ...scene, start, end: start + duration });
        seconds += duration;
      }
      candidates = picked.sort((a, b) => a.clipIndex - b.clipIndex || a.start - b.start);
    } else {
      candidates.sort((a, b) => a.clipIndex - b.clipIndex || a.start - b.start);
      candidates = candidates.map(scene => scene.end - scene.start > 22
        ? { ...scene, end: scene.start + 22 } : scene);
    }
    let elapsed = 0;
    const outputClips = [];
    const outputCaptions = [];
    const speechHighlights = [];
    const visualOverlays = [];
    for (const scene of candidates) {
      const duration = scene.end - scene.start;
      if (duration < 1.4) continue;
      const timelineStart = elapsed;
      outputClips.push({
        ...scene.source,
        id: "auto-" + Math.random().toString(36).slice(2, 10),
        trimStart: scene.start,
        trimEnd: scene.end,
        autoReason: scene.reason
      });
      if (scene.caption) outputCaptions.push({
        id: "caption-" + Math.random().toString(36).slice(2, 10),
        text: scene.caption,
        start: timelineStart + 0.35,
        end: timelineStart + Math.max(1.8, Math.min(duration - 0.15, 3.8))
      });
      (scene.plan?.spoken_highlights || []).forEach(highlight => {
        const start = Math.max(scene.start, highlight.start_seconds);
        const end = Math.min(scene.end, highlight.end_seconds);
        if (end - start < 0.45) return;
        speechHighlights.push({
          id: "speech-" + Math.random().toString(36).slice(2, 10),
          text: highlight.exact_text,
          highlightWords: highlight.highlight_words,
          reason: highlight.why_important,
          start: timelineStart + (start - scene.start),
          end: timelineStart + (end - scene.start)
        });
      });
      (scene.plan?.visual_overlays || []).forEach(overlay => {
        if (!overlay.imageDataUrl) return;
        const start = Math.max(scene.start, overlay.start_seconds);
        const end = Math.min(scene.end, overlay.end_seconds);
        if (end - start < 0.65) return;
        // Avoid the same generated cutaway being inserted twice in adjacent selected scenes.
        if (visualOverlays.some(item => item.sourceOverlayKey === scene.source.id + ":" + overlay.start_seconds)) return;
        visualOverlays.push({
          id: "visual-" + Math.random().toString(36).slice(2, 10),
          sourceOverlayKey: scene.source.id + ":" + overlay.start_seconds,
          label: overlay.label,
          reason: overlay.why_relevant,
          imageDataUrl: overlay.imageDataUrl,
          start: timelineStart + (start - scene.start),
          end: timelineStart + (end - scene.start)
        });
      });
      elapsed += duration;
    }
    const firstPlan = analyses[0]?.plan;
    if (firstPlan?.story_title && outputClips.length) {
      outputCaptions.unshift({
        id: "title-" + Math.random().toString(36).slice(2, 10),
        text: firstPlan.story_title,
        start: 0,
        end: Math.min(3.2, elapsed)
      });
    }
    return {
      clips: outputClips,
      captions: outputCaptions,
      speechHighlights,
      visualOverlays,
      duration: elapsed,
      title: firstPlan?.story_title || (kind === "long" ? "Long-form story" : "Highlight reel"),
      summary: analyses.map(item => item.plan.summary).filter(Boolean).join(" ").slice(0, 800),
      aspect: kind === "long" ? "16:9" : "9:16",
      preset: kind === "long" ? "Cinematic" : "Vivid",
      transition: "Soft fade"
    };
  };
  return { long: toVersion("long"), reel: toVersion("reel") };
}
