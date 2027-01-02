// web protocol: file saves
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildRuntime,
  start,
  Client,
  rawStatus,
  putFile,
  sha256,
  tempWorkspace,
} from "./protocol-harness.ts";

async function openController(
  server: Awaited<ReturnType<typeof start>>,
): Promise<{ client: Client; headers: Record<string, string> }> {
  const client = new Client(server.wsUrl);
  await client.open();
  const hello = await client.waitFor("hello");
  return {
    client,
    headers: { "x-atom-lite-write-token": String(hello.writeToken ?? "") },
  };
}

test("a file save checks revision, path, token, and size", async () => {
  const workspace = tempWorkspace("web-put-ws-");
  const source = "first\n";
  writeFileSync(join(workspace, "note.txt"), source);
  writeFileSync(join(workspace, "blob.exe"), "MZ");
  symlinkSync("/etc/hosts", join(workspace, "leak.txt"));
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const { client, headers } = await openController(server);
  try {
    const revision = sha256(source);
    const saved = await putFile(
      server,
      "note.txt",
      {
        revision,
        content: "second\n",
      },
      headers,
    );
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { revision: sha256("second\n") });
    assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), "second\n");

    const stale = await putFile(
      server,
      "note.txt",
      {
        revision,
        content: "stale\n",
      },
      headers,
    );
    assert.equal(stale.status, 409);
    assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), "second\n");

    for (const path of [
      "blob.exe",
      "leak.txt",
      "../../etc/passwd",
      "missing.txt",
      "a".repeat(5000),
    ]) {
      const response = await putFile(
        server,
        path,
        {
          revision: sha256(""),
          content: "x",
        },
        headers,
      );
      assert.equal(response.status, 404, `path ${path}`);
    }

    const oversized = await putFile(
      server,
      "note.txt",
      {
        revision: sha256("second\n"),
        content: "x".repeat(20 * 1024 * 1024 + 1),
      },
      headers,
    );
    assert.equal(oversized.status, 413);
    assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), "second\n");

    const endpoint = new URL("/file", server.url);
    endpoint.searchParams.set("path", "note.txt");
    assert.equal(
      (
        await fetch(endpoint, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision, content: "x" }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await putFile(
          server,
          "note.txt",
          { revision, content: "x" },
          {
            Origin: "http://evil.example",
          },
        )
      ).status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `/file?path=note.txt&token=${server.token}`,
      ),
      403,
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("a read-only tab cannot save files while the controller can", async () => {
  const workspace = tempWorkspace("web-put-readonly-ws-");
  const source = "first\n";
  writeFileSync(join(workspace, "note.txt"), source);
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const { client, headers } = await openController(server);
  const viewer = new Client(server.wsUrl);
  try {
    await viewer.open();
    const viewerHello = await viewer.waitFor("hello");
    assert.equal(viewerHello.readOnly, true);
    assert.equal(viewerHello.writeToken, undefined);

    const refused = await putFile(server, "note.txt", {
      revision: sha256(source),
      content: "viewer\n",
    });
    assert.equal(refused.status, 403);
    assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), source);

    const saved = await putFile(
      server,
      "note.txt",
      { revision: sha256(source), content: "controller\n" },
      headers,
    );
    assert.equal(saved.status, 200);
    assert.equal(
      readFileSync(join(workspace, "note.txt"), "utf8"),
      "controller\n",
    );
  } finally {
    viewer.close();
    client.close();
    await server.close();
  }
});

test("a file save refuses plan mode, viewers, and denied personas", async () => {
  const workspace = tempWorkspace("web-put-guard-ws-");
  writeFileSync(join(workspace, "note.txt"), "first\n");
  const revision = sha256("first\n");

  const planBuilt = buildRuntime([], { workspace });
  const planServer = await start(planBuilt, { mode: "plan" });
  try {
    const response = await putFile(planServer, "note.txt", {
      revision,
      content: "second\n",
    });
    assert.equal(response.status, 403);
    assert.match(await response.text(), /plan mode/i);
  } finally {
    await planServer.close();
  }

  const viewerBuilt = buildRuntime([], { workspace });
  viewerBuilt.approvals.mode = "deny";
  const viewerServer = await start(viewerBuilt);
  try {
    const response = await putFile(viewerServer, "note.txt", {
      revision,
      content: "second\n",
    });
    assert.equal(response.status, 403);
    assert.match(await response.text(), /viewer/i);
  } finally {
    await viewerServer.close();
  }

  const personaBuilt = buildRuntime([], { workspace });
  personaBuilt.runtime.setPersona({
    name: "read-only",
    description: "",
    mode: "primary",
    permissions: { edit: { "*": "deny" } },
    body: "",
    source: "bundled",
    path: "",
  } as any);
  const personaServer = await start(personaBuilt);
  const { client: personaClient, headers: personaHeaders } =
    await openController(personaServer);
  try {
    const response = await putFile(
      personaServer,
      "note.txt",
      {
        revision,
        content: "second\n",
      },
      personaHeaders,
    );
    assert.equal(response.status, 403);
    assert.match(await response.text(), /persona/i);
    assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), "first\n");
  } finally {
    personaClient.close();
    await personaServer.close();
  }
});

test("a file save asks approval when the persona requires it", async () => {
  const workspace = tempWorkspace("web-put-ask-ws-");
  writeFileSync(join(workspace, "note.txt"), "first\n");
  const built = buildRuntime([], { workspace });
  built.runtime.setPersona({
    name: "ask-edit",
    description: "",
    mode: "primary",
    permissions: { edit: { "*": "ask" } },
    body: "",
    source: "bundled",
    path: "",
  } as any);
  const server = await start(built);
  const { client, headers } = await openController(server);
  try {
    const saving = putFile(
      server,
      "note.txt",
      {
        revision: sha256("first\n"),
        content: "second\n",
      },
      headers,
    );
    const request = await client.waitFor("approval_request");
    assert.equal(request.request.tool, "edit");
    client.send({ type: "approval", id: request.id, decision: "approve" });
    const response = await saving;
    assert.equal(response.status, 200);
    assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), "second\n");
  } finally {
    client.close();
    await server.close();
  }
});
