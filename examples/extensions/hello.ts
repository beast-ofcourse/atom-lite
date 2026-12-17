// Minimal Atom-lite extension: one tool and one command.
//
// Load it for one run:
//   atom-lite -e ./examples/extensions/hello.ts
// Or install it so it survives restarts:
//   atom-lite install ./examples/extensions/hello.ts
// Then run /reload in a session that already started.
//
// Extensions run in-process with host permissions. Load only code you trust.
// See docs/extensions.md for scopes, trust, and the ExtensionAPI reference.

export default (pi) => {
  pi.registerTool({
    name: "hello",
    label: "Hello",
    description: "Return a greeting for a name.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
    async execute(_toolCallId, params) {
      return { content: [{ type: "text", text: `Hello, ${params.name}!` }] };
    },
  });

  pi.registerCommand({
    name: "hello",
    description: "Say hello",
    async run(args) {
      pi.notify(`hello ${args}`, "info");
    },
  });
};

export async function test(ctx) {
  ctx.assert.equal(ctx.tools.length, 1);
}
