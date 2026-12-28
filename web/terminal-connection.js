import { classifyTerminalError } from "./terminal-error.js";

const encoder = new TextEncoder();

function createWriter(write) {
  const queue = [];
  let status = "idle";

  const wake = () => {
    if (status !== "idle" || queue.length === 0) return;
    status = "scheduled";
    queueMicrotask(run);
  };

  const done = () => {
    if (status !== "writing") return;
    status = "idle";
    wake();
  };

  const run = () => {
    if (status !== "scheduled") return;
    status = "idle";
    try {
      while (status === "idle") {
        const next = queue.shift();
        if (next === undefined) break;
        if (typeof next === "function") {
          next();
          continue;
        }
        const data = take(queue, next);
        let started = false;
        status = "writing";
        try {
          write(data, done);
          started = true;
        } finally {
          if (!started && status === "writing") status = "idle";
        }
      }
    } finally {
      wake();
    }
  };

  return {
    push(item) {
      if (status === "cleared" || item === "") return;
      queue.push(item);
      wake();
    },
    clear() {
      status = "cleared";
      queue.length = 0;
    },
    reset() {
      queue.length = 0;
      status = "idle";
    },
  };
}

function take(queue, first) {
  let end = 0;
  while (end < queue.length && typeof queue[end] === "string") end += 1;
  if (end === 0) return first;
  return first + queue.splice(0, end).join("");
}

function sameSize(a, b) {
  return Boolean(a && b && a.cols === b.cols && a.rows === b.rows);
}

