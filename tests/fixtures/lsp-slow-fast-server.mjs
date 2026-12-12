import process from "node:process";

let buf = Buffer.alloc(0);

function send(msg) {
  const json = JSON.stringify(msg);
  const header = `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n`;
  process.stdout.write(header + json);
}

function fileName(uri) {
  const pathname = uri.startsWith("file://") ? uri.slice(7) : uri;
  const slash = Math.max(pathname.lastIndexOf("/"), pathname.lastIndexOf("\\"));
  return decodeURIComponent(pathname.slice(slash + 1));
}

function publishDiagnostic(uri) {
  const name = fileName(uri);
  const slow = name.includes("slow");
  const message = `${slow ? "slow" : "fast"} diag ${name}`;
  const delayMs = slow ? 5000 : 30;
  setTimeout(() => {
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: [
          {
            message,
            severity: 1,
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
          },
        ],
      },
    });
  }, delayMs);
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx === -1) break;
    const header = buf.slice(0, idx).toString();
    const match = header.match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      buf = buf.slice(idx + 4);
      continue;
    }
    const len = Number(match[1]);
    const start = idx + 4;
    if (buf.length < start + len) break;
    const body = buf.slice(start, start + len).toString();
    buf = buf.slice(start + len);
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      continue;
    }
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { capabilities: { textDocumentSync: 1 } },
      });
    } else if (
      msg.method === "textDocument/didOpen" ||
      msg.method === "textDocument/didChange"
    ) {
      publishDiagnostic(msg.params.textDocument.uri);
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});

process.stdin.resume();
