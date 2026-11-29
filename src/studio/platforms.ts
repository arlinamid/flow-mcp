// Where finished films go: frame, length and size limits, loudness, and the strips each app's own interface covers.
// One table for flow_qc, flow_deliver and the flow-delivery skill. Figures adapted from Viprasol-Tech's
// claude-video-editing-skills (MIT); `thirdParty` marks limits that come from third parties or change often.
// captionPosition is flow-mcp's own, measured with its caption renderer on a 1080x1920 frame (2026-11-29): `bottom`
// puts a caption's lower edge 21% above the bottom, position 65 puts it 33% above. The side strips go to the caption
// renderer as `safe`, which narrows the caption box and re-wraps the lines to fit between them.

export interface Platform {
  id: string;
  label: string;
  width: number;
  height: number;
  /** Longest video the platform takes, in seconds. */
  maxSeconds: number;
  /** Largest file it takes, in bytes. */
  maxBytes?: number;
  lufs: number;
  truePeak: number;
  videoKbps: number;
  /** Fractions of the frame its interface covers. */
  safe: { top: number; bottom: number; left: number; right: number };
  /** flow_captions position that keeps captions out of the covered strips. */
  captionPosition: "bottom" | number;
  thirdParty?: string[];
  takesSrt: boolean;
}

const border = { top: 0.05, bottom: 0.05, left: 0.05, right: 0.05 };

export const PLATFORMS: Record<string, Platform> = {
  tiktok: { id: "tiktok", label: "TikTok", width: 1080, height: 1920, maxSeconds: 600, maxBytes: 4e9, lufs: -14, truePeak: -1, videoKbps: 10000, safe: { top: 0.06, bottom: 0.25, left: 0, right: 0.14 }, captionPosition: 65, takesSrt: false },
  reels: { id: "reels", label: "Instagram Reels", width: 1080, height: 1920, maxSeconds: 180, maxBytes: 4e9, lufs: -14, truePeak: -1, videoKbps: 10000, safe: { top: 0.12, bottom: 0.18, left: 0, right: 0.06 }, captionPosition: "bottom", thirdParty: ["maxSeconds (Reels can run to 20 min; 3 min is the recommended length)", "maxBytes"], takesSrt: false },
  shorts: { id: "shorts", label: "YouTube Shorts", width: 1080, height: 1920, maxSeconds: 180, lufs: -14, truePeak: -1, videoKbps: 10000, safe: { top: 0.13, bottom: 0.22, left: 0, right: 0.14 }, captionPosition: 65, takesSrt: false },
  youtube: { id: "youtube", label: "YouTube", width: 1920, height: 1080, maxSeconds: 43200, maxBytes: 256e9, lufs: -14, truePeak: -1, videoKbps: 8000, safe: border, captionPosition: "bottom", takesSrt: true },
  linkedin: { id: "linkedin", label: "LinkedIn", width: 1080, height: 1350, maxSeconds: 600, maxBytes: 5e9, lufs: -14, truePeak: -1, videoKbps: 8000, safe: border, captionPosition: "bottom", thirdParty: ["maxSeconds", "maxBytes"], takesSrt: true },
  facebook: { id: "facebook", label: "Facebook feed", width: 1080, height: 1350, maxSeconds: 14400, maxBytes: 10e9, lufs: -14, truePeak: -1, videoKbps: 8000, safe: border, captionPosition: "bottom", takesSrt: true },
  x: { id: "x", label: "X", width: 1280, height: 720, maxSeconds: 140, maxBytes: 512e6, lufs: -14, truePeak: -1, videoKbps: 6000, safe: border, captionPosition: "bottom", thirdParty: ["maxSeconds (free tier)"], takesSrt: true },
  snapchat: { id: "snapchat", label: "Snapchat", width: 1080, height: 1920, maxSeconds: 60, lufs: -14, truePeak: -1, videoKbps: 8000, safe: { top: 0.1, bottom: 0.2, left: 0, right: 0 }, captionPosition: 65, thirdParty: ["maxSeconds"], takesSrt: false },
  pinterest: { id: "pinterest", label: "Pinterest", width: 1080, height: 1920, maxSeconds: 60, lufs: -14, truePeak: -1, videoKbps: 8000, safe: { top: 0.1, bottom: 0.25, left: 0, right: 0.1 }, captionPosition: 65, thirdParty: ["maxSeconds"], takesSrt: false },
  whatsapp_status: { id: "whatsapp_status", label: "WhatsApp Status", width: 720, height: 1280, maxSeconds: 60, maxBytes: 16e6, lufs: -14, truePeak: -1, videoKbps: 1500, safe: { top: 0.13, bottom: 0.22, left: 0, right: 0.14 }, captionPosition: 65, thirdParty: ["maxSeconds", "maxBytes"], takesSrt: false },
  podcast: { id: "podcast", label: "Podcast video", width: 1920, height: 1080, maxSeconds: 86400, lufs: -16, truePeak: -1, videoKbps: 6000, safe: border, captionPosition: "bottom", takesSrt: true },
};

export const PLATFORM_IDS = Object.keys(PLATFORMS) as [string, ...string[]];

export function platform(id: string): Platform {
  const p = PLATFORMS[id];
  if (!p) throw new Error(`Unknown platform "${id}". Use one of: ${PLATFORM_IDS.join(", ")}.`);
  return p;
}

/** What flow_captions needs to keep captions clear of a platform's interface. */
export const captionPlacement = (p: Platform) => ({ position: p.captionPosition, safe: { left: p.safe.left, right: p.safe.right } });