export function createTerminalConnection(input) {
  const { id, attachmentId, write, applySize, sendInput, sendText } = input;
  let writing = false;
  const writer = createWriter((data, done) => {
    writing = true;
    try {
      write(data, done);
    } finally {
      writing = false;
    }
  });

  let resume = Boolean(input.resume);
  let phase = "restoring";
  let role = "observer";
  let canonical = null;
  let desired = null;
  let lastSent = null;
  let pendingInput = [];
  let wantsControl = false;
  let replayComplete = false;
  let lastCursor = 0;
  let disposed = false;

  const report = (value) => input.onState?.(value);

  function attach() {
    phase = "attaching";
    report("loading");
    sendText({ type: "terminal_attach", id, attachmentId, cursor: 0 });
  }

  function open() {
    phase = "opening";
    report("loading");
    sendText({ type: "terminal_open", id });
  }

  function start() {
    if (resume) attach();
    else open();
  }

  function fail(message) {
    phase = "failed";
    writer.clear();
    report("failed");
    input.onFailure?.(message);
  }

  function handleError(text) {
    const kind = classifyTerminalError(text);
    if (phase === "attaching") {
      if (kind === "unknown-session") {
        resume = false;
        open();
      } else if (kind === "stale" || kind === "already-connected") {
        fail(text);
      }
      return;
    }
    if (phase === "opening") {
      if (kind === "already-exists") {
        resume = true;
        attach();
        return;
      }
      if (kind === "unknown-session" || kind === "binary-input") return;
      fail(text || "The terminal could not be opened.");
      return;
    }
    if (kind === "cap") input.onCapped?.();
  }

  function takeControl() {
    if (input.readOnly?.()) return;
    sendText({ type: "terminal_takeover", id, attachmentId });
  }

  function sendFrame(text, bytes) {
    if (role !== "controller" || !canonical) return;
    const { cols, rows } = canonical;
    const shellId = encoder.encode(id);
    const frame = new Uint8Array(7 + shellId.length + bytes.length);
    frame[0] = 1;
    frame[1] = (cols >> 8) & 255;
    frame[2] = cols & 255;
    frame[3] = (rows >> 8) & 255;
    frame[4] = rows & 255;
    frame[5] = (shellId.length >> 8) & 255;
    frame[6] = shellId.length & 255;
    frame.set(shellId, 7);
    frame.set(bytes, 7 + shellId.length);
    sendInput({ frame, data: text });
  }

  function sendResize() {
    if (!desired) return;
    lastSent = { ...desired };
    sendText({
      type: "terminal_resize",
      id,
      cols: desired.cols,
      rows: desired.rows,
    });
  }

  function flush() {
    if (role === "controller" && desired && !sameSize(desired, canonical))
      sendResize();
    for (const entry of pendingInput) sendFrame(entry, encoder.encode(entry));
    pendingInput = [];
  }

  function handleMessage(message) {
    if (disposed || !message || typeof message !== "object") return;

    if (message.type === "error") {
      if (typeof message.id === "string" && message.id !== id) return;
      handleError(typeof message.message === "string" ? message.message : "");
      return;
    }
    if (message.id !== id) return;

    switch (message.type) {
      case "terminal_started":
        if (phase === "opening") {
          input.onCreated?.();
          attach();
        }
        return;

      case "terminal_attached": {
        if (phase !== "attaching") return;
        phase = "replaying";
        role = message.role === "controller" ? "controller" : "observer";
        canonical = { cols: message.cols, rows: message.rows };
        writer.push(() => applySize(canonical));
        report("replaying");
        input.onRole?.(role);
        if (message.capped) input.onCapped?.();
        if (wantsControl && role !== "controller") takeControl();
        return;
      }

      case "terminal_output": {
        if (phase !== "replaying" && phase !== "live") return;
        if (typeof message.cursor === "number") {
          if (message.cursor <= lastCursor) return;
          lastCursor = message.cursor;
        }
        if (typeof message.data === "string") writer.push(message.data);
        return;
      }

      case "terminal_replay_complete":
        if (phase !== "replaying" || replayComplete) return;
        replayComplete = true;
        writer.push(() => {
          phase = "live";
          report("live");
          flush();
        });
        return;

      case "terminal_resized": {
        if (phase !== "replaying" && phase !== "live") return;
        const next = { cols: message.cols, rows: message.rows };
        canonical = next;
        if (sameSize(lastSent, next)) lastSent = null;
        writer.push(() => applySize(next));
        return;
      }

      case "terminal_controller_changed": {
        if (phase !== "replaying" && phase !== "live") return;
        const nextRole =
          message.attachmentId === attachmentId ? "controller" : "observer";
        if (nextRole === role) return;
        role = nextRole;
        input.onRole?.(role);
        if (role === "controller" && desired && !sameSize(desired, canonical))
          sendResize();
        return;
      }

      case "terminal_exited": {
        if (phase === "exited") return;
        phase = "exited";
        writer.push(() => {
          report("exited");
          input.onExit?.(message.code);
        });
        return;
      }
    }
  }

  start();

  return {
    handleMessage,
    input(data) {
      if (disposed || writing || phase === "exited" || phase === "failed")
        return;
      if (phase !== "live") {
        pendingInput.push(data);
        return;
      }
      sendFrame(data, encoder.encode(data));
    },
    interact() {
      if (disposed || phase === "exited" || phase === "failed") return;
      wantsControl = true;
      if (
        (phase === "replaying" || phase === "live") &&
        role !== "controller"
      ) {
        takeControl();
      }
    },
    size(size) {
      if (disposed || !size || size.cols < 1 || size.rows < 1) return;
      desired = { cols: size.cols, rows: size.rows };
      if (
        phase === "live" &&
        role === "controller" &&
        !sameSize(desired, canonical) &&
        !sameSize(desired, lastSent)
      ) {
        sendResize();
      }
    },
    kill() {
      if (disposed) return;
      sendText({ type: "terminal_close", id });
    },
    retry() {
      if (disposed) return;
      writer.reset();
      phase = "attaching";
      role = "observer";
      canonical = null;
      desired = null;
      lastSent = null;
      pendingInput = [];
      wantsControl = false;
      replayComplete = false;
      lastCursor = 0;
      start();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      phase = "disposed";
      writer.clear();
    },
  };
}
