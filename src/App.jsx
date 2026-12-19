import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, ArrowDownToLine, AudioLines, BadgeCheck, BrainCircuit, Captions, Check,
  ChevronDown, ChevronRight, CircleHelp, Clapperboard, Crop, Film,
  FolderOpen, Gauge, Layers3, Lightbulb, LoaderCircle, Maximize2,
  Music2, Pause, Play, Plus, Scissors, Settings2, Sparkles, Trash2,
  Upload, Volume2, WandSparkles, X, ZoomIn
} from "lucide-react";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { toBlobURL } from "@ffmpeg/util";
import { analyzeVideoForEdit, createAutomaticVersions } from "./lib/geminiAutoEdit.js";

const PRESETS = {
  Natural: { contrast: 1.04, saturation: 1.04, brightness: 0.01 },
  Cinematic: { contrast: 1.16, saturation: 0.88, brightness: -0.015 },
  Vivid: { contrast: 1.1, saturation: 1.28, brightness: 0.015 },
  Warm: { contrast: 1.07, saturation: 1.08, brightness: 0.025 },
  Matte: { contrast: 0.94, saturation: 0.86, brightness: 0.025 },
  Mono: { contrast: 1.12, saturation: 0, brightness: 0.01 }
};
const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const fmt = seconds => {
  if (!Number.isFinite(seconds)) return "00:00";
  const s = Math.max(0, Math.floor(seconds));
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
};
const safeName = name => name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-70) || "clip.mp4";
const waitFor = (target, event, timeout = 12000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { clean(); reject(new Error("Media analysis timed out.")); }, timeout);
  const clean = () => { clearTimeout(timer); target.removeEventListener(event, done); target.removeEventListener("error", fail); };
  const done = () => { clean(); resolve(); };
  const fail = () => { clean(); reject(new Error("Could not read this media file.")); };
  target.addEventListener(event, done, { once: true });
  target.addEventListener("error", fail, { once: true });
});
const mergeRanges = items => {
  const sorted = [...items].sort((a, b) => a.start - b.start);
  const out = [];
  for (const item of sorted) {
    const prev = out[out.length - 1];
    if (prev && item.start <= prev.end + 0.35) {
      prev.end = Math.max(prev.end, item.end);
      prev.types = [...new Set([...prev.types, ...item.types])];
    } else out.push({ ...item, types: [...item.types] });
  }
  return out;
};

async function analyzeAudio(file, duration) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return [];
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
    const channel = decoded.getChannelData(0);
    const rate = decoded.sampleRate;
    const windowSize = Math.max(1, Math.floor(rate * 0.45));
    const samples = [];
    for (let offset = 0; offset < channel.length; offset += windowSize) {
      const end = Math.min(channel.length, offset + windowSize);
      let sum = 0;
      for (let i = offset; i < end; i++) sum += channel[i] * channel[i];
      samples.push({ start: offset / rate, end: end / rate, quiet: Math.sqrt(sum / Math.max(1, end - offset)) < 0.012 });
    }
    const ranges = [];
    let active = null;
    for (const sample of samples) {
      if (sample.quiet) active = active ? { ...active, end: sample.end } : { start: sample.start, end: sample.end };
      else if (active) {
        if (active.end - active.start >= 1.15) ranges.push({ start: Math.max(0, active.start + 0.12), end: Math.min(duration, active.end - 0.12), type: "silence" });
        active = null;
      }
    }
    if (active && active.end - active.start >= 1.15) ranges.push({ start: Math.max(0, active.start + 0.12), end: Math.min(duration, active.end - 0.12), type: "silence" });
    return ranges.filter(r => r.end - r.start >= 0.75);
  } catch { return []; }
  finally { await ctx.close().catch(() => {}); }
}

