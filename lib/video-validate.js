// Request validation for Listing Video — mirrors the Flask app's rules
// (_collect_images, _sniff_image_type, _read_image, _validate_settings).
import {
  ALLOWED_MIME, DURATIONS, DEFAULT_DURATION, DEFAULT_RATIO, MAX_IMAGES,
  MAX_IMAGE_BYTES, MAX_PROMPT_CHARS, RATIOS, RESOLUTION,
} from "./video-config.js";
import { isMotion } from "./video-studio-config.js";

export class ValidationError extends Error {
  constructor(message, code = "invalid_request") {
    super(message);
    this.code = code;
    this.status = 400;
  }
}

// Magic-byte sniff — never trust the client's declared type.
export function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export function decodeImage(item, index) {
  const n = index + 1;
  let b64 = item && typeof item === "object" ? item.data : item;
  if (typeof b64 !== "string" || !b64) throw new ValidationError(`Photo ${n} is empty.`, "bad_image");
  const comma = b64.indexOf(",");
  if (b64.startsWith("data:") && comma > 0) b64 = b64.slice(comma + 1);
  // Cheap size pre-check before decoding (base64 is ~4/3 of the bytes).
  if (b64.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8) {
    throw new ValidationError(`Photo ${n} is over 10 MB. Use a smaller photo.`, "image_too_large");
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new ValidationError(`Photo ${n} is not valid image data.`, "bad_image");
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length) throw new ValidationError(`Photo ${n} is empty.`, "bad_image");
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new ValidationError(`Photo ${n} is over 10 MB. Use a smaller photo.`, "image_too_large");
  }
  const mime = sniffImageType(bytes);
  if (!mime || !ALLOWED_MIME.includes(mime)) {
    throw new ValidationError(`Photo ${n} must be a JPEG, PNG, or WebP image.`, "bad_image_type");
  }
  return { bytes, mime_type: mime };
}

// opts.maxImages: a pack video takes more photos than one render (they are split across its shots).
export function validateVideoRequest(body, opts = {}) {
  const maxImages = opts.maxImages || MAX_IMAGES;
  const data = body && typeof body === "object" ? body : {};

  const prompt = typeof data.prompt === "string" ? data.prompt.trim() : "";
  if (!prompt) throw new ValidationError("Please type what should happen in the video.", "empty_prompt");
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new ValidationError(`That direction is ${prompt.length} characters; the limit is ${MAX_PROMPT_CHARS}.`, "prompt_too_long");
  }

  const duration = data.duration === undefined || data.duration === null || data.duration === ""
    ? DEFAULT_DURATION : Number(data.duration);
  if (!Number.isInteger(duration) || !DURATIONS.includes(duration)) {
    throw new ValidationError(`Length must be one of ${DURATIONS.join(", ")} seconds.`, "bad_duration");
  }

  const ratio = data.aspect_ratio || DEFAULT_RATIO;
  if (!RATIOS.includes(ratio)) throw new ValidationError("Aspect ratio must be 16:9 or 9:16.", "bad_ratio");

  const resolution = data.resolution || RESOLUTION;
  if (resolution !== RESOLUTION) throw new ValidationError("The demo renders 720p only.", "bad_resolution");

  const list = Array.isArray(data.images) ? data.images : [];
  if (!list.length) throw new ValidationError("Please add at least one listing photo.", "no_images");
  if (list.length > maxImages) {
    throw new ValidationError(`Please use at most ${maxImages} photos${maxImages === MAX_IMAGES ? ". Gemini Omni 1.2 Flash allows six" : " for a full-length video"}.`, "too_many_images");
  }
  const images = list.map(decodeImage);

  // Required acknowledgements (Illinois digital-replica consent, NAR-style
  // AI disclosure, and the honest-listing rule).
  const ack = data.acknowledgements && typeof data.acknowledgements === "object" ? data.acknowledgements : {};
  if (ack.no_property_changes !== true) {
    throw new ValidationError("Please confirm the clip must not add, remove, or change property features.", "ack_property");
  }
  if (ack.ai_disclosure !== true) {
    throw new ValidationError("Please confirm you will label this clip as AI-generated wherever you share it.", "ack_disclosure");
  }
  const hasPeople = data.has_people === true;
  if (hasPeople && ack.people_consent !== true) {
    throw new ValidationError("This clip shows a person. Confirm you have their written consent to create an AI likeness.", "ack_consent");
  }

  // Optional per-photo camera move (see MOTIONS). Missing entries mean "auto".
  const rawMotions = data.motions === undefined || data.motions === null ? [] : data.motions;
  if (!Array.isArray(rawMotions) || rawMotions.length > images.length) throw new ValidationError("Camera moves must be a list with one entry per photo.", "bad_motion");
  const motions = images.map((_, i) => {
    const m = rawMotions[i] === undefined || rawMotions[i] === "" ? "auto" : rawMotions[i];
    if (!isMotion(m)) throw new ValidationError(`Photo ${i + 1} has an unknown camera move.`, "bad_motion");
    return m;
  });

  return { prompt, duration, ratio, resolution, images, motions, hasPeople, acknowledgements: {
    no_property_changes: true, ai_disclosure: true, people_consent: hasPeople ? true : false,
  } };
}
