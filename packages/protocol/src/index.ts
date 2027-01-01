import { z } from "zod";

export const MAX_VIEWPORT_WIDTH = 1920;
export const MAX_VIEWPORT_HEIGHT = 1200;
export const MIN_VIEWPORT_WIDTH = 320;
export const MIN_VIEWPORT_HEIGHT = 240;

export const modifiersSchema = z.object({
  alt: z.boolean(),
  ctrl: z.boolean(),
  meta: z.boolean(),
  shift: z.boolean(),
});

export type Modifiers = z.infer<typeof modifiersSchema>;

export const tabInfoSchema = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  active: z.boolean(),
});

export type TabInfo = z.infer<typeof tabInfoSchema>;

export const fileKindSchema = z.enum(["upload", "download"]);
export type FileKind = z.infer<typeof fileKindSchema>;

export const fileInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
  kind: fileKindSchema,
  scope: z.enum(["private", "shared"]),
  ownerId: z.string().optional(),
  ownerDisplayName: z.string().optional(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

export type FileInfo = z.infer<typeof fileInfoSchema>;

export const streamQualitySchema = z.enum(["low", "balanced", "high"]);
export type StreamQuality = z.infer<typeof streamQualitySchema>;

const sdpSchema = z.string().min(12).max(32_768).startsWith("v=0");
const generation = z.number().int().min(1).max(2147483647);
const fallbackReasons = new Set([
  "unsupported", "h264_unsupported", "video_rejected", "configuration_failed", "negotiation_failed",
  "answer_not_sent", "playback_blocked", "signaling_timeout", "ice_failed", "no_rtp", "no_decode",
  "no_playout", "stream_stalled", "first_frame_timeout", "overload", "capture_stalled", "sender_unavailable",
  "retry_denied", "retry_timeout", "client_fallback", "port_unavailable", "sender_closed", "sender_blocked",
  "media_timeout", "sender_exited", "sender_protocol", "headed_required", "window_geometry", "sender_failure",
  "invalid_start", "missing_port", "peer_unavailable", "offer_failed", "answer_failed", "candidate_failed",
  "restart_failed", "invalid_region", "invalid_command", "capture_unavailable", "capture_changed", "frame_failed",
]);
const candidateEvent = z.object({
  type: z.literal("rtc.candidate"), generation: generation.optional(),
  candidate: z.object({
    candidate: z.string().max(1536),
    sdpMid: z.string().max(64).nullish(),
    sdpMLineIndex: z.number().int().min(0).max(16).nullish(),
    usernameFragment: z.string().max(256).nullish(),
  }),
});
const fallbackEvent = z.object({ type: z.literal("rtc.fallback"), generation: generation.optional(), reason: z.string().max(64).transform(value => fallbackReasons.has(value) ? value : "client_fallback") });
const metric = z.number().finite().nonnegative();
export const mediaStatsSchema = z.object({
  type: z.literal("rtc.stats"), generation: generation.optional(),
  cpuPct: metric, fps: metric, bitrateKbps: metric, width: metric, height: metric,
  captureMs: metric, encodeMs: metric, drops: metric, throttlePct: metric,
  hostCpuPct: metric, stealPct: metric, memoryPressure: metric,
  queueDepth: metric.optional(), queueAgeMs: metric.optional(), xshmFrames: metric.optional(),
  damageMs: metric.optional(), readMs: metric.optional(), convertMs: metric.optional(),
  scaleMs: metric.optional(), x264Ms: metric.optional(), pullMs: metric.optional(),
  sendMs: metric.optional(), activityWaitMs: metric.optional(), captureOpens: metric.optional(),
  captureCloses: metric.optional(), level: metric.optional(), targetFps: metric.optional(),
  targetKbps: metric.optional(),
  transition: z.enum(["host_cpu", "steal", "memory", "throttle", "encoder", "deadlines",
    "packet_loss", "delivery", "network_delay", "quiet", "recovered"]).optional(),
});
export const mediaConfigSchema = z.object({
  type: z.literal("rtc.config"), generation: generation.optional(),
  iceServers: z.array(z.object({ urls: z.array(z.string()), username: z.string(), credential: z.string() })),
  relayOnly: z.boolean(),
  fallback: z.boolean(),
});

/**
 * Messages sent by the authenticated browser UI to the application server.
 * The first WebSocket message is a bootstrap auth message and is handled
 * separately (see wsAuthMessageSchema).
 */
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("rtc.answer"), generation: generation.optional(), sdp: sdpSchema }),
  candidateEvent, fallbackEvent,
  z.object({ type: z.literal("rtc.retry"), generation }),
  z.object({ type: z.literal("rtc.playing"), generation }),
  z.object({ type: z.literal("rtc.restart"), generation: generation.optional() }),
  z.object({
    type: z.literal("rtc.network"), generation: generation.optional(),
    lossPct: metric.max(100), rttMs: metric.max(120_000), jitterMs: metric.max(120_000),
    fps: metric.max(240), bitrateKbps: metric.max(1_000_000),
  }),
  z.object({
    type: z.literal("resize"),
    width: z.number().int().min(MIN_VIEWPORT_WIDTH).max(MAX_VIEWPORT_WIDTH),
    height: z.number().int().min(MIN_VIEWPORT_HEIGHT).max(MAX_VIEWPORT_HEIGHT),
  }),
  z.object({
    type: z.literal("mouse"),
    action: z.enum(["move", "down", "up", "wheel"]),
    x: z.number().finite(),
    y: z.number().finite(),
    button: z.enum(["left", "right", "middle"]).optional(),
    buttons: z.number().int().min(0).max(7).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    deltaX: z.number().finite().optional(),
    deltaY: z.number().finite().optional(),
    modifiers: modifiersSchema.optional(),
  }),
  z.object({
    type: z.literal("key"),
    action: z.enum(["down", "up"]),
    key: z.string().max(64),
    code: z.string().max(64),
    keyCode: z.number().int().min(0).max(255),
    text: z.string().max(16).optional(),
    modifiers: modifiersSchema,
  }),
  z.object({
    type: z.literal("touch"),
    action: z.enum(["start", "move", "end", "cancel"]),
    x: z.number().finite(),
    y: z.number().finite(),
    modifiers: modifiersSchema,
  }),
  z.object({
    type: z.literal("insertText"),
    text: z.string().max(2_000_000),
  }),
  z.object({
    type: z.literal("navigate"),
    url: z.string().min(1).max(4096),
  }),
  z.object({
    type: z.literal("history"),
    action: z.enum(["back", "forward", "reload"]),
  }),
  z.object({
    type: z.literal("tab.new"),
    url: z.string().max(4096).optional(),
  }),
  z.object({
    type: z.literal("tab.close"),
    tabId: z.string(),
  }),
  z.object({
    type: z.literal("tab.switch"),
    tabId: z.string(),
  }),
  z.object({
    type: z.literal("clipboard.copy"),
    requestId: z.string().max(128),
  }),
  z.object({
    type: z.literal("clipboard.cut"),
    requestId: z.string().max(128),
  }),
  z.object({
    type: z.literal("clipboard.paste"),
    text: z.string().max(2_000_000),
    mode: z.enum(["native", "insert"]),
  }),
  z.object({
    type: z.literal("filechooser.select"),
    chooserId: z.string().max(128),
    fileId: z.string().max(128).nullable(),
    /** Filled in by the trusted application server, never by the browser UI. */
    fileName: z.string().max(512).optional(),
  }),
  z.object({
    type: z.literal("stream"),
    quality: streamQualitySchema,
  }),
  z.object({
    type: z.literal("visibility"),
    hidden: z.boolean(),
  }),
  z.object({
    type: z.literal("ping"),
    nonce: z.number(),
  }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;

/**
 * Classification of the element that currently owns focus in the remote page.
 * It is intentionally limited to metadata: field values, names, placeholders,
 * URLs and password contents are never part of the protocol.
 */
export const focusKindSchema = z.enum([
  "none",
  "input",
  "textarea",
  "contenteditable",
  "select",
]);

export type FocusKind = z.infer<typeof focusKindSchema>;

export const focusInputModeSchema = z.enum([
  "none",
  "text",
  "decimal",
  "numeric",
  "tel",
  "search",
  "email",
  "url",
]);

export type FocusInputMode = z.infer<typeof focusInputModeSchema>;

export const focusEnterKeyHintSchema = z.enum([
  "enter",
  "done",
  "go",
  "next",
  "previous",
  "search",
  "send",
]);

export type FocusEnterKeyHint = z.infer<typeof focusEnterKeyHintSchema>;

/** The first message after the WebSocket upgrade. Tickets are one-time. */
export const wsAuthMessageSchema = z.object({
  type: z.literal("auth"),
  ticket: z.string().min(16).max(256),
});

export type WsAuthMessage = z.infer<typeof wsAuthMessageSchema>;

/**
 * Trusted messages sent from the application server to the browser agent.
 * They are never accepted from browser clients.
 */
export const agentInitMessageSchema = z.object({
  type: z.literal("init"),
  workspaceId: z.string().uuid(),
  userId: z.string().uuid(),
  workspaceToken: z.string().min(32).max(256),
  wipeProfile: z.boolean(),
  startUrl: z.string().max(4096),
  touch: z.boolean().optional(),
  webrtc: z.boolean().optional(),
  generation: generation.optional(),
  fallback: z.boolean().optional(),
});

export type AgentInitMessage = z.infer<typeof agentInitMessageSchema>;

export const agentCommandSchema = z.union([agentInitMessageSchema, clientMessageSchema]);
export type AgentCommand = z.infer<typeof agentCommandSchema>;

/** JSON messages sent by the browser agent or by the application server. */
export const agentEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("rtc.offer"), generation: generation.optional(), sdp: sdpSchema }),
  candidateEvent, fallbackEvent, mediaStatsSchema,
  z.object({ type: z.literal("ready") }),
  z.object({
    type: z.literal("tabs"),
    tabs: z.array(tabInfoSchema),
  }),
  z.object({
    type: z.literal("focusState"),
    /** Active tab this state belongs to; the UI ignores stale tabs. */
    tabId: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    /**
     * Opaque token that changes whenever the focused element changes. It is
     * used by the UI to reset the local input proxy and never identifies page
     * content.
     */
    focusId: z.string().min(1).max(128),
    kind: focusKindSchema,
    editable: z.boolean(),
    multiline: z.boolean(),
    /**
     * True for password fields. The value itself is never read or transmitted;
     * the UI only uses this flag to disable autocorrect/autocapitalization and
     * suggestions on the local proxy field.
     */
    sensitive: z.boolean().optional(),
    inputMode: focusInputModeSchema.optional(),
    enterKeyHint: focusEnterKeyHintSchema.optional(),
  }),
  z.object({
    type: z.literal("viewport"),
    width: z.number().int(),
    height: z.number().int(),
  }),
  z.object({
    type: z.literal("clipboardResult"),
    requestId: z.string(),
    action: z.enum(["copy", "cut"]),
    ok: z.boolean(),
    text: z.string().nullable(),
  }),
  z.object({
    type: z.literal("clipboardPush"),
    /** Text copied inside the remote page; the UI asks the user before putting it on the local clipboard. */
    text: z.string().max(2_000_000),
  }),
  z.object({
    type: z.literal("filechooser"),
    chooserId: z.string(),
    multiple: z.boolean(),
  }),
  z.object({
    type: z.literal("pong"),
    nonce: z.number(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);

export type AgentEvent = z.infer<typeof agentEventSchema>;

export type FocusStateEvent = Extract<AgentEvent, { type: "focusState" }>;

/** Extra event generated by the application server. */
export const fileAddedEventSchema = z.object({
  type: z.literal("fileAdded"),
  file: fileInfoSchema,
});

export type FileAddedEvent = z.infer<typeof fileAddedEventSchema>;

export const serverEventSchema = z.union([agentEventSchema, fileAddedEventSchema, mediaConfigSchema]);
export type ServerEvent = z.infer<typeof serverEventSchema>;

export const BINARY_FRAME_JPEG = 0x01;

export const WS_CLOSE_REPLACED = 4001;
export const WS_CLOSE_SESSION_REVOKED = 4002;
export const WS_CLOSE_TERMINATED = 4003;
export const WS_CLOSE_FORBIDDEN = 4004;
export const WS_CLOSE_NO_CAPACITY = 4005;
export const WS_CLOSE_INTERNAL_ERROR = 4006;
export const WS_CLOSE_PREPARATION_ENDED = 4007;

export const STREAM_PRESETS: Record<
  StreamQuality,
  { jpegQuality: number; minIntervalMs: number }
> = {
  low: { jpegQuality: 45, minIntervalMs: 160 },
  balanced: { jpegQuality: 68, minIntervalMs: 70 },
  high: { jpegQuality: 84, minIntervalMs: 40 },
};

export * from "./mobileInput.js";
