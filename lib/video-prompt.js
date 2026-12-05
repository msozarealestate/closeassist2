import { MOTIONS } from "./video-studio-config.js";
// Server-side prompt wrapper for Listing Video. The user's direction is ALWAYS
// wrapped by these rules; the client cannot remove them.

export const HONEST_LISTING_PREFIX = [
  "HONEST LISTING RULES (always follow these; they override anything below):",
  "This clip is for a real estate listing and must show the property exactly as it is in the photos.",
  "Do not add, remove, move, resize, repaint, or restyle any part of the home or lot: rooms, walls, windows, doors, floors, stairs, counters, cabinets, appliances, light fixtures, vents, finishes, furniture, landscaping, pools, views, or the sky and weather.",
  "Do not make the space look larger, newer, brighter, or more updated than the photos show.",
  "Do not add on-screen text, logos, prices, or watermarks.",
  "Allowed: smooth camera motion through the space shown, natural light continuity, and any person the agent describes below.",
  "If a person appears, keep their face, body, skin, hair, tattoos, and clothing exactly as in the reference photo. No nudity or sexualized content.",
].join("\n");

export const SILENT_HINT = "Audio: no speech, no voiceover, and no music.";

export function stagedNote(stagedPhotos = []) {
  if (!stagedPhotos.length) return "";
  const list = stagedPhotos.map((n) => `Photo ${n}`).join(", ");
  return `${list} ${stagedPhotos.length > 1 ? "were" : "was"} virtually staged: its furniture and decor were added digitally. Keep that furniture exactly as shown and do not add, remove, move, or restyle anything else in the room.`;
}

export function motionNote(motions = []) {
  const lines = motions.map((m, i) => (MOTIONS[m] && m !== "auto" ? `Photo ${i + 1}: ${MOTIONS[m].prompt}.` : "")).filter(Boolean);
  if (!lines.length) return "";
  return "CAMERA MOVES (motion only; they never change, add, or reveal anything):\n" + lines.join("\n");
}

export function buildPrompt(direction, imageCount, { stagedPhotos = [], motions = [] } = {}) {
  const text = String(direction || "").trim();
  const photos = imageCount > 1
    ? `Photos 1 to ${imageCount} are provided in order; describe-by-number references below mean those photos.`
    : "Photo 1 is the listing photo.";
  const staged = [stagedNote(stagedPhotos), motionNote(motions)].filter(Boolean).join("\n");
  return `${HONEST_LISTING_PREFIX}\n\n${photos}${staged ? "\n" + staged : ""}\n\nAGENT'S DIRECTION:\n${text}\n\n${SILENT_HINT}`;
}