async function analyzePicture(url, duration) {
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.playsInline = true;
  video.src = url;
  try {
    await waitFor(video, "loadedmetadata");
    if (video.readyState < 2) await waitFor(video, "loadeddata");
    const canvas = document.createElement("canvas");
    canvas.width = 48;
    canvas.height = 27;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const samples = [];
    const step = Math.max(1.5, Math.min(3, duration / 24));
    for (let t = 0; t < duration; t += step) {
      const nextTime = Math.min(t, Math.max(0, duration - 0.05));
      if (Math.abs(video.currentTime - nextTime) > 0.01) {
        video.currentTime = nextTime;
        await waitFor(video, "seeked", 6000);
      }
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let luma = 0;
      for (let i = 0; i < data.length; i += 4) luma += data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722;
      samples.push({ time: t, luma: luma / (data.length / 4), pixels: new Uint8Array(data) });
    }
    const flags = [];
    for (const sample of samples) if (sample.luma < 9) {
      flags.push({ start: Math.max(0, sample.time - step / 2), end: Math.min(duration, sample.time + step / 2), type: "black" });
    }
    let stillStart = null;
    for (let i = 1; i < samples.length; i++) {
      const a = samples[i - 1].pixels;
      const b = samples[i].pixels;
      let diff = 0;
      for (let p = 0; p < a.length; p += 16) diff += Math.abs(a[p] - b[p]);
      const mean = diff / (a.length / 16);
      if (mean < 0.85) {
        if (stillStart === null) stillStart = samples[i - 1].time;
        if (samples[i].time - stillStart >= 6) {
          flags.push({ start: stillStart, end: samples[i].time, type: "static" });
          stillStart = samples[i].time;
        }
      } else stillStart = null;
    }
    return flags.filter(r => r.end - r.start >= 0.7);
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

function App() {
  const [clips, setClips] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [preset, setPreset] = useState("Natural");
  const [aspect, setAspect] = useState("16:9");
  const [transition, setTransition] = useState("Clean cut");
  const [suggestions, setSuggestions] = useState([]);
  const [scanState, setScanState] = useState("idle");
  const [scanMessage, setScanMessage] = useState("");
  const [captions, setCaptions] = useState([]);
  const [captionDraft, setCaptionDraft] = useState("");
  const [musicFile, setMusicFile] = useState(null);
  const [musicVolume, setMusicVolume] = useState(22);
  const [originalVolume, setOriginalVolume] = useState(100);
  const [activeTab, setActiveTab] = useState("media");
  const [exportState, setExportState] = useState("idle");
  const [exportProgress, setExportProgress] = useState(0);
  const [exportMessage, setExportMessage] = useState("");
  const [exportUrl, setExportUrl] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [toast, setToast] = useState("");
  const [quality, setQuality] = useState("High · 1080p");
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [storyBrief, setStoryBrief] = useState("");
  const [aiConsent, setAiConsent] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState("");
  const [autoVersions, setAutoVersions] = useState(null);
  const [activeAutoVersion, setActiveAutoVersion] = useState("");
  const [autoSummary, setAutoSummary] = useState("");
  const [speechHighlights, setSpeechHighlights] = useState([]);
  const [visualOverlays, setVisualOverlays] = useState([]);
  const inputRef = useRef(null);
  const musicRef = useRef(null);
  const videoRef = useRef(null);
  const ffmpegRef = useRef(null);
  const logRef = useRef([]);
  const ffmpegLoaded = useRef(false);
  const selected = clips.find(c => c.id === selectedId) || clips[0] || null;
  const totalDuration = useMemo(() => clips.reduce((sum, c) => sum + Math.max(0, c.trimEnd - c.trimStart), 0), [clips]);
  const selectedDuration = selected ? Math.max(0, selected.trimEnd - selected.trimStart) : 0;
  const currentTimelineTime = useMemo(() => {
    if (!selected) return 0;
    let start = 0;
    for (const clip of clips) {
      if (clip.id === selected.id) return start + Math.max(0, currentTime - clip.trimStart);
      start += Math.max(0, clip.trimEnd - clip.trimStart);
    }
    return 0;
  }, [clips, currentTime, selected]);
  const activeSpeechHighlight = speechHighlights.find(item => currentTimelineTime >= item.start && currentTimelineTime <= item.end) || null;
  const activeVisualOverlay = visualOverlays.find(item => currentTimelineTime >= item.start && currentTimelineTime <= item.end) || null;

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 3000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onTime = () => setCurrentTime(video.currentTime);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    video.addEventListener("timeupdate", onTime);
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    return () => {
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
    };
  }, [selectedId]);

  const addFiles = useCallback(list => {
    const files = Array.from(list || []).filter(file => file.type.startsWith("video/"));
    if (!files.length) { setToast("Choose video files such as MP4 or MOV."); return; }
    const next = files.map(file => ({
      id: uid(), file, name: file.name, url: URL.createObjectURL(file),
      duration: 0, trimStart: 0, trimEnd: 0, status: "loading"
    }));
    setClips(prev => [...prev, ...next]);
    setSelectedId(prev => prev || next[0].id);
    next.forEach(item => {
      const video = document.createElement("video");
      video.preload = "metadata";
      video.src = item.url;
      video.onloadedmetadata = () => {
        const duration = Number.isFinite(video.duration) ? video.duration : 0;
        setClips(prev => prev.map(c => c.id === item.id ? { ...c, duration, trimEnd: duration, status: "ready" } : c));
      };
      video.onerror = () => setClips(prev => prev.map(c => c.id === item.id ? { ...c, status: "error" } : c));
    });
    setToast(files.length + " video" + (files.length > 1 ? "s" : "") + " added to your media bin.");
  }, []);

  const updateClip = (id, changes) => setClips(prev => prev.map(c => c.id === id ? { ...c, ...changes } : c));
  const removeClip = id => {
    const target = clips.find(c => c.id === id);
    if (target) URL.revokeObjectURL(target.url);
    const next = clips.filter(c => c.id !== id);
    setClips(next);
    if (selectedId === id) setSelectedId(next[0]?.id || null);
    setSuggestions(prev => prev.filter(s => s.clipId !== id));
    setCurrentTime(0);
  };
  const seek = time => {
    if (!videoRef.current || !selected) return;
    const next = clamp(time, selected.trimStart, Math.max(selected.trimStart, selected.trimEnd - 0.04));
    videoRef.current.currentTime = next;
    setCurrentTime(next);
  };
  const togglePlay = async () => {
    if (!videoRef.current || !selected) return;
    if (videoRef.current.paused) {
      if (videoRef.current.currentTime < selected.trimStart || videoRef.current.currentTime >= selected.trimEnd) videoRef.current.currentTime = selected.trimStart;
      try { await videoRef.current.play(); }
      catch { setToast("This video could not be played in the preview."); }
    } else videoRef.current.pause();
  };

  const scanAll = async () => {
    if (!clips.length || scanState === "scanning") return;
    setScanState("scanning");
    setScanMessage("Checking audio and picture patterns…");
    const found = [];
    for (let index = 0; index < clips.length; index++) {
      const clip = clips[index];
      setScanMessage("Scanning " + (index + 1) + " of " + clips.length + " · " + clip.name);
      const duration = clip.duration || clip.trimEnd;
      try {
        const audio = await analyzeAudio(clip.file, duration);
        const picture = await analyzePicture(clip.url, duration);
        mergeRanges([...audio, ...picture].map(r => ({ ...r, types: [r.type] })))
          .filter(r => r.end - r.start >= 0.75)
          .forEach(r => found.push({ id: uid(), clipId: clip.id, start: r.start, end: r.end, types: r.types, accepted: false }));
      } catch (error) {
        console.warn("Scan skipped", clip.name, error);
        setToast("Some footage could not be analysed. You can still edit manually.");
      }
    }
    setSuggestions(found);
    setScanState("done");
    setScanMessage(found.length ? "Review the flagged sections below. Nothing has been removed." : "No obvious silence or black-frame sections were detected.");
  };

  const acceptCut = suggestion => {
    const target = clips.find(c => c.id === suggestion.clipId);
    if (!target) return;
    const start = Math.max(target.trimStart, suggestion.start);
    const end = Math.min(target.trimEnd, suggestion.end);
    if (end <= start || end - start < 0.3) {
      setSuggestions(prev => prev.filter(s => s.id !== suggestion.id));
      return;
    }
    const replacement = [];
    if (start - target.trimStart > 0.25) replacement.push({ ...target, id: uid(), trimEnd: start });
    if (target.trimEnd - end > 0.25) replacement.push({ ...target, id: uid(), trimStart: end });
    const index = clips.findIndex(c => c.id === target.id);
    const next = [...clips.slice(0, index), ...replacement, ...clips.slice(index + 1)];
    setClips(next);
    if (selectedId === target.id) setSelectedId(replacement[0]?.id || next[index]?.id || next[index - 1]?.id || null);
    setSuggestions(prev => prev.filter(s => s.id !== suggestion.id));
    setToast("Suggested section removed from the edit timeline. Original file unchanged.");
  };

  const acceptAllCuts = () => {
    const byClip = new Map();
    suggestions.forEach(s => byClip.set(s.clipId, [...(byClip.get(s.clipId) || []), s]));
    let next = [...clips];
    for (const [clipId, ranges] of byClip.entries()) {
      const target = next.find(c => c.id === clipId);
      if (!target) continue;
      const merged = mergeRanges(ranges.map(s => ({ start: s.start, end: s.end, types: s.types })));
      let segments = [{ start: target.trimStart, end: target.trimEnd }];
      for (const range of merged) {
        const cutStart = Math.max(target.trimStart, range.start);
        const cutEnd = Math.min(target.trimEnd, range.end);
        segments = segments.flatMap(seg => {
          if (cutEnd <= seg.start || cutStart >= seg.end) return [seg];
          const out = [];
          if (cutStart - seg.start > 0.25) out.push({ start: seg.start, end: cutStart });
          if (seg.end - cutEnd > 0.25) out.push({ start: cutEnd, end: seg.end });
          return out;
        });
      }
      const index = next.findIndex(c => c.id === clipId);
      next = [...next.slice(0, index), ...segments.map(seg => ({ ...target, id: uid(), trimStart: seg.start, trimEnd: seg.end })), ...next.slice(index + 1)];
    }
    setClips(next);
    setSelectedId(next[0]?.id || null);
    setSuggestions([]);
    setToast("Applied reviewed suggestions. Original footage is unchanged.");
  };

  const addCaption = () => {
    const text = captionDraft.trim();
    if (!text) return;
    const start = currentTimelineTime;
    setCaptions(prev => [...prev, { id: uid(), text, start, end: start + 3 }]);
    setCaptionDraft("");
    setToast("Caption added to the sequence.");
  };


  const applyAutoVersion = (name, versions = autoVersions) => {
    const version = versions?.[name];
    if (!version?.clips?.length) {
      setToast(name === "long" ? "No suitable long-form scenes were found." : "No suitable Reel scenes were found.");
      return;
    }
    setClips(version.clips);
    setSelectedId(version.clips[0].id);
    setCurrentTime(version.clips[0].trimStart);
    setCaptions(version.captions);
    setSpeechHighlights(version.speechHighlights || []);
    setVisualOverlays(version.visualOverlays || []);
    setAspect(version.aspect);
    setPreset(version.preset);
    setTransition(version.transition);
    setActiveAutoVersion(name);
    setActiveTab("auto");
    setExportState("idle");
    setExportUrl("");
    setToast(name === "long" ? "Automatic long-form edit applied." : "Automatic vertical Reel edit applied.");
  };

  const createAutoEdits = async () => {
    if (!clips.length) {
      setToast("Import your raw footage first.");
      return;
    }
    if (!geminiApiKey.trim()) {
      setAiMessage("Add a Gemini API key to enable real AI scene understanding.");
      return;
    }
    if (!aiConsent) {
      setAiMessage("Please confirm that you agree to send the selected raw clips to Google Gemini for analysis.");
      return;
    }
    const sources = clips.filter(clip => clip.file && clip.status === "ready" && clip.duration > 0);
    if (!sources.length) {
      setAiMessage("Wait until your imported clips finish loading, then try again.");
      return;
    }
    setAiBusy(true);
    setAiMessage("Starting AI director…");
    setAutoSummary("");
    try {
      const analyses = [];
      for (let index = 0; index < sources.length; index++) {
        const clip = sources[index];
        setAiMessage("Analysing source " + (index + 1) + " of " + sources.length + " · " + clip.name);
        const plan = await analyzeVideoForEdit({
          file: clip.file,
          duration: clip.duration,
          apiKey: geminiApiKey,
          brief: storyBrief,
          index,
          total: sources.length,
          onStatus: setAiMessage
        });
        analyses.push({ clipId: clip.id, plan });
      }
      const versions = createAutomaticVersions(sources, analyses);
      if (!versions.long.clips.length && !versions.reel.clips.length) {
        throw new Error("AI could not find enough usable moments to create either version. Try different footage or a more specific brief.");
      }
      setAutoVersions(versions);
      setAutoSummary(analyses.map(item => item.plan.summary).filter(Boolean).join(" "));
      const longHighlights = versions.long.speechHighlights.length;
      const reelHighlights = versions.reel.speechHighlights.length;
      const longImages = versions.long.visualOverlays.length;
      const reelImages = versions.reel.visualOverlays.length;
      const imageFailures = analyses.reduce((sum, item) => sum + (item.plan.visual_overlays || []).filter(overlay => overlay.generationError).length, 0);
      setAiMessage("Done. Speech highlights: " + longHighlights + " for Long Form and " + reelHighlights + " for Reel. Relevant image overlays: " + longImages + " and " + reelImages + ". " + (imageFailures ? imageFailures + " suggested image cutaway(s) could not be generated because of Gemini image-model access or quota; the speech highlights are still ready. " : "") + "Switch versions and render.");
      const firstVersion = versions.long.clips.length ? "long" : "reel";
      applyAutoVersion(firstVersion, versions);
    } catch (error) {
      console.error(error);
      setAiMessage(error?.message || "Automatic editing failed. Check your API key and try again.");
    } finally {
      setAiBusy(false);
    }
  };

  const loadFFmpeg = async () => {
    if (ffmpegLoaded.current) return ffmpegRef.current;
    setExportMessage("Loading browser video engine…");
    const ffmpeg = new FFmpeg();
    ffmpeg.on("log", ({ message }) => logRef.current.push(message));
    ffmpeg.on("progress", ({ progress }) => setExportProgress(Math.round(progress * 100)));
    const base = "https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd";
    await ffmpeg.load({
      coreURL: await toBlobURL(base + "/ffmpeg-core.js", "text/javascript"),
      wasmURL: await toBlobURL(base + "/ffmpeg-core.wasm", "application/wasm")
    });
    ffmpegRef.current = ffmpeg;
    ffmpegLoaded.current = true;
    return ffmpeg;
  };

  const makeCaptionPng = async (ffmpeg, caption, index, width, height) => {
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d");
    const fontSize = Math.round(height * 0.047);
    ctx.font = "700 " + fontSize + "px Arial, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    const maxWidth = width * 0.82;
    const lines = [];
    let line = "";
    caption.text.split(/\s+/).forEach(word => {
      const test = line ? line + " " + word : word;
      if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = word; }
      else line = test;
    });
    if (line) lines.push(line);
    const lineHeight = fontSize * 1.24;
    const centerY = height * 0.84;
    const boxHeight = lines.length * lineHeight + fontSize * 0.8;
    const boxWidth = Math.min(maxWidth + 40, Math.max(...lines.map(v => ctx.measureText(v).width), 0) + fontSize * 1.1);
    ctx.fillStyle = "rgba(5,8,14,.72)";
    const x = (width - boxWidth) / 2;
    const y = centerY - boxHeight / 2;
    ctx.beginPath(); ctx.roundRect(x, y, boxWidth, boxHeight, Math.round(fontSize * 0.25)); ctx.fill();
    ctx.fillStyle = "#fff";
    lines.forEach((value, i) => ctx.fillText(value, width / 2, centerY + (i - (lines.length - 1) / 2) * lineHeight));
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Could not create caption overlay.");
    await ffmpeg.writeFile("caption_" + index + ".png", new Uint8Array(await blob.arrayBuffer()));
  };

  const makeSpeechHighlightPng = async (ffmpeg, item, index, width, height) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    const fontSize = Math.round(clamp(height * 0.036, 30, 68));
    const normalFont = "700 " + fontSize + "px Arial, sans-serif";
    const strongFont = "900 " + Math.round(fontSize * 1.05) + "px Arial Black, Arial, sans-serif";
    const tokens = String(item.text || "").split(/\s+/).filter(Boolean);
    const isEmphasis = word => (item.highlightWords || []).some(key =>
      String(key).toLowerCase().replace(/[^\w]/g, "") === String(word).toLowerCase().replace(/[^\w]/g, "")
    );
    const measure = word => {
      ctx.font = isEmphasis(word) ? strongFont : normalFont;
      return ctx.measureText(word + " ").width;
    };
    const maxTextWidth = width * 0.84;
    const lines = [];
    let line = [];
    let lineWidth = 0;
    for (const word of tokens) {
      const wordWidth = measure(word);
      if (line.length && lineWidth + wordWidth > maxTextWidth) {
        lines.push({ words: line, width: lineWidth });
        line = [];
        lineWidth = 0;
      }
      line.push(word);
      lineWidth += wordWidth;
    }
    if (line.length) lines.push({ words: line, width: lineWidth });
    const lineHeight = Math.round(fontSize * 1.28);
    const panelPaddingX = Math.round(fontSize * 0.75);
    const panelPaddingY = Math.round(fontSize * 0.55);
    const panelWidth = Math.min(width * 0.92, Math.max(...lines.map(row => row.width), 0) + panelPaddingX * 2);
    const panelHeight = lines.length * lineHeight + panelPaddingY * 2 + Math.round(fontSize * 0.4);
    const panelX = (width - panelWidth) / 2;
    const centerY = height * 0.82;
    const panelY = centerY - panelHeight / 2;
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,.4)";
    ctx.shadowBlur = fontSize * 0.35;
    ctx.fillStyle = "rgba(5,9,15,.82)";
    ctx.beginPath();
    ctx.roundRect(panelX, panelY, panelWidth, panelHeight, Math.round(fontSize * 0.28));
    ctx.fill();
    ctx.restore();
    ctx.fillStyle = "#a6f36d";
    ctx.font = "900 " + Math.max(12, Math.round(fontSize * 0.25)) + "px Arial, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText("KEY MOMENT", panelX + panelPaddingX, panelY + panelPaddingY * 0.65);
    lines.forEach((row, rowIndex) => {
      let x = (width - row.width) / 2;
      const y = panelY + panelPaddingY + fontSize * 0.45 + rowIndex * lineHeight + lineHeight / 2;
      for (const word of row.words) {
        const emphasis = isEmphasis(word);
        ctx.font = emphasis ? strongFont : normalFont;
        ctx.fillStyle = emphasis ? "#c8ff87" : "#ffffff";
        ctx.textAlign = "left";
        ctx.fillText(word + " ", x, y);
        x += ctx.measureText(word + " ").width;
      }
    });
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("Could not create speech highlight graphic.");
    await ffmpeg.writeFile("speech_" + index + ".png", new Uint8Array(await blob.arrayBuffer()));
  };

  const exportVideo = async () => {
    if (!clips.length || exportState === "exporting") return;
    let stage = "Starting export";
    setExportState("exporting");
    setExportProgress(0);
    setExportUrl("");
    setExportMessage(stage);
    logRef.current = [];
    try {
      stage = "Loading FFmpeg engine";
      setExportMessage(stage);
      const ffmpeg = await loadFFmpeg();
      const dims = aspect === "9:16" ? [1080, 1920] : aspect === "1:1" ? [1080, 1080] : [1920, 1080];
      const [width, height] = dims;
      const look = PRESETS[preset];
      const baseVf = "scale=" + width + ":" + height + ":force_original_aspect_ratio=increase,crop=" + width + ":" + height + ",fps=30,setsar=1,eq=contrast=" + look.contrast + ":saturation=" + look.saturation + ":brightness=" + look.brightness;
      const rendered = [];
      let elapsed = 0;
      const usableClips = clips.filter(clip => clip.file && clip.trimEnd - clip.trimStart >= 0.2);
      if (!usableClips.length) throw new Error("No usable video clips are ready. Re-import the footage and wait until its duration appears.");
      for (let i = 0; i < usableClips.length; i++) {
        const clip = usableClips[i];
        const duration = clip.trimEnd - clip.trimStart;
        stage = "Preparing clip " + (i + 1) + " of " + usableClips.length + ": " + clip.name;
        setExportMessage(stage);
        setExportProgress(Math.round((i / usableClips.length) * 65));
        const input = "source_" + i + "_" + safeName(clip.name);
        const output = "render_" + i + ".mp4";
        await ffmpeg.writeFile(input, new Uint8Array(await clip.file.arrayBuffer()));

        stage = "Checking audio stream in " + clip.name;
        setExportMessage(stage);
        logRef.current = [];
        await ffmpeg.exec(["-i", input, "-t", "0.1", "-f", "null", "-"]);
        const hasAudio = logRef.current.some(line => /Audio:/i.test(line));
        const fade = transition === "Soft fade" ? Math.min(0.35, duration / 4) : 0;
        const vf = baseVf + (fade ? ",fade=t=in:st=0:d=" + fade + ",fade=t=out:st=" + Math.max(0, duration - fade) + ":d=" + fade : "");
        const args = ["-ss", String(clip.trimStart), "-i", input];
        if (!hasAudio) args.push("-f", "lavfi", "-t", String(duration), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
        args.push(
          "-t", String(duration),
          "-map", "0:v:0",
          "-map", hasAudio ? "0:a:0" : "1:a:0",
          "-vf", vf,
          "-af", "volume=" + (originalVolume / 100),
          "-c:v", "libx264",
          "-preset", "ultrafast",
          "-crf", quality.startsWith("Web") ? "27" : "20",
          "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          "-ar", "48000",
          "-ac", "2",
          "-shortest",
          output
        );
        stage = "Rendering video clip " + (i + 1) + " of " + usableClips.length;
        setExportMessage(stage);
        const code = await ffmpeg.exec(args);
        if (code !== 0) {
          const details = logRef.current.slice(-8).join(" | ").slice(-900);
          throw new Error(stage + " failed (FFmpeg exit " + code + "). " + (details || "The browser video engine could not encode this source. Try a smaller MP4 file or choose Web export quality."));
        }
        rendered.push(output);
        elapsed += duration;
      }

      let assembledName = rendered[0];
      if (rendered.length > 1) {
        stage = "Joining edited clips";
        setExportMessage(stage);
        await ffmpeg.writeFile("clips.txt", new TextEncoder().encode(rendered.map(name => "file '" + name + "'").join("\n")));
        const joinedCode = await ffmpeg.exec(["-f", "concat", "-safe", "0", "-i", "clips.txt", "-c", "copy", "joined.mp4"]);
        if (joinedCode !== 0) {
          const details = logRef.current.slice(-8).join(" | ").slice(-900);
          throw new Error("Joining clips failed (FFmpeg exit " + joinedCode + "). " + (details || "Check that all source clips can be read."));
        }
        assembledName = "joined.mp4";
      }

      const captionItems = captions.filter(item => item.text.trim() && item.end > item.start);
      const speechItems = speechHighlights.filter(item => item.text.trim() && item.end > item.start);
      const visualItems = visualOverlays.filter(item => item.imageDataUrl && item.end > item.start);
      const needsFinishingPass = captionItems.length > 0 || speechItems.length > 0 || visualItems.length > 0 || Boolean(musicFile);
      let finalName = assembledName;

      if (needsFinishingPass) {
        stage = "Preparing text highlights and visual overlays";
        setExportMessage(stage);
        const args = ["-i", assembledName];
        let nextInputIndex = 1;
        const captionInputs = [];
        const speechInputs = [];
        const visualInputs = [];

        for (let i = 0; i < captionItems.length; i++) {
          await makeCaptionPng(ffmpeg, captionItems[i], i, width, height);
          args.push("-loop", "1", "-framerate", "30", "-i", "caption_" + i + ".png");
          captionInputs.push(nextInputIndex++);
        }
        for (let i = 0; i < speechItems.length; i++) {
          await makeSpeechHighlightPng(ffmpeg, speechItems[i], i, width, height);
          args.push("-loop", "1", "-framerate", "30", "-i", "speech_" + i + ".png");
          speechInputs.push(nextInputIndex++);
        }
        for (let i = 0; i < visualItems.length; i++) {
          stage = "Preparing AI image overlay " + (i + 1) + " of " + visualItems.length;
          setExportMessage(stage);
          const imageResponse = await fetch(visualItems[i].imageDataUrl);
          if (!imageResponse.ok) throw new Error("Could not read a generated visual overlay image.");
          const imageBlob = await imageResponse.blob();
          const mimeType = imageBlob.type || "image/png";
          const extension = mimeType.includes("jpeg") ? "jpg" : mimeType.includes("webp") ? "webp" : "png";
          const imageName = "visual_" + i + "." + extension;
          await ffmpeg.writeFile(imageName, new Uint8Array(await imageBlob.arrayBuffer()));
          args.push("-loop", "1", "-framerate", "30", "-i", imageName);
          visualInputs.push(nextInputIndex++);
        }

        let musicIndex = -1;
        if (musicFile) {
          await ffmpeg.writeFile("music_track", new Uint8Array(await musicFile.arrayBuffer()));
          musicIndex = nextInputIndex;
          args.push("-stream_loop", "-1", "-i", "music_track");
          nextInputIndex++;
        }

        let filter = "";
        let current = "[0:v]";
        const appendFullFrameOverlay = (inputIndex, item, label, index) => {
          const next = "[" + label + index + "]";
          filter += current + "[" + inputIndex + ":v]overlay=0:0:enable='between(t," + item.start.toFixed(3) + "," + item.end.toFixed(3) + ")'" + next + ";";
          current = next;
        };
        captionItems.forEach((item, index) => appendFullFrameOverlay(captionInputs[index], item, "caption", index));
        speechItems.forEach((item, index) => appendFullFrameOverlay(speechInputs[index], item, "speech", index));
        visualItems.forEach((item, index) => {
          const imageLabel = "[cutaway_image_" + index + "]";
          const next = "[cutaway_" + index + "]";
          const overlayWidth = Math.round(width * 0.27);
          filter += "[" + visualInputs[index] + ":v]scale=" + overlayWidth + ":" + overlayWidth + ":force_original_aspect_ratio=decrease,pad=" + overlayWidth + ":" + overlayWidth + ":(ow-iw)/2:(oh-ih)/2:color=0x10151dee,format=rgba" + imageLabel + ";";
          filter += current + imageLabel + "overlay=x=W-w-" + Math.round(width * 0.045) + ":y=H*" + (aspect === "9:16" ? "0.13" : "0.12") + ":enable='between(t," + item.start.toFixed(3) + "," + item.end.toFixed(3) + ")'" + next + ";";
          current = next;
        });
        if (musicIndex >= 0) {
          filter += "[0:a]volume=" + (originalVolume / 100) + "[original];[" + musicIndex + ":a]volume=" + (musicVolume / 100) + "[music];[original][music]amix=inputs=2:duration=first:dropout_transition=2[aout]";
        }
        if (filter.endsWith(";")) filter = filter.slice(0, -1);
        args.push("-filter_complex", filter);
        const hasVideoOverlays = captionItems.length > 0 || speechItems.length > 0 || visualItems.length > 0;
        args.push("-map", hasVideoOverlays ? current : "0:v:0");
        args.push("-map", musicIndex >= 0 ? "[aout]" : "0:a:0");
        args.push(
          "-t", String(elapsed),
          "-c:v", "libx264",
          "-preset", "ultrafast",
          "-crf", quality.startsWith("Web") ? "27" : "20",
          "-pix_fmt", "yuv420p",
          "-c:a", "aac",
          "-b:a", "192k",
          "-movflags", "+faststart",
          "-shortest",
          "final_video.mp4"
        );
        stage = "Rendering spoken highlights, image overlays and soundtrack";
        setExportMessage(stage);
        const finalCode = await ffmpeg.exec(args);
        if (finalCode !== 0) {
          const details = logRef.current.slice(-10).join(" | ").slice(-1000);
          throw new Error(stage + " failed (FFmpeg exit " + finalCode + "). " + (details || "Try removing optional overlays or soundtrack and export again."));
        }
        finalName = "final_video.mp4";
      }

      stage = "Preparing MP4 download";
      setExportMessage(stage);
      const bytes = await ffmpeg.readFile(finalName);
      const videoBlob = new Blob([bytes], { type: "video/mp4" });
      if (!videoBlob.size) throw new Error("The video engine produced an empty MP4 file. Try Web export quality or a shorter source.");
      setExportUrl(URL.createObjectURL(videoBlob));
      setExportProgress(100);
      setExportMessage("Your finished video is ready.");
      setExportState("done");
      setToast("Export completed successfully.");
    } catch (error) {
      console.error("Cutroom export error at " + stage, error, logRef.current.slice(-20));
      const detail = typeof error === "string" ? error :
        (error && typeof error.message === "string" && error.message) ? error.message :
        (error ? JSON.stringify(error) : "Unknown browser or FFmpeg error.");
      setExportState("error");
      setExportMessage(stage + " failed. " + detail + (logRef.current.length ? " · FFmpeg: " + logRef.current.slice(-4).join(" | ").slice(-450) : ""));
    }
  };

  const moveClip = (id, direction) => {
    const index = clips.findIndex(c => c.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= clips.length) return;
    const next = [...clips];
    [next[index], next[target]] = [next[target], next[index]];
    setClips(next);
  };
  const chooseMusic = file => {
    if (!file) return;
    setMusicFile(file);
    setToast("Soundtrack added. It will be mixed during export.");
  };

  return <div className="app-shell">
    <header className="topbar">
      <div className="brand-lockup"><div className="brand-mark"><Clapperboard size={19} /></div><div><div className="brand-name">cutroom<span>•</span></div><div className="brand-caption">AI VIDEO STUDIO</div></div></div>
      <div className="project-name"><span className="live-dot" /> Untitled project <ChevronDown size={13} /></div>
      <div className="top-actions"><div className="local-chip"><span /> LOCAL PROJECT</div><button className="icon-button" title="Project settings" onClick={() => setShowSettings(!showSettings)}><Settings2 size={17} /></button><button className="ai-top-button" onClick={() => setActiveTab("auto")}><BrainCircuit size={15} /> Edit with AI</button><button className="export-top" onClick={exportVideo} disabled={!clips.length || exportState === "exporting"}>{exportState === "exporting" ? <LoaderCircle className="spin" size={15} /> : <ArrowDownToLine size={15} />}Export video</button></div>
    </header>
    {showSettings && <div className="settings-pop"><div className="panel-head"><strong>Project settings</strong><button className="tiny-icon" onClick={() => setShowSettings(false)}><X size={15} /></button></div><label>Export quality<select value={quality} onChange={e => setQuality(e.target.value)}><option>High · 1080p</option><option>Web · smaller file</option></select></label><p>The Gemini key is held only in this browser session. AI analysis sends selected clips to Google; rendering uses FFmpeg WebAssembly.</p></div>}
    <main className="workspace">
      <aside className="left-rail">
        <button className={activeTab === "media" ? "rail-item active" : "rail-item"} onClick={() => setActiveTab("media")}><Film size={19} /><span>Media</span></button>
        <button className={activeTab === "auto" ? "rail-item active" : "rail-item"} onClick={() => setActiveTab("auto")}><BrainCircuit size={19} /><span>Edit with AI</span></button>
        <button className={activeTab === "smart" ? "rail-item active" : "rail-item"} onClick={() => setActiveTab("smart")}><Sparkles size={19} /><span>Smart cut</span>{suggestions.length > 0 && <i>{suggestions.length}</i>}</button>
        <button className={activeTab === "audio" ? "rail-item active" : "rail-item"} onClick={() => setActiveTab("audio")}><AudioLines size={19} /><span>Audio</span></button>
        <button className={activeTab === "captions" ? "rail-item active" : "rail-item"} onClick={() => setActiveTab("captions")}><Captions size={19} /><span>Captions</span></button>
        <div className="rail-bottom"><button className="rail-item" onClick={() => setShowSettings(true)}><CircleHelp size={18} /><span>Guide</span></button></div>
      </aside>

      <aside className="asset-panel">
        {activeTab === "media" && <>
          <div className="panel-heading"><div><span className="eyebrow">YOUR PROJECT</span><h2>Media library</h2></div><span className="count-pill">{clips.length}</span></div>
          <button className="upload-button" onClick={() => inputRef.current?.click()}><Upload size={16} /> Import footage</button>
          <input ref={inputRef} type="file" accept="video/*" multiple hidden onChange={e => { addFiles(e.target.files); e.target.value = ""; }} />
          <div className="drop-mini" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); addFiles(e.dataTransfer.files); }}><FolderOpen size={19} /><span>Drop video files here</span><small>MP4 · MOV · WEBM</small></div>
          {clips.length > 0 && <button className="media-ai-cta" onClick={() => setActiveTab("auto")}><span><BrainCircuit size={17} /><b>Edit my videos with AI</b><small>Make a long video + Instagram Reel automatically</small></span><ChevronRight size={17} /></button>}
          <div className="asset-list">
            {clips.map((clip, i) => <div key={clip.id} className={selectedId === clip.id ? "asset-card selected" : "asset-card"} onClick={() => { setSelectedId(clip.id); setCurrentTime(clip.trimStart); }}>
              <div className="asset-thumb"><video src={clip.url} muted preload="metadata" /><span>{String(i + 1).padStart(2, "0")}</span><button title="Remove clip" onClick={e => { e.stopPropagation(); removeClip(clip.id); }}><X size={12} /></button></div>
              <div className="asset-meta"><strong title={clip.name}>{clip.name}</strong><small>{clip.status === "ready" ? fmt(clip.duration) : clip.status === "error" ? "Could not load" : "Reading…"}</small></div>
            </div>)}
            {!clips.length && <div className="empty-assets"><div className="empty-icon"><Film size={22} /></div><strong>Your story starts here</strong><p>Import raw clips to start building your edit.</p></div>}
          </div>
          <div className="panel-foot-note"><span className="secure-dot" /> Your footage stays on this device</div>
        </>}

        {activeTab === "auto" && <>
          <div className="panel-heading"><div><span className="eyebrow">AI DIRECTOR</span><h2>Edit with AI</h2></div><BrainCircuit className="accent-icon" size={20} /></div>
          <div className="smart-intro auto-intro"><div className="smart-orb"><WandSparkles size={22} /></div><strong>Let AI edit your raw footage.</strong><p>Choose your editing style, describe the result you want, and let AI select scenes and assemble a long-form video plus a vertical Reel.</p></div>
          <div className="auto-field">
            <label>Gemini API key</label>
            <input type="password" autoComplete="off" spellCheck="false" value={geminiApiKey} onChange={e => setGeminiApiKey(e.target.value)} placeholder="Paste your Google AI Studio API key" />
            <a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noreferrer">Get an API key from Google AI Studio ↗</a>
          </div>
          <div className="auto-field"><label>Choose an editing style</label><div className="style-quick-picks"><button type="button" onClick={() => setStoryBrief("Create a polished professional edit. Keep the strongest relevant moments, remove mistakes and dead time, maintain a clear beginning-middle-end story, use clean tasteful transitions, balanced colour and restrained captions.")}>Professional</button><button type="button" onClick={() => setStoryBrief("Create a cinematic edit with a strong visual story, beautiful pacing, atmospheric moments, smooth transitions, rich but natural colour grading and minimal elegant captions.")}>Cinematic</button><button type="button" onClick={() => setStoryBrief("Create an engaging Instagram/YouTube short-form edit. Open with the strongest hook, use concise energetic pacing, keep only the most compelling moments, frame important action centrally and use short readable captions.")}>Reels / Shorts</button><button type="button" onClick={() => setStoryBrief("Create a polished product or brand promotional video. Prioritise clear product/service shots, strongest proof and benefit moments visible in the footage, professional pacing and clean branded-style captions. Do not invent claims.")}>Product / Brand Ad</button></div></div>
          <div className="auto-field">
            <label>What should this video communicate? <span>OPTIONAL</span></label>
            <textarea value={storyBrief} onChange={e => setStoryBrief(e.target.value)} rows={3} maxLength={700} placeholder="Example: Create a polished brand film showing our bus interiors, passenger comfort and travel experience. Remove setup shots and repeated takes." />
          </div>
          <div className="auto-version-preview">
            <div><span className="version-icon landscape"><Film size={14} /></span><span><strong>Long-form video</strong><small>16:9 · Cinematic grade · Story flow</small></span><b>01</b></div>
            <div><span className="version-icon portrait"><Clapperboard size={14} /></span><span><strong>Instagram / YouTube Reel</strong><small>9:16 · Highlight cut · Fast pacing</small></span><b>02</b></div>
          </div>
          <label className="consent-check"><input type="checkbox" checked={aiConsent} onChange={e => setAiConsent(e.target.checked)} /><span>I agree to upload the selected raw video clips to Google Gemini for speech/video analysis and generate relevant visual cutaways. Temporary uploaded video files are queued for deletion after analysis.</span></label>
          <button className="primary-wide auto-create-button" onClick={createAutoEdits} disabled={!clips.length || aiBusy}>
            {aiBusy ? <><LoaderCircle className="spin" size={16} /> AI is editing your footage…</> : <><WandSparkles size={16} /> Edit my videos with AI</>}
          </button>
          {aiMessage && <div className={aiBusy ? "scan-status ai-running" : "scan-status"}>{aiBusy && <LoaderCircle className="spin" size={13} />} {aiMessage}</div>}
          {autoVersions && <div className="auto-results">
            <div className="suggestions-head"><strong>Your AI edit versions</strong><span>READY TO REVIEW</span></div>
            <div className="version-switch">
              <button className={activeAutoVersion === "long" ? "version-choice active" : "version-choice"} onClick={() => applyAutoVersion("long")} disabled={!autoVersions.long.clips.length}><strong>Long Form</strong><small>{fmt(autoVersions.long.duration)} · {autoVersions.long.clips.length} scenes</small></button>
              <button className={activeAutoVersion === "reel" ? "version-choice active" : "version-choice"} onClick={() => applyAutoVersion("reel")} disabled={!autoVersions.reel.clips.length}><strong>Reel 9:16</strong><small>{fmt(autoVersions.reel.duration)} · {autoVersions.reel.clips.length} scenes</small></button>
            </div>
            <div className="auto-layer-summary">
              <div><AudioLines size={14} /><strong>{(activeAutoVersion === "reel" ? autoVersions.reel.speechHighlights : autoVersions.long.speechHighlights).length}</strong><span>spoken highlights</span></div>
              <div><Sparkles size={14} /><strong>{(activeAutoVersion === "reel" ? autoVersions.reel.visualOverlays : autoVersions.long.visualOverlays).length}</strong><span>image overlays</span></div>
            </div>
            {autoSummary && <p className="auto-summary">{autoSummary}</p>}
            <p className="helper-text">Important spoken phrases are timed to the audio, with key words in bold. AI-generated cutaway images appear during relevant moments. Both layers are burned into the exported MP4.</p>
            <p className="helper-text">Choose a version to load it into the timeline. Render and download each version separately. Add your own licensed soundtrack in Audio before exporting.</p>
          </div>}
          <p className="disclaimer">AI scene analysis sends footage to Google Gemini using your own API key. API quotas and charges depend on your Google AI Studio account. Your key is kept only in this browser session and is not saved to GitHub or Vercel.</p>
        </>}

        {activeTab === "smart" && <>
          <div className="panel-heading"><div><span className="eyebrow">AI ASSIST</span><h2>Smart cut</h2></div><Sparkles className="accent-icon" size={20} /></div>
          <div className="smart-intro"><div className="smart-orb"><WandSparkles size={22} /></div><strong>Find the dead space.</strong><p>Scan for long silences, black frames and unusually static stretches. Review every suggested cut before it changes your timeline.</p></div>
          <button className="primary-wide" onClick={scanAll} disabled={!clips.length || scanState === "scanning"}>{scanState === "scanning" ? <><LoaderCircle className="spin" size={16} /> Scanning footage…</> : <><Sparkles size={16} /> Scan all footage</>}</button>
          {scanMessage && <div className="scan-status">{scanMessage}</div>}
          <div className="detector-list">
            <div><span className="detector-icon silence"><AudioLines size={15} /></span><span><strong>Long silence</strong><small>Low audio energy</small></span><span className="detector-state">Detect</span></div>
            <div><span className="detector-icon black"><Crop size={15} /></span><span><strong>Black frames</strong><small>Very dark picture samples</small></span><span className="detector-state">Detect</span></div>
            <div><span className="detector-icon static"><Activity size={15} /></span><span><strong>Static footage</strong><small>Low visual change</small></span><span className="detector-state">Review</span></div>
          </div>
          <div className="suggestions-head"><strong>Suggested cuts</strong><span>{suggestions.length} found</span></div>
          {suggestions.length > 0 && <button className="apply-all" onClick={acceptAllCuts}><Check size={14} /> Apply all suggestions</button>}
          <div className="suggestion-list">
            {suggestions.map(s => {
              const clip = clips.find(c => c.id === s.clipId);
              return <div className="suggestion" key={s.id}><div className="suggestion-top"><span className="suggestion-tag">{s.types.includes("silence") ? "Silence" : s.types.includes("black") ? "Black frame" : "Static shot"}</span><strong>{fmt(s.end - s.start)}</strong></div><div className="suggestion-detail">{clip?.name || "Clip"} · {fmt(s.start)}–{fmt(s.end)}</div><div className="suggestion-actions"><button onClick={() => { setSelectedId(s.clipId); setCurrentTime(s.start); setActiveTab("media"); }}><Play size={12} /> Preview</button><button onClick={() => acceptCut(s)}><Scissors size={12} /> Cut section</button></div></div>;
            })}
            {scanState === "done" && !suggestions.length && <div className="no-suggestions"><BadgeCheck size={19} /><span>No obvious dead-space sections found.</span></div>}
            {!suggestions.length && scanState !== "done" && <p className="muted-small">Run a scan to see reviewable cut suggestions here.</p>}
          </div>
          <p className="disclaimer">Smart cut detects audio and visual patterns, not story relevance. Always review before applying.</p>
        </>}

        {activeTab === "audio" && <>
          <div className="panel-heading"><div><span className="eyebrow">SOUND DESIGN</span><h2>Audio mix</h2></div><AudioLines className="accent-icon" size={20} /></div>
          <div className="audio-card"><div className="audio-art"><Music2 size={23} /></div><div className="audio-title"><strong>{musicFile ? musicFile.name : "Add a soundtrack"}</strong><small>{musicFile ? "Ready for export" : "Bring your edit to life"}</small></div>{musicFile && <button className="tiny-icon" onClick={() => setMusicFile(null)}><X size={15} /></button>}</div>
          <button className="outline-wide" onClick={() => musicRef.current?.click()}><Plus size={15} /> Choose audio file</button>
          <input ref={musicRef} type="file" accept="audio/*" hidden onChange={e => chooseMusic(e.target.files?.[0])} />
          <div className="mix-control"><div className="mix-label"><span><Volume2 size={15} /> Original clip audio</span><b>{originalVolume}%</b></div><input type="range" min="0" max="150" value={originalVolume} onChange={e => setOriginalVolume(Number(e.target.value))} /></div>
          <div className="mix-control"><div className="mix-label"><span><Music2 size={15} /> Music volume</span><b>{musicVolume}%</b></div><input type="range" min="0" max="100" value={musicVolume} onChange={e => setMusicVolume(Number(e.target.value))} disabled={!musicFile} /></div>
          <div className="audio-tip"><Lightbulb size={16} /><span>Keep music below dialogue. The soundtrack loops to fit your final sequence.</span></div>
        </>}

        {activeTab === "captions" && <>
          <div className="panel-heading"><div><span className="eyebrow">TITLES & TEXT</span><h2>Captions</h2></div><Captions className="accent-icon" size={20} /></div>
          <div className="caption-form"><label>Caption text</label><textarea value={captionDraft} onChange={e => setCaptionDraft(e.target.value)} placeholder="Type a title, message or subtitle…" rows={3} maxLength={140} /><div className="caption-form-foot"><small>Added at the current sequence position</small><button className="small-primary" onClick={addCaption} disabled={!captionDraft.trim()}><Plus size={13} /> Add caption</button></div></div>
          <div className="suggestions-head"><strong>Text overlays</strong><span>{captions.length}</span></div>
          <div className="caption-list">
            {captions.map((c, i) => <div className="caption-item" key={c.id}><div className="caption-index">{String(i + 1).padStart(2, "0")}</div><div className="caption-content"><strong>{c.text}</strong><small>{fmt(c.start)} – {fmt(c.end)}</small><div className="caption-timing"><label>In <input type="number" min="0" max={totalDuration || 999} step=".1" value={c.start} onChange={e => setCaptions(prev => prev.map(x => x.id === c.id ? { ...x, start: Math.max(0, Number(e.target.value)) } : x))} /></label><label>Out <input type="number" min="0" max={totalDuration || 999} step=".1" value={c.end} onChange={e => setCaptions(prev => prev.map(x => x.id === c.id ? { ...x, end: Math.max(0, Number(e.target.value)) } : x))} /></label></div></div><button className="tiny-icon" onClick={() => setCaptions(prev => prev.filter(x => x.id !== c.id))}><Trash2 size={14} /></button></div>)}
            {!captions.length && <p className="muted-small">Your added titles and captions will appear here.</p>}
          </div>
          <div className="caption-note">Text overlays are burned into the final MP4 during export.</div>
        </>}
      </aside>

      <section className="edit-stage">
        <div className="stage-toolbar"><div className="stage-breadcrumb"><span>EDITOR</span><ChevronRight size={13} /><strong>{selected ? selected.name : "No clip selected"}</strong></div><div className="stage-tools"><span className="resolution-pill">PREVIEW</span><button className="icon-button compact" title="Fit preview"><Maximize2 size={15} /></button></div></div>
        <div className="preview-wrap">
          <div className={"preview-frame " + (aspect === "9:16" ? "portrait" : aspect === "1:1" ? "square" : "landscape")}>
            {selected ? <video key={selected.id} ref={videoRef} src={selected.url} controls={false} playsInline onLoadedMetadata={e => { e.currentTarget.currentTime = selected.trimStart; }} onTimeUpdate={e => { if (e.currentTarget.currentTime >= selected.trimEnd) { e.currentTarget.pause(); e.currentTarget.currentTime = selected.trimStart; } }} /> : <div className="preview-empty"><div className="preview-empty-mark"><Clapperboard size={28} /></div><strong>Your canvas is ready</strong><p>Import raw footage to begin creating.</p><button onClick={() => inputRef.current?.click()}><Upload size={14} /> Import videos</button></div>}
            {selected && !playing && <button className="big-play" onClick={togglePlay}><Play size={21} fill="currentColor" /></button>}
            {activeVisualOverlay && <div className="visual-cutaway-preview"><img src={activeVisualOverlay.imageDataUrl} alt={activeVisualOverlay.label || "AI generated illustrative overlay"} /><span>{activeVisualOverlay.label || "AI visual"}</span></div>}
          {activeSpeechHighlight && <div className="speech-highlight-preview"><small>KEY MOMENT</small><div>{activeSpeechHighlight.text.split(/(\s+)/).map((word, index) => {
            const clean = word.toLowerCase().replace(/[^\w]/g, "");
            const hot = (activeSpeechHighlight.highlightWords || []).some(value => value.toLowerCase().replace(/[^\w]/g, "") === clean);
            return hot ? <strong key={index}>{word}</strong> : <span key={index}>{word}</span>;
          })}</div></div>}
          {selected && <div className="preview-overlay-top"><span>{aspect}</span><span>SOURCE PREVIEW</span></div>}
          </div>
        </div>
        <div className="transport"><div className="transport-left"><button className="play-control" onClick={togglePlay} disabled={!selected}>{playing ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}</button><span className="time-readout">{fmt(currentTime)} <i>/</i> {fmt(selected?.duration || 0)}</span></div><div className="scrub-area"><input aria-label="Preview position" type="range" min={selected?.trimStart || 0} max={Math.max((selected?.trimEnd || 1) - 0.01, 0.01)} step=".05" value={currentTime} onChange={e => seek(Number(e.target.value))} disabled={!selected} /></div><div className="transport-right"><span>{clips.length} clips</span><span className="transport-divider" /><span>{fmt(totalDuration)}</span></div></div>
        <div className="timeline-section">
          <div className="timeline-heading"><div><span className="eyebrow">SEQUENCE</span><strong>Timeline</strong></div><div className="timeline-actions"><span className="timeline-total">{fmt(totalDuration)} total</span><button className="tiny-icon" title="Add more clips" onClick={() => inputRef.current?.click()}><Plus size={16} /></button><button className="tiny-icon" title="Zoom timeline"><ZoomIn size={15} /></button></div></div>
          <div className="timeline-ruler"><span>00:00</span><span>{fmt(totalDuration / 4)}</span><span>{fmt(totalDuration / 2)}</span><span>{fmt(totalDuration * .75)}</span><span>{fmt(totalDuration)}</span></div>
          <div className="timeline-track-area"><div className="track-label"><Film size={14} /><span>VIDEO</span></div><div className="track-content">
            {clips.length ? <div className="clip-track">{clips.map((clip, i) => {
              const duration = Math.max(.2, clip.trimEnd - clip.trimStart);
              return <div key={clip.id} onClick={() => { setSelectedId(clip.id); setCurrentTime(clip.trimStart); }} className={selectedId === clip.id ? "timeline-clip chosen" : "timeline-clip"} style={{ flexGrow: duration, minWidth: "76px" }}>
                <div className="clip-filmstrip"><span /><span /><span /><span /><span /></div><div className="clip-track-meta"><strong>{clip.name}</strong><small>{fmt(duration)}</small></div>
                {selectedId === clip.id && <div className="trim-range"><span>{fmt(clip.trimStart)}</span><span>{fmt(clip.trimEnd)}</span></div>}
                <div className="clip-move"><button title="Move left" onClick={e => { e.stopPropagation(); moveClip(clip.id, -1); }} disabled={i === 0}>‹</button><button title="Move right" onClick={e => { e.stopPropagation(); moveClip(clip.id, 1); }} disabled={i === clips.length - 1}>›</button></div>
              </div>;
            })}</div> : <button className="timeline-empty" onClick={() => inputRef.current?.click()}><Plus size={15} /> Add footage to timeline</button>}
          </div><div className="playhead-line" style={{ left: "calc(86px + " + (totalDuration ? currentTimelineTime / totalDuration * 100 : 0) + "%)" }} /></div>
          <div className="track-row"><div className="track-label"><AudioLines size={14} /><span>AUDIO</span></div><div className="track-content"><div className={musicFile ? "audio-track has-audio" : "audio-track"}>{musicFile ? <><AudioLines size={14} /><span>{musicFile.name}</span><div className="wave-bars">{Array.from({ length: 48 }, (_, i) => <i key={i} style={{ height: (8 + ((i * 17) % 22)) + "px" }} />)}</div></> : <span>Original clip audio</span>}</div></div></div>
          {captions.length > 0 && <div className="track-row"><div className="track-label"><Captions size={14} /><span>TEXT</span></div><div className="track-content"><div className="text-track">{captions.map(c => <span key={c.id} title={c.text} style={{ left: (totalDuration ? c.start / totalDuration * 100 : 0) + "%", width: (totalDuration ? Math.max(5, (c.end - c.start) / totalDuration * 100) : 8) + "%" }}>{c.text}</span>)}</div></div></div>}
          {speechHighlights.length > 0 && <div className="track-row"><div className="track-label"><AudioLines size={14} /><span>SPEECH</span></div><div className="track-content"><div className="speech-track">{speechHighlights.map(item => <span key={item.id} title={item.text} style={{ left: (totalDuration ? item.start / totalDuration * 100 : 0) + "%", width: (totalDuration ? Math.max(2, (item.end - item.start) / totalDuration * 100) : 4) + "%" }} />)}</div></div></div>}
          {visualOverlays.length > 0 && <div className="track-row"><div className="track-label"><Sparkles size={14} /><span>B-ROLL</span></div><div className="track-content"><div className="visual-track">{visualOverlays.map(item => <span key={item.id} title={item.label} style={{ left: (totalDuration ? item.start / totalDuration * 100 : 0) + "%", width: (totalDuration ? Math.max(3, (item.end - item.start) / totalDuration * 100) : 4) + "%" }} />)}</div></div></div>}
        </div>
        <div className="trim-panel">
          <div className="trim-title"><div><Scissors size={15} /><strong>Precision trim</strong></div><span>NON-DESTRUCTIVE</span></div>
          {selected ? <><div className="trim-sliders">
            <label><span>IN POINT <b>{fmt(selected.trimStart)}</b></span><input type="range" min="0" max={Math.max(0, selected.trimEnd - .2)} step=".05" value={selected.trimStart} onChange={e => { const value = Number(e.target.value); updateClip(selected.id, { trimStart: value }); if (currentTime < value) seek(value); }} /></label>
            <label><span>OUT POINT <b>{fmt(selected.trimEnd)}</b></span><input type="range" min={Math.min(selected.duration, selected.trimStart + .2)} max={selected.duration || 1} step=".05" value={selected.trimEnd} onChange={e => updateClip(selected.id, { trimEnd: Number(e.target.value) })} /></label>
          </div><div className="trim-footer"><span>Source: {fmt(selected.duration)} · Edit: {fmt(selectedDuration)}</span><button onClick={() => updateClip(selected.id, { trimStart: 0, trimEnd: selected.duration })}>Reset trim</button></div></> : <div className="trim-empty">Select a clip to adjust its in and out points.</div>}
        </div>
      </section>

      <aside className="right-panel">
        <div className="panel-heading inspector-heading"><div><span className="eyebrow">FINISHING</span><h2>Inspector</h2></div><WandSparkles className="accent-icon" size={19} /></div>
        <div className="inspector-section"><div className="section-title"><span><Sparkles size={14} /> Colour grade</span><button onClick={() => setPreset("Natural")}>Reset</button></div><div className="preset-grid">
          {Object.keys(PRESETS).map(name => <button key={name} onClick={() => setPreset(name)} className={preset === name ? "preset active" : "preset"}><span className={"preset-swatch swatch-" + name.toLowerCase()} /><strong>{name}</strong></button>)}
        </div><div className="grade-note"><span className="grade-dot" /> {preset} look applied to all clips on export</div></div>
        <div className="inspector-section"><div className="section-title"><span><Crop size={14} /> Canvas format</span></div><div className="aspect-options">
          <button className={aspect === "16:9" ? "aspect active" : "aspect"} onClick={() => setAspect("16:9")}><span className="aspect-box wide" /><strong>Landscape</strong><small>16:9</small></button>
          <button className={aspect === "9:16" ? "aspect active" : "aspect"} onClick={() => setAspect("9:16")}><span className="aspect-box tall" /><strong>Portrait</strong><small>9:16</small></button>
          <button className={aspect === "1:1" ? "aspect active" : "aspect"} onClick={() => setAspect("1:1")}><span className="aspect-box square" /><strong>Square</strong><small>1:1</small></button>
        </div></div>
        <div className="inspector-section"><div className="section-title"><span><Layers3 size={14} /> Transitions</span></div><div className="transition-select"><select value={transition} onChange={e => setTransition(e.target.value)}><option>Clean cut</option><option>Soft fade</option></select><ChevronDown size={14} /></div><p className="helper-text">Soft fade adds a short fade at each clip boundary.</p></div>
        <div className="inspector-section quick-stats"><div className="section-title"><span><Gauge size={14} /> Sequence overview</span></div><div className="stat-row"><span>Clips in edit</span><b>{clips.length}</b></div><div className="stat-row"><span>Final duration</span><b>{fmt(totalDuration)}</b></div><div className="stat-row"><span>Text overlays</span><b>{captions.length}</b></div><div className="stat-row"><span>Soundtrack</span><b>{musicFile ? "Added" : "Original"}</b></div></div>
        <div className="export-card"><div className="export-card-top"><div className="export-icon"><ArrowDownToLine size={17} /></div><div><strong>Ready to render?</strong><small>Export your finished edit</small></div></div><div className="export-specs"><span>MP4 · H.264</span><span>{aspect} · 30 FPS</span></div><button className="primary-wide export-button" onClick={exportVideo} disabled={!clips.length || exportState === "exporting"}>{exportState === "exporting" ? <><LoaderCircle size={15} className="spin" /> Rendering…</> : <><Sparkles size={15} /> Render final video</>}</button>
          {exportState === "exporting" && <div className="progress-wrap"><div><span>{exportMessage}</span><b>{exportProgress}%</b></div><div className="progress-track"><i style={{ width: exportProgress + "%" }} /></div></div>}
          {exportState === "error" && <p className="export-error">{exportMessage}</p>}
          {exportState === "done" && exportUrl && <div className="download-ready"><BadgeCheck size={16} /><span>Video ready</span><a href={exportUrl} download={activeAutoVersion === "reel" ? "cutroom-reel.mp4" : activeAutoVersion === "long" ? "cutroom-long-form.mp4" : "cutroom-final.mp4"}>Download MP4</a></div>}
        </div>
        <div className="local-note"><span className="secure-dot" /> Browser rendering · Gemini AI analysis</div>
      </aside>
    </main>
    {toast && <div className="toast"><Check size={15} />{toast}</div>}
    <footer className="statusbar"><span><i className="status-green" /> Editing session active</span><span>Cutroom Studio <b>v1.0</b></span><span>Made for creators</span></footer>
  </div>;
}

export default App;
