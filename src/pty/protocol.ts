/** Wire protocol types for the persistent PTY daemon (`atom-lite pty-daemon`). */

export type TerminalRole = "controller" | "observer";

export interface TerminalAttachmentInfo {
  id: string;
  subscriberId?: string;
  role: TerminalRole;
}

export interface TerminalInfo {
  id: string;
  sessionId?: string;
  pid?: number;
  cols: number;
  rows: number;
  finished: boolean;
  exitCode: number | null;
  capped: boolean;
  outputChars: number;
  controllerId: string | null;
  attachments: TerminalAttachmentInfo[];
}

export interface TerminalAttachResult {
  role: TerminalRole;
  cols: number;
  rows: number;
  replayFrom: number;
  capped: boolean;
  finished?: boolean;
  exitCode?: number | null;
}

export interface TerminalRetainedFrame {
  data: string;
  cursor: number;
}

export interface TerminalSnapshot {
  terminal: TerminalInfo;
  retained: TerminalRetainedFrame[];
  cursor: number;
}

export type PtyRequest =
  | { op: "ping" }
  | { op: "own"; instanceId: string; ticket?: string }
  | { op: "prepare_handoff" }
  | {
      op: "create";
      id: string;
      sessionId: string;
      cwd: string;
      cols: number;
      rows: number;
      env?: Record<string, string>;
    }
  | { op: "list"; sessionId?: string }
  | { op: "get"; id: string }
  | { op: "snapshot"; id: string }
  | {
      op: "write";
      id: string;
      data: string;
      cols?: number;
      rows?: number;
    }
  | { op: "resize"; id: string; cols: number; rows: number }
  | { op: "terminate"; id: string }
  | { op: "attach"; id: string; attachmentId: string; cursor: number }
  | { op: "detach"; id: string; attachmentId: string }
  | { op: "takeover"; id: string; attachmentId: string }
  | { op: "shutdown" };

export interface PtyAuthEnvelope {
  token: string;
  request: PtyRequest;
}

export type PtyResponse =
  | {
      type: "pong";
      instanceId: string;
      pid: number;
      protocol: number;
      features: string[];
    }
  | { type: "owned" }
  | { type: "handoff"; ticket: string; expiresAt: number }
  | { type: "created"; terminal: TerminalInfo }
  | { type: "terminals"; terminals: TerminalInfo[] }
  | { type: "terminal"; terminal: TerminalInfo }
  | {
      type: "snapshot";
      terminal: TerminalInfo;
      retained: TerminalRetainedFrame[];
      cursor: number;
    }
  | {
      type: "attached";
      terminal: TerminalInfo;
      role: TerminalRole;
      cols: number;
      rows: number;
      replayFrom: number;
      capped: boolean;
    }
  | { type: "output"; id: string; data: string; cursor: number }
  | { type: "replay_complete"; id: string }
  | { type: "resized"; id: string; cols: number; rows: number }
  | { type: "controller_changed"; id: string; attachmentId: string | null }
  | { type: "exited"; id: string; code: number | null }
  | { type: "ok" }
  | { type: "error"; code?: string; message: string };
