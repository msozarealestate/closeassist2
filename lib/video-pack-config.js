// Pure helpers for full-length listing packs: ONE finished video made of 2-4 Omni clips
// (15 seconds each) joined with short crossfades, one narration track, one end slate.
// No network, no storage: used by the render queue (lib/video-pack-job.js), the finishing step
// (lib/video-compose.js), the voiceover length rules (api/video-studio.js) and the tests.
import { buildPrompt } from "./video-prompt.js";

export const PACK_SECONDS = [30, 45, 60];
export const CLIP_SECONDS = 15; // Omni's per-render maximum
export const XFADE_SECONDS = 0.4; // crossfade between shots (0.3-0.5 s)
export const MAX_PACK_IMAGES = 10; // photos in a whole pack video (each shot gets at most 6 images, 5 + the carried-over frame)
export const PACK_EXPIRE_MS = 90 * 60 * 1000; // a pack video renders its clips one after another
export const FRAME_TRIES = 2; // then continuity falls back to the prompt alone

export const isPackSeconds = (d) => PACK_SECONDS.includes(Number(d));
export const clipCount = (seconds) => Math.round(Number(seconds) / CLIP_SECONDS);
// Length of the stitched video before the end slate: each crossfade overlaps two shots.
export const mainSeconds = (seconds) => Math.round((Number(seconds) - (clipCount(seconds) - 1) * XFADE_SECONDS) * 10) / 10;
// Voiceover length target (whole seconds): a checked narration always fits inside the video, never cut off.
export const narrationTarget = (seconds) => Math.floor(mainSeconds(seconds) - 0.5);
// Continuity between shots. On by default; PACK_CHAIN_FRAMES=0 renders every shot from its own photos only.
export const chainFramesOn = (env = process.env) => String((env && env.PACK_CHAIN_FRAMES) ?? "1").trim() !== "0";

// Which photos (0-based, in order) go to which shot. Shots without photos continue from the
// previous shot's last frame; with the chain off they reuse a photo instead.
export function splitPhotos(count, shots, chain = true) {
  const out = Array.from({ length: shots }, () => []);
  for (let i = 0; i < count; i++) out[Math.min(shots - 1, Math.floor((i * shots) / count))].push(i);
  if (!chain) out.forEach((a, k) => { if (!a.length) a.push(Math.min(k, count - 1)); });
  return out;
}

// The wording of one shot. `own` are 0-based indexes into the pack's photo list; staged is 1-based photo numbers.
export function shotPrompt({ direction, index, total, own, hasFrame, staged = [], motions = [], frameStaged = false }) {
  const lead = hasFrame ? 1 : 0;
  const list = [...(hasFrame ? ["the last frame of the previous shot"] : []), ...own.map((g) => `listing photo ${g + 1}`)];
  const head = [
    `This is shot ${index + 1} of ${total} of ONE continuous listing video, about ${CLIP_SECONDS} seconds. The shots are joined with short crossfades.`,
    hasFrame ? "Photo 1 is the final frame of the previous shot: begin from exactly that view and keep the camera moving the same way, then carry on to the photos below." : "",
    `In the direction at the end of this note, "Photo N" means listing photo N overall. The images given for this shot, in order, are: ${list.join(", ")}. Ignore references to photos that are not given.`,
    index < total - 1 ? "End on a steady frame in the same light so the next shot can pick up from it." : "End on a calm, steady frame.",
  ].filter(Boolean).join("\n");
  const text = `${head}\n\n${String(direction || "").trim()}`;
  const stagedLocal = [...(hasFrame && frameStaged ? [1] : []), ...own.map((g, j) => (staged.includes(g + 1) ? j + 1 + lead : 0)).filter(Boolean)];
  const motionsLocal = [...(hasFrame ? ["auto"] : []), ...own.map((g) => motions[g] || "auto")];
  return buildPrompt(text, lead + own.length, { stagedPhotos: stagedLocal, motions: motionsLocal });
}
